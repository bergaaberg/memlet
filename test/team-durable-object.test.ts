import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { approve, conformance, draft, key } from "../eval/team/conformance.ts";
import { fromDurableObjectStorage, migrateTeam, team } from "../src/team/index.ts";
import { teamHttpClient } from "../src/team/http.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
// The source itself, so a stale dist can't pass.
const modules = [
  "test/fixtures/team-durable-object.js",
  ...["src", "src/team"].flatMap((dir) => readdirSync(join(root, dir)).filter((f) => f.endsWith(".ts")).map((f) => `${dir}/${f}`)),
].map((path) => {
  const text = readFileSync(join(root, path), "utf8");
  return { type: "ESModule" as const, path: join(root, path), contents: path.endsWith(".ts") ? stripTypeScriptTypes(text) : text };
});

/** One object in Cloudflare's own runtime. `restart` starts the runtime again over the same files. */
async function workerd(dir: string) {
  const start = () =>
    new Miniflare({
      modules,
      modulesRoot: root,
      compatibilityDate: "2026-06-01",
      durableObjects: { TEAM: { className: "TeamObject", useSQLite: true } },
      durableObjectsPersist: dir,
    });
  let mf = start();
  const send = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const res = await mf.dispatchFetch(url, init);
    return new Response(await res.text(), { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "" } });
  };
  return {
    client: (actor: string) =>
      teamHttpClient({
        baseUrl: "http://team.test",
        headers: { authorization: `Bearer ${actor}` },
        fetch: async (input, init) => {
          const req = new Request(input as string, init);
          return send(req.url, { method: req.method, headers: Object.fromEntries(req.headers), body: await req.text() });
        },
      }),
    async host<T = any>(op: string, input: object = {}): Promise<T> {
      const res = await send("http://team.test/host", { method: "POST", body: JSON.stringify({ op, input }) });
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json()) as T;
    },
    async restart() {
      await mf.dispose();
      mf = start();
    },
    stop: () => mf.dispose(),
  };
}

async function withObject(run: (o: Awaited<ReturnType<typeof workerd>>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "memlet-do-"));
  const object = await workerd(dir);
  try {
    await run(object);
  } finally {
    await object.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a Durable Object passes the Team conformance suite over HTTP, restart and revocation included", () =>
  withObject(async (o) => {
    await conformance({ connect: (role) => o.client(role), restart: o.restart, revoke: () => o.host("revoke") });
  }));

test("in a Durable Object one of two approvals for the same base wins, and a failed write leaves nothing", () =>
  withObject(async (o) => {
    const [write, review] = [o.client("writer"), o.client("reviewer")];
    const a = await write.propose(draft);
    const b = await write.propose({ ...draft, request: "import-2", summary: "Transfer ownership using move_jobs." });
    const done = await Promise.allSettled([review.review(approve(a)), review.review(approve(b))]);
    assert.deepEqual(done.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    const lost = done.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.equal(lost.reason.code, "conflict");

    assert.deepEqual(await o.host("failHalfway"), { message: "halfway", before: 2, after: 2 });
    await o.host("migrateAgain");
    await o.host("rebuild");
    assert.equal((await o.client("reader").search({ scopes: [key.scope], query: "ownership" })).results.length, 1);
  }));

test("lifecycle events, expiry, export and purge run in a Durable Object", () =>
  withObject(async (o) => {
    const [write, review, read] = [o.client("writer"), o.client("reviewer"), o.client("reader")];
    const workspace = "ws-acme";
    const { scope } = key;
    await o.host("register", { workspace, scope, alias: "pr/17", sourceType: "pr", repoId: "repo-1", sourceId: "17" });
    await review.review(approve(await write.propose({ ...draft, topic: "db/progress", request: "w-1", kind: "working", summary: "The move to site_moves is under way." })));
    await review.review(approve(await write.propose(draft)));
    await review.review(
      approve(await write.propose({ ...draft, topic: "db/outage", request: "e-1", kind: "episode", summary: "The replica is down for repair.", expiresAt: 1000 })),
    );

    await o.host("tracker", {
      workspace, scope, eventId: "ev-1", eventType: "pr_merged",
      source: { sourceType: "pr", repoId: "repo-1", sourceId: "17" }, ordering: { mode: "source_seq", sequence: 1 }, observedAt: 1,
    });
    await assert.rejects(() => read.get({ scope, topic: "db/progress" }), { code: "missing" });
    assert.equal((await read.get(key)).revision, 1);

    await o.host("archive", { workspace, scope, batchId: "b-1", now: 2000 });
    await assert.rejects(() => read.get({ scope, topic: "db/outage" }), { code: "missing" });

    assert.ok(JSON.stringify(await o.host("export", { workspace, scope })).includes("site_moves"));
    // The outbox number comes from the insert's own row id, which the storage API doesn't give.
    const purged = await o.host("purge", {
      workspace, scope, requestId: "p-1", target: { kind: "topic", topic: key.topic }, confirmation: `purge:${scope}:${key.topic}`,
    });
    assert.deepEqual([purged.status, purged.outboxSeqs, purged.counts.current], ["processed", [1], 1]);
    await assert.rejects(() => read.get(key), { code: "missing" });
    assert.deepEqual((await read.search({ scopes: [scope], query: "ownership" })).results, []);
  }));

test("run answers with the statement's own changes and row id, not those of its triggers", () => {
  const node = new DatabaseSync(":memory:");
  const storage = {
    sql: { exec: (query: string, ...values: (string | number | null)[]) => ({ toArray: () => node.prepare(query).all(...values) }) },
    transactionSync: <T>(fn: () => T) => fn(),
  };
  node.exec("CREATE TABLE t (i INTEGER PRIMARY KEY, v); CREATE TABLE log (v); CREATE TRIGGER x AFTER INSERT ON t BEGIN INSERT INTO log VALUES (1), (2); END;");
  const db = fromDurableObjectStorage(storage);
  assert.deepEqual({ ...(db.prepare("INSERT INTO t VALUES (7, 'a')").run() as object) }, { changes: 1, lastInsertRowid: 7 });
  node.close();
});

test("the embedded Durable Object adapter is still refused, before anything is created", () => {
  const asked: string[] = [];
  const embedded = { all: async (query: string) => (asked.push(query), []) };
  const policy = { allows: () => true, evidence: () => true };
  assert.throws(() => migrateTeam(embedded as never), { code: "unsupported" });
  assert.throws(() => team(embedded as never, { actor: "a", client: "b" }, policy), { code: "unsupported" });
  assert.deepEqual(asked, []);
});
