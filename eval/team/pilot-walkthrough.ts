// Run with `node eval/team/pilot-walkthrough.ts` after `pnpm build`.
// Use `--serve [--port <n>]` for the interactive CLI walkthrough in docs/team/PILOT-GUIDE.md.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { migrateTeam, team, type Packet, type Policy, type Principal, type RecordView } from "memlet/team";
import { teamHttpHandler } from "memlet/team/http";
import { createMcpWorkflowClient } from "./workflow-example.ts";

const cliBin = fileURLToPath(new URL("../../bin/memlet-team.mjs", import.meta.url));

const PILOT_TOKENS = new Map<string, Principal>([
  ["pilot-ana", { actor: "ana", client: "ana-agent" }],
  ["pilot-ben", { actor: "ben", client: "ben-cli" }],
]);

const PILOT_POLICY: Policy = {
  allows: ({ actor }, scope, right) => {
    if (scope === "private/ana") {
      return actor === "ana" && (right === "read" || right === "propose" || right === "approve");
    }
    if (scope !== "project/fern") return false;
    return (
      (right === "read" && (actor === "ana" || actor === "ben")) ||
      (right === "propose" && (actor === "ana" || actor === "ben")) ||
      (right === "approve" && actor === "ben")
    );
  },
  evidence: (_, source) => source.ref === "pr/17" || source.ref === "pr/42" || source.ref === "note/1",
};

function openPilotDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  return db;
}

export type PilotServer = {
  url: string;
  dbPath: string;
  dir: string;
  anaConfigPath: string;
  benConfigPath: string;
  reopenDb: () => void;
  totalChanges: () => number;
  close: () => Promise<void>;
};

export async function startPilotServer(
  options: { port?: number } = {},
): Promise<PilotServer> {
  const dir = mkdtempSync(join(tmpdir(), "memlet-pilot-"));
  const dbPath = join(dir, "pilot.sqlite");
  let db = openPilotDb(dbPath);
  migrateTeam(db);

  const handler = teamHttpHandler(async (request) => {
    const auth = request.headers.get("authorization");
    if (!auth?.startsWith("Bearer ")) return null;
    const principal = PILOT_TOKENS.get(auth.slice("Bearer ".length));
    if (!principal) return null;
    return team(db, principal, PILOT_POLICY);
  });

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) for (const item of v) headers.append(k, item);
        else if (v !== undefined) headers.set(k, v);
      }
      const init: RequestInit & { duplex?: "half" } = { method: req.method, headers };
      if (req.method !== "GET" && req.method !== "HEAD") {
        init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
        init.duplex = "half";
      }
      const response = await handler(new Request(`http://127.0.0.1${req.url ?? "/"}`, init));
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      res.end(Buffer.from(await response.arrayBuffer()));
    })();
  });

  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(options.port ?? 0, "127.0.0.1", () => done());
  });
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;

  const anaConfigPath = join(dir, "ana.json");
  const benConfigPath = join(dir, "ben.json");
  writeFileSync(anaConfigPath, `${JSON.stringify({ url, token: "pilot-ana" })}\n`, { mode: 0o600 });
  writeFileSync(benConfigPath, `${JSON.stringify({ url, token: "pilot-ben" })}\n`, { mode: 0o600 });

  let closed = false;
  return {
    url,
    dbPath,
    dir,
    anaConfigPath,
    benConfigPath,
    reopenDb() {
      db.close();
      db = openPilotDb(dbPath);
    },
    totalChanges() {
      const row = db.prepare("SELECT total_changes() AS n").get() as { n: number };
      return Number(row.n);
    },
    async close() {
      if (closed) return;
      closed = true;
      await new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done())));
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

type CliResult = {
  code: number;
  stdout: string;
  stderr: string;
};

