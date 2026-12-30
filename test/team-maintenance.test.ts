import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { applyFileEvent, archiveExpiredEpisodes, registerEvidence, reverifyTopic } from "../src/team/lifecycle.ts";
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
    () =>
      purgeKnowledge(db, mod, noAdmin, {
        workspace: WS,
        scope: FERN,
        requestId: "req-unauth",
        target: { kind: "topic", topic: "db/moves" },
        confirmation: "purge:project/fern:db/moves",
      }),
    isTeamErr("missing"),
  );
  assert.throws(
    () =>
      purgeKnowledge(db, admin, adminFernOnly, {
        workspace: WS,
        scope: FERN,
        requestId: "req-wrong-cf",
        target: { kind: "topic", topic: "db/moves" },
        confirmation: "wrong",
      }),
    isTeamErr("invalid"),
  );

  // Dry run reports exact counts with zero writes.
  const before = Number(db.prepare("SELECT total_changes() AS n").get()!.n);
  const dry = purgeKnowledge(db, admin, adminFernOnly, {
    workspace: WS,
    scope: FERN,
    requestId: "req-dry",
    target: { kind: "topic", topic: "db/moves" },
    confirmation: "purge:project/fern:db/moves",
    dryRun: true,
  });
  assert.equal(Number(db.prepare("SELECT total_changes() AS n").get()!.n), before);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.status, "preview");
  assert.equal(dry.counts.current, 1);
  assert.equal(dry.counts.superseded, 1);
  assert.equal(dry.counts.pending, 1);
  assert.equal(dry.counts.rejected, 1);

  // Execute topic purge.
  const purged = purgeKnowledge(db, admin, adminFernOnly, {
    workspace: WS,
    scope: FERN,
    requestId: "req-purge-moves",
    target: { kind: "topic", topic: "db/moves" },
    confirmation: "purge:project/fern:db/moves",
  });
  assert.equal(purged.status, "processed");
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
    requestId: "req-scope-purge",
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
  // Stale epoch 0 relay of uncommitted seq 2 fails closed without prematurely acknowledging seq 1.
  assert.throws(() => relayPurgeOutbox(db, ledger, WS), isRecErr("stale_restore_epoch"));

  // Abort restore keeps epoch bumped at 1; live primary adopts epoch 1 and reconciles seq 1 + delivers seq 2.
  abortRestore(ledger, handle);
  const resumed = relayPurgeOutbox(db, ledger, WS, { adoptedEpoch: handle.fenceEpoch });
  assert.equal(resumed.committedFrontierSeq, 2);
  assert.equal(resumed.deliveredCount, 2);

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
    requestId: "req-purge-a3",
    target: { kind: "topic", topic: "ops/a" },
    confirmation: `purge:${FERN}:ops/a`,
    fenceEpoch: hOk.fenceEpoch,
  });
  assert.deepEqual(p3.outboxSeqs, [3]);
  assert.equal(relayPurgeOutbox(db, ledger, WS).committedFrontierSeq, 3);

  db.close();
  ledger.close();
});

