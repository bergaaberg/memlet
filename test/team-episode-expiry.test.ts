import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  migrateTeam,
  rebuildTeamIndex,
  team,
  TeamError,
  type Policy,
  type Principal,
  type Right,
} from "../src/team/index.ts";
import { archiveExpiredEpisodes } from "../src/team/lifecycle.ts";

const WS = "ws-acme";
const FERN = "project/fern";
const PINE = "project/pine";
const NOW = 1_700_000_000_000;

const makePolicy = (grants: Record<string, Right[]>): Policy => ({
  allows: (_p, scope, right) => (grants[scope] ?? []).includes(right),
  evidence: () => true,
});
const full = makePolicy({
  [FERN]: ["read", "propose", "approve", "admin", "automate"],
  [PINE]: ["read", "propose", "approve", "admin", "automate"],
});
const autoOnly = makePolicy({ [FERN]: ["automate"] });
const humanOnly = makePolicy({ [FERN]: ["read", "propose", "approve", "admin"] });

const bot: Principal = { actor: "bot-expiry", client: "host" };
const writer: Principal = { actor: "ana", client: "cli" };
const mod: Principal = { actor: "mod", client: "cli" };

const isErr = (code: TeamError["code"]) => (err: unknown) => err instanceof TeamError && err.code === code;

function setupDb() {
  const db = new DatabaseSync(":memory:");
  migrateTeam(db);
  return db;
}

function addRecord(
  db: DatabaseSync,
  input: {
    scope?: string;
    topic: string;
    kind: "episode" | "decision" | "fact" | "procedure" | "working";
    summary: string;
    request: string;
    base?: number;
    expiresAt?: number;
  },
) {
  const scope = input.scope ?? FERN;
  const w = team(db, writer, full);
  const r = team(db, mod, full);
  const p = w.propose({
    scope,
    topic: input.topic,
    kind: input.kind,
    summary: input.summary,
    source: { scope, ref: "doc/ep" },
    base: input.base ?? 0,
    request: input.request,
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
  });
  return r.review({ scope, id: p.id, base: input.base ?? 0, action: "approve", reason: "ok" });
}

test("expiresAt is restricted to episodes and enforces exact expiry boundary while preserving decisions", () => {
  const db = setupDb();
  const w = team(db, writer, full);

  // Non-episode kinds must reject expiresAt.
  for (const kind of ["decision", "fact", "procedure", "working"] as const) {
    assert.throws(
      () =>
        w.propose({
          scope: FERN,
          topic: `bad/${kind}`,
          kind,
          summary: "Not expirable.",
          source: { scope: FERN, ref: "doc/1" },
          base: 0,
          request: `req-${kind}`,
          expiresAt: NOW,
        }),
      isErr("invalid"),
    );
  }

  const due = addRecord(db, { topic: "ep/due", kind: "episode", summary: "Temporary episode due now.", request: "e1", expiresAt: NOW });
  const future = addRecord(db, { topic: "ep/future", kind: "episode", summary: "Temporary episode future.", request: "e2", expiresAt: NOW + 1 });
  const permEp = addRecord(db, { topic: "ep/perm", kind: "episode", summary: "Episode without expiry.", request: "e3" });
  const dec = addRecord(db, { topic: "dec/keep", kind: "decision", summary: "Permanent decision.", request: "d1" });
  const otherScopeDue = addRecord(db, { scope: PINE, topic: "ep/pine-due", kind: "episode", summary: "Pine expired.", request: "p1", expiresAt: NOW - 10 });

  assert.equal(due.expiresAt, NOW);
  assert.equal(permEp.expiresAt, undefined);

  // Unauthorized actor denied.
  assert.throws(
    () => archiveExpiredEpisodes(db, mod, humanOnly, { workspace: WS, scope: FERN, batchId: "b-unauth", now: NOW }),
    isErr("missing"),
  );

  // Dry run reports exact eligible IDs with zero SQLite writes and strict scope isolation.
  const before = Number(db.prepare("SELECT total_changes() AS n").get()!.n);
  const dry = archiveExpiredEpisodes(db, bot, autoOnly, {
    workspace: WS,
    scope: FERN,
    batchId: "b-dry",
    dryRun: true,
    now: NOW,
  });
  const after = Number(db.prepare("SELECT total_changes() AS n").get()!.n);
  assert.equal(after, before);
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.eligibleIds, [due.id]);
  assert.equal(dry.archivedCount, 0);
  assert.equal(dry.retainedCount, 2); // future + permEp

  // Apply archives only due episode in FERN.
  const applied = archiveExpiredEpisodes(db, bot, autoOnly, {
    workspace: WS,
    scope: FERN,
    batchId: "b-apply-1",
    now: NOW,
  });
  assert.deepEqual(applied.archivedIds, [due.id]);
  assert.equal(applied.retainedCount, 2);

  // Duplicate batchId is idempotent; mismatched payload conflicts.
  const dup = archiveExpiredEpisodes(db, bot, autoOnly, {
    workspace: WS,
    scope: FERN,
    batchId: "b-apply-1",
    now: NOW,
  });
  assert.equal(dup.status, "duplicate");
  assert.deepEqual(dup.archivedIds, [due.id]);
  assert.throws(
    () => archiveExpiredEpisodes(db, bot, autoOnly, { workspace: WS, scope: FERN, batchId: "b-apply-1", now: NOW + 5 }),
    isErr("conflict"),
  );

  // Verify search/get/orient/history/rebuild after archiving.
  const reader = team(db, writer, full, [{ scope: FERN, topic: "ep/due" }]);
  for (const rebuild of [false, true]) {
    if (rebuild) rebuildTeamIndex(db);
    assert.throws(() => reader.get({ scope: FERN, topic: "ep/due" }), isErr("missing"));
    assert.equal(reader.orient({ scopes: [FERN] }).orientation.length, 0);
    assert.equal(reader.get({ scope: FERN, topic: "ep/future" }).id, future.id);
    assert.equal(reader.get({ scope: FERN, topic: "ep/perm" }).id, permEp.id);
    assert.equal(reader.get({ scope: FERN, topic: "dec/keep" }).id, dec.id);
    assert.equal(reader.get({ scope: PINE, topic: "ep/pine-due" }).id, otherScopeDue.id);
    assert.equal(reader.history({ scope: FERN, topic: "ep/due" })[0]!.availability, "archived");
  }

  // Authorized restoration goes through propose + review(approve) cleanly.
  const restored = addRecord(db, {
    topic: "ep/due",
    kind: "episode",
    summary: "Restored temporary episode.",
    request: "e1-restore",
    base: 1,
    expiresAt: NOW + 1000,
  });
  assert.equal(restored.availability, "active");
  assert.equal(reader.get({ scope: FERN, topic: "ep/due" }).id, restored.id);
  db.close();
});

