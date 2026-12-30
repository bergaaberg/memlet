import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Packet, RecordView } from "memlet/team";
import { runPilotWalkthrough, startPilotServer } from "../eval/team/pilot-walkthrough.ts";

const cliBin = fileURLToPath(new URL("../bin/memlet-team.mjs", import.meta.url));

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(
      process.execPath,
      [cliBin, ...args],
      {
        timeout: 10_000,
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
      },
      (error, stdout, stderr) => {
        const exitCode =
          error && typeof (error as { code?: unknown }).code === "number"
            ? (error as { code: number }).code
            : error
              ? 1
              : 0;
        done({ code: exitCode, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

test("pilot walkthrough verifies two identities, review, correction across restart, denial, and conflict", async () => {
  const summary = await runPilotWalkthrough();
  assert.deepEqual(summary.identities, ["ana", "ben"]);
  assert.ok(summary.rev1Id && summary.rev2Id && summary.rev1Id !== summary.rev2Id);
  assert.equal(summary.nonApproverReviewExitCode, 4);
  assert.equal(summary.deniedGetExitCode, 4);
  assert.equal(summary.deniedSearchHits, 0);
  assert.equal(summary.currentRevision, 2);
  assert.equal(summary.currentSummaryContainsClickHouse, true);
  assert.equal(summary.oldSummaryAbsentFromCurrent, true);
  assert.deepEqual(summary.historyRevisions, [2, 1]);
  assert.deepEqual(summary.historyStatuses, ["current", "superseded"]);
  assert.equal(summary.staleProposalExitCode, 5);
  assert.equal(summary.restartedDb, true);
  assert.equal(summary.readWrites, 0);
  assert.ok(summary.maxTokens > 0 && summary.maxTokens <= 1500);

  const serialized = JSON.stringify(summary);
  assert.doesNotMatch(serialized, /pilot-ana|pilot-ben/);
});

test("interactive CLI sequence from PILOT-GUIDE.md runs cleanly end to end", async () => {
  const server = await startPilotServer({ port: 0 });
  try {
    const ana = server.anaConfigPath;
    const ben = server.benConfigPath;

    // 1. Private note (ana)
    const privRes = await runCli([
      "propose",
      "--config",
      ana,
      "--scope",
      "private/ana",
      "--topic",
      "ops/oncall",
      "--kind",
      "working",
      "--summary",
      "Rotate staging pager token on Tuesday.",
      "--source-ref",
      "note/1",
      "--request",
      "guide-private-1",
      "--base",
      "0",
    ]);
    assert.equal(privRes.code, 0, privRes.stderr);

    // 2. Shared decision proposal rev 1 (ana)
    const prop1Res = await runCli([
      "propose",
      "--config",
      ana,
      "--scope",
      "project/fern",
      "--topic",
      "analytics/db",
      "--kind",
      "decision",
      "--summary",
      "Use PostgreSQL for analytics events.",
      "--source-ref",
      "pr/17",
      "--request",
      "guide-rev1",
      "--base",
      "0",
    ]);
    assert.equal(prop1Res.code, 0, prop1Res.stderr);
    const rev1 = JSON.parse(prop1Res.stdout) as RecordView;

    // Optional: ana cannot approve -> exit 4
    const anaRev = await runCli([
      "review",
      "--config",
      ana,
      "--scope",
      "project/fern",
      "--id",
      rev1.id,
      "--base",
      "0",
      "--action",
      "approve",
      "--reason",
      "Self-approve",
    ]);
    assert.equal(anaRev.code, 4);

    // 3. Review & approve rev 1 (ben)
    const list1 = await runCli(["list-pending", "--config", ben, "--scope", "project/fern"]);
    assert.equal(list1.code, 0, list1.stderr);
    assert.deepEqual(
      (JSON.parse(list1.stdout) as RecordView[]).map((r) => r.id),
      [rev1.id],
    );

    const pend1 = await runCli(["pending", "--config", ben, "--scope", "project/fern", "--id", rev1.id]);
    assert.equal(pend1.code, 0, pend1.stderr);
    assert.equal((JSON.parse(pend1.stdout) as RecordView).source?.ref, "pr/17");

    const appr1 = await runCli([
      "review",
      "--config",
      ben,
      "--scope",
      "project/fern",
      "--id",
      rev1.id,
      "--base",
      "0",
      "--action",
      "approve",
      "--reason",
      "Approved after PR 17 review.",
    ]);
    assert.equal(appr1.code, 0, appr1.stderr);
    assert.equal((JSON.parse(appr1.stdout) as RecordView).revision, 1);

    // 4. Discovery (ben)
    const s1 = await runCli([
      "search",
      "--config",
      ben,
      "--scope",
      "project/fern",
      "--query",
      "PostgreSQL analytics",
    ]);
    assert.equal(s1.code, 0, s1.stderr);
    assert.deepEqual(
      (JSON.parse(s1.stdout) as Packet).results.map((h) => h.id),
      [rev1.id],
    );

    const g1 = await runCli(["get", "--config", ben, "--scope", "project/fern", "--topic", "analytics/db"]);
    assert.equal(g1.code, 0, g1.stderr);
    assert.equal((JSON.parse(g1.stdout) as RecordView).revision, 1);

    // 5. Denied queries (ben)
    const dGet = await runCli(["get", "--config", ben, "--scope", "private/ana", "--topic", "ops/oncall"]);
    assert.equal(dGet.code, 4);
    assert.equal((JSON.parse(dGet.stderr) as { code: string }).code, "missing");

    const dSearch = await runCli([
      "search",
      "--config",
      ben,
      "--scope",
      "project/fern",
      "--scope",
      "private/ana",
      "--query",
      "pager",
    ]);
    assert.equal(dSearch.code, 0, dSearch.stderr);
    assert.equal((JSON.parse(dSearch.stdout) as Packet).results.length, 0);
    assert.doesNotMatch(dSearch.stdout, /private\/ana|pager|Tuesday/);

    // 6. Correction rev 2 (ana proposes, ben approves)
    const prop2Res = await runCli([
      "propose",
      "--config",
      ana,
      "--scope",
      "project/fern",
      "--topic",
      "analytics/db",
      "--kind",
      "decision",
      "--summary",
      "Switch analytics events to ClickHouse after backfill.",
      "--source-ref",
      "pr/42",
      "--request",
      "guide-rev2",
      "--base",
      "1",
    ]);
    assert.equal(prop2Res.code, 0, prop2Res.stderr);
    const rev2 = JSON.parse(prop2Res.stdout) as RecordView;

    const list2 = await runCli(["list-pending", "--config", ben, "--scope", "project/fern"]);
    assert.equal(list2.code, 0, list2.stderr);
    assert.deepEqual(
      (JSON.parse(list2.stdout) as RecordView[]).map((r) => r.id),
      [rev2.id],
    );

    const appr2 = await runCli([
      "review",
      "--config",
      ben,
      "--scope",
      "project/fern",
      "--id",
      rev2.id,
      "--base",
      "1",
      "--action",
      "approve",
      "--reason",
      "Confirmed ClickHouse cutover in PR 42.",
    ]);
    assert.equal(appr2.code, 0, appr2.stderr);
    assert.equal((JSON.parse(appr2.stdout) as RecordView).revision, 2);

    server.reopenDb();

    const s2 = await runCli([
      "search",
      "--config",
      ben,
      "--scope",
      "project/fern",
      "--query",
      "analytics",
    ]);
    assert.equal(s2.code, 0, s2.stderr);
    const pkt2 = JSON.parse(s2.stdout) as Packet;
    assert.deepEqual(
      pkt2.results.map((h) => h.id),
      [rev2.id],
    );
    assert.doesNotMatch(s2.stdout, /PostgreSQL/);

    const hist = await runCli(["history", "--config", ben, "--scope", "project/fern", "--topic", "analytics/db"]);
    assert.equal(hist.code, 0, hist.stderr);
    const rows = JSON.parse(hist.stdout) as RecordView[];
    assert.deepEqual(
      rows.map((r) => r.revision),
      [2, 1],
    );
    assert.deepEqual(
      rows.map((r) => r.status),
      ["current", "superseded"],
    );

    const stale = await runCli([
      "propose",
      "--config",
      ana,
      "--scope",
      "project/fern",
      "--topic",
      "analytics/db",
      "--kind",
      "decision",
      "--summary",
      "Stale proposal",
      "--source-ref",
      "pr/17",
      "--request",
      "guide-stale",
      "--base",
      "0",
    ]);
    assert.equal(stale.code, 5);
    assert.equal((JSON.parse(stale.stderr) as { code: string }).code, "conflict");
  } finally {
    await server.close();
  }
});
