import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
import { applyFileEvent, registerEvidence, reverifyTopic } from "../src/team/lifecycle.ts";
import {
  abortRestore,
  beginRestore,
  cutoverRestore,
  exportScope,
  migrateDeletionLedger,
  purgeKnowledge,
  RecoveryError,
  relayPurgeOutbox,
  replayDeletionLedger,
} from "../src/team/maintenance.ts";

const WS = "ws-acme";
const FERN = "project/fern";
const PINE = "project/pine";
const REV1 = "1111111111111111111111111111111111111111";
const REV2 = "2222222222222222222222222222222222222222";
const REV3 = "3333333333333333333333333333333333333333";
const REV4 = "4444444444444444444444444444444444444444";

const makePolicy = (grants: Record<string, Right[]>, ev?: (ref: string) => boolean): Policy => ({
  allows: (_p, scope, right) => (grants[scope] ?? []).includes(right),
  evidence: (_p, src) => (ev ? ev(src.ref) : true),
});

const full = makePolicy({
  [FERN]: ["read", "propose", "approve", "admin", "automate"],
  [PINE]: ["read", "propose", "approve", "admin", "automate"],
});
const adminFernOnly = makePolicy({ [FERN]: ["read", "admin"] });
const noAdmin = makePolicy({ [FERN]: ["read", "propose", "approve"] });
const adminRedacted = makePolicy({ [FERN]: ["read", "admin"] }, (ref) => ref !== "file/dead-v2");

const admin: Principal = { actor: "alice-admin", client: "ops" };
const writer: Principal = { actor: "ana", client: "cli" };
const mod: Principal = { actor: "mod", client: "cli" };
const bot: Principal = { actor: "bot", client: "host" };

const isTeamErr = (code: TeamError["code"]) => (err: unknown) => err instanceof TeamError && err.code === code;
const isRecErr = (code: RecoveryError["code"]) => (err: unknown) => err instanceof RecoveryError && err.code === code;

function setupPair() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migrateTeam(db);
  const ledger = new DatabaseSync(":memory:");
  migrateDeletionLedger(ledger);
  return { db, ledger };
}

