// Run with node eval/team/workflow-example.ts after pnpm build.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { migrateTeam, team, TeamError, type Policy, type Principal, type RecordView } from "memlet/team";
import { teamHttpClient, teamHttpHandler, TeamHttpError } from "memlet/team/http";
import { taskFinish, taskStart, WorkflowRetryError, type WorkflowClient } from "memlet/team/workflow";

const cliBin = fileURLToPath(new URL("../../bin/memlet-team.mjs", import.meta.url));
const mcpBin = fileURLToPath(new URL("../../bin/memlet-team-mcp.mjs", import.meta.url));

const TEAM_ERROR_CODES = new Set<string>(["invalid", "missing", "conflict", "full", "unsupported"]);

function startServer(handler: (request: Request) => Promise<Response>) {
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
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done()))),
      });
    });
  });
}

function createMcpWorkflowClient(env: Record<string, string>) {
  const child = spawn(process.execPath, [mcpBin], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const id = parsed.id as number;
    const resolve = pending.get(id);
    if (resolve) {
      pending.delete(id);
      resolve(parsed);
    }
  });
  let nextId = 1;
  const callRpc = (method: string, params?: unknown) => {
    const id = nextId++;
    return new Promise<Record<string, unknown>>((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };
  const callTool = async <T>(name: string, args: unknown): Promise<T> => {
    const res = await callRpc("tools/call", { name, arguments: args });
    if (res.error) {
      throw new TeamError("invalid");
    }
    const result = res.result as { isError?: boolean; structuredContent: Record<string, unknown> };
    if (result.isError) {
      const code = String((result.structuredContent.error as { code?: unknown } | undefined)?.code ?? "internal");
      if (TEAM_ERROR_CODES.has(code)) throw new TeamError(code as TeamError["code"]);
      throw new TeamHttpError(code === "unauthorized" ? 401 : 500, code);
    }
    return result.structuredContent as T;
  };
  const client: WorkflowClient = {
    orient: async (input) => {
      const sc = await callTool<{ orientation: []; results: []; prompt: string; tokens: number }>("memlet_orient", input);
      return { orientation: sc.orientation, results: sc.results, prompt: sc.prompt, tokens: sc.tokens };
    },
    search: async (input) => {
      const sc = await callTool<{ orientation: []; results: []; prompt: string; tokens: number }>("memlet_search", input);
      return { orientation: sc.orientation, results: sc.results, prompt: sc.prompt, tokens: sc.tokens };
    },
    get: async (input) => {
      const sc = await callTool<{ record: RecordView }>("memlet_get", input);
      return sc.record;
    },
    propose: async (input) => {
      const sc = await callTool<{ proposal: RecordView }>("memlet_propose", input);
      return sc.proposal;
    },
  };
  return {
    client,
    async init() {
      await callRpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "workflow", version: "1.0" } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    },
    async close() {
      child.stdin.end();
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
      rl.close();
    },
  };
}

function runCli(args: string[], env: Record<string, string>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [cliBin, ...args],
      { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env } },
      (error, stdout, stderr) => {
        if (error) reject(new Error(String(stderr) || error.message));
        else resolve(JSON.parse(String(stdout)));
      },
    );
  });
}

const db = new DatabaseSync(":memory:");
migrateTeam(db);

const scope = "project/fern";
const tokens = new Map<string, Principal>([
  ["tok-ana", { actor: "ana", client: "mcp-builder" }],
  ["tok-maintainer", { actor: "maintainer", client: "cli-review" }],
  ["tok-ben", { actor: "ben", client: "cli-helper" }],
]);
const policy: Policy = {
  allows: ({ actor }, targetScope, right) => {
    if (targetScope !== scope) return false;
    return (
      (right === "read" && ["ana", "ben", "maintainer"].includes(actor)) ||
      (right === "propose" && actor === "ana") ||
      (right === "approve" && actor === "maintainer")
    );
  },
  evidence: (_, source) => source.ref === "pr/17" || source.ref === "note/speculative",
};

const requestCounts: Record<string, number> = {};
let totalRequests = 0;
let injectTransientFailure = false;

const httpHandler = teamHttpHandler(
  (req) => {
    const auth = req.headers.get("authorization");
    if (!auth?.startsWith("Bearer ")) return null;
    const principal = tokens.get(auth.slice("Bearer ".length));
    if (!principal) return null;
    return team(db, principal, policy, [{ scope, topic: "ops/guide" }]);
  },
  {
    onRequest: (event) => {
      totalRequests++;
      const op = event.operation ?? "unknown";
      requestCounts[op] = (requestCounts[op] ?? 0) + 1;
    },
  },
);

