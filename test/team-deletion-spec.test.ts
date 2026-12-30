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
  if (O > W + 1 || F < W) {
    return { ok: false, error: "incomplete_deletion_ledger" };
  }
  const bySeq = new Map<number, Tombstone>();
  for (const entry of entries) {
    if (entry.workspaceId !== workspaceId || entry.ledgerSeq <= W || entry.ledgerSeq > F) continue;
    const prev = bySeq.get(entry.ledgerSeq);
    if (prev) {
      if (JSON.stringify(prev) !== JSON.stringify(entry)) {
        return { ok: false, error: "ledger_conflict" };
      }
      continue;
    }
    bySeq.set(entry.ledgerSeq, entry);
  }
  const replayed: Tombstone[] = [];
  for (let seq = W + 1; seq <= F; seq++) {
    const entry = bySeq.get(seq);
    if (!entry) {
      return { ok: false, error: seq === F ? "ledger_missing_tail" : "ledger_sequence_gap" };
    }
    replayed.push(entry);
  }
  return { ok: true, replayed };
}

function createStagingDb() {
  const db = new DatabaseSync(":memory:");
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
    CREATE TABLE team_evidence_registry (
      scope TEXT NOT NULL,
      alias TEXT NOT NULL,
      generation_id TEXT NOT NULL,
      PRIMARY KEY (scope, alias)
    );
    CREATE TABLE team_lifecycle_outcomes (
      scope TEXT NOT NULL,
      event_id TEXT NOT NULL,
      generation_id TEXT NOT NULL,
      PRIMARY KEY (scope, event_id, generation_id)
    );
    CREATE TABLE team_purge_outbox (
      ledger_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      generation_id TEXT NOT NULL UNIQUE,
      scope_hash TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      purged_at INTEGER NOT NULL,
      actor_hash TEXT NOT NULL,
      confirmation_hash TEXT NOT NULL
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

function purgeGeneration(db: DatabaseSync, generationId: string) {
  db.prepare("DELETE FROM team_topics WHERE generation_id = ?").run(generationId);
  db.prepare("DELETE FROM team_evidence_registry WHERE generation_id = ?").run(generationId);
  db.prepare("DELETE FROM team_lifecycle_outcomes WHERE generation_id = ?").run(generationId);
}

function countGenerationAcrossAllViews(db: DatabaseSync, generationId: string, priorSeqs: number[]) {
  const topics = Number(db.prepare("SELECT count(*) AS n FROM team_topics WHERE generation_id = ?").get(generationId)!.n);
  const pending = Number(
    db.prepare("SELECT count(*) AS n FROM team_topics WHERE generation_id = ? AND status = 'pending'").get(generationId)!.n,
  );
  const search = priorSeqs.length
    ? Number(
        db
          .prepare(`SELECT count(*) AS n FROM team_search WHERE rowid IN (${priorSeqs.map(() => "?").join(",")})`)
          .get(...priorSeqs)!.n,
      )
    : 0;
  const evidence = Number(
    db.prepare("SELECT count(*) AS n FROM team_evidence_registry WHERE generation_id = ?").get(generationId)!.n,
  );
  const lifecycle = Number(
    db.prepare("SELECT count(*) AS n FROM team_lifecycle_outcomes WHERE generation_id = ?").get(generationId)!.n,
  );
  return { topics, pending, search, evidence, lifecycle };
}

test("deletion recovery ADR SQLite contract model enforces contiguous frontier, opaque tombstones, valid snapshots, no AUTOINCREMENT reuse, and additive backfill", () => {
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
    const mutated = { ...baseTombstone, ...bad.patch };
    assert.equal(validateTombstone(mutated, fixture.forbiddenTombstoneSubstrings), false, `should reject ${bad.case}`);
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
    const holeEntries = hole.seqs.map((seq: number) => ({ ...baseTombstone, ledgerSeq: seq, generationId: `gen-hole-${seq}` }));
    const rh = verifyContiguousCoverage({
      workspaceId: fixture.workspaceId,
      watermarkLedgerSeq: hole.snapshotWatermarkLedgerSeq,
      oldestRetainedSeq: hole.oldestRetainedSeq,
      committedFrontierSeq: hole.committedFrontierSeq,
      entries: holeEntries,
    });
    assert.equal(rh.ok, hole.expectedServeAllowed);
    if (!rh.ok) assert.equal(rh.error, hole.expectedError);

    const tail = fixture.coverageCases.missingTailCase;
    const tailEntries = tail.seqs.map((seq: number) => ({ ...baseTombstone, ledgerSeq: seq, generationId: `gen-tail-${seq}` }));
    const rt = verifyContiguousCoverage({
      workspaceId: fixture.workspaceId,
      watermarkLedgerSeq: tail.snapshotWatermarkLedgerSeq,
      oldestRetainedSeq: tail.oldestRetainedSeq,
      committedFrontierSeq: tail.committedFrontierSeq,
      entries: tailEntries,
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
    if (rd.ok) {
      assert.deepEqual(rd.replayed.map((e) => e.ledgerSeq), dupOk.expectedReplayedSeqs);
    }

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

  // 3. Load valid pre-purge snapshot into real SQLite with UNIQUE index team_current.
  const db = createStagingDb();
  const insertTopic = db.prepare(
    "INSERT INTO team_topics (id, generation_id, scope, topic, revision, status, availability, summary, source_ref) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)",
  );
  for (const r of fixture.snapshot.records as SnapshotRecord[]) {
    insertTopic.run(r.id, r.generationId, r.scope, r.topic, r.revision, r.status, r.summary, r.sourceRef);
  }
  for (const e of fixture.snapshot.evidenceBindings) {
    db.prepare("INSERT INTO team_evidence_registry (scope, alias, generation_id) VALUES (?, ?, ?)").run(
      e.scope,
      e.alias,
      e.generationId,
    );
  }
  for (const o of fixture.snapshot.lifecycleOutcomes) {
    db.prepare("INSERT INTO team_lifecycle_outcomes (scope, event_id, generation_id) VALUES (?, ?, ?)").run(
      o.scope,
      o.eventId,
      o.generationId,
    );
  }

  // Verify contiguous coverage and replay tombstones.
  const coverage = verifyContiguousCoverage({
    workspaceId: fixture.workspaceId,
    watermarkLedgerSeq: fixture.snapshot.watermarkLedgerSeq,
    oldestRetainedSeq: fixture.ledger.oldestRetainedSeq,
    committedFrontierSeq: fixture.ledger.committedFrontierSeq,
    entries: fixture.ledger.entries,
  });
  assert.equal(coverage.ok, true);
  assert.deepEqual(
    coverage.replayed.map((e) => e.ledgerSeq),
    fixture.expectedAfterRestore.replayedLedgerSeqs,
  );

  // Record pre-purge rowids so FTS exclusion checks test the actual deleted rowids.
  const excludedSeqs = new Map<string, number[]>();
  for (const excluded of fixture.expectedAfterRestore.excludedGenerationIds as string[]) {
    const seqs = (
      db.prepare("SELECT seq FROM team_topics WHERE generation_id = ?").all(excluded) as { seq: number }[]
    ).map((r) => r.seq);
    excludedSeqs.set(excluded, seqs);
  }

  for (const tombstone of coverage.replayed) {
    purgeGeneration(db, tombstone.generationId);
  }
  rebuildSearch(db);

  // Confirm zero rows survive in search, history, pending, export, evidence registry, or lifecycle outcomes.
  for (const excluded of fixture.expectedAfterRestore.excludedGenerationIds as string[]) {
    const counts = countGenerationAcrossAllViews(db, excluded, excludedSeqs.get(excluded) ?? []);
    const allExcluded =
      counts.topics === 0 &&
      counts.pending === 0 &&
      counts.search === 0 &&
      counts.evidence === 0 &&
      counts.lifecycle === 0;
    assert.equal(allExcluded, fixture.expectedAfterRestore.excludedFromSearchHistoryExport);
    assert.equal(allExcluded, true, `generation ${excluded} survived: ${JSON.stringify(counts)}`);
  }
  assert.equal(Number(db.prepare("SELECT count(*) AS n FROM team_search WHERE team_search MATCH 'Confidential'").get()!.n), 0);

  // Model recreation separately AFTER restore as gen-2; re-checking gen-1 tombstone must preserve gen-2 and gen-3.
  const rec = fixture.recreationAfterRestore as SnapshotRecord;
  insertTopic.run(rec.id, rec.generationId, rec.scope, rec.topic, rec.revision, rec.status, rec.summary, rec.sourceRef);
  for (const tombstone of coverage.replayed) {
    purgeGeneration(db, tombstone.generationId);
  }
  rebuildSearch(db);

  const survivingGens = (db.prepare("SELECT DISTINCT generation_id FROM team_topics ORDER BY generation_id").all() as { generation_id: string }[]).map(
    (r) => r.generation_id,
  );
  assert.deepEqual(survivingGens, [...fixture.expectedAfterRestore.survivingGenerationIds].sort());

  // 4. Advance sqlite_sequence to committedFrontierSeq so a second purge allocates F + 1 (never reusing 11).
  db.prepare(
    "INSERT INTO team_purge_outbox (ledger_seq, workspace_id, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash) VALUES (?, ?, ?, ?, 'topic_generation', 1700000200000, ?, ?)",
  ).run(
    fixture.ledger.committedFrontierSeq,
    fixture.workspaceId,
    "gen-frontier-sentinel-0000-4000-8000-000000000000",
    baseTombstone.scopeHash,
    baseTombstone.actorHash,
    baseTombstone.confirmationHash,
  );
  const nextPurge = db
    .prepare(
      "INSERT INTO team_purge_outbox (workspace_id, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash) VALUES (?, ?, ?, 'topic_generation', 1700000300000, ?, ?)",
    )
    .run(
      fixture.workspaceId,
      "gen-second-purge-0000-4000-8000-000000000001",
      baseTombstone.scopeHash,
      baseTombstone.actorHash,
      baseTombstone.confirmationHash,
    );
  assert.equal(Number(nextPurge.lastInsertRowid), fixture.expectedAfterRestore.nextPurgeAllocatedSeq);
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
    for (const genId of enumerated) purgeGeneration(scopeDb, genId);

    // Recreate topic in same scope after purge.
    scopeDb
      .prepare("INSERT INTO team_topics (id, generation_id, scope, topic, revision, status, availability, summary, source_ref) VALUES (?, ?, ?, ?, 1, 'current', 'active', 'new clean', 'doc-new')")
      .run(`id-${sc.recreatedAfterPurge.generationId}`, sc.recreatedAfterPurge.generationId, sc.scope, sc.recreatedAfterPurge.topic);

    // Replay enumerated scope tombstones again; recreated generation survives.
    for (const genId of enumerated) purgeGeneration(scopeDb, genId);
    const after = (
      scopeDb.prepare("SELECT generation_id FROM team_topics WHERE scope = ?").all(sc.scope) as { generation_id: string }[]
    ).map((r) => r.generation_id);
    assert.deepEqual(after, [sc.recreatedAfterPurge.generationId]);
    scopeDb.close();
  }

  // 6. Additive backfill migration for populated legacy team_topics table without generation_id.
  {
    const legacy = new DatabaseSync(":memory:");
    legacy.exec(`
      CREATE TABLE team_topics (seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, topic TEXT NOT NULL, revision INTEGER NOT NULL);
      INSERT INTO team_topics (scope, topic, revision) VALUES ('project/fern', 'a', 1), ('project/fern', 'a', 2), ('project/fern', 'b', 1);
      ALTER TABLE team_topics ADD COLUMN generation_id TEXT;
    `);
    const pairs = legacy.prepare("SELECT DISTINCT scope, topic FROM team_topics WHERE generation_id IS NULL").all() as {
      scope: string;
      topic: string;
    }[];
    pairs.forEach((p, idx) => {
      legacy
        .prepare("UPDATE team_topics SET generation_id = ? WHERE scope = ? AND topic = ? AND generation_id IS NULL")
        .run(`gen-backfill-${idx}`, p.scope, p.topic);
    });
    legacy.exec(`
      CREATE TRIGGER team_topics_require_gen_insert
      BEFORE INSERT ON team_topics WHEN new.generation_id IS NULL OR new.generation_id = ''
      BEGIN SELECT RAISE(ABORT, 'generation_id required'); END;
    `);
    const revGens = (
      legacy.prepare("SELECT generation_id FROM team_topics WHERE scope='project/fern' AND topic='a'").all() as {
        generation_id: string;
      }[]
    ).map((r) => r.generation_id);
    assert.equal(revGens[0], revGens[1]);
    assert.ok(revGens[0]);
    assert.throws(
      () => legacy.prepare("INSERT INTO team_topics (scope, topic, revision, generation_id) VALUES ('project/fern', 'c', 1, NULL)").run(),
      /generation_id required/,
    );
    legacy.close();
  }
});
