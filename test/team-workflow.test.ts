import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { migrateTeam, team, TeamError, type Policy, type Team } from "../src/team/index.ts";
import { teamHttpClient, teamHttpHandler, TeamHttpError, type AsyncTeam } from "../src/team/http.ts";
import {
  taskFinish,
  taskStart,
  workflowRequestKey,
  WorkflowRetryError,
  WorkflowTransientError,
  type WorkflowClient,
} from "../src/team/workflow.ts";
import { createMcpWorkflowClient } from "../eval/team/workflow-example.ts";

function toAsync(service: Team): AsyncTeam {
  return {
    propose: async (input) => service.propose(input),
    listPending: async (input) => service.listPending(input),
    pending: async (input) => service.pending(input),
    review: async (input) => service.review(input),
    get: async (input) => service.get(input),
    history: async (input) => service.history(input),
    restore: async (input) => service.restore(input),
    orient: async (input) => service.orient(input),
    search: async (input) => service.search(input),
  };
}

test("taskStart selects search vs orient and taskFinish enforces explicit outcome", async () => {
  const db = new DatabaseSync(":memory:");
  migrateTeam(db);
  const policy: Policy = { allows: () => true, evidence: () => true };
  const svc = toAsync(team(db, { actor: "ana", client: "wf" }, policy));

  let calls = 0;
  const wrapped: WorkflowClient = {
    orient: async (input) => {
      calls++;
      return svc.orient(input);
    },
    search: async (input) => {
      calls++;
      return svc.search(input);
    },
    get: async (input) => {
      calls++;
      return svc.get(input);
    },
    propose: async (input) => {
      calls++;
      return svc.propose(input);
    },
  };

  await assert.rejects(() => taskStart(wrapped, { taskId: "", scopes: ["project/fern"] }), new TeamError("invalid"));
  await assert.rejects(() => taskStart(wrapped, { taskId: "t-1", scopes: [] }), new TeamError("invalid"));
  await assert.rejects(
    () => taskStart(wrapped, { taskId: "t-1", scopes: ["project/fern"], query: 123 as unknown as string }),
    new TeamError("invalid"),
  );
  await assert.rejects(
    () => taskStart(wrapped, { taskId: "t-1", scopes: ["project/fern"], limit: 3 }),
    new TeamError("invalid"),
  );
  assert.equal(calls, 0);

  const o = await taskStart(wrapped, { taskId: "t-1", scopes: ["project/fern"] });
  assert.equal(o.mode, "orient");
  assert.equal(o.requests, 1);

  const s = await taskStart(wrapped, { taskId: "t-1", scopes: ["project/fern"], query: "site_moves" });
  assert.equal(s.mode, "search");
  assert.equal(s.requests, 1);
  assert.equal(calls, 2);

  await assert.rejects(
    () => taskFinish(wrapped, { outcome: "no_change", taskId: "t-1", reason: "   " }),
    new TeamError("invalid"),
  );
  await assert.rejects(
    () =>
      taskFinish(wrapped, {
        outcome: "no_change",
        taskId: "t-1",
        reason: "No change.",
        proposal: {
          scope: "project/fern",
          topic: "db/moves",
          kind: "decision",
          summary: "Should not be discarded silently.",
          source: { scope: "project/fern", ref: "pr/17" },
          base: 0,
        },
      } as unknown as Parameters<typeof taskFinish>[1]),
    new TeamError("invalid"),
  );
  await assert.rejects(
    () =>
      taskFinish(wrapped, {
        outcome: "propose",
        taskId: "t-1",
        proposal: {
          topic: "db/moves",
          kind: "decision",
          summary: "Missing scope.",
          source: { scope: "project/fern", ref: "pr/17" },
          base: 0,
        },
      } as unknown as Parameters<typeof taskFinish>[1]),
    new TeamError("invalid"),
  );
  await assert.rejects(
    () =>
      taskFinish(wrapped, {
        outcome: "propose",
        taskId: "t-1",
        reason: "Contradictory reason field.",
        proposal: {
          scope: "project/fern",
          topic: "db/moves",
          kind: "decision",
          summary: "Extra field.",
          source: { scope: "project/fern", ref: "pr/17" },
          base: 0,
        },
      } as unknown as Parameters<typeof taskFinish>[1]),
    new TeamError("invalid"),
  );
  await assert.rejects(
    () => taskFinish(wrapped, { outcome: "invalid" } as unknown as Parameters<typeof taskFinish>[1]),
    new TeamError("invalid"),
  );

  const done = await taskFinish(wrapped, { outcome: "no_change", taskId: "t-1", reason: "No durable decision." });
  assert.equal(done.outcome, "no_change");
  assert.equal(done.requests, 0);
  assert.equal(calls, 2);
  db.close();
});

