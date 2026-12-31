import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { team, migrateTeam, oneOff, DURABLE_RULE, type Draft, type Policy, type TopicKind } from "../src/team/index.ts";
import { ONE_OFF_HINT } from "../src/team/durable.ts";
import { createTeamMcpHandler } from "../src/team/mcp.ts";
import { runTeamCli } from "../src/team/cli.ts";
import { taskFinish, WorkflowRetryError } from "../src/team/workflow.ts";
import { teamHttpHandler, teamHttpClient } from "../src/team/http.ts";

const policy: Policy = { allows: () => true, evidence: () => true };
const scope = "project/fern";
const lasting: TopicKind[] = ["decision", "fact", "procedure"];
const make = (topic: string, summary: string, kind: TopicKind = "decision", request = "r-1"): Draft => ({
  scope, topic, kind, summary, request, base: 0, source: { scope, ref: "pr/17" },
});
function setup() {
  const db = new DatabaseSync(":memory:");
  migrateTeam(db);
  return { db, c: team(db, { actor: "ana", client: "test" }, policy) };
}
const count = (db: DatabaseSync) => db.prepare("SELECT count(*) AS n FROM team_topics").get()!.n;

const architecture: [string, string][] = [
  ["auth/issuer", "Only the gateway verifies login tokens; services trust its signed header."],
  ["auth/tokens", "Auth workers issue 2 tokens per login, one for refresh."],
  ["support/retention", "Keep closed tickets 30 days and issues 90 days, then archive them."],
  ["billing/ledger", "Every money movement goes through the ledger; nothing else writes balances."],
  ["api/versions", "Pin the payment API to version 2024-06-20, because later ones drop partial refunds."],
  ["db/transactions", "Use SHA-256 ids and UTF-8 text; each scope has one writer."],
  ["commit/2pc", "Cross-shard writes use two-phase commit with one coordinator."],
  ["repo/pr-size", "Split pull requests by layer, and commit dist with its source."],
  ["print/labels", "The PR team owns press pages; engineering owns the CMS."],
  ["tracker/issue-sync", "Issue sync is one way, from the tracker to us."],
];
const oneOffs: [string, string][] = [
  ["pr/17", "Transfer ownership through site_moves."],
  ["work/issue-62", "Retry failed deliveries twice."],
  ["fix/#41", "Clamp the slider at zero."],
  ["db/moves", "Added site_moves in PR 17."],
  ["db/moves", "Added site_moves in pull request #17."],
  ["db/moves", "Rename the column to close #88."],
  ["db/moves", "Fall back to the old table for issue 62."],
  ["db/moves", "Reverted by commit 4bac242."],
  ["db/moves", "Skip the backfill for now."],
  ["db/moves", "Turn the flag on tomorrow."],
  ["db/moves", "Freeze the table this sprint."],
  ["db/moves", "Keep both columns in this branch."],
];

test("lasting kinds accept architecture and refuse one-offs without saving them", () => {
  const { db, c } = setup();
  for (const kind of lasting) {
    for (const [topic, summary] of oneOffs) {
      assert.throws(() => c.propose(make(topic, summary, kind)), { code: "invalid" }, `${topic}: ${summary}`);
    }
  }
  assert.equal(count(db), 0);
  for (const [i, [topic, summary]] of architecture.entries()) {
    assert.equal(c.propose(make(topic, summary, lasting[i % 3], `a-${i}`)).status, "pending", summary);
  }
  db.close();
});

test("working state and episodes may name a ticket or a moment", () => {
  const { db, c } = setup();
  for (const kind of ["working", "episode"] as const) {
    for (const [i, [topic, summary]] of oneOffs.entries()) {
      assert.equal(c.propose(make(topic, summary, kind, `${kind}-${i}`)).status, "pending");
    }
  }
  db.close();
});

test("records from before the rule keep their retries and reads, but a one-off can't be restored", () => {
  const { db, c } = setup();
  const old = make("db/moves", "Use the lasting form.");
  const { id } = c.propose(old);
  db.prepare("UPDATE team_topics SET summary=? WHERE id=?").run("Skip the backfill for now.", id);
  assert.equal(c.propose({ ...old, summary: "Skip the backfill for now." }).id, id);
  c.review({ scope, id, base: 0, action: "approve", reason: "Accepted earlier." });
  assert.equal(c.get({ scope, topic: "db/moves" }).summary, "Skip the backfill for now.");
  const next = c.propose({ ...make("db/moves", "Moves are always backfilled.", "decision", "r-2"), base: 1 });
  c.review({ scope, id: next.id, base: 1, action: "approve", reason: "General rule." });
  assert.throws(() => c.restore({ scope, topic: "db/moves", revision: 1, base: 2, request: "r-3" }), { code: "invalid" });
  db.close();
});

test("agents are told the rule, and every client says why a one-off was refused", async () => {
  const { db, c } = setup();
  const handler = teamHttpHandler(() => c);
  const fetcher = ((url: string, init: RequestInit) => handler(new Request(url, init))) as typeof fetch;
  const http = teamHttpClient({ baseUrl: "http://team.test", headers: {}, fetch: fetcher });
  const bad = make("pr/17", "Added site_moves in PR 17.");

  const mcp = createTeamMcpHandler(http);
  const listed = JSON.stringify(await mcp.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  assert.ok(listed.includes(DURABLE_RULE));
  const call = async (args: Draft) =>
    ((await mcp.handleMessage({
      jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memlet_propose", arguments: args },
    }))!.result as { structuredContent: { error: unknown } }).structuredContent.error;
  assert.deepEqual(await call(bad), { code: "invalid", hint: ONE_OFF_HINT });
  // Another reason for "invalid" doesn't borrow the hint.
  assert.deepEqual(await call(make("db/moves", "password: hunter2")), { code: "invalid" });

  const err: string[] = [];
  const exit = await runTeamCli({
    argv: ["propose", "--scope", scope, "--topic", bad.topic, "--kind", bad.kind, "--summary", bad.summary,
      "--source-ref", "pr/17", "--request", "r-1", "--base", "0"],
    env: { MEMLET_TEAM_URL: "http://team.test", MEMLET_TEAM_TOKEN: "t" },
    fetch: fetcher, stdout: () => {}, stderr: (line: string) => err.push(line),
  } as Parameters<typeof runTeamCli>[0]);
  assert.equal(exit, 2);
  assert.deepEqual(JSON.parse(err[0]!), { code: "invalid", message: ONE_OFF_HINT });

  const { request: _, ...proposal } = bad;
  await assert.rejects(
    () => taskFinish(http, { outcome: "propose", taskId: "t-1", proposal }),
    (e: unknown) => e instanceof WorkflowRetryError && e.guidance === ONE_OFF_HINT && !e.retryable,
  );
  assert.equal(count(db), 0);
  assert.equal(oneOff(bad), true);
  db.close();
});