test("archiveExpiredEpisodes processes bounded resumable batches and skips concurrently edited episodes", () => {
  const db = setupDb();
  const created = [];
  for (let i = 0; i < 5; i++) {
    created.push(
      addRecord(db, {
        topic: `ep/batch-${i}`,
        kind: "episode",
        summary: `Temporary episode ${i}.`,
        request: `eb-${i}`,
        expiresAt: NOW - i,
      }),
    );
  }

  // First bounded batch of 2.
  const b1 = archiveExpiredEpisodes(db, bot, autoOnly, {
    workspace: WS,
    scope: FERN,
    batchId: "batch-1",
    batchSize: 2,
    cursor: 0,
    now: NOW,
  });
  assert.equal(b1.archivedCount, 2);
  assert.equal(b1.hasMore, true);
  assert.ok(b1.nextCursor !== null);
  assert.equal(b1.retainedCount, 3);

  // Concurrent edit before batch 2 extends expiry of ep/batch-3 into the future.
  addRecord(db, {
    topic: "ep/batch-3",
    kind: "episode",
    summary: "Extended temporary episode 3.",
    request: "eb-3-ext",
    base: 1,
    expiresAt: NOW + 10_000,
  });

  // Resume from b1.nextCursor (interruption simulation).
  const b2 = archiveExpiredEpisodes(db, bot, autoOnly, {
    workspace: WS,
    scope: FERN,
    batchId: "batch-2",
    batchSize: 2,
    cursor: b1.nextCursor!,
    now: NOW,
  });
  assert.equal(b2.archivedCount, 2); // ep/batch-2 and ep/batch-4 (ep/batch-3 skipped)
  assert.equal(b2.hasMore, false);
  assert.equal(b2.nextCursor, null);
  assert.equal(b2.retainedCount, 1);

  const reader = team(db, writer, full);
  assert.equal(reader.get({ scope: FERN, topic: "ep/batch-3" }).expiresAt, NOW + 10_000);
  assert.equal(reader.history({ scope: FERN, topic: "ep/batch-0" })[0]!.availability, "archived");
  assert.equal(reader.history({ scope: FERN, topic: "ep/batch-4" })[0]!.availability, "archived");
  assert.ok(created.length === 5);
  db.close();
});
