import assert from "node:assert/strict";
import type { Team, Draft, Review, RecordView } from "../../src/team/index.ts";

export const key = { scope: "project/fern", topic: "db/site_moves" };
export const draft: Draft = {
  ...key,
  request: "import-1",
  base: 0,
  kind: "decision",
  summary: "Transfer ownership using site_moves.",
  source: { scope: key.scope, ref: "pr/17" },
};
export const approve = (p: RecordView): Review => ({
  scope: p.scope,
  id: p.id,
  base: p.base,
  action: "approve",
  reason: "Confirmed in merged change",
});

// Accept a local client or an async transport. Reconnect must preserve the database.
type Adapter = {
  [K in keyof Team]: (input: Parameters<Team[K]>[0]) => ReturnType<Team[K]> | Promise<ReturnType<Team[K]>>;
};
type Fixture = {
  connect: (role: "writer" | "reader" | "reviewer") => Adapter;
  restart: () => void | Promise<void>;
  revoke: () => void | Promise<void>;
};
export async function conformance(f: Fixture) {
  const write = f.connect("writer"),
    review = f.connect("reviewer");
  const privateScope = "private/author";
  const secret = await write.propose({
    ...draft,
    scope: privateScope,
    source: { scope: privateScope, ref: "note/1" },
  });
  await review.review(approve(secret));
  const first = await write.propose(draft);
  const reader = f.connect("reader");
  const search = { query: key.topic, scopes: [privateScope, key.scope] };
  assert.deepEqual((await reader.search(search)).results, []);
  await assert.rejects(async () => reader.review(approve(first)), { code: "missing" });
  const queue = { scope: key.scope };
  await assert.rejects(async () => reader.listPending(queue), { code: "missing" });
  assert.deepEqual(
    (await review.listPending(queue)).map((p) => p.id),
    [first.id],
  );
  assert.equal((await review.pending({ ...queue, id: first.id })).source?.ref, "pr/17");
  await review.review(approve(first));
  assert.deepEqual(await review.listPending(queue), []);
  await assert.rejects(async () => write.propose({ ...draft, request: "stale" }), { code: "conflict" });
  await assert.rejects(async () => reader.search({ ...search, limit: 0 }), { code: "invalid" });
  assert.deepEqual((await reader.orient({ scopes: search.scopes })).orientation, []);
  await f.restart();
  const fresh = f.connect("reader");
  assert.deepEqual(
    (await fresh.search(search)).results.map((h) => h.id),
    [first.id],
  );
  assert.equal((await fresh.get(key)).source?.ref, "pr/17");
  await assert.rejects(async () => fresh.get({ ...key, scope: privateScope }), { code: "missing" });
  const next = await f.connect("writer").propose({
    ...draft,
    request: "import-2",
    base: 1,
    summary: "Use transfer_jobs instead.",
    source: { scope: key.scope, ref: "pr/18" },
  });
  await f.connect("reviewer").review(approve(next));
  const packet = await fresh.search(search);
  assert.deepEqual(
    packet.results.map((h) => h.id),
    [next.id],
  );
  assert.ok(packet.tokens <= 1500 && !packet.prompt.includes(first.id));
  assert.deepEqual(
    (await fresh.history(key)).map((row) => row.revision),
    [2, 1],
  );
  const restored = await f.connect("writer").restore({ ...key, base: 2, revision: 1, request: "restore-1" });
  assert.equal(restored.restoredFrom, 1);
  assert.equal((await fresh.get(key)).id, next.id);
  await f.revoke();
  assert.deepEqual((await fresh.search(search)).results, []);
  await assert.rejects(async () => fresh.get(key), { code: "missing" });
}