test("relayPurgeOutbox commits ledger durably before local ack across mid-batch rollback and lost ack (finding 1)", () => {
  const { db, ledger } = setupPair();
  const w = team(db, writer, full);
  const r = team(db, mod, full);

  for (const topic of ["ops/x", "ops/y"]) {
    const d = w.propose({ scope: FERN, topic, kind: "fact", summary: `Fact ${topic}.`, source: { scope: FERN, ref: "doc" }, base: 0, request: `rx-${topic}` });
    r.review({ scope: FERN, id: d.id, base: 0, action: "approve", reason: "ok" });
    purgeKnowledge(db, admin, adminFernOnly, {
      workspace: WS,
      scope: FERN,
      requestId: `req-p-${topic.replace("/", "-")}`,
      target: { kind: "topic", topic },
      confirmation: `purge:${FERN}:${topic}`,
    });
  }

  // Case A: ledger aborts on seq 2 — ledger rolls back to 0 rows AND local outbox rows remain unacked.
  ledger.exec(`
    CREATE TRIGGER abort_seq2 BEFORE INSERT ON team_deletion_ledger
    WHEN new.ledger_seq = 2
    BEGIN SELECT RAISE(ABORT, 'injected_ledger_failure'); END;
  `);
  assert.throws(() => relayPurgeOutbox(db, ledger, WS), /injected_ledger_failure/);
  assert.equal(Number(ledger.prepare("SELECT count(*) AS n FROM team_deletion_ledger").get()!.n), 0);
  assert.equal(Number(db.prepare("SELECT count(*) AS n FROM team_purge_outbox WHERE delivered_at IS NOT NULL").get()!.n), 0);

  // Drop trigger and retry — both rows commit cleanly with no outbox_sequence_gap.
  ledger.exec("DROP TRIGGER abort_seq2;");

  // Case B: ledger commits BOTH rows, then local ack fails (lost acknowledgment).
  db.exec(`
    CREATE TRIGGER abort_ack BEFORE UPDATE ON team_purge_outbox
    WHEN new.delivered_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'injected_ack_failure'); END;
  `);
  assert.throws(() => relayPurgeOutbox(db, ledger, WS), /injected_ack_failure/);
  assert.equal(Number(ledger.prepare("SELECT count(*) AS n FROM team_deletion_ledger").get()!.n), 2);
  assert.equal(Number(db.prepare("SELECT count(*) AS n FROM team_purge_outbox WHERE delivered_at IS NOT NULL").get()!.n), 0);

  // Drop ack trigger and retry — reconciles cleanly without duplicating ledger rows.
  db.exec("DROP TRIGGER abort_ack;");
  const reconciled = relayPurgeOutbox(db, ledger, WS);
  assert.equal(reconciled.committedFrontierSeq, 2);
  assert.equal(reconciled.deliveredCount, 2);
  assert.equal(Number(ledger.prepare("SELECT count(*) AS n FROM team_deletion_ledger").get()!.n), 2);
  assert.equal(Number(db.prepare("SELECT count(*) AS n FROM team_purge_outbox WHERE delivered_at IS NULL").get()!.n), 0);

  db.close();
  ledger.close();
});

test("purgeKnowledge cleanup is strictly attributed and protects cross-scope and unrelated same-scope data (finding 2)", () => {
  const { db, ledger } = setupPair();
  registerEvidence(db, { workspace: WS, scope: PINE, alias: "file/pine-unref", sourceType: "file", repoId: "gh:2002", path: "docs/pine.md", sourceRev: REV1 });
  registerEvidence(db, { workspace: WS, scope: FERN, alias: "file/fern-unref", sourceType: "file", repoId: "gh:1001", path: "docs/fern-unref.md", sourceRev: REV2 });
  registerEvidence(db, { workspace: WS, scope: FERN, alias: "file/target-only", sourceType: "file", repoId: "gh:1001", path: "docs/target-only.md", sourceRev: REV3 });

  // Zero-outcome lifecycle events in both PINE and FERN.
  applyFileEvent(db, bot, full, { workspace: WS, scope: PINE, eventId: "evt-pine-zero", eventType: "file_changed", source: { repoId: "gh:2002", path: "docs/pine.md" }, ordering: { mode: "source_seq", sequence: 1 }, observedAt: 10 });
  applyFileEvent(db, bot, full, { workspace: WS, scope: FERN, eventId: "evt-fern-zero", eventType: "file_changed", source: { repoId: "gh:1001", path: "docs/fern-unref.md" }, ordering: { mode: "source_seq", sequence: 1 }, observedAt: 11 });

  const w = team(db, writer, full);
  const r = team(db, mod, full);
  const target = w.propose({ scope: FERN, topic: "ops/drop", kind: "procedure", summary: "Target procedure.", source: { scope: FERN, ref: "file/target-only" }, base: 0, request: "drop1" });
  r.review({ scope: FERN, id: target.id, base: 0, action: "approve", reason: "ok" });
  applyFileEvent(db, bot, full, { workspace: WS, scope: FERN, eventId: "evt-target-chg", eventType: "file_changed", source: { repoId: "gh:1001", path: "docs/target-only.md" }, ordering: { mode: "source_seq", sequence: 2 }, observedAt: 12 });

  const purged = purgeKnowledge(db, admin, adminFernOnly, {
    workspace: WS,
    scope: FERN,
    requestId: "req-attrib",
    target: { kind: "topic", topic: "ops/drop" },
    confirmation: `purge:${FERN}:ops/drop`,
  });
  assert.equal(purged.counts.unreferencedAliases, 1);

  const aliases = (db.prepare("SELECT scope, alias FROM team_evidence_registry ORDER BY scope, alias").all() as { scope: string; alias: string }[]).map((a) => `${a.scope}:${a.alias}`);
  assert.deepEqual(aliases, [`${FERN}:file/fern-unref`, `${PINE}:file/pine-unref`]);

  const events = (db.prepare("SELECT scope, event_id FROM team_lifecycle_events ORDER BY scope, event_id").all() as { scope: string; event_id: string }[]).map((e) => `${e.scope}:${e.event_id}`);
  assert.deepEqual(events, [`${FERN}:evt-fern-zero`, `${PINE}:evt-pine-zero`]);

  db.close();
  ledger.close();
});