test("taskFinish propagates AbortError, treats unknown errors as non-retryable, and deduplicates lost response after commit", async () => {
  const db = new DatabaseSync(":memory:");
  migrateTeam(db);
  const policy: Policy = { allows: () => true, evidence: () => true };
  const svc = toAsync(team(db, { actor: "ana", client: "mcp-builder" }, policy));
  const scope = "project/fern";

  const baseInput = {
    outcome: "propose" as const,
    taskId: "t-errors",
    proposal: {
      scope,
      topic: "db/moves",
      kind: "decision" as const,
      summary: "Transfer ownership through site_moves.",
      source: { scope, ref: "pr/17" },
      base: 0,
    },
  };

  // Explicit AbortError (both DOMException and duck-typed) propagates directly.
  const abortDom = new DOMException("cancelled", "AbortError");
  await assert.rejects(
    () =>
      taskFinish({ ...svc, propose: async () => { throw abortDom; } }, baseInput),
    (err: unknown) => err === abortDom,
  );
  const abortObj = Object.assign(new Error("aborted"), { name: "AbortError" });
  await assert.rejects(
    () =>
      taskFinish({ ...svc, propose: async () => { throw abortObj; } }, baseInput),
    (err: unknown) => err === abortObj,
  );

  // Plain configuration Error is classified conservatively as non-retryable.
  await assert.rejects(
    () =>
      taskFinish({ ...svc, propose: async () => { throw new Error("Bad config"); } }, baseInput),
    (err: unknown) => {
      assert.ok(err instanceof WorkflowRetryError);
      assert.equal(err.retryable, false);
      assert.equal(err.code, "unexpected_error");
      return true;
    },
  );

  // HTTP 500 is retryable.
  await assert.rejects(
    () =>
      taskFinish({ ...svc, propose: async () => { throw new TeamHttpError(500, "internal"); } }, baseInput),
    (err: unknown) => {
      assert.ok(err instanceof WorkflowRetryError);
      assert.equal(err.retryable, true);
      return true;
    },
  );

  // Lost response AFTER server commits -> retryable, and replay leaves exactly 1 pending row.
  let loseResponseOnce = true;
  const flakyCommitClient: WorkflowClient = {
    ...svc,
    propose: async (input) => {
      const saved = await svc.propose(input);
      if (loseResponseOnce) {
        loseResponseOnce = false;
        throw new WorkflowTransientError("response_lost", "Connection reset after commit");
      }
      return saved;
    },
  };
  await assert.rejects(
    () => taskFinish(flakyCommitClient, baseInput),
    (err: unknown) => {
      assert.ok(err instanceof WorkflowRetryError);
      assert.equal(err.retryable, true);
      assert.equal(err.code, "response_lost");
      return true;
    },
  );
  const replayed = await taskFinish(flakyCommitClient, baseInput);
  assert.equal(replayed.outcome, "proposed");
  assert.deepEqual(
    (await svc.listPending({ scope })).map((p) => p.id),
    [replayed.proposal.id],
  );
  db.close();
});

test("walkthrough MCP client rejects promptly and closes cleanly when child exits before initialize", async () => {
  const mcp = createMcpWorkflowClient(
    {},
    { command: process.execPath, args: ["-e", "process.exit(1)"], timeoutMs: 2_000 },
  );
  await assert.rejects(
    () => mcp.init(),
    (err: unknown) =>
      err instanceof Error && (err as Error & { code?: string }).code === "mcp_closed" && /exited/i.test(err.message),
  );
  await mcp.close();
});