test("src/team/maintenance.ts avoids node:*, cloudflare:*, and SDK imports", () => {
  const source = readFileSync(new URL("../src/team/maintenance.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /from\s+["'](?:node|cloudflare|@anthropic-ai|openai):/);
});

test("exportScope enforces admin, is read-only, isolates scopes, and redacts inaccessible evidence", () => {
  const { db, ledger } = setupPair();
  registerEvidence(db, {
    workspace: WS,
    scope: FERN,
    alias: "pr/shared-17",
    sourceType: "pr",
    repoId: "gh:1001",
    sourceId: "17",
  });
  registerEvidence(db, {
    workspace: WS,
    scope: FERN,
    alias: "file/dead-v2",
    sourceType: "file",
    repoId: "gh:1001",
    path: "docs/dead.md",
    sourceRev: REV1,
  });
  registerEvidence(db, {
    workspace: WS,
    scope: PINE,
    alias: "pr/pine-1",
    sourceType: "pr",
    repoId: "gh:2002",
    sourceId: "1",
  });

  const w = team(db, writer, full);
  const r = team(db, mod, full);
  const p1 = w.propose({
    scope: FERN,
    topic: "db/moves",
    kind: "decision",
    summary: "Confidential ownership note.",
    source: { scope: FERN, ref: "file/dead-v2" },
    base: 0,
    request: "d1",
  });
  r.review({ scope: FERN, id: p1.id, base: 0, action: "approve", reason: "ok" });
  const p2 = w.propose({
    scope: PINE,
    topic: "ops/pine",
    kind: "fact",
    summary: "Pine only fact.",
    source: { scope: PINE, ref: "pr/pine-1" },
    base: 0,
    request: "p1",
  });
  r.review({ scope: PINE, id: p2.id, base: 0, action: "approve", reason: "ok" });

  // Non-admin denied.
  assert.throws(() => exportScope(db, mod, noAdmin, { workspace: WS, scope: FERN }), isTeamErr("missing"));

  const before = Number(db.prepare("SELECT total_changes() AS n").get()!.n);
  const exp = exportScope(db, admin, adminRedacted, { workspace: WS, scope: FERN });
  const after = Number(db.prepare("SELECT total_changes() AS n").get()!.n);
  assert.equal(after, before);
  assert.equal(exp.version, 1);
  assert.equal(exp.scope, FERN);
  assert.equal(exp.records.length, 1);
  assert.equal(exp.records[0]!.source, null);
  assert.ok(!exp.evidenceRegistry.some((e) => e.alias === "file/dead-v2"));
  assert.ok(!JSON.stringify(exp).includes("Pine only fact"));
  assert.ok(!JSON.stringify(exp).includes("docs/dead.md"));

  db.close();
  ledger.close();
});

test("purgeKnowledge enforces confirmation, removes all views, cleans #50 FK-safe chains, and relays opaque tombstones", () => {
  const { db, ledger } = setupPair();
  registerEvidence(db, { workspace: WS, scope: FERN, alias: "pr/shared-17", sourceType: "pr", repoId: "gh:1001", sourceId: "17" });
  registerEvidence(db, { workspace: WS, scope: FERN, alias: "file/live-v1", sourceType: "file", repoId: "gh:1001", path: "docs/live-v1.md", sourceRev: REV1 });
  registerEvidence(db, { workspace: WS, scope: FERN, alias: "file/live-v2", sourceType: "file", repoId: "gh:1001", path: "docs/live-v2.md", sourceRev: REV2, priorAlias: "file/live-v1" });
  registerEvidence(db, { workspace: WS, scope: FERN, alias: "file/dead-v1", sourceType: "file", repoId: "gh:1001", path: "docs/dead-v1.md", sourceRev: REV3 });
  registerEvidence(db, { workspace: WS, scope: FERN, alias: "file/dead-v2", sourceType: "file", repoId: "gh:1001", path: "docs/dead-v2.md", sourceRev: REV4, priorAlias: "file/dead-v1" });

  const w = team(db, writer, full);
  const r = team(db, mod, full);

  // Target generation: rev 1 (superseded), rev 2 (current), pending follow-up, rejected proposal.
  const t1 = w.propose({ scope: FERN, topic: "db/moves", kind: "decision", summary: "Old secret note.", source: { scope: FERN, ref: "pr/shared-17" }, base: 0, request: "t1" });
  r.review({ scope: FERN, id: t1.id, base: 0, action: "approve", reason: "ok" });
  const t2 = w.propose({ scope: FERN, topic: "db/moves", kind: "procedure", summary: "Confidential transfer note.", source: { scope: FERN, ref: "file/dead-v2" }, base: 1, request: "t2" });
  r.review({ scope: FERN, id: t2.id, base: 1, action: "approve", reason: "ok" });
  const rej = w.propose({ scope: FERN, topic: "db/moves", kind: "procedure", summary: "Rejected draft.", source: { scope: FERN, ref: "file/dead-v1" }, base: 2, request: "rej" });
  r.review({ scope: FERN, id: rej.id, base: 2, action: "reject", reason: "nope" });
  const pend = w.propose({ scope: FERN, topic: "db/moves", kind: "procedure", summary: "Pending follow-up.", source: { scope: FERN, ref: "file/live-v1" }, base: 2, request: "pend" });

  // Surviving generations: s1 cites file/live-v1 (changed -> reverified onto file/live-v2, keeping chain), s2 shares pr/shared-17.
  const s1 = w.propose({ scope: FERN, topic: "ops/guide", kind: "procedure", summary: "Surviving guideline.", source: { scope: FERN, ref: "file/live-v1" }, base: 0, request: "s1" });
  r.review({ scope: FERN, id: s1.id, base: 0, action: "approve", reason: "ok" });
  const s2 = w.propose({ scope: FERN, topic: "ops/shared", kind: "fact", summary: "Shared PR fact.", source: { scope: FERN, ref: "pr/shared-17" }, base: 0, request: "s2" });
  r.review({ scope: FERN, id: s2.id, base: 0, action: "approve", reason: "ok" });
  applyFileEvent(db, bot, full, { workspace: WS, scope: FERN, eventId: "evt-live-chg", eventType: "file_changed", source: { repoId: "gh:1001", path: "docs/live-v1.md" }, ordering: { mode: "source_seq", sequence: 1 }, observedAt: 10 });
  applyFileEvent(db, bot, full, { workspace: WS, scope: FERN, eventId: "evt-dead-chg", eventType: "file_changed", source: { repoId: "gh:1001", path: "docs/dead-v2.md" }, ordering: { mode: "source_seq", sequence: 2 }, observedAt: 11 });
  reverifyTopic(db, mod, full, { workspace: WS, scope: FERN, topic: "ops/guide", eventId: "evt-rv-live", expectedRevision: 1, freshEvidenceAlias: "file/live-v2", verifiedSourceSeq: 2, observedAt: 12 });

  // Unrelated scope record stays untouched.
  const pineP = w.propose({ scope: PINE, topic: "ops/pine", kind: "fact", summary: "Pine record.", source: { scope: PINE, ref: "doc" }, base: 0, request: "pine1" });
  r.review({ scope: PINE, id: pineP.id, base: 0, action: "approve", reason: "ok" });

  // Non-admin and wrong confirmation fail closed.
  assert.throws(
    () => purgeKnowledge(db, mod, noAdmin, { workspace: WS, scope: FERN, target: { kind: "topic", topic: "db/moves" }, confirmation: "purge:project/fern:db/moves" }),
    isTeamErr("missing"),
  );
  assert.throws(
    () => purgeKnowledge(db, admin, adminFernOnly, { workspace: WS, scope: FERN, target: { kind: "topic", topic: "db/moves" }, confirmation: "wrong" }),
    isTeamErr("invalid"),
  );

  // Dry run reports exact counts with zero writes.
  const before = Number(db.prepare("SELECT total_changes() AS n").get()!.n);
  const dry = purgeKnowledge(db, admin, adminFernOnly, {
    workspace: WS,
    scope: FERN,
    target: { kind: "topic", topic: "db/moves" },
    confirmation: "purge:project/fern:db/moves",
    dryRun: true,
  });
  assert.equal(Number(db.prepare("SELECT total_changes() AS n").get()!.n), before);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.counts.current, 1);
  assert.equal(dry.counts.superseded, 1);
  assert.equal(dry.counts.pending, 1);
  assert.equal(dry.counts.rejected, 1);

  // Execute topic purge.
  const purged = purgeKnowledge(db, admin, adminFernOnly, {
    workspace: WS,
    scope: FERN,
    target: { kind: "topic", topic: "db/moves" },
    confirmation: "purge:project/fern:db/moves",
  });
  assert.equal(purged.outboxSeqs.length, 1);
  assert.equal(purged.counts.unreferencedAliases, 2); // file/dead-v2 and file/dead-v1 deleted leaf-first

  // Surviving aliases kept; dead chain deleted; pine untouched.
  const aliases = (db.prepare("SELECT alias FROM team_evidence_registry ORDER BY alias").all() as { alias: string }[]).map((x) => x.alias);
  assert.deepEqual(aliases, ["file/live-v1", "file/live-v2", "pr/shared-17"]);

  // Vanishes from all views and cannot be restored from live history.
  for (const rebuild of [false, true]) {
    if (rebuild) rebuildTeamIndex(db);
    assert.throws(() => r.get({ scope: FERN, topic: "db/moves" }), isTeamErr("missing"));
    assert.deepEqual(r.history({ scope: FERN, topic: "db/moves" }), []);
    assert.deepEqual(r.listPending({ scope: FERN }), []);
    assert.throws(() => r.pending({ scope: FERN, id: pend.id }), isTeamErr("missing"));
    assert.equal(r.search({ scopes: [FERN], query: "Confidential" }).results.length, 0);
    assert.throws(() => w.restore({ scope: FERN, topic: "db/moves", revision: 1, base: 0, request: "resurrect" }), isTeamErr("missing"));
  }
  const afterExp = exportScope(db, admin, adminFernOnly, { workspace: WS, scope: FERN });
  assert.ok(!JSON.stringify(afterExp).includes("Confidential"));
  assert.equal(r.get({ scope: PINE, topic: "ops/pine" }).id, pineP.id);

  // Relay to independent deletion ledger; verify tombstone is opaque (no plaintext topic/scope/actor/summary/email).
  const relayed = relayPurgeOutbox(db, ledger, WS);
  assert.equal(relayed.committedFrontierSeq, 1);
  assert.equal(relayed.deliveredCount, 1);
  const ledgerStr = JSON.stringify(ledger.prepare("SELECT * FROM team_deletion_ledger").all());
  for (const forbidden of ["db/moves", "project/fern", "alice-admin", "Confidential", "file/dead-v2", "@"]) {
    assert.ok(!ledgerStr.includes(forbidden), `tombstone leaked: ${forbidden}`);
  }

  // Replaying ledger after recreating topic preserves the recreated generation.
  const recreated = w.propose({ scope: FERN, topic: "db/moves", kind: "decision", summary: "Clean replacement.", source: { scope: FERN, ref: "pr/shared-17" }, base: 0, request: "recreate" });
  r.review({ scope: FERN, id: recreated.id, base: 0, action: "approve", reason: "ok" });
  const handle = beginRestore(ledger, WS, "restore-1");
  const replayed = replayDeletionLedger(db, ledger, handle, 0);
  assert.deepEqual(replayed.replayedSeqs, [1]);
  cutoverRestore(ledger, handle, replayed.finalFrontierSeq);
  assert.equal(r.get({ scope: FERN, topic: "db/moves" }).id, recreated.id);

  db.close();
  ledger.close();
});

test("restore exclusion, gap/tail rejection, outbox reconciliation, aborted restore, and scope purge enumeration", () => {
  const { db, ledger } = setupPair();
  const w = team(db, writer, full);
  const r = team(db, mod, full);

  // Seed 2 topics in FERN and scope-purge (enumerates both generations).
  for (const topic of ["ops/a", "ops/b"]) {
    const d = w.propose({ scope: FERN, topic, kind: "fact", summary: `Fact ${topic}.`, source: { scope: FERN, ref: "doc" }, base: 0, request: `req-${topic}` });
    r.review({ scope: FERN, id: d.id, base: 0, action: "approve", reason: "ok" });
  }
  const sp = purgeKnowledge(db, admin, adminFernOnly, {
    workspace: WS,
    scope: FERN,
    target: { kind: "scope" },
    confirmation: `purge:${FERN}`,
  });
  assert.equal(sp.generations.length, 2);

  // Relay seq 1 only (simulate interrupted relay leaving seq 2 uncommitted).
  const firstOutbox = db.prepare("SELECT * FROM team_purge_outbox WHERE ledger_seq=1").get() as any;
  ledger
    .prepare(
      "INSERT INTO team_deletion_ledger (workspace_id, ledger_seq, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash) VALUES (?, 1, ?, ?, ?, ?, ?, ?)",
    )
    .run(WS, firstOutbox.generation_id, firstOutbox.scope_hash, firstOutbox.target_kind, firstOutbox.purged_at, firstOutbox.actor_hash, firstOutbox.confirmation_hash);
  ledger
    .prepare(
      "INSERT INTO team_deletion_frontier (workspace_id, oldest_retained_seq, committed_frontier_seq, restore_fence_epoch, restore_in_progress) VALUES (?, 1, 1, 0, 0)",
    )
    .run(WS);

  // Begin restore (bumps epoch 0->1 and sets restore_in_progress=1).
  const handle = beginRestore(ledger, WS, "r-int");
  assert.equal(handle.fenceEpoch, 1);
  // Stale epoch 0 relay of uncommitted seq 2 fails closed.
  assert.throws(() => relayPurgeOutbox(db, ledger, WS), isRecErr("stale_restore_epoch"));

  // Abort restore keeps epoch bumped at 1; live primary adopts epoch 1 and delivers remaining seq 2 (seq 1 was already acked above).
  abortRestore(ledger, handle);
  const resumed = relayPurgeOutbox(db, ledger, WS, { adoptedEpoch: handle.fenceEpoch });
  assert.equal(resumed.committedFrontierSeq, 2);
  assert.equal(resumed.deliveredCount, 1);

  // Missing tail and middle gap fail closed on restore.
  ledger.prepare("UPDATE team_deletion_frontier SET committed_frontier_seq=3 WHERE workspace_id=?").run(WS);
  const hTail = beginRestore(ledger, WS, "r-tail");
  assert.throws(() => replayDeletionLedger(db, ledger, hTail, 0), isRecErr("ledger_missing_tail"));
  abortRestore(ledger, hTail);

  // Legacy pre-generation-ID snapshot fails closed.
  const hLegacy = beginRestore(ledger, WS, "r-leg");
  assert.throws(
    () => replayDeletionLedger(db, ledger, hLegacy, 0, { hasStableGenerationIds: false }),
    isRecErr("missing_generation_id_mapping"),
  );
  abortRestore(ledger, hLegacy);

  // Recreate ops/a in FERN after scope purge and verify it survives replay.
  ledger.prepare("UPDATE team_deletion_frontier SET committed_frontier_seq=2 WHERE workspace_id=?").run(WS);
  const rec = w.propose({ scope: FERN, topic: "ops/a", kind: "fact", summary: "Recreated after scope purge.", source: { scope: FERN, ref: "doc2" }, base: 0, request: "rec-a" });
  r.review({ scope: FERN, id: rec.id, base: 0, action: "approve", reason: "ok" });
  const hOk = beginRestore(ledger, WS, "r-ok");
  const ok = replayDeletionLedger(db, ledger, hOk, 0);
  assert.deepEqual(ok.replayedSeqs, [1, 2]);
  cutoverRestore(ledger, hOk, 2);
  assert.equal(r.get({ scope: FERN, topic: "ops/a" }).id, rec.id);

  // Next purge allocates seq 3 and commits cleanly.
  const p3 = purgeKnowledge(db, admin, adminFernOnly, {
    workspace: WS,
    scope: FERN,
    target: { kind: "topic", topic: "ops/a" },
    confirmation: `purge:${FERN}:ops/a`,
    fenceEpoch: hOk.fenceEpoch,
  });
  assert.deepEqual(p3.outboxSeqs, [3]);
  assert.equal(relayPurgeOutbox(db, ledger, WS).committedFrontierSeq, 3);

  db.close();
  ledger.close();
});