test("exportScope redacts lastVerifiedRev and derived watermark metadata when evidence() denies (finding 3)", () => {
  const { db, ledger } = setupPair();
  registerEvidence(db, { workspace: WS, scope: FERN, alias: "file/v1", sourceType: "file", repoId: "gh:1001", path: "docs/secret-v1.md", sourceRev: REV1 });
  registerEvidence(db, { workspace: WS, scope: FERN, alias: "file/v2", sourceType: "file", repoId: "gh:1001", path: "docs/secret-v2.md", sourceRev: REV2, priorAlias: "file/v1" });

  const w = team(db, writer, full);
  const r = team(db, mod, full);
  const p = w.propose({ scope: FERN, topic: "ops/sec", kind: "procedure", summary: "Secret procedure.", source: { scope: FERN, ref: "file/v1" }, base: 0, request: "sec1" });
  r.review({ scope: FERN, id: p.id, base: 0, action: "approve", reason: "ok" });
  applyFileEvent(db, bot, full, { workspace: WS, scope: FERN, eventId: "evt-sec-chg", eventType: "file_changed", source: { repoId: "gh:1001", path: "docs/secret-v1.md" }, ordering: { mode: "source_seq", sequence: 1 }, observedAt: 20 });
  reverifyTopic(db, mod, full, { workspace: WS, scope: FERN, topic: "ops/sec", eventId: "evt-sec-rv", expectedRevision: 1, freshEvidenceAlias: "file/v2", verifiedSourceSeq: 2, observedAt: 21 });

  const denyAllEvidence = makePolicy({ [FERN]: ["read", "admin"] }, () => false);
  const exp = exportScope(db, admin, denyAllEvidence, { workspace: WS, scope: FERN });
  assert.equal(exp.topicWatermarks.length, 1);
  assert.equal(exp.topicWatermarks[0]!.effectiveEvidenceAlias, null);
  assert.equal(exp.topicWatermarks[0]!.effectiveEvidenceRevision, null);
  assert.equal(exp.topicWatermarks[0]!.lastVerifiedRev, null);

  const raw = JSON.stringify(exp);
  for (const forbidden of [REV1, REV2, "file/v1", "file/v2", "docs/secret-v1.md", "docs/secret-v2.md"]) {
    assert.ok(!raw.includes(forbidden), `export leaked: ${forbidden}`);
  }

  db.close();
  ledger.close();
});