test("replaying taskFinish deduplicates proposals and transient failures retry safely without approving", async () => {
  const db = new DatabaseSync(":memory:");
  migrateTeam(db);
  const policy: Policy = { allows: () => true, evidence: () => true };
  const svc = toAsync(team(db, { actor: "ana", client: "mcp-builder" }, policy));
  const scope = "project/fern";

  const key1 = await workflowRequestKey({ taskId: "t-42", scope, topic: "db/moves", base: 0 });
  const key2 = await workflowRequestKey({ taskId: "t-42", scope, topic: "db/moves", base: 0 });
  assert.equal(key1, key2);
  assert.match(key1, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  let failOnce = true;
  const flakyClient: WorkflowClient = {
    orient: svc.orient,
    search: svc.search,
    get: svc.get,
    propose: async (input) => {
      if (failOnce) {
        failOnce = false;
        throw new TeamHttpError(500, "internal");
      }
      return svc.propose(input);
    },
  };

  const finishInput = {
    outcome: "propose" as const,
    taskId: "t-42",
    proposal: {
      scope,
      topic: "db/moves",
      kind: "decision" as const,
      summary: "Transfer ownership through site_moves.",
      source: { scope, ref: "pr/17" },
      base: 0,
    },
  };

  // First attempt hits transient 500 -> WorkflowRetryError(retryable: true), nothing approved.
  await assert.rejects(
    () => taskFinish(flakyClient, finishInput),
    (err: unknown) => {
      assert.ok(err instanceof WorkflowRetryError);
      assert.equal(err.retryable, true);
      assert.equal(err.request, key1);
      assert.match(err.guidance, /same authenticated client/i);
      return true;
    },
  );
  await assert.rejects(() => svc.get({ scope, topic: "db/moves" }), new TeamError("missing"));

  // Retry + 2 replays all return the same single pending proposal.
  const first = await taskFinish(flakyClient, finishInput);
  const second = await taskFinish(flakyClient, finishInput);
  const third = await taskFinish(flakyClient, finishInput);
  assert.equal(first.outcome, "proposed");
  assert.equal(second.outcome, "proposed");
  assert.equal(third.outcome, "proposed");
  assert.equal(first.proposal.id, second.proposal.id);
  assert.equal(first.proposal.id, third.proposal.id);
  assert.equal((await svc.listPending({ scope })).length, 1);

  // Modified content with same taskId + base throws non-retryable conflict.
  await assert.rejects(
    () =>
      taskFinish(flakyClient, {
        ...finishInput,
        proposal: { ...finishInput.proposal, summary: "Different summary." },
      }),
    (err: unknown) => {
      assert.ok(err instanceof WorkflowRetryError);
      assert.equal(err.code, "conflict");
      assert.equal(err.retryable, false);
      return true;
    },
  );

  // Approve, then replay again -> returns already-approved record without duplicating.
  await svc.review({ scope, id: first.proposal.id, base: 0, action: "approve", reason: "Reviewed" });
  const afterApproval = await taskFinish(flakyClient, finishInput);
  assert.equal(afterApproval.outcome, "proposed");
  assert.equal(afterApproval.proposal.id, first.proposal.id);
  assert.equal(afterApproval.proposal.status, "current");
  assert.equal((await svc.history({ scope, topic: "db/moves" })).length, 1);
  db.close();
});

test("offline two-client walkthrough example succeeds and reports bounded tokens and requests", async () => {
  const examplePath = fileURLToPath(new URL("../eval/team/workflow-example.ts", import.meta.url));
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(process.execPath, [examplePath], (error, out, err) => {
      if (error) reject(new Error(String(err) || error.message));
      else resolve(String(out));
    });
  });
  const report = JSON.parse(stdout) as {
    acceptedDecisionId: string;
    rejectedSpeculativeId: string;
    clientBFoundIds: string[];
    rejectedVisibleToClientB: boolean;
    replayDeduplicated: boolean;
    transientFailureRetried: boolean;
    clientBOutcome: string;
    totalTokens: number;
    totalRequests: number;
  };
  assert.deepEqual(report.clientBFoundIds, [report.acceptedDecisionId]);
  assert.notEqual(report.acceptedDecisionId, report.rejectedSpeculativeId);
  assert.equal(report.rejectedVisibleToClientB, false);
  assert.equal(report.replayDeduplicated, true);
  assert.equal(report.transientFailureRetried, true);
  assert.equal(report.clientBOutcome, "no_change");
  assert.ok(report.totalTokens > 0 && report.totalTokens <= 1500);
  assert.ok(report.totalRequests > 0);
});