function runCliRaw(args: string[]): Promise<CliResult> {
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
            ? ((error as { code: number }).code)
            : error
              ? 1
              : 0;
        done({ code: exitCode, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

async function runCliJson<T>(args: string[]): Promise<T> {
  const res = await runCliRaw(args);
  assert.equal(res.code, 0, `Expected CLI exit 0 for ${args.join(" ")}, got ${res.code}: ${res.stderr}`);
  return JSON.parse(res.stdout) as T;
}

export type PilotWalkthroughSummary = {
  identities: string[];
  privateNoteId: string;
  anaPrivateGetRevision: number;
  anaPrivateSearchHits: number;
  rev1Id: string;
  rev2Id: string;
  nonApproverReviewExitCode: number;
  deniedGetExitCode: number;
  deniedSearchHits: number;
  currentRevision: number;
  currentSummaryContainsClickHouse: boolean;
  oldSummaryAbsentFromCurrent: boolean;
  historyRevisions: number[];
  historyStatuses: string[];
  staleProposalExitCode: number;
  restartedDb: boolean;
  readWrites: number;
  maxTokens: number;
};

export async function runPilotWalkthrough(): Promise<PilotWalkthroughSummary> {
  const server = await startPilotServer({ port: 0 });
  const anaMcp = createMcpWorkflowClient({ MEMLET_TEAM_CONFIG: server.anaConfigPath });
  try {
    await anaMcp.init();

    // 1. Private note (ana proposes via MCP, approves in her personal scope, verifies active read + search)
    const privateNote = await anaMcp.client.propose({
      scope: "private/ana",
      topic: "ops/oncall",
      kind: "working",
      summary: "Rotate staging pager token on Tuesday.",
      source: { scope: "private/ana", ref: "note/1" },
      base: 0,
      request: "pilot-private-1",
    });
    assert.equal(privateNote.status, "pending");

    const privateApproved = await runCliJson<RecordView>([
      "review",
      "--config",
      server.anaConfigPath,
      "--scope",
      "private/ana",
      "--id",
      privateNote.id,
      "--base",
      "0",
      "--action",
      "approve",
      "--reason",
      "Personal on-call note.",
    ]);
    assert.equal(privateApproved.status, "current");
    assert.equal(privateApproved.revision, 1);

    let readWrites = 0;
    let maxTokens = 0;
    const beforePrivRead = server.totalChanges();
    const anaPrivateGet = await anaMcp.client.get({ scope: "private/ana", topic: "ops/oncall" });
    const anaPrivateSearch = await anaMcp.client.search({ scopes: ["private/ana"], query: "pager" });
    readWrites += server.totalChanges() - beforePrivRead;
    maxTokens = Math.max(maxTokens, anaPrivateSearch.tokens);
    assert.equal(anaPrivateGet.id, privateNote.id);
    assert.equal(anaPrivateGet.revision, 1);
    assert.equal(anaPrivateGet.status, "current");
    assert.equal(anaPrivateGet.summary.includes("pager"), true);
    assert.deepEqual(
      anaPrivateSearch.results.map((h) => h.id),
      [privateNote.id],
    );
    assert.ok(anaPrivateSearch.tokens <= 1500);

    // 2. Shared decision rev 1 (ana via MCP)
    const rev1Proposal = await anaMcp.client.propose({
      scope: "project/fern",
      topic: "analytics/db",
      kind: "decision",
      summary: "Use PostgreSQL for analytics events.",
      source: { scope: "project/fern", ref: "pr/17" },
      base: 0,
      request: "pilot-rev1",
    });
    assert.equal(rev1Proposal.status, "pending");

    // 3. Unauthorized review check (ana lacks approve right -> exit 4 / missing)
    const anaReview = await runCliRaw([
      "review",
      "--config",
      server.anaConfigPath,
      "--scope",
      "project/fern",
      "--id",
      rev1Proposal.id,
      "--base",
      "0",
      "--action",
      "approve",
      "--reason",
      "Self-approve",
    ]);
    assert.equal(anaReview.code, 4);
    assert.equal((JSON.parse(anaReview.stderr) as { code: string }).code, "missing");

    // 4. Reviewer inspects queue and approves rev 1 (ben via CLI)
    const pending1 = await runCliJson<RecordView[]>([
      "list-pending",
      "--config",
      server.benConfigPath,
      "--scope",
      "project/fern",
    ]);
    assert.deepEqual(
      pending1.map((r) => r.id),
      [rev1Proposal.id],
    );
    const inspected1 = await runCliJson<RecordView>([
      "pending",
      "--config",
      server.benConfigPath,
      "--scope",
      "project/fern",
      "--id",
      rev1Proposal.id,
    ]);
    assert.equal(inspected1.source?.ref, "pr/17");

    const approved1 = await runCliJson<RecordView>([
      "review",
      "--config",
      server.benConfigPath,
      "--scope",
      "project/fern",
      "--id",
      rev1Proposal.id,
      "--base",
      "0",
      "--action",
      "approve",
      "--reason",
      "Approved after PR 17 review.",
    ]);
    assert.equal(approved1.status, "current");
    assert.equal(approved1.revision, 1);

    // 5. Discovery & zero read-write check (ben via CLI)
    const beforeRead1 = server.totalChanges();
    const search1 = await runCliJson<Packet>([
      "search",
      "--config",
      server.benConfigPath,
      "--scope",
      "project/fern",
      "--query",
      "PostgreSQL analytics",
    ]);
    const get1 = await runCliJson<RecordView>([
      "get",
      "--config",
      server.benConfigPath,
      "--scope",
      "project/fern",
      "--topic",
      "analytics/db",
    ]);
    readWrites += server.totalChanges() - beforeRead1;
    maxTokens = Math.max(maxTokens, search1.tokens);
    assert.deepEqual(
      search1.results.map((h) => h.id),
      [rev1Proposal.id],
    );
    assert.ok(search1.tokens <= 1500);
    assert.equal(get1.revision, 1);

    // 6. Denied queries (ben cannot read private/ana or see metadata in search)
    const deniedGet = await runCliRaw([
      "get",
      "--config",
      server.benConfigPath,
      "--scope",
      "private/ana",
      "--topic",
      "ops/oncall",
    ]);
    assert.equal(deniedGet.code, 4);
    assert.equal((JSON.parse(deniedGet.stderr) as { code: string }).code, "missing");

    const deniedSearch = await runCliJson<Packet>([
      "search",
      "--config",
      server.benConfigPath,
      "--scope",
      "project/fern",
      "--scope",
      "private/ana",
      "--query",
      "pager",
    ]);
    assert.equal(deniedSearch.results.length, 0);
    const deniedSearchJson = JSON.stringify(deniedSearch);
    assert.doesNotMatch(deniedSearchJson, /private\/ana|ops\/oncall|pager|Tuesday/);
    assert.equal(deniedSearchJson.includes(privateNote.id), false);
    maxTokens = Math.max(maxTokens, deniedSearch.tokens);

    // 7. Correction rev 2 (ana proposes via MCP, ben approves via CLI)
    const rev2Proposal = await anaMcp.client.propose({
      scope: "project/fern",
      topic: "analytics/db",
      kind: "decision",
      summary: "Switch analytics events to ClickHouse after backfill.",
      source: { scope: "project/fern", ref: "pr/42" },
      base: 1,
      request: "pilot-rev2",
    });
    const pending2 = await runCliJson<RecordView[]>([
      "list-pending",
      "--config",
      server.benConfigPath,
      "--scope",
      "project/fern",
    ]);
    assert.deepEqual(
      pending2.map((r) => r.id),
      [rev2Proposal.id],
    );
    const approved2 = await runCliJson<RecordView>([
      "review",
      "--config",
      server.benConfigPath,
      "--scope",
      "project/fern",
      "--id",
      rev2Proposal.id,
      "--base",
      "1",
      "--action",
      "approve",
      "--reason",
      "Confirmed ClickHouse cutover in PR 42.",
    ]);
    assert.equal(approved2.status, "current");
    assert.equal(approved2.revision, 2);

    // 8. Reopen WAL SQLite DB and verify post-correction state & private isolation persistence
    server.reopenDb();
    const beforeRead2 = server.totalChanges();
    const anaPrivateAfterRestart = await anaMcp.client.get({ scope: "private/ana", topic: "ops/oncall" });
    assert.equal(anaPrivateAfterRestart.revision, 1);
    assert.equal(anaPrivateAfterRestart.id, privateNote.id);
    const benPrivateAfterRestart = await runCliRaw([
      "get",
      "--config",
      server.benConfigPath,
      "--scope",
      "private/ana",
      "--topic",
      "ops/oncall",
    ]);
    assert.equal(benPrivateAfterRestart.code, 4);
    assert.equal((JSON.parse(benPrivateAfterRestart.stderr) as { code: string }).code, "missing");
    const search2 = await runCliJson<Packet>([
      "search",
      "--config",
      server.benConfigPath,
      "--scope",
      "project/fern",
      "--query",
      "analytics",
    ]);
    const get2 = await runCliJson<RecordView>([
      "get",
      "--config",
      server.benConfigPath,
      "--scope",
      "project/fern",
      "--topic",
      "analytics/db",
    ]);
    readWrites += server.totalChanges() - beforeRead2;
    maxTokens = Math.max(maxTokens, search2.tokens);

    assert.deepEqual(
      search2.results.map((h) => h.id),
      [rev2Proposal.id],
    );
    assert.ok(search2.tokens <= 1500);
    assert.equal(get2.revision, 2);
    const currentSummaryContainsClickHouse = get2.summary.includes("ClickHouse");
    const oldSummaryAbsentFromCurrent =
      !get2.summary.includes("PostgreSQL") && !JSON.stringify(search2).includes("PostgreSQL");
    assert.equal(currentSummaryContainsClickHouse, true);
    assert.equal(oldSummaryAbsentFromCurrent, true);
    assert.equal(readWrites, 0);

    // 9. History check (rev 2 current, rev 1 superseded)
    const history = await runCliJson<RecordView[]>([
      "history",
      "--config",
      server.benConfigPath,
      "--scope",
      "project/fern",
      "--topic",
      "analytics/db",
    ]);
    const historyRevisions = history.map((r) => r.revision ?? -1);
    const historyStatuses = history.map((r) => r.status);
    assert.deepEqual(historyRevisions, [2, 1]);
    assert.deepEqual(historyStatuses, ["current", "superseded"]);

    // 10. Stale base: 0 proposal conflict check (exit 5 / conflict)
    const stale = await runCliRaw([
      "propose",
      "--config",
      server.anaConfigPath,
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
      "pilot-stale",
      "--base",
      "0",
    ]);
    assert.equal(stale.code, 5);
    assert.equal((JSON.parse(stale.stderr) as { code: string }).code, "conflict");

    return {
      identities: ["ana", "ben"],
      privateNoteId: privateNote.id,
      anaPrivateGetRevision: anaPrivateGet.revision,
      anaPrivateSearchHits: anaPrivateSearch.results.length,
      rev1Id: rev1Proposal.id,
      rev2Id: rev2Proposal.id,
      nonApproverReviewExitCode: anaReview.code,
      deniedGetExitCode: deniedGet.code,
      deniedSearchHits: deniedSearch.results.length,
      currentRevision: get2.revision,
      currentSummaryContainsClickHouse,
      oldSummaryAbsentFromCurrent,
      historyRevisions,
      historyStatuses,
      staleProposalExitCode: stale.code,
      restartedDb: true,
      readWrites,
      maxTokens,
    };
  } finally {
    await anaMcp.close();
    await server.close();
  }
}

function parseServeArgs(argv: readonly string[]): { port: number } {
  let port = 8787;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--serve") continue;
    if (arg === "--port") {
      const raw = argv[++i];
      if (!raw || !/^\d+$/.test(raw)) throw new Error("Invalid --port value.");
      port = Number(raw);
      continue;
    }
    throw new Error(`Unknown flag: ${arg}`);
  }
  return { port };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes("--serve")) {
    const { port } = parseServeArgs(args);
    const server = await startPilotServer({ port });
    process.stdout.write(
      `${JSON.stringify({
        url: server.url,
        dbPath: server.dbPath,
        anaConfigPath: server.anaConfigPath,
        benConfigPath: server.benConfigPath,
        warning: "Local synthetic pilot only — never use static tokens or real customer data.",
      })}\n`,
    );
    const shutdown = () => {
      void server.close().then(() => {
        process.exit(0);
      });
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } else {
    const summary = await runPilotWalkthrough();
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  }
}