const srv = await startServer(async (request) => {
  if (injectTransientFailure && request.url.endsWith("/propose")) {
    injectTransientFailure = false;
    totalRequests++;
    requestCounts.propose_injected_500 = (requestCounts.propose_injected_500 ?? 0) + 1;
    return new Response(JSON.stringify({ code: "internal" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }
  return httpHandler(request);
});

const clientA = createMcpWorkflowClient({ MEMLET_TEAM_URL: srv.url, MEMLET_TEAM_TOKEN: "tok-ana" });
const clientB = teamHttpClient({ baseUrl: srv.url, headers: { authorization: "Bearer tok-ben" } });
const reviewerEnv = { MEMLET_TEAM_URL: srv.url, MEMLET_TEAM_TOKEN: "tok-maintainer" };

try {
  // Seed one orientation record so taskStart returns non-empty curated context.
  const seedWriter = team(db, { actor: "ana", client: "seed" }, policy);
  const seedReviewer = team(db, { actor: "maintainer", client: "seed" }, policy);
  const pin = seedWriter.propose({
    scope,
    topic: "ops/guide",
    kind: "fact",
    summary: "Run pnpm check before opening pull requests.",
    source: { scope, ref: "pr/17" },
    request: "seed-guide",
    base: 0,
  });
  seedReviewer.review({ scope, id: pin.id, base: 0, action: "approve", reason: "Baseline orientation" });

  await clientA.init();

  // Client A (MCP): task start.
  const startA = await taskStart(clientA.client, { taskId: "task-101", scopes: [scope], query: "site_moves" });

  // Client A proposes a speculative idea and replays the completion hook.
  const speculativeInput = {
    outcome: "propose" as const,
    taskId: "task-101-speculative",
    proposal: {
      scope,
      topic: "cache/speculative",
      kind: "decision" as const,
      summary: "Consider replacing thumbnail cache with an unverified memory pool.",
      source: { scope, ref: "note/speculative" },
      base: 0,
    },
  };
  const specFirst = await taskFinish(clientA.client, speculativeInput);
  const specReplay = await taskFinish(clientA.client, speculativeInput);
  assert.equal(specFirst.outcome, "proposed");
  assert.equal(specReplay.outcome, "proposed");
  assert.equal(specFirst.proposal.id, specReplay.proposal.id);

  // Client A proposes a sourced decision while a transient 500 failure occurs, then retries safely.
  const decisionInput = {
    outcome: "propose" as const,
    taskId: "task-101-decision",
    proposal: {
      scope,
      topic: "db/moves",
      kind: "decision" as const,
      summary: "Transfer ownership through site_moves.",
      source: { scope, ref: "pr/17" },
      base: 0,
    },
  };
  injectTransientFailure = true;
  let caughtRetryable = false;
  let failedRequestKey = "";
  try {
    await taskFinish(clientA.client, decisionInput);
  } catch (error) {
    assert.ok(error instanceof WorkflowRetryError);
    assert.equal(error.retryable, true);
    caughtRetryable = true;
    failedRequestKey = error.request;
  }
  assert.equal(caughtRetryable, true);
  await assert.rejects(() => clientB.get({ scope, topic: "db/moves" }), new TeamError("missing"));

  const decRetry = await taskFinish(clientA.client, decisionInput);
  assert.equal(decRetry.outcome, "proposed");
  assert.equal(decRetry.request, failedRequestKey);

  // Reviewer (CLI): reject speculative idea, approve sourced decision.
  const pending = (await runCli(["list-pending", "--scope", scope], reviewerEnv)) as RecordView[];
  assert.equal(pending.length, 2);

  await runCli(
    ["review", "--scope", scope, "--id", specFirst.proposal.id, "--base", "0", "--action", "reject", "--reason", "Speculative, not yet measured."],
    reviewerEnv,
  );
  await runCli(
    ["review", "--scope", scope, "--id", decRetry.proposal.id, "--base", "0", "--action", "approve", "--reason", "Confirmed in PR 17."],
    reviewerEnv,
  );

  // Client B (HTTP client): discovers accepted decision, never sees rejected speculative idea.
  const startBDecision = await taskStart(clientB, { taskId: "task-102", scopes: [scope], query: "site_moves" });
  const startBSpeculative = await taskStart(clientB, { taskId: "task-102-check", scopes: [scope], query: "cache/speculative" });
  const finishB = await taskFinish(clientB, {
    outcome: "no_change",
    taskId: "task-102",
    reason: "Read-only follow-up; no durable change to propose.",
  });

  const clientBFoundIds = startBDecision.packet.results.map((h) => h.id);
  assert.deepEqual(clientBFoundIds, [decRetry.proposal.id]);
  assert.deepEqual(startBSpeculative.packet.results, []);
  assert.equal(finishB.outcome, "no_change");
  assert.equal(finishB.requests, 0);

  const totalTokens = startA.tokens + startBDecision.tokens + startBSpeculative.tokens;
  assert.ok(totalTokens > 0 && totalTokens <= 1500);

  console.log(
    JSON.stringify({
      acceptedDecisionId: decRetry.proposal.id,
      rejectedSpeculativeId: specFirst.proposal.id,
      clientBFoundIds,
      rejectedVisibleToClientB: false,
      replayDeduplicated: true,
      transientFailureRetried: true,
      clientBOutcome: finishB.outcome,
      totalTokens,
      tokensByCall: {
        clientAStart: startA.tokens,
        clientBDecisionSearch: startBDecision.tokens,
        clientBSpeculativeCheck: startBSpeculative.tokens,
      },
      totalRequests,
      requestCounts,
    }),
  );
} finally {
  await clientA.close();
  await srv.close();
  db.close();
}
