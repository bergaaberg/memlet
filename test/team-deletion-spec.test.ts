import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

type SnapshotRecord = {
  id: string;
  generationId: string;
  scope: string;
  topic: string;
  revision: number;
  status: "current" | "superseded" | "pending" | "rejected";
  summary: string;
  sourceRef: string;
};

type Tombstone = {
  ledgerSeq: number;
  workspaceId: string;
  generationId: string;
  scopeHash: string;
  targetKind: "topic_generation" | "scope";
  purgedAt: number;
  actorHash: string;
  confirmationHash: string;
};

const HEX_64 = /^[0-9a-f]{64}$/;
const OPAQUE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,63}$/;
const ALLOWED_TOMBSTONE_KEYS = [
  "actorHash",
  "confirmationHash",
  "generationId",
  "ledgerSeq",
  "purgedAt",
  "scopeHash",
  "targetKind",
  "workspaceId",
];

function validateTombstone(entry: Record<string, unknown>, forbiddenSubstrings: string[]): boolean {
  const keys = Object.keys(entry).sort();
  if (JSON.stringify(keys) !== JSON.stringify(ALLOWED_TOMBSTONE_KEYS)) return false;
  if (typeof entry.ledgerSeq !== "number" || !Number.isInteger(entry.ledgerSeq) || entry.ledgerSeq <= 0) return false;
  if (typeof entry.purgedAt !== "number" || !Number.isInteger(entry.purgedAt) || entry.purgedAt < 0) return false;
  if (entry.targetKind !== "topic_generation" && entry.targetKind !== "scope") return false;
  if (typeof entry.workspaceId !== "string" || !OPAQUE_ID.test(entry.workspaceId)) return false;
  if (typeof entry.generationId !== "string" || !OPAQUE_ID.test(entry.generationId)) return false;
  if (typeof entry.scopeHash !== "string" || !HEX_64.test(entry.scopeHash)) return false;
  if (typeof entry.actorHash !== "string" || !HEX_64.test(entry.actorHash)) return false;
  if (typeof entry.confirmationHash !== "string" || !HEX_64.test(entry.confirmationHash)) return false;
  const serialized = JSON.stringify(entry);
  for (const forbidden of forbiddenSubstrings) {
    if (serialized.includes(forbidden)) return false;
  }
  return true;
}

function verifyContiguousCoverage(params: {
  workspaceId: string;
  watermarkLedgerSeq: number;
  oldestRetainedSeq: number;
  committedFrontierSeq: number;
  entries: Tombstone[];
}): { ok: true; replayed: Tombstone[] } | { ok: false; error: string } {
  const { workspaceId, watermarkLedgerSeq: W, oldestRetainedSeq: O, committedFrontierSeq: F, entries } = params;
  if (O > W + 1 || F < W) return { ok: false, error: "incomplete_deletion_ledger" };
  const bySeq = new Map<number, Tombstone>();
  for (const entry of entries) {
    if (entry.workspaceId !== workspaceId || entry.ledgerSeq <= W || entry.ledgerSeq > F) continue;
    const prev = bySeq.get(entry.ledgerSeq);
    if (prev) {
      if (JSON.stringify(prev) !== JSON.stringify(entry)) return { ok: false, error: "ledger_conflict" };
      continue;
    }
    bySeq.set(entry.ledgerSeq, entry);
  }
  const replayed: Tombstone[] = [];
  for (let seq = W + 1; seq <= F; seq++) {
    const entry = bySeq.get(seq);
    if (!entry) return { ok: false, error: seq === F ? "ledger_missing_tail" : "ledger_sequence_gap" };
    replayed.push(entry);
  }
  return { ok: true, replayed };
}

function createStagingDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE team_topics (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      generation_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      topic TEXT NOT NULL,
      revision INTEGER NOT NULL,
      status TEXT NOT NULL,
      availability TEXT NOT NULL DEFAULT 'active',
      summary TEXT NOT NULL,
      source_ref TEXT NOT NULL
    );
    CREATE UNIQUE INDEX team_current ON team_topics(scope, topic) WHERE status='current';
    CREATE INDEX team_topics_generation ON team_topics(generation_id);
    CREATE VIRTUAL TABLE team_search USING fts5(topic, summary, tokenize='unicode61');
    CREATE TRIGGER team_insert AFTER INSERT ON team_topics WHEN new.status='current' AND new.availability='active'
    BEGIN
      INSERT INTO team_search(rowid, topic, summary) VALUES(new.seq, new.topic, new.summary);
    END;

    -- Exact merged #50 registry schema (no generation_id column; composite FK on prior_alias).
    CREATE TABLE team_evidence_registry (
      workspace TEXT NOT NULL,
      scope TEXT NOT NULL,
      alias TEXT NOT NULL,
      source_type TEXT NOT NULL CHECK(source_type IN ('issue', 'pr', 'file')),
      repo_id TEXT NOT NULL,
      source_id TEXT,
      path TEXT,
      source_rev TEXT,
      prior_alias TEXT,
      created INTEGER NOT NULL,
      PRIMARY KEY (workspace, scope, alias),
      FOREIGN KEY (workspace, scope, prior_alias) REFERENCES team_evidence_registry(workspace, scope, alias),
      CHECK(
        (source_type IN ('issue', 'pr') AND source_id IS NOT NULL AND path IS NULL) OR
        (source_type = 'file' AND source_id IS NULL AND path IS NOT NULL AND source_rev IS NOT NULL)
      )
    );

    -- #51 lifecycle tables coordinated with #52 deletion recovery.
    CREATE TABLE team_lifecycle_events (
      workspace TEXT NOT NULL,
      scope TEXT NOT NULL,
      event_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      PRIMARY KEY (workspace, scope, event_id)
    );
    CREATE TABLE team_lifecycle_outcomes (
      workspace TEXT NOT NULL,
      scope TEXT NOT NULL,
      event_id TEXT NOT NULL,
      generation_id TEXT NOT NULL,
      fresh_evidence_alias TEXT,
      PRIMARY KEY (workspace, scope, event_id, generation_id),
      FOREIGN KEY (workspace, scope, event_id) REFERENCES team_lifecycle_events(workspace, scope, event_id)
    );
    CREATE TABLE team_topic_watermarks (
      workspace TEXT NOT NULL,
      scope TEXT NOT NULL,
      generation_id TEXT NOT NULL,
      effective_evidence_alias TEXT,
      last_source_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (workspace, scope, generation_id)
    );
    CREATE TABLE team_evidence_watermarks (
      workspace TEXT NOT NULL,
      scope TEXT NOT NULL,
      alias TEXT NOT NULL,
      affected_kind TEXT NOT NULL CHECK(affected_kind IN ('working', 'procedure')),
      last_source_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (workspace, scope, alias, affected_kind)
    );

    -- Local purge outbox carrying restore_fence_epoch and delivery ack timestamp.
    CREATE TABLE team_purge_outbox (
      ledger_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      generation_id TEXT NOT NULL UNIQUE,
      scope_hash TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      purged_at INTEGER NOT NULL,
      actor_hash TEXT NOT NULL,
      confirmation_hash TEXT NOT NULL,
      fence_epoch INTEGER NOT NULL,
      delivered_at INTEGER
    );

    -- Independent deletion ledger store (separate retention/backup domain).
    CREATE TABLE team_deletion_ledger (
      workspace_id TEXT NOT NULL,
      ledger_seq INTEGER NOT NULL,
      generation_id TEXT NOT NULL,
      scope_hash TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      purged_at INTEGER NOT NULL,
      actor_hash TEXT NOT NULL,
      confirmation_hash TEXT NOT NULL,
      PRIMARY KEY (workspace_id, ledger_seq)
    );

    -- Independent deletion frontier table with durable restore-in-progress exclusion.
    CREATE TABLE team_deletion_frontier (
      workspace_id TEXT PRIMARY KEY,
      oldest_retained_seq INTEGER NOT NULL,
      committed_frontier_seq INTEGER NOT NULL,
      restore_fence_epoch INTEGER NOT NULL DEFAULT 0,
      restore_in_progress INTEGER NOT NULL DEFAULT 0 CHECK(restore_in_progress IN (0, 1)),
      active_restore_id TEXT
    );
  `);
  return db;
}

function rebuildSearch(db: DatabaseSync) {
  db.exec("DELETE FROM team_search");
  db.exec(
    "INSERT INTO team_search(rowid, topic, summary) SELECT seq, topic, summary FROM team_topics WHERE status='current' AND availability='active'",
  );
}

// Derived cleanup using merged #50 registry shape (no generation_id on registry; FK-safe leaf-first deletion).
function cleanupUnreferencedEvidence(db: DatabaseSync, workspace: string) {
  const liveSql = `
    WITH RECURSIVE live_aliases(workspace, scope, alias) AS (
      SELECT ?, scope, source_ref FROM team_topics
      UNION
      SELECT workspace, scope, effective_evidence_alias FROM team_topic_watermarks
        WHERE effective_evidence_alias IS NOT NULL
      UNION
      SELECT workspace, scope, fresh_evidence_alias FROM team_lifecycle_outcomes
        WHERE fresh_evidence_alias IS NOT NULL
      UNION
      SELECT r.workspace, r.scope, r.prior_alias
        FROM team_evidence_registry r
        JOIN live_aliases l
          ON r.workspace = l.workspace AND r.scope = l.scope AND r.alias = l.alias
        WHERE r.prior_alias IS NOT NULL
    )
  `;

  // Delete orphaned evidence watermarks first.
  db.prepare(
    `${liveSql}
     DELETE FROM team_evidence_watermarks
     WHERE workspace = ?
       AND NOT EXISTS (
         SELECT 1 FROM live_aliases l
         WHERE l.workspace = team_evidence_watermarks.workspace
           AND l.scope = team_evidence_watermarks.scope
           AND l.alias = team_evidence_watermarks.alias
       )`,
  ).run(workspace, workspace);

  // Delete unreferenced registry entries leaf-first so PRAGMA foreign_keys = ON holds across rename chains.
  while (true) {
    const res = db
      .prepare(
        `${liveSql}
         DELETE FROM team_evidence_registry
         WHERE workspace = ?
           AND NOT EXISTS (
             SELECT 1 FROM live_aliases l
             WHERE l.workspace = team_evidence_registry.workspace
               AND l.scope = team_evidence_registry.scope
               AND l.alias = team_evidence_registry.alias
           )
           AND NOT EXISTS (
             SELECT 1 FROM team_evidence_registry child
             WHERE child.workspace = team_evidence_registry.workspace
               AND child.scope = team_evidence_registry.scope
               AND child.prior_alias = team_evidence_registry.alias
           )`,
      )
      .run(workspace, workspace);
    if (res.changes === 0) break;
  }
}

function purgeGeneration(db: DatabaseSync, workspace: string, generationId: string) {
  db.prepare("DELETE FROM team_topics WHERE generation_id = ?").run(generationId);
  db.prepare("DELETE FROM team_lifecycle_outcomes WHERE workspace = ? AND generation_id = ?").run(workspace, generationId);
  db.prepare("DELETE FROM team_topic_watermarks WHERE workspace = ? AND generation_id = ?").run(workspace, generationId);
  // Prune parent lifecycle events that have zero remaining outcomes.
  db.prepare(
    `DELETE FROM team_lifecycle_events
     WHERE workspace = ?
       AND NOT EXISTS (
         SELECT 1 FROM team_lifecycle_outcomes o
         WHERE o.workspace = team_lifecycle_events.workspace
           AND o.scope = team_lifecycle_events.scope
           AND o.event_id = team_lifecycle_events.event_id
       )`,
  ).run(workspace);
  cleanupUnreferencedEvidence(db, workspace);
}

function beginRestore(db: DatabaseSync, workspaceId: string, restoreId: string) {
  const row = db
    .prepare("SELECT oldest_retained_seq, committed_frontier_seq, restore_fence_epoch, restore_in_progress FROM team_deletion_frontier WHERE workspace_id = ?")
    .get(workspaceId) as {
    oldest_retained_seq: number;
    committed_frontier_seq: number;
    restore_fence_epoch: number;
    restore_in_progress: number;
  };
  if (row.restore_in_progress !== 0) {
    throw Object.assign(new Error("restore_in_progress"), { code: "restore_in_progress" });
  }
  const nextEpoch = row.restore_fence_epoch + 1;
  db.prepare(
    "UPDATE team_deletion_frontier SET restore_in_progress = 1, active_restore_id = ?, restore_fence_epoch = ? WHERE workspace_id = ?",
  ).run(restoreId, nextEpoch, workspaceId);
  return {
    oldestRetainedSeq: row.oldest_retained_seq,
    committedFrontierSeq: row.committed_frontier_seq,
    fenceEpoch: nextEpoch,
  };
}

function abortRestore(db: DatabaseSync, workspaceId: string, restoreId: string) {
  const row = db
    .prepare("SELECT restore_in_progress, active_restore_id FROM team_deletion_frontier WHERE workspace_id = ?")
    .get(workspaceId) as { restore_in_progress: number; active_restore_id: string | null };
  if (row.restore_in_progress !== 1 || row.active_restore_id !== restoreId) {
    throw Object.assign(new Error("invalid_restore_state"), { code: "invalid_restore_state" });
  }
  // Release exclusion while keeping restore_fence_epoch monotonically bumped.
  db.prepare("UPDATE team_deletion_frontier SET restore_in_progress = 0, active_restore_id = NULL WHERE workspace_id = ?").run(
    workspaceId,
  );
}

function advanceSqliteSequence(db: DatabaseSync, table: string, target: number) {
  const existing = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = ?").get(table) as { seq: number } | undefined;
  if (!existing) {
    db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(table, target);
  } else if (existing.seq < target) {
    db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = ?").run(target, table);
  }
}

function reconcileOutbox(
  db: DatabaseSync,
  workspaceId: string,
  options: { restoreId?: string; adoptedEpoch: number; nowMs: number },
): number {
  const frontier = db
    .prepare("SELECT committed_frontier_seq, restore_fence_epoch, restore_in_progress, active_restore_id FROM team_deletion_frontier WHERE workspace_id = ?")
    .get(workspaceId) as {
    committed_frontier_seq: number;
    restore_fence_epoch: number;
    restore_in_progress: number;
    active_restore_id: string | null;
  };
  const isAuthorizedRestore =
    options.restoreId !== undefined &&
    frontier.restore_in_progress === 1 &&
    frontier.active_restore_id === options.restoreId &&
    options.adoptedEpoch === frontier.restore_fence_epoch;
  if (!isAuthorizedRestore && frontier.restore_in_progress === 1) {
    throw Object.assign(new Error("restore_in_progress"), { code: "restore_in_progress" });
  }
  if (options.adoptedEpoch !== frontier.restore_fence_epoch) {
    throw Object.assign(new Error("stale_restore_epoch"), { code: "stale_restore_epoch" });
  }

  let currentFrontier = frontier.committed_frontier_seq;
  const undelivered = db
    .prepare(
      "SELECT ledger_seq, workspace_id, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash, fence_epoch FROM team_purge_outbox WHERE workspace_id = ? AND delivered_at IS NULL ORDER BY ledger_seq ASC",
    )
    .all(workspaceId) as {
    ledger_seq: number;
    workspace_id: string;
    generation_id: string;
    scope_hash: string;
    target_kind: string;
    purged_at: number;
    actor_hash: string;
    confirmation_hash: string;
    fence_epoch: number;
  }[];

  for (const row of undelivered) {
    if (row.ledger_seq <= currentFrontier) {
      // Already committed: verify payload matches (lost ack) or fail closed on conflict.
      const ledgerRow = db
        .prepare(
          "SELECT generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash FROM team_deletion_ledger WHERE workspace_id = ? AND ledger_seq = ?",
        )
        .get(workspaceId, row.ledger_seq) as Record<string, unknown> | undefined;
      if (
        !ledgerRow ||
        ledgerRow.generation_id !== row.generation_id ||
        ledgerRow.scope_hash !== row.scope_hash ||
        ledgerRow.target_kind !== row.target_kind ||
        ledgerRow.purged_at !== row.purged_at ||
        ledgerRow.actor_hash !== row.actor_hash ||
        ledgerRow.confirmation_hash !== row.confirmation_hash
      ) {
        throw Object.assign(new Error("ledger_conflict"), { code: "ledger_conflict" });
      }
      db.prepare("UPDATE team_purge_outbox SET delivered_at = ?, fence_epoch = ? WHERE ledger_seq = ?").run(
        options.nowMs,
        options.adoptedEpoch,
        row.ledger_seq,
      );
      continue;
    }

    // Genuinely uncommitted: must be strictly contiguous with committed_frontier_seq.
    if (row.ledger_seq !== currentFrontier + 1) {
      throw Object.assign(new Error("outbox_sequence_gap"), { code: "outbox_sequence_gap" });
    }
    db.prepare(
      "INSERT INTO team_deletion_ledger (workspace_id, ledger_seq, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      row.workspace_id,
      row.ledger_seq,
      row.generation_id,
      row.scope_hash,
      row.target_kind,
      row.purged_at,
      row.actor_hash,
      row.confirmation_hash,
    );
    currentFrontier = row.ledger_seq;
    db.prepare("UPDATE team_deletion_frontier SET committed_frontier_seq = ? WHERE workspace_id = ?").run(
      currentFrontier,
      workspaceId,
    );
    db.prepare("UPDATE team_purge_outbox SET delivered_at = ?, fence_epoch = ? WHERE ledger_seq = ?").run(
      options.nowMs,
      options.adoptedEpoch,
      row.ledger_seq,
    );
  }

  advanceSqliteSequence(db, "team_purge_outbox", currentFrontier);
  return currentFrontier;
}

function attemptCommitPurgeToLedger(db: DatabaseSync, workspaceId: string, seq: number, fenceEpoch: number) {
  const row = db
    .prepare("SELECT committed_frontier_seq, restore_fence_epoch, restore_in_progress FROM team_deletion_frontier WHERE workspace_id = ?")
    .get(workspaceId) as {
    committed_frontier_seq: number;
    restore_fence_epoch: number;
    restore_in_progress: number;
  };
  if (seq > row.committed_frontier_seq) {
    if (fenceEpoch < row.restore_fence_epoch) {
      throw Object.assign(new Error("stale_restore_epoch"), { code: "stale_restore_epoch" });
    }
    if (row.restore_in_progress === 1) {
      throw Object.assign(new Error("restore_in_progress"), { code: "restore_in_progress" });
    }
    if (seq !== row.committed_frontier_seq + 1) {
      throw Object.assign(new Error("out_of_order_seq"), { code: "out_of_order_seq" });
    }
    db.prepare("UPDATE team_deletion_frontier SET committed_frontier_seq = ? WHERE workspace_id = ?").run(seq, workspaceId);
  }
}

function cutoverRestore(db: DatabaseSync, workspaceId: string, restoreId: string, capturedFrontier: number) {
  const row = db
    .prepare("SELECT committed_frontier_seq, restore_in_progress, active_restore_id FROM team_deletion_frontier WHERE workspace_id = ?")
    .get(workspaceId) as {
    committed_frontier_seq: number;
    restore_in_progress: number;
    active_restore_id: string | null;
  };
  if (row.restore_in_progress !== 1 || row.active_restore_id !== restoreId) {
    throw Object.assign(new Error("invalid_restore_state"), { code: "invalid_restore_state" });
  }
  if (row.committed_frontier_seq !== capturedFrontier) {
    throw Object.assign(new Error("frontier_advanced_before_cutover"), { code: "frontier_advanced_before_cutover" });
  }
  db.prepare(
    "UPDATE team_deletion_frontier SET restore_in_progress = 0, active_restore_id = NULL WHERE workspace_id = ?",
  ).run(workspaceId);
}

test("deletion recovery ADR SQLite contract model enforces restore exclusion, #50 FK-safe derived cleanup, contiguous frontier, and fail-closed legacy snapshots", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("../eval/team/fixtures/deletion-recovery.json", import.meta.url), "utf8"),
  ) as any;
  assert.equal(fixture.version, 1);

  // 1. Opaque tombstone validation + invalid cases (including plaintext email).
  const baseTombstone: Tombstone = fixture.ledger.entries[0];
  for (const entry of fixture.ledger.entries as Tombstone[]) {
    assert.equal(validateTombstone(entry, fixture.forbiddenTombstoneSubstrings), true);
  }
  for (const bad of fixture.invalidTombstoneCases) {
    assert.equal(validateTombstone({ ...baseTombstone, ...bad.patch }, fixture.forbiddenTombstoneSubstrings), false, bad.case);
  }

  // 2. Coverage proof checks: lower bound, middle hole, missing tail, identical duplicate, conflicting duplicate.
  {
    const trunc = fixture.coverageCases.truncatedLowerBoundCase;
    const r = verifyContiguousCoverage({
      workspaceId: fixture.workspaceId,
      watermarkLedgerSeq: trunc.snapshotWatermarkLedgerSeq,
      oldestRetainedSeq: trunc.oldestRetainedSeq,
      committedFrontierSeq: trunc.committedFrontierSeq,
      entries: trunc.entries,
    });
    assert.equal(r.ok, trunc.expectedServeAllowed);
    if (!r.ok) assert.equal(r.error, trunc.expectedError);

    const hole = fixture.coverageCases.missingMiddleHoleCase;
    const rh = verifyContiguousCoverage({
      workspaceId: fixture.workspaceId,
      watermarkLedgerSeq: hole.snapshotWatermarkLedgerSeq,
      oldestRetainedSeq: hole.oldestRetainedSeq,
      committedFrontierSeq: hole.committedFrontierSeq,
      entries: hole.seqs.map((seq: number) => ({ ...baseTombstone, ledgerSeq: seq, generationId: `gen-hole-${seq}` })),
    });
    assert.equal(rh.ok, hole.expectedServeAllowed);
    if (!rh.ok) assert.equal(rh.error, hole.expectedError);

    const tail = fixture.coverageCases.missingTailCase;
    const rt = verifyContiguousCoverage({
      workspaceId: fixture.workspaceId,
      watermarkLedgerSeq: tail.snapshotWatermarkLedgerSeq,
      oldestRetainedSeq: tail.oldestRetainedSeq,
      committedFrontierSeq: tail.committedFrontierSeq,
      entries: tail.seqs.map((seq: number) => ({ ...baseTombstone, ledgerSeq: seq, generationId: `gen-tail-${seq}` })),
    });
    assert.equal(rt.ok, tail.expectedServeAllowed);
    if (!rt.ok) assert.equal(rt.error, tail.expectedError);

    const dupOk = fixture.coverageCases.duplicateIdenticalEntryCase;
    const rd = verifyContiguousCoverage({
      workspaceId: fixture.workspaceId,
      watermarkLedgerSeq: dupOk.snapshotWatermarkLedgerSeq,
      oldestRetainedSeq: dupOk.oldestRetainedSeq,
      committedFrontierSeq: dupOk.committedFrontierSeq,
      entries: [baseTombstone, { ...baseTombstone }],
    });
    assert.equal(rd.ok, dupOk.expectedServeAllowed);
    if (rd.ok) assert.deepEqual(rd.replayed.map((e) => e.ledgerSeq), dupOk.expectedReplayedSeqs);

    const dupBad = fixture.coverageCases.duplicateConflictingEntryCase;
    const rc = verifyContiguousCoverage({
      workspaceId: fixture.workspaceId,
      watermarkLedgerSeq: dupBad.snapshotWatermarkLedgerSeq,
      oldestRetainedSeq: dupBad.oldestRetainedSeq,
      committedFrontierSeq: dupBad.committedFrontierSeq,
      entries: [baseTombstone, { ...baseTombstone, generationId: "gen-conflict-99999999-9999-4999-8999-999999999999" }],
    });
    assert.equal(rc.ok, dupBad.expectedServeAllowed);
    if (!rc.ok) assert.equal(rc.error, dupBad.expectedError);
  }

  // 3. Pre-generation-ID snapshot fails closed instead of running a random UUID backfill.
  {
    const restoreLegacy = (snap: { hasStableGenerationIds: boolean; hasDurableMapping: boolean }) => {
      if (!snap.hasStableGenerationIds && !snap.hasDurableMapping) {
        return { ok: false as const, error: "missing_generation_id_mapping" };
      }
      return { ok: true as const };
    };
    assert.deepEqual(restoreLegacy({ hasStableGenerationIds: false, hasDurableMapping: false }), {
      ok: false,
      error: "missing_generation_id_mapping",
    });
    assert.deepEqual(restoreLegacy({ hasStableGenerationIds: true, hasDurableMapping: false }), { ok: true });
  }

  // 4. Load valid pre-purge snapshot with exact #50 registry (FKs ON) and #51 lifecycle tables.
  const db = createStagingDb();
  db.prepare(
    "INSERT INTO team_deletion_frontier (workspace_id, oldest_retained_seq, committed_frontier_seq, restore_fence_epoch, restore_in_progress) VALUES (?, ?, ?, 1, 0)",
  ).run(fixture.workspaceId, fixture.ledger.oldestRetainedSeq, fixture.ledger.committedFrontierSeq);

  const insertTopic = db.prepare(
    "INSERT INTO team_topics (id, generation_id, scope, topic, revision, status, availability, summary, source_ref) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)",
  );
  for (const r of fixture.snapshot.records as SnapshotRecord[]) {
    insertTopic.run(r.id, r.generationId, r.scope, r.topic, r.revision, r.status, r.summary, r.sourceRef);
  }
  const insertReg = db.prepare(
    "INSERT INTO team_evidence_registry (workspace, scope, alias, source_type, repo_id, source_id, path, source_rev, prior_alias, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const reg of fixture.snapshot.registry) {
    insertReg.run(
      reg.workspace,
      reg.scope,
      reg.alias,
      reg.sourceType,
      reg.repoId,
      reg.sourceId,
      reg.path,
      reg.sourceRev,
      reg.priorAlias,
      reg.created,
    );
  }
  for (const wm of fixture.snapshot.topicWatermarks) {
    db.prepare(
      "INSERT INTO team_topic_watermarks (workspace, scope, generation_id, effective_evidence_alias, last_source_seq) VALUES (?, ?, ?, ?, ?)",
    ).run(wm.workspace, wm.scope, wm.generationId, wm.effectiveEvidenceAlias, wm.lastSourceSeq);
  }
  for (const ev of fixture.snapshot.lifecycleEvents) {
    db.prepare("INSERT INTO team_lifecycle_events (workspace, scope, event_id, payload_hash) VALUES (?, ?, ?, ?)").run(
      ev.workspace,
      ev.scope,
      ev.eventId,
      ev.payloadHash,
    );
  }
  for (const o of fixture.snapshot.lifecycleOutcomes) {
    db.prepare(
      "INSERT INTO team_lifecycle_outcomes (workspace, scope, event_id, generation_id, fresh_evidence_alias) VALUES (?, ?, ?, ?, ?)",
    ).run(o.workspace, o.scope, o.eventId, o.generationId, o.freshEvidenceAlias);
  }
  for (const ew of fixture.snapshot.evidenceWatermarks) {
    db.prepare(
      "INSERT INTO team_evidence_watermarks (workspace, scope, alias, affected_kind, last_source_seq) VALUES (?, ?, ?, ?, ?)",
    ).run(ew.workspace, ew.scope, ew.alias, ew.affectedKind, ew.lastSourceSeq);
  }

  // Acquire durable restore exclusion before reading frontier F.
  const restoreId = "restore-1";
  const exclusion = beginRestore(db, fixture.workspaceId, restoreId);
  assert.equal(exclusion.fenceEpoch, 2);

  // Stale-epoch outbox retry attempting to allocate F + 1 is rejected (`stale_restore_epoch`).
  assert.throws(
    () => attemptCommitPurgeToLedger(db, fixture.workspaceId, exclusion.committedFrontierSeq + 1, 1),
    (err: any) => err.code === "stale_restore_epoch",
  );
  // New-epoch purge between frontier capture and cutover is blocked (`restore_in_progress`).
  assert.throws(
    () => attemptCommitPurgeToLedger(db, fixture.workspaceId, exclusion.committedFrontierSeq + 1, exclusion.fenceEpoch),
    (err: any) => err.code === "restore_in_progress",
  );

  // Record pre-purge rowids for excluded generations so FTS checks test actual deleted rowids.
  const excludedSeqs = new Map<string, number[]>();
  for (const excluded of fixture.expectedAfterRestore.excludedGenerationIds as string[]) {
    excludedSeqs.set(
      excluded,
      (db.prepare("SELECT seq FROM team_topics WHERE generation_id = ?").all(excluded) as { seq: number }[]).map((r) => r.seq),
    );
  }

  const coverage = verifyContiguousCoverage({
    workspaceId: fixture.workspaceId,
    watermarkLedgerSeq: fixture.snapshot.watermarkLedgerSeq,
    oldestRetainedSeq: exclusion.oldestRetainedSeq,
    committedFrontierSeq: exclusion.committedFrontierSeq,
    entries: fixture.ledger.entries,
  });
  assert.equal(coverage.ok, true);
  for (const tombstone of coverage.replayed) {
    purgeGeneration(db, fixture.workspaceId, tombstone.generationId);
  }
  rebuildSearch(db);

  // Assert zero surviving rows across topics, pending, FTS search, lifecycle outcomes, and topic watermarks.
  for (const excluded of fixture.expectedAfterRestore.excludedGenerationIds as string[]) {
    const seqs = excludedSeqs.get(excluded) ?? [];
    const topics = Number(db.prepare("SELECT count(*) AS n FROM team_topics WHERE generation_id = ?").get(excluded)!.n);
    const search = Number(
      db.prepare(`SELECT count(*) AS n FROM team_search WHERE rowid IN (${seqs.map(() => "?").join(",")})`).get(...seqs)!.n,
    );
    const outcomes = Number(
      db.prepare("SELECT count(*) AS n FROM team_lifecycle_outcomes WHERE generation_id = ?").get(excluded)!.n,
    );
    const topicWm = Number(
      db.prepare("SELECT count(*) AS n FROM team_topic_watermarks WHERE generation_id = ?").get(excluded)!.n,
    );
    const allExcluded = topics === 0 && search === 0 && outcomes === 0 && topicWm === 0;
    assert.equal(allExcluded, fixture.expectedAfterRestore.excludedFromSearchHistoryExport);
    assert.equal(allExcluded, true);
  }
  assert.equal(Number(db.prepare("SELECT count(*) AS n FROM team_search WHERE team_search MATCH 'Confidential'").get()!.n), 0);

  // Verify derived #50 registry cleanup: shared alias and surviving rename chain kept; dead rename chain & watermarks deleted.
  const remainingAliases = (
    db.prepare("SELECT alias FROM team_evidence_registry ORDER BY alias").all() as { alias: string }[]
  ).map((r) => r.alias);
  assert.deepEqual(remainingAliases, fixture.expectedAfterRestore.survivingAliases);

  const remainingEvWms = (
    db.prepare("SELECT alias FROM team_evidence_watermarks ORDER BY alias").all() as { alias: string }[]
  ).map((r) => r.alias);
  assert.deepEqual(remainingEvWms, fixture.expectedAfterRestore.survivingAliases);

  const remainingEvents = (
    db.prepare("SELECT event_id FROM team_lifecycle_events ORDER BY event_id").all() as { event_id: string }[]
  ).map((r) => r.event_id);
  assert.deepEqual(remainingEvents, fixture.expectedAfterRestore.survivingEventIds);

  // Recreate gen-2 AFTER restore; idempotent replay of gen-1 keeps gen-2 and gen-3.
  const rec = fixture.recreationAfterRestore as SnapshotRecord;
  insertTopic.run(rec.id, rec.generationId, rec.scope, rec.topic, rec.revision, rec.status, rec.summary, rec.sourceRef);
  for (const tombstone of coverage.replayed) purgeGeneration(db, fixture.workspaceId, tombstone.generationId);
  rebuildSearch(db);
  const survivingGens = (
    db.prepare("SELECT DISTINCT generation_id FROM team_topics ORDER BY generation_id").all() as { generation_id: string }[]
  ).map((r) => r.generation_id);
  assert.deepEqual(survivingGens, [...fixture.expectedAfterRestore.survivingGenerationIds].sort());

  // Belt-and-suspenders cutover recheck: if committed frontier advanced externally before cutover, refuse cutover.
  db.prepare("UPDATE team_deletion_frontier SET committed_frontier_seq = ? WHERE workspace_id = ?").run(
    exclusion.committedFrontierSeq + 1,
    fixture.workspaceId,
  );
  assert.throws(
    () => cutoverRestore(db, fixture.workspaceId, restoreId, exclusion.committedFrontierSeq),
    (err: any) => err.code === "frontier_advanced_before_cutover",
  );
  // Restore frontier to captured value and complete clean cutover.
  db.prepare("UPDATE team_deletion_frontier SET committed_frontier_seq = ? WHERE workspace_id = ?").run(
    exclusion.committedFrontierSeq,
    fixture.workspaceId,
  );
  cutoverRestore(db, fixture.workspaceId, restoreId, exclusion.committedFrontierSeq);

  // After cutover releases exclusion, a second purge allocates F + 1 (no AUTOINCREMENT reuse) and commits to frontier.
  db.prepare(
    "INSERT INTO team_purge_outbox (ledger_seq, workspace_id, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash, fence_epoch) VALUES (?, ?, ?, ?, 'topic_generation', 1700000200000, ?, ?, ?)",
  ).run(
    exclusion.committedFrontierSeq,
    fixture.workspaceId,
    "gen-frontier-sentinel-0000-4000-8000-000000000000",
    baseTombstone.scopeHash,
    baseTombstone.actorHash,
    baseTombstone.confirmationHash,
    exclusion.fenceEpoch,
  );
  const nextPurge = db
    .prepare(
      "INSERT INTO team_purge_outbox (workspace_id, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash, fence_epoch) VALUES (?, ?, ?, 'topic_generation', 1700000300000, ?, ?, ?)",
    )
    .run(
      fixture.workspaceId,
      "gen-second-purge-0000-4000-8000-000000000001",
      baseTombstone.scopeHash,
      baseTombstone.actorHash,
      baseTombstone.confirmationHash,
      exclusion.fenceEpoch,
    );
  const nextSeq = Number(nextPurge.lastInsertRowid);
  assert.equal(nextSeq, fixture.expectedAfterRestore.nextPurgeAllocatedSeq);
  attemptCommitPurgeToLedger(db, fixture.workspaceId, nextSeq, exclusion.fenceEpoch);
  db.close();

  // 5. Scope-wide purge enumerates existing generations so a later recreation survives replay.
  {
    const scopeDb = createStagingDb();
    const sc = fixture.scopePurgePreservesLaterRecreationCase;
    for (const item of sc.existingGenerations) {
      scopeDb
        .prepare("INSERT INTO team_topics (id, generation_id, scope, topic, revision, status, availability, summary, source_ref) VALUES (?, ?, ?, ?, 1, 'current', 'active', 'old', 'doc')")
        .run(`id-${item.generationId}`, item.generationId, sc.scope, item.topic);
    }
    const enumerated = (
      scopeDb.prepare("SELECT DISTINCT generation_id FROM team_topics WHERE scope = ?").all(sc.scope) as { generation_id: string }[]
    ).map((r) => r.generation_id);
    for (const genId of enumerated) purgeGeneration(scopeDb, fixture.workspaceId, genId);

    scopeDb
      .prepare("INSERT INTO team_topics (id, generation_id, scope, topic, revision, status, availability, summary, source_ref) VALUES (?, ?, ?, ?, 1, 'current', 'active', 'new clean', 'doc-new')")
      .run(`id-${sc.recreatedAfterPurge.generationId}`, sc.recreatedAfterPurge.generationId, sc.scope, sc.recreatedAfterPurge.topic);

    for (const genId of enumerated) purgeGeneration(scopeDb, fixture.workspaceId, genId);
    const after = (
      scopeDb.prepare("SELECT generation_id FROM team_topics WHERE scope = ?").all(sc.scope) as { generation_id: string }[]
    ).map((r) => r.generation_id);
    assert.deepEqual(after, [sc.recreatedAfterPurge.generationId]);
    scopeDb.close();
  }

  // 6. Populated outbox crash recovery: lost ack vs uncommitted seq=11, payload conflict, and aborted restore.
  {
    const pc = fixture.populatedOutboxRecoveryCase;
    const recDb = createStagingDb();
    recDb
      .prepare(
        "INSERT INTO team_deletion_frontier (workspace_id, oldest_retained_seq, committed_frontier_seq, restore_fence_epoch, restore_in_progress) VALUES (?, 1, ?, ?, 0)",
      )
      .run(fixture.workspaceId, pc.initialFrontierSeq, pc.initialEpoch);
    // Independent ledger already contains seq 10 (lost ack); does NOT yet contain seq 11.
    recDb
      .prepare(
        "INSERT INTO team_deletion_ledger (workspace_id, ledger_seq, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        pc.lostAckEntry.workspaceId,
        pc.lostAckEntry.ledgerSeq,
        pc.lostAckEntry.generationId,
        pc.lostAckEntry.scopeHash,
        pc.lostAckEntry.targetKind,
        pc.lostAckEntry.purgedAt,
        pc.lostAckEntry.actorHash,
        pc.lostAckEntry.confirmationHash,
      );
    // Snapshot outbox contains BOTH seq 10 (delivered_at=NULL, lost ack) and seq 11 (delivered_at=NULL, uncommitted).
    for (const entry of [pc.lostAckEntry, pc.uncommittedEntry]) {
      recDb
        .prepare(
          "INSERT INTO team_purge_outbox (ledger_seq, workspace_id, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash, fence_epoch, delivered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        )
        .run(
          entry.ledgerSeq,
          entry.workspaceId,
          entry.generationId,
          entry.scopeHash,
          entry.targetKind,
          entry.purgedAt,
          entry.actorHash,
          entry.confirmationHash,
          entry.fenceEpoch,
        );
    }

    const rId = "restore-outbox-1";
    const excl = beginRestore(recDb, fixture.workspaceId, rId);
    assert.equal(excl.fenceEpoch, 2);

    // Direct stale retry of seq 11 at epoch 1 is still fenced.
    assert.throws(
      () => attemptCommitPurgeToLedger(recDb, fixture.workspaceId, pc.uncommittedEntry.ledgerSeq, pc.initialEpoch),
      (err: any) => err.code === "stale_restore_epoch",
    );

    // Reconcile outbox under restore exclusion: seq 10 marked delivered (lost ack), seq 11 committed to ledger (F: 10->11).
    const newFrontier = reconcileOutbox(recDb, fixture.workspaceId, {
      restoreId: rId,
      adoptedEpoch: excl.fenceEpoch,
      nowMs: 1700000500000,
    });
    assert.equal(newFrontier, pc.expectedFrontierAfterReconcile);
    const ackedCount = Number(
      recDb.prepare("SELECT count(*) AS n FROM team_purge_outbox WHERE delivered_at IS NOT NULL").get()!.n,
    );
    assert.equal(ackedCount, 2);

    // Cutover succeeds at updated frontier F' = 11.
    cutoverRestore(recDb, fixture.workspaceId, rId, newFrontier);

    // Next purge allocates AUTOINCREMENT = 12 (no skipped sequence, no out_of_order_seq) and commits cleanly.
    const nextRes = recDb
      .prepare(
        "INSERT INTO team_purge_outbox (workspace_id, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash, fence_epoch, delivered_at) VALUES (?, ?, ?, 'topic_generation', 1700000600000, ?, ?, ?, NULL)",
      )
      .run(
        fixture.workspaceId,
        "gen-after-outbox-recovery-0000-4000-8000-000000000009",
        pc.lostAckEntry.scopeHash,
        pc.lostAckEntry.actorHash,
        pc.lostAckEntry.confirmationHash,
        excl.fenceEpoch,
      );
    assert.equal(Number(nextRes.lastInsertRowid), pc.expectedNextAllocatedSeq);
    const finalFrontier = reconcileOutbox(recDb, fixture.workspaceId, {
      adoptedEpoch: excl.fenceEpoch,
      nowMs: 1700000600001,
    });
    assert.equal(finalFrontier, pc.expectedFrontierAfterNextPurge);
    recDb.close();

    // 6b. Lost-ack payload mismatch fails closed with ledger_conflict.
    const badDb = createStagingDb();
    badDb
      .prepare(
        "INSERT INTO team_deletion_frontier (workspace_id, oldest_retained_seq, committed_frontier_seq, restore_fence_epoch, restore_in_progress) VALUES (?, 1, 10, 1, 0)",
      )
      .run(fixture.workspaceId);
    badDb
      .prepare(
        "INSERT INTO team_deletion_ledger (workspace_id, ledger_seq, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash) VALUES (?, 10, 'gen-real-ledger', ?, 'topic_generation', 1, ?, ?)",
      )
      .run(fixture.workspaceId, pc.lostAckEntry.scopeHash, pc.lostAckEntry.actorHash, pc.lostAckEntry.confirmationHash);
    badDb
      .prepare(
        "INSERT INTO team_purge_outbox (ledger_seq, workspace_id, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash, fence_epoch, delivered_at) VALUES (10, ?, 'gen-diverged-writer', ?, 'topic_generation', 1, ?, ?, 1, NULL)",
      )
      .run(fixture.workspaceId, pc.lostAckEntry.scopeHash, pc.lostAckEntry.actorHash, pc.lostAckEntry.confirmationHash);
    assert.throws(
      () => reconcileOutbox(badDb, fixture.workspaceId, { adoptedEpoch: 1, nowMs: 2 }),
      (err: any) => err.code === "ledger_conflict",
    );
    badDb.close();

    // 6c. Aborted restore releases exclusion while keeping epoch bumped; live primary reconciles and resumes cleanly.
    const abortDb = createStagingDb();
    abortDb
      .prepare(
        "INSERT INTO team_deletion_frontier (workspace_id, oldest_retained_seq, committed_frontier_seq, restore_fence_epoch, restore_in_progress) VALUES (?, 1, 10, 1, 0)",
      )
      .run(fixture.workspaceId);
    abortDb
      .prepare(
        "INSERT INTO team_purge_outbox (ledger_seq, workspace_id, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash, fence_epoch, delivered_at) VALUES (11, ?, ?, ?, 'topic_generation', 1, ?, ?, 1, NULL)",
      )
      .run(
        fixture.workspaceId,
        pc.uncommittedEntry.generationId,
        pc.uncommittedEntry.scopeHash,
        pc.uncommittedEntry.actorHash,
        pc.uncommittedEntry.confirmationHash,
      );
    const abortedExcl = beginRestore(abortDb, fixture.workspaceId, "restore-abort-1");
    abortRestore(abortDb, fixture.workspaceId, "restore-abort-1");
    // Old-epoch retry remains fenced!
    assert.throws(
      () => attemptCommitPurgeToLedger(abortDb, fixture.workspaceId, 11, 1),
      (err: any) => err.code === "stale_restore_epoch",
    );
    // Live primary adopts bumped epoch 2, reconciles uncommitted 11, and commits next purge 12.
    const resumedFrontier = reconcileOutbox(abortDb, fixture.workspaceId, {
      adoptedEpoch: abortedExcl.fenceEpoch,
      nowMs: 1700000700000,
    });
    assert.equal(resumedFrontier, 11);
    const afterResume = abortDb
      .prepare(
        "INSERT INTO team_purge_outbox (workspace_id, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash, fence_epoch, delivered_at) VALUES (?, 'gen-resumed-12', ?, 'topic_generation', 1700000800000, ?, ?, ?, NULL)",
      )
      .run(
        fixture.workspaceId,
        pc.uncommittedEntry.scopeHash,
        pc.uncommittedEntry.actorHash,
        pc.uncommittedEntry.confirmationHash,
        abortedExcl.fenceEpoch,
      );
    assert.equal(Number(afterResume.lastInsertRowid), 12);
    assert.equal(
      reconcileOutbox(abortDb, fixture.workspaceId, { adoptedEpoch: abortedExcl.fenceEpoch, nowMs: 1700000800001 }),
      12,
    );
    abortDb.close();
  }
});