test("taskFinish recovers from HTTP ECONNRESET before dispatch and after commit through teamHttpClient", async () => {
  const db = new DatabaseSync(":memory:");
  migrateTeam(db);
  const policy: Policy = { allows: () => true, evidence: () => true };
  const handler = teamHttpHandler((req) => {
    const auth = req.headers.get("authorization");
    if (auth === "Bearer tok-writer") return team(db, { actor: "ana", client: "http-writer" }, policy);
    if (auth === "Bearer tok-reviewer") return team(db, { actor: "reviewer", client: "http-review" }, policy);
    return null;
  });

  const secretDetail = "secret-econnreset-detail";
  const baseFetch: typeof fetch = (input, init) => handler(new Request(input, init));
  const finishInput = {
    outcome: "propose" as const,
    taskId: "t-http-reset",
    proposal: {
      scope: "project/fern",
      topic: "db/moves",
      kind: "decision" as const,
      summary: "Transfer ownership through site_moves.",
      source: { scope: "project/fern", ref: "pr/17" },
      base: 0,
    },
  };

  // 1. Reset before dispatch.
  const resetBefore = teamHttpClient({
    baseUrl: "http://127.0.0.1",
    headers: { authorization: "Bearer tok-writer" },
    fetch: async () => {
      throw new TypeError(`fetch failed ${secretDetail}`, {
        cause: Object.assign(new Error(`reset ${secretDetail}`), { code: "ECONNRESET" }),
      });
    },
  });
  let keyBefore = "";
  await assert.rejects(
    () => taskFinish(resetBefore, finishInput),
    (err: unknown) => {
      assert.ok(err instanceof WorkflowRetryError);
      assert.equal(err.code, "transport_error");
      assert.equal(err.retryable, true);
      assert.ok(!err.message.includes(secretDetail));
      assert.ok(!err.message.includes("tok-writer"));
      keyBefore = err.request;
      return true;
    },
  );

  // 2. Reset AFTER real handler commits HTTP 200.
  const resetAfter = teamHttpClient({
    baseUrl: "http://127.0.0.1",
    headers: { authorization: "Bearer tok-writer" },
    fetch: async (input, init) => {
      const response = await baseFetch(input, init);
      assert.equal(response.status, 200);
      await response.arrayBuffer();
      throw new TypeError(`fetch failed ${secretDetail}`, {
        cause: Object.assign(new Error(`reset after commit ${secretDetail}`), { code: "ECONNRESET" }),
      });
    },
  });
  let keyAfter = "";
  await assert.rejects(
    () => taskFinish(resetAfter, finishInput),
    (err: unknown) => {
      assert.ok(err instanceof WorkflowRetryError);
      assert.equal(err.code, "transport_error");
      assert.equal(err.retryable, true);
      assert.ok(!err.message.includes(secretDetail));
      keyAfter = err.request;
      return true;
    },
  );
  assert.equal(keyBefore, keyAfter);

  const normalWriter = teamHttpClient({
    baseUrl: "http://127.0.0.1",
    headers: { authorization: "Bearer tok-writer" },
    fetch: baseFetch,
  });
  const reviewer = teamHttpClient({
    baseUrl: "http://127.0.0.1",
    headers: { authorization: "Bearer tok-reviewer" },
    fetch: baseFetch,
  });

  // Current knowledge stays untouched; exactly one pending proposal exists.
  await assert.rejects(() => normalWriter.get({ scope: "project/fern", topic: "db/moves" }), new TeamError("missing"));
  const replay = await taskFinish(normalWriter, finishInput);
  assert.equal(replay.outcome, "proposed");
  assert.equal(replay.request, keyAfter);
  assert.equal(replay.proposal.status, "pending");
  assert.deepEqual(
    (await reviewer.listPending({ scope: "project/fern" })).map((p) => p.id),
    [replay.proposal.id],
  );

  // Retry with changed content must conflict and stay non-retryable.
  await assert.rejects(
    () =>
      taskFinish(normalWriter, {
        ...finishInput,
        proposal: { ...finishInput.proposal, summary: "Changed summary." },
      }),
    (err: unknown) => {
      assert.ok(err instanceof WorkflowRetryError);
      assert.equal(err.code, "conflict");
      assert.equal(err.retryable, false);
      return true;
    },
  );

  // AbortError and unknown TypeError through teamHttpClient.
  const abortErr = new DOMException("cancelled", "AbortError");
  const abortClient = teamHttpClient({
    baseUrl: "http://127.0.0.1",
    fetch: async () => {
      throw abortErr;
    },
  });
  await assert.rejects(() => taskFinish(abortClient, finishInput), (err: unknown) => err === abortErr);

  // AbortError while reading non-2xx (429 and 500) error streams propagates directly, never as WorkflowRetryError.
  for (const status of [429, 500]) {
    const streamAbort = new DOMException(`cancelled ${status}`, "AbortError");
    const streamAbortClient = teamHttpClient({
      baseUrl: "http://127.0.0.1",
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(streamAbort);
            },
          }),
          { status, headers: { "content-type": "application/json" } },
        ),
    });
    await assert.rejects(() => taskFinish(streamAbortClient, finishInput), (err: unknown) => err === streamAbort);
  }

  const unknownClient = teamHttpClient({
    baseUrl: "http://127.0.0.1",
    fetch: async () => {
      throw new TypeError("unknown client error");
    },
  });
  await assert.rejects(
    () => taskFinish(unknownClient, finishInput),
    (err: unknown) => err instanceof WorkflowRetryError && err.code === "unexpected_error" && err.retryable === false,
  );
  db.close();
});

test("src/team/workflow.ts avoids node:* and cloudflare:* imports", () => {
  const source = readFileSync(new URL("../src/team/workflow.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /from\s+["'](?:node|cloudflare):/);
});