test("purgeKnowledge binds retries to requestId and generation set across restart for topic and scope purges (finding 4)", () => {
  const dir = mkdtempSync(join(tmpdir(), "memlet-purge-req-"));
  const file = join(dir, "team.sqlite");
  try {
    let db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTeam(db);
    const w = team(db, writer, full);
    const r = team(db, mod, full);

    const t1 = w.propose({ scope: FERN, topic: "ops/one", kind: "fact", summary: "Original topic.", source: { scope: FERN, ref: "doc/1" }, base: 0, request: "o1" });
    r.review({ scope: FERN, id: t1.id, base: 0, action: "approve", reason: "ok" });

    // Topic purge with explicit expectedGenerations.
    const preview = purgeKnowledge(db, admin, adminFernOnly, {
      workspace: WS,
      scope: FERN,
      requestId: "req-prev-1",
      target: { kind: "topic", topic: "ops/one" },
      confirmation: `purge:${FERN}:ops/one`,
      dryRun: true,
    });
    assert.throws(
      () =>
        purgeKnowledge(db, admin, adminFernOnly, {
          workspace: WS,
          scope: FERN,
          requestId: "req-bad-gen",
          target: { kind: "topic", topic: "ops/one" },
          confirmation: `purge:${FERN}:ops/one`,
          expectedGenerations: ["wrong-gen-id"],
        }),
      isTeamErr("conflict"),
    );

    const firstTopicPurge = purgeKnowledge(db, admin, adminFernOnly, {
      workspace: WS,
      scope: FERN,
      requestId: "req-topic-lost",
      target: { kind: "topic", topic: "ops/one" },
      confirmation: `purge:${FERN}:ops/one`,
      expectedGenerations: preview.generations,
    });
    assert.equal(firstTopicPurge.status, "processed");

    // Recreate ops/one, restart DB, retry identical topic purge -> must NOT delete recreated generation.
    const recreated = w.propose({ scope: FERN, topic: "ops/one", kind: "fact", summary: "Recreated topic.", source: { scope: FERN, ref: "doc/2" }, base: 0, request: "o2" });
    r.review({ scope: FERN, id: recreated.id, base: 0, action: "approve", reason: "ok" });
    db.close();

    db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys = ON;");
    const retryTopic = purgeKnowledge(db, admin, adminFernOnly, {
      workspace: WS,
      scope: FERN,
      requestId: "req-topic-lost",
      target: { kind: "topic", topic: "ops/one" },
      confirmation: `purge:${FERN}:ops/one`,
      expectedGenerations: preview.generations,
    });
    assert.equal(retryTopic.status, "duplicate");
    assert.deepEqual(retryTopic.generations, firstTopicPurge.generations);
    assert.deepEqual(retryTopic.outboxSeqs, firstTopicPurge.outboxSeqs);
    assert.equal(team(db, writer, full).get({ scope: FERN, topic: "ops/one" }).id, recreated.id);

    // Mismatched payload on same requestId conflicts.
    assert.throws(
      () =>
        purgeKnowledge(db, admin, adminFernOnly, {
          workspace: WS,
          scope: FERN,
          requestId: "req-topic-lost",
          target: { kind: "scope" },
          confirmation: `purge:${FERN}`,
        }),
      isTeamErr("conflict"),
    );

    // Scope purge lost-response retry after creating a new topic must NOT delete the new topic.
    const firstScopePurge = purgeKnowledge(db, admin, adminFernOnly, {
      workspace: WS,
      scope: FERN,
      requestId: "req-scope-lost",
      target: { kind: "scope" },
      confirmation: `purge:${FERN}`,
    });
    assert.equal(firstScopePurge.status, "processed");
    assert.equal(firstScopePurge.generations.length, 1);

    const freshAfterScope = team(db, writer, full).propose({ scope: FERN, topic: "ops/fresh", kind: "fact", summary: "Fresh post-purge topic.", source: { scope: FERN, ref: "doc/3" }, base: 0, request: "o3" });
    team(db, mod, full).review({ scope: FERN, id: freshAfterScope.id, base: 0, action: "approve", reason: "ok" });
    db.close();

    db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys = ON;");
    const retryScope = purgeKnowledge(db, admin, adminFernOnly, {
      workspace: WS,
      scope: FERN,
      requestId: "req-scope-lost",
      target: { kind: "scope" },
      confirmation: `purge:${FERN}`,
    });
    assert.equal(retryScope.status, "duplicate");
    assert.deepEqual(retryScope.generations, firstScopePurge.generations);
    assert.equal(team(db, writer, full).get({ scope: FERN, topic: "ops/fresh" }).id, freshAfterScope.id);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("consumed expiry batchId survives live purge and ledger replay across restart without archiving replacements", () => {
  const dir = mkdtempSync(join(tmpdir(), "memlet-exp-purge-"));
  const liveFile = join(dir, "live.sqlite");
  const primaryFile = join(dir, "primary.sqlite");
  const stagingFile = join(dir, "staging.sqlite");
  const ledgerFile = join(dir, "ledger.sqlite");
  try {
    // Part A: live purge + restart.
    let db = new DatabaseSync(liveFile);
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTeam(db);
    const w = team(db, writer, full);
    const r = team(db, mod, full);

    const ep1 = r.review({
      scope: FERN,
      id: w.propose({ scope: FERN, topic: "ep/purge-1", kind: "episode", summary: "First due episode.", source: { scope: FERN, ref: "doc/ep1" }, base: 0, request: "ep1", expiresAt: 100 }).id,
      base: 0,
      action: "approve",
      reason: "ok",
    });
    const ep2 = r.review({
      scope: FERN,
      id: w.propose({ scope: FERN, topic: "ep/other-2", kind: "episode", summary: "Second due episode.", source: { scope: FERN, ref: "doc/ep2" }, base: 0, request: "ep2", expiresAt: 100 }).id,
      base: 0,
      action: "approve",
      reason: "ok",
    });

    const first = archiveExpiredEpisodes(db, bot, full, {
      workspace: WS,
      scope: FERN,
      batchId: "b-live-purge",
      batchSize: 1,
      cursor: 0,
      now: 150,
    });
    assert.deepEqual(first.archivedIds, [ep1.id]);

    purgeKnowledge(db, admin, adminFernOnly, {
      workspace: WS,
      scope: FERN,
      requestId: "req-ep-purge",
      target: { kind: "topic", topic: "ep/purge-1" },
      confirmation: `purge:${FERN}:ep/purge-1`,
    });

    // Parent lifecycle event is purged while non-content batch deduplication row remains.
    assert.equal(
      Number(db.prepare("SELECT count(*) AS n FROM team_lifecycle_events WHERE event_id='b-live-purge'").get()!.n),
      0,
    );
    assert.equal(
      Number(db.prepare("SELECT count(*) AS n FROM team_expiry_batches WHERE batch_id='b-live-purge'").get()!.n),
      1,
    );

    // Recreate ep/purge-1 with an eligible expiry.
    const recreated = r.review({
      scope: FERN,
      id: w.propose({ scope: FERN, topic: "ep/purge-1", kind: "episode", summary: "Recreated due episode.", source: { scope: FERN, ref: "doc/ep1-new" }, base: 0, request: "ep1-new", expiresAt: 100 }).id,
      base: 0,
      action: "approve",
      reason: "ok",
    });
    db.close();

    // Restart and retry identical batchId/cutoff/cursor.
    db = new DatabaseSync(liveFile);
    db.exec("PRAGMA foreign_keys = ON;");
    const retry = archiveExpiredEpisodes(db, bot, full, {
      workspace: WS,
      scope: FERN,
      batchId: "b-live-purge",
      batchSize: 1,
      cursor: 0,
      now: 150,
    });
    assert.equal(retry.status, "duplicate");
    assert.deepEqual(retry.archivedIds, []);
    assert.deepEqual(retry.eligibleIds, []);
    assert.equal(retry.archivedCount, 0);
    assert.equal(retry.eligibleCount, 0);
    assert.ok(!JSON.stringify(retry).includes(ep1.id));

    const reader = team(db, writer, full);
    assert.equal(reader.get({ scope: FERN, topic: "ep/purge-1" }).id, recreated.id);
    assert.equal(reader.get({ scope: FERN, topic: "ep/other-2" }).id, ep2.id);

    // Mismatched now or cursor on consumed batchId conflicts.
    assert.throws(
      () => archiveExpiredEpisodes(db, bot, full, { workspace: WS, scope: FERN, batchId: "b-live-purge", batchSize: 1, cursor: 0, now: 151 }),
      isTeamErr("conflict"),
    );
    assert.throws(
      () => archiveExpiredEpisodes(db, bot, full, { workspace: WS, scope: FERN, batchId: "b-live-purge", batchSize: 1, cursor: 1, now: 150 }),
      isTeamErr("conflict"),
    );
    db.close();

    // Part B: ledger replay + restart.
    let primary = new DatabaseSync(primaryFile);
    primary.exec("PRAGMA foreign_keys = ON;");
    migrateTeam(primary);
    const pw = team(primary, writer, full);
    const pr = team(primary, mod, full);

    const rep1 = pr.review({
      scope: FERN,
      id: pw.propose({ scope: FERN, topic: "ep/rep-1", kind: "episode", summary: "Replay purge target.", source: { scope: FERN, ref: "doc/r1" }, base: 0, request: "r1", expiresAt: 100 }).id,
      base: 0,
      action: "approve",
      reason: "ok",
    });
    const rep2 = pr.review({
      scope: FERN,
      id: pw.propose({ scope: FERN, topic: "ep/rep-2", kind: "episode", summary: "Replay bystander.", source: { scope: FERN, ref: "doc/r2" }, base: 0, request: "r2", expiresAt: 100 }).id,
      base: 0,
      action: "approve",
      reason: "ok",
    });
    const firstRep = archiveExpiredEpisodes(primary, bot, full, {
      workspace: WS,
      scope: FERN,
      batchId: "b-replay-purge",
      batchSize: 1,
      cursor: 0,
      now: 150,
    });
    assert.deepEqual(firstRep.archivedIds, [rep1.id]);
    primary.close();

    // Take backup snapshot before purge.
    copyFileSync(primaryFile, stagingFile);

    // Purge rep1 on primary and relay tombstone to independent ledger.
    primary = new DatabaseSync(primaryFile);
    primary.exec("PRAGMA foreign_keys = ON;");
    const ledger = new DatabaseSync(ledgerFile);
    migrateDeletionLedger(ledger);
    purgeKnowledge(primary, admin, adminFernOnly, {
      workspace: WS,
      scope: FERN,
      requestId: "req-rep-purge",
      target: { kind: "topic", topic: "ep/rep-1" },
      confirmation: `purge:${FERN}:ep/rep-1`,
    });
    relayPurgeOutbox(primary, ledger, WS);
    primary.close();

    // Restore staging snapshot and replay deletion ledger.
    let staging = new DatabaseSync(stagingFile);
    staging.exec("PRAGMA foreign_keys = ON;");
    const handle = beginRestore(ledger, WS, "r-exp-replay");
    const replayed = replayDeletionLedger(staging, ledger, handle, 0);
    cutoverRestore(ledger, handle, replayed.finalFrontierSeq);

    // Recreate ep/rep-1 with eligible expiry on restored staging DB.
    const sw = team(staging, writer, full);
    const sr = team(staging, mod, full);
    const rep1Recreated = sr.review({
      scope: FERN,
      id: sw.propose({ scope: FERN, topic: "ep/rep-1", kind: "episode", summary: "Recreated on staging.", source: { scope: FERN, ref: "doc/r1-new" }, base: 0, request: "r1-new", expiresAt: 100 }).id,
      base: 0,
      action: "approve",
      reason: "ok",
    });
    staging.close();

    // Restart staging DB and retry consumed batchId.
    staging = new DatabaseSync(stagingFile);
    staging.exec("PRAGMA foreign_keys = ON;");
    const retryRep = archiveExpiredEpisodes(staging, bot, full, {
      workspace: WS,
      scope: FERN,
      batchId: "b-replay-purge",
      batchSize: 1,
      cursor: 0,
      now: 150,
    });
    assert.equal(retryRep.status, "duplicate");
    assert.deepEqual(retryRep.archivedIds, []);
    assert.ok(!JSON.stringify(retryRep).includes(rep1.id));

    const sReader = team(staging, writer, full);
    assert.equal(sReader.get({ scope: FERN, topic: "ep/rep-1" }).id, rep1Recreated.id);
    assert.equal(sReader.get({ scope: FERN, topic: "ep/rep-2" }).id, rep2.id);

    staging.close();
    ledger.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
