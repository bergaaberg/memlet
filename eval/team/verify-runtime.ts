// Run: node eval/team/verify-runtime.ts
// Exercises the supported/unsupported runtime matrix, deletion recovery fixture across
// real independent file-backed SQLite databases, embedded independence, lifecycle write
// counts, and 10,000-topic WAL scale metrics (#23).
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { fromD1, fromDurableObject, fromNodeSqlite, memlet, migrate, type Sql } from "../../src/index.ts";
import {
  migrateTeam,
  rebuildTeamIndex,
  team,
  TeamError,
  type Key,
  type Policy,
  type Principal,
  type Right,
  type TeamDatabase,
} from "../../src/team/index.ts";
import { teamHttpClient, teamHttpHandler } from "../../src/team/http.ts";
import {
  applyFileEvent,
  applyTrackerEvent,
  archiveExpiredEpisodes,
  registerEvidence,
  reverifyTopic,
} from "../../src/team/lifecycle.ts";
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
} from "../../src/team/maintenance.ts";
import { approve, conformance, draft, key } from "./conformance.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..", "..");
const fixturePath = join(__dirname, "fixtures", "deletion-recovery.json");

const makePolicy = (grants: Record<string, Right[]>): Policy => ({
  allows: (_p, scope, right) => (grants[scope] ?? []).includes(right),
  evidence: () => true,
});

function expectTeamError(fn: () => unknown, code: TeamError["code"]) {
  assert.throws(fn, (err: unknown) => err instanceof TeamError && err.code === code);
}

function expectRecoveryError(fn: () => unknown, code: RecoveryError["code"]) {
  assert.throws(fn, (err: unknown) => err instanceof RecoveryError && err.code === code);
}

function seedLegacyPreview(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE team_topics (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL, topic TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL,
      sourceScope TEXT NOT NULL, ref TEXT NOT NULL,
      author TEXT NOT NULL, client TEXT NOT NULL, request TEXT NOT NULL,
      created INTEGER NOT NULL, base INTEGER NOT NULL, revision INTEGER,
      status TEXT NOT NULL CHECK(status IN ('pending','rejected','current','superseded')),
      reviewer TEXT, reason TEXT, reviewed INTEGER,
      UNIQUE(scope, author, client, request),
      UNIQUE(scope, topic, revision)
    );
    CREATE UNIQUE INDEX team_current ON team_topics(scope,topic) WHERE status='current';
    CREATE VIRTUAL TABLE team_search USING fts5(topic,summary);
    CREATE TRIGGER team_insert AFTER INSERT ON team_topics WHEN new.status='current'
    BEGIN INSERT INTO team_search(rowid,topic,summary) VALUES(new.seq,new.topic,new.summary); END;
    INSERT INTO team_topics (id,scope,topic,kind,summary,sourceScope,ref,author,client,request,created,base,revision,status,reviewer,reason,reviewed)
    VALUES
      ('leg-1','project/fern','db/legacy','decision','Old legacy summary.','project/fern','pr/1','ana','cli','r1',1,0,1,'superseded','mod','ok',2),
      ('leg-2','project/fern','db/legacy','decision','New legacy summary.','project/fern','pr/1','ana','cli','r2',3,1,2,'current','mod','ok',4);
  `);
}

async function runConcurrentRace(dbPath: string, journalMode: "DELETE" | "WAL") {
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=${journalMode}; PRAGMA busy_timeout=5000;`);
  migrateTeam(db);
  const full = makePolicy({ [key.scope]: ["read", "propose", "approve"] });
  const w = team(db, { actor: "seed", client: "host" }, full);
  const p1 = w.propose({ ...draft, request: "race-a", summary: "Option A wins." });
  const p2 = w.propose({ ...draft, request: "race-b", summary: "Option B wins." });
  db.close();

  const barrier = new Int32Array(new SharedArrayBuffer(4));
  const raceFile = join(__dirname, "race.ts");
  const outcomes = await Promise.all(
    [
      { actor: "rev-a", review: approve(p1) },
      { actor: "rev-b", review: approve(p2) },
    ].map(
      ({ actor, review }) =>
        new Promise<string>((resolveWorker, rejectWorker) => {
          const worker = new Worker(raceFile, { workerData: { path: dbPath, actor, review, barrier } });
          worker.once("message", (msg) => resolveWorker(String(msg)));
          worker.once("error", rejectWorker);
        }),
    ),
  );
  outcomes.sort();
  assert.deepEqual(outcomes, ["conflict", "current"]);

  const checkDb = new DatabaseSync(dbPath);
  checkDb.exec("PRAGMA busy_timeout=5000;");
  rebuildTeamIndex(checkDb);
  const reader = team(checkDb, { actor: "reader", client: "host" }, full);
  const current = reader.get(key);
  assert.equal(current.revision, 1);
  assert.deepEqual(
    reader.search({ scopes: [key.scope], query: key.topic }).results.map((h) => h.id),
    [current.id],
  );
  checkDb.close();
  return outcomes;
}

export async function verifySupportedMatrix() {
  const dir = mkdtempSync(join(tmpdir(), "memlet-m6-matrix-"));
  const results: { mode: string; migration: string; conformance: string; race: string[] }[] = [];
  try {
    for (const mode of ["DELETE", "WAL"] as const) {
      const dbPath = join(dir, `team-${mode.toLowerCase()}.sqlite`);
      let db = new DatabaseSync(dbPath);
      db.exec(`PRAGMA journal_mode=${mode}; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;`);
      seedLegacyPreview(db);
      migrateTeam(db);
      migrateTeam(db);

      const gens = db
        .prepare("SELECT generation_id FROM team_topics WHERE scope='project/fern' AND topic='db/legacy' ORDER BY seq")
        .all() as { generation_id: string }[];
      assert.equal(gens.length, 2);
      assert.equal(gens[0]!.generation_id, gens[1]!.generation_id);
      assert.equal(
        team(db, { actor: "r", client: "c" }, makePolicy({ "project/fern": ["read"] })).get({
          scope: "project/fern",
          topic: "db/legacy",
        }).summary,
        "New legacy summary.",
      );

      db.close();

      // Run conformance on a clean migrated DB in the same journal mode so legacy fixture rows cannot collide with FTS assertions.
      const confPath = join(dir, `conf-${mode.toLowerCase()}.sqlite`);
      let confDb = new DatabaseSync(confPath);
      confDb.exec(`PRAGMA journal_mode=${mode}; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;`);
      migrateTeam(confDb);

      let revoked = false;
      await conformance({
        connect: (role) =>
          team(
            confDb,
            { actor: role, client: `matrix-${mode}-${role}` },
            {
              allows: (_, s, right) =>
                role === "reader"
                  ? !revoked && s === key.scope && right === "read"
                  : right === "read" || right === (role === "writer" ? "propose" : "approve"),
              evidence: () => true,
            },
          ),
        restart() {
          confDb.close();
          confDb = new DatabaseSync(confPath);
          confDb.exec(`PRAGMA journal_mode=${mode}; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;`);
          rebuildTeamIndex(confDb);
        },
        revoke() {
          revoked = true;
        },
      });
      confDb.close();

      const racePath = join(dir, `race-${mode.toLowerCase()}.sqlite`);
      const race = await runConcurrentRace(racePath, mode);
      results.push({ mode, migration: "pass", conformance: "pass", race });
    }

    // Authenticated HTTP adapter over WAL file-backed SQLite.
    const httpPath = join(dir, "http-wal.sqlite");
    let httpDb = new DatabaseSync(httpPath);
    httpDb.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
    migrateTeam(httpDb);
    let revoked = false;
    const handler = teamHttpHandler((req) => {
      const auth = req.headers.get("authorization");
      const role = (["writer", "reviewer", "reader"] as const).find((r) => auth === `Bearer tok-${r}`);
      if (!role) return null;
      return team(
        httpDb,
        { actor: role, client: `http-${role}` },
        {
          allows: (_, s, right) =>
            role === "reader"
              ? !revoked && s === key.scope && right === "read"
              : right === "read" || right === (role === "writer" ? "propose" : "approve"),
          evidence: () => true,
        },
      );
    });
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const resp = await handler(
        new Request(`http://127.0.0.1${req.url}`, {
          method: req.method,
          headers: { "content-type": req.headers["content-type"] ?? "", authorization: req.headers.authorization ?? "" },
          body: req.method === "POST" ? Buffer.concat(chunks) : undefined,
        }),
      );
      res.writeHead(resp.status, Object.fromEntries(resp.headers.entries()));
      res.end(await resp.text());
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      await conformance({
        connect: (role) => teamHttpClient({ baseUrl, headers: { authorization: `Bearer tok-${role}` } }),
        restart() {
          httpDb.close();
          httpDb = new DatabaseSync(httpPath);
          httpDb.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
          rebuildTeamIndex(httpDb);
        },
        revoke() {
          revoked = true;
        },
      });
      results.push({ mode: "HTTP+WAL", migration: "pass", conformance: "pass", race: ["serialized-by-host"] });
    } finally {
      server.closeAllConnections();
      server.close();
      httpDb.close();
    }
    return results;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function verifyUnsupportedMatrix() {
  const checked: { backend: string; error: string; ddlExecuted: boolean }[] = [];

  const d1Sql = fromD1({
    prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }) }) }),
  });
  expectTeamError(() => migrateTeam(d1Sql as unknown as TeamDatabase), "unsupported");
  checked.push({ backend: "cloudflare-d1 (fromD1)", error: "unsupported", ddlExecuted: false });

  const doSql = fromDurableObject({
    exec: () => ({ toArray: () => [] }),
  });
  expectTeamError(() => migrateTeam(doSql as unknown as TeamDatabase), "unsupported");
  checked.push({ backend: "cloudflare-durable-object (fromDurableObject)", error: "unsupported", ddlExecuted: false });

  const nodeSql = fromNodeSqlite({
    prepare: () => ({ all: () => [] }),
  });
  expectTeamError(() => migrateTeam(nodeSql as unknown as TeamDatabase), "unsupported");
  checked.push({ backend: "embedded-sql (fromNodeSqlite)", error: "unsupported", ddlExecuted: false });

  let execCalls = 0;
  const noFts5: TeamDatabase = {
    exec: () => {
      execCalls++;
    },
    prepare: () => ({
      all: () => [],
      run: () => ({}),
    }),
  };
  expectTeamError(() => migrateTeam(noFts5), "unsupported");
  assert.equal(execCalls, 0);
  checked.push({ backend: "sqlite-without-fts5", error: "unsupported", ddlExecuted: false });

  return checked;
}

type RecoveryFixture = {
  workspaceId: string;
  forbiddenTombstoneSubstrings: string[];
  snapshot: {
    watermarkLedgerSeq: number;
    hasStableGenerationIds: boolean;
    records: {
      id: string;
      generationId: string;
      scope: string;
      topic: string;
      revision: number;
      status: "current" | "superseded" | "pending" | "rejected";
      summary: string;
      sourceRef: string;
    }[];
    registry: {
      workspace: string;
      scope: string;
      alias: string;
      sourceType: "issue" | "pr" | "file";
      repoId: string;
      sourceId: string | null;
      path: string | null;
      sourceRev: string | null;
      priorAlias: string | null;
      created: number;
    }[];
    topicWatermarks: {
      workspace: string;
      scope: string;
      generationId: string;
      effectiveEvidenceAlias: string | null;
      lastSourceSeq: number;
    }[];
    lifecycleEvents: { workspace: string; scope: string; eventId: string; payloadHash: string }[];
    lifecycleOutcomes: {
      workspace: string;
      scope: string;
      eventId: string;
      generationId: string;
      freshEvidenceAlias: string | null;
    }[];
    evidenceWatermarks: {
      workspace: string;
      scope: string;
      alias: string;
      affectedKind: "working" | "procedure";
      lastSourceSeq: number;
    }[];
  };
  recreationAfterRestore: {
    id: string;
    generationId: string;
    scope: string;
    topic: string;
    revision: number;
    status: "current";
    summary: string;
    sourceRef: string;
  };
  ledger: {
    oldestRetainedSeq: number;
    committedFrontierSeq: number;
    entries: {
      ledgerSeq: number;
      workspaceId: string;
      generationId: string;
      scopeHash: string;
      targetKind: "topic_generation" | "scope";
      purgedAt: number;
      actorHash: string;
      confirmationHash: string;
    }[];
  };
  expectedAfterRestore: {
    replayedLedgerSeqs: number[];
    survivingAliases: string[];
    deletedAliases: string[];
    survivingEventIds: string[];
    deletedEventIds: string[];
    nextPurgeAllocatedSeq: number;
  };
  coverageCases: {
    truncatedLowerBoundCase: {
      snapshotWatermarkLedgerSeq: number;
      oldestRetainedSeq: number;
      committedFrontierSeq: number;
      expectedError: RecoveryError["code"];
    };
    missingMiddleHoleCase: {
      snapshotWatermarkLedgerSeq: number;
      oldestRetainedSeq: number;
      committedFrontierSeq: number;
      seqs: number[];
      expectedError: RecoveryError["code"];
    };
    missingTailCase: {
      snapshotWatermarkLedgerSeq: number;
      oldestRetainedSeq: number;
      committedFrontierSeq: number;
      seqs: number[];
      expectedError: RecoveryError["code"];
    };
    duplicateConflictingEntryCase: {
      snapshotWatermarkLedgerSeq: number;
      oldestRetainedSeq: number;
      committedFrontierSeq: number;
      expectedError: RecoveryError["code"];
    };
  };
  scopePurgePreservesLaterRecreationCase: {
    scope: string;
    existingGenerations: { generationId: string; topic: string }[];
    recreatedAfterPurge: { generationId: string; topic: string };
  };
  populatedOutboxRecoveryCase: {
    initialFrontierSeq: number;
    initialEpoch: number;
    lostAckEntry: {
      ledgerSeq: number;
      workspaceId: string;
      generationId: string;
      scopeHash: string;
      targetKind: "topic_generation" | "scope";
      purgedAt: number;
      actorHash: string;
      confirmationHash: string;
      fenceEpoch: number;
    };
    uncommittedEntry: {
      ledgerSeq: number;
      workspaceId: string;
      generationId: string;
      scopeHash: string;
      targetKind: "topic_generation" | "scope";
      purgedAt: number;
      actorHash: string;
      confirmationHash: string;
      fenceEpoch: number;
    };
    expectedFrontierAfterReconcile: number;
    expectedNextAllocatedSeq: number;
    expectedFrontierAfterNextPurge: number;
  };
};

export function verifyDeletionRecoveryFromFixture() {
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as RecoveryFixture;
  const dir = mkdtempSync(join(tmpdir(), "memlet-m6-recovery-"));
  const admin: Principal = { actor: "ops-admin", client: "runbook" };
  const writer: Principal = { actor: "ana", client: "cli" };
  const mod: Principal = { actor: "mod", client: "cli" };
  const full = makePolicy({
    "project/fern": ["read", "propose", "approve", "admin", "automate"],
    "project/pine": ["read", "propose", "approve", "admin", "automate"],
  });

  try {
    // 3a. Fixture replay + recreation + #50 FK-safe derived cleanup across separate files.
    const stagingPath = join(dir, "staging-a.sqlite");
    const ledgerPath = join(dir, "ledger-a.sqlite");
    const staging = new DatabaseSync(stagingPath);
    staging.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    migrateTeam(staging);
    const ledger = new DatabaseSync(ledgerPath);
    ledger.exec("PRAGMA journal_mode=WAL;");
    migrateDeletionLedger(ledger);

    for (const r of fixture.snapshot.records) {
      const isPending = r.status === "pending";
      staging
        .prepare(
          `INSERT INTO team_topics
          (id,generation_id,scope,topic,kind,summary,sourceScope,ref,author,client,request,created,base,revision,status,reviewer,reason,reviewed)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          r.id,
          r.generationId,
          r.scope,
          r.topic,
          "decision",
          r.summary,
          r.scope,
          r.sourceRef,
          "ana",
          "cli",
          `req-${r.id}`,
          1700000000000,
          isPending ? r.revision : r.revision - 1,
          isPending ? null : r.revision,
          r.status,
          isPending ? null : "mod",
          isPending ? null : "ok",
          isPending ? null : 1700000000500,
        );
    }
    for (const e of fixture.snapshot.registry) {
      staging
        .prepare(
          `INSERT INTO team_evidence_registry
          (workspace,scope,alias,source_type,repo_id,source_id,path,source_rev,prior_alias,created)
          VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(e.workspace, e.scope, e.alias, e.sourceType, e.repoId, e.sourceId, e.path, e.sourceRev, e.priorAlias, e.created);
    }
    for (const wm of fixture.snapshot.topicWatermarks) {
      staging
        .prepare(
          `INSERT INTO team_topic_watermarks
          (workspace,scope,generation_id,effective_evidence_alias,effective_evidence_revision,last_source_seq,last_verified_rev,updated_at)
          VALUES (?,?,?,?,1,?,NULL,1700000006000)`,
        )
        .run(wm.workspace, wm.scope, wm.generationId, wm.effectiveEvidenceAlias, wm.lastSourceSeq);
    }
    for (const ev of fixture.snapshot.lifecycleEvents) {
      staging
        .prepare(
          `INSERT INTO team_lifecycle_events
          (workspace,scope,event_id,payload_hash,event_type,actor,observed_at,applied_at)
          VALUES (?,?,?,?,'file_changed','bot',1700000005000,1700000006000)`,
        )
        .run(ev.workspace, ev.scope, ev.eventId, ev.payloadHash);
    }
    for (const o of fixture.snapshot.lifecycleOutcomes) {
      staging
        .prepare(
          `INSERT INTO team_lifecycle_outcomes
          (workspace,scope,event_id,generation_id,revision,outcome,new_availability,fresh_evidence_alias)
          VALUES (?,?,?,?,1,'applied','active',?)`,
        )
        .run(o.workspace, o.scope, o.eventId, o.generationId, o.freshEvidenceAlias);
    }
    for (const ew of fixture.snapshot.evidenceWatermarks) {
      staging
        .prepare(
          `INSERT INTO team_evidence_watermarks
          (workspace,scope,alias,affected_kind,last_event_type,last_source_seq,retired,non_seq_dirty,updated_at)
          VALUES (?,?,?,?,'observed',?,0,0,1700000006000)`,
        )
        .run(ew.workspace, ew.scope, ew.alias, ew.affectedKind, ew.lastSourceSeq);
    }

    ledger
      .prepare(
        `INSERT INTO team_deletion_frontier
        (workspace_id,oldest_retained_seq,committed_frontier_seq,restore_fence_epoch,restore_in_progress,active_restore_id)
        VALUES (?,?,?,0,0,NULL)`,
      )
      .run(fixture.workspaceId, fixture.ledger.oldestRetainedSeq, fixture.ledger.committedFrontierSeq);
    for (const le of fixture.ledger.entries) {
      ledger
        .prepare(
          `INSERT INTO team_deletion_ledger
          (workspace_id,ledger_seq,generation_id,scope_hash,target_kind,purged_at,actor_hash,confirmation_hash)
          VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(
          le.workspaceId,
          le.ledgerSeq,
          le.generationId,
          le.scopeHash,
          le.targetKind,
          le.purgedAt,
          le.actorHash,
          le.confirmationHash,
        );
    }
    const rawLedger = JSON.stringify(ledger.prepare("SELECT * FROM team_deletion_ledger").all());
    for (const forbidden of fixture.forbiddenTombstoneSubstrings) {
      assert.ok(!rawLedger.includes(forbidden), `forbidden tombstone substring leaked: ${forbidden}`);
    }

    const handleA = beginRestore(ledger, fixture.workspaceId, "rst-fixture-a");
    const replayA = replayDeletionLedger(staging, ledger, handleA, fixture.snapshot.watermarkLedgerSeq);
    assert.deepEqual(replayA.replayedSeqs, fixture.expectedAfterRestore.replayedLedgerSeqs);
    cutoverRestore(ledger, handleA, replayA.finalFrontierSeq);

    // Insert clean recreation with distinct generation ID.
    const rec = fixture.recreationAfterRestore;
    staging
      .prepare(
        `INSERT INTO team_topics
        (id,generation_id,scope,topic,kind,summary,sourceScope,ref,author,client,request,created,base,revision,status,reviewer,reason,reviewed)
        VALUES (?,?,?,?,'decision',?,?,?,'ana','cli','req-rec',1700000200000,0,1,'current','mod','ok',1700000200100)`,
      )
      .run(rec.id, rec.generationId, rec.scope, rec.topic, rec.summary, rec.scope, rec.sourceRef);
    rebuildTeamIndex(staging);

    const survivingAliases = (
      staging.prepare("SELECT alias FROM team_evidence_registry ORDER BY alias").all() as { alias: string }[]
    ).map((x) => x.alias);
    assert.deepEqual(survivingAliases, fixture.expectedAfterRestore.survivingAliases);
    for (const dead of fixture.expectedAfterRestore.deletedAliases) {
      assert.ok(!survivingAliases.includes(dead));
    }
    const survivingEvents = (
      staging.prepare("SELECT event_id FROM team_lifecycle_events ORDER BY event_id").all() as { event_id: string }[]
    ).map((x) => x.event_id);
    assert.deepEqual(survivingEvents, fixture.expectedAfterRestore.survivingEventIds);
    for (const dead of fixture.expectedAfterRestore.deletedEventIds) {
      assert.ok(!survivingEvents.includes(dead));
    }

    const reader = team(staging, mod, full);
    assert.equal(reader.get({ scope: "project/fern", topic: "db/moves" }).id, rec.id);
    assert.equal(reader.search({ scopes: ["project/fern"], query: "Confidential" }).results.length, 0);
    assert.deepEqual(
      reader.history({ scope: "project/fern", topic: "db/moves" }).map((r) => r.id),
      [rec.id],
    );
    assert.deepEqual(reader.listPending({ scope: "project/fern" }), []);
    const exp = exportScope(staging, admin, full, { workspace: fixture.workspaceId, scope: "project/fern" });
    assert.ok(!JSON.stringify(exp).includes("Confidential"));

    const nextPurge = purgeKnowledge(staging, admin, full, {
      workspace: fixture.workspaceId,
      scope: "project/fern",
      requestId: "req-next-12",
      target: { kind: "topic", topic: "db/moves" },
      confirmation: "purge:project/fern:db/moves",
      fenceEpoch: handleA.fenceEpoch,
    });
    assert.deepEqual(nextPurge.outboxSeqs, [fixture.expectedAfterRestore.nextPurgeAllocatedSeq]);
    assert.equal(relayPurgeOutbox(staging, ledger, fixture.workspaceId).committedFrontierSeq, 12);

    // Verify exact post-cutover runbook restart sequence: reload activeFenceEpoch from frontier and pass it to purgeKnowledge.
    staging.close();
    ledger.close();
    const restartedStaging = new DatabaseSync(stagingPath);
    restartedStaging.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
    const restartedLedger = new DatabaseSync(ledgerPath);
    restartedLedger.exec("PRAGMA journal_mode=WAL;");
    const activeEpoch = Number(
      (restartedLedger.prepare("SELECT restore_fence_epoch FROM team_deletion_frontier WHERE workspace_id=?").get(fixture.workspaceId) as { restore_fence_epoch: number }).restore_fence_epoch,
    );
    assert.equal(activeEpoch, handleA.fenceEpoch);

    // Omitting fenceEpoch (default 0, deposed writer) fails ordinary relay with stale_restore_epoch.
    const rw = team(restartedStaging, writer, full);
    const rr = team(restartedStaging, mod, full);
    rr.review(approve(rw.propose({ ...draft, request: "ep-dep", topic: "ops/deposed", summary: "Deposed check." })));
    purgeKnowledge(restartedStaging, admin, full, {
      workspace: fixture.workspaceId,
      scope: "project/fern",
      requestId: "req-deposed-13",
      target: { kind: "topic", topic: "ops/deposed" },
      confirmation: "purge:project/fern:ops/deposed",
      // intentionally omitted -> defaults to fenceEpoch: 0
    });
    expectRecoveryError(() => relayPurgeOutbox(restartedStaging, restartedLedger, fixture.workspaceId), "stale_restore_epoch");
    // Primary explicitly adopts activeEpoch for that stale row, then subsequent purges passing activeEpoch relay cleanly without adoptedEpoch.
    assert.equal(
      relayPurgeOutbox(restartedStaging, restartedLedger, fixture.workspaceId, { adoptedEpoch: activeEpoch }).committedFrontierSeq,
      13,
    );
    rr.review(approve(rw.propose({ ...draft, request: "ep-ok", topic: "ops/after-cutover", summary: "Post cutover check." })));
    purgeKnowledge(restartedStaging, admin, full, {
      workspace: fixture.workspaceId,
      scope: "project/fern",
      requestId: "req-after-cutover-14",
      target: { kind: "topic", topic: "ops/after-cutover" },
      confirmation: "purge:project/fern:ops/after-cutover",
      fenceEpoch: activeEpoch,
    });
    assert.equal(relayPurgeOutbox(restartedStaging, restartedLedger, fixture.workspaceId).committedFrontierSeq, 14);
    restartedStaging.close();
    restartedLedger.close();

    // 3b. Populated outbox reconciliation (lost ack seq 10 + uncommitted seq 11).
    const ob = fixture.populatedOutboxRecoveryCase;
    const stB = new DatabaseSync(join(dir, "staging-b.sqlite"));
    stB.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    migrateTeam(stB);
    const ldB = new DatabaseSync(join(dir, "ledger-b.sqlite"));
    ldB.exec("PRAGMA journal_mode=WAL;");
    migrateDeletionLedger(ldB);

    ldB
      .prepare(
        `INSERT INTO team_deletion_frontier
        (workspace_id,oldest_retained_seq,committed_frontier_seq,restore_fence_epoch,restore_in_progress,active_restore_id)
        VALUES (?,1,?,?,0,NULL)`,
      )
      .run(fixture.workspaceId, ob.initialFrontierSeq, ob.initialEpoch);
    ldB
      .prepare(
        `INSERT INTO team_deletion_ledger
        (workspace_id,ledger_seq,generation_id,scope_hash,target_kind,purged_at,actor_hash,confirmation_hash)
        VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        ob.lostAckEntry.workspaceId,
        ob.lostAckEntry.ledgerSeq,
        ob.lostAckEntry.generationId,
        ob.lostAckEntry.scopeHash,
        ob.lostAckEntry.targetKind,
        ob.lostAckEntry.purgedAt,
        ob.lostAckEntry.actorHash,
        ob.lostAckEntry.confirmationHash,
      );
    for (const entry of [ob.lostAckEntry, ob.uncommittedEntry]) {
      stB
        .prepare(
          `INSERT INTO team_purge_outbox
          (ledger_seq,workspace_id,generation_id,scope_hash,target_kind,purged_at,actor_hash,confirmation_hash,fence_epoch,delivered_at)
          VALUES (?,?,?,?,?,?,?,?,?,NULL)`,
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

    const handleB = beginRestore(ldB, fixture.workspaceId, "rst-outbox");
    const replayB = replayDeletionLedger(stB, ldB, handleB, ob.initialFrontierSeq);
    assert.equal(replayB.finalFrontierSeq, ob.expectedFrontierAfterReconcile);
    cutoverRestore(ldB, handleB, replayB.finalFrontierSeq);

    const bw = team(stB, writer, full);
    const br = team(stB, mod, full);
    const bRec = br.review(
      approve(bw.propose({ ...draft, request: "b-rec", topic: "ops/b", summary: "B record." })),
    );
    const bp = purgeKnowledge(stB, admin, full, {
      workspace: fixture.workspaceId,
      scope: "project/fern",
      requestId: "req-b-12",
      target: { kind: "topic", topic: "ops/b" },
      confirmation: "purge:project/fern:ops/b",
      fenceEpoch: handleB.fenceEpoch,
    });
    assert.ok(bRec.id);
    assert.deepEqual(bp.outboxSeqs, [ob.expectedNextAllocatedSeq]);
    assert.equal(
      relayPurgeOutbox(stB, ldB, fixture.workspaceId).committedFrontierSeq,
      ob.expectedFrontierAfterNextPurge,
    );

    // 3c. Failed cutover & retry + aborted restore.
    const handleC = beginRestore(ldB, fixture.workspaceId, "rst-cutover-fail");
    // Simulate unexpected frontier advance to 13 before cutover.
    ldB
      .prepare(
        `INSERT INTO team_deletion_ledger
        (workspace_id,ledger_seq,generation_id,scope_hash,target_kind,purged_at,actor_hash,confirmation_hash)
        VALUES (?,13,'gen-adv',?,'topic_generation',1700000300000,?,?)`,
      )
      .run(
        fixture.workspaceId,
        ob.lostAckEntry.scopeHash,
        ob.lostAckEntry.actorHash,
        ob.lostAckEntry.confirmationHash,
      );
    ldB
      .prepare("UPDATE team_deletion_frontier SET committed_frontier_seq=13 WHERE workspace_id=?")
      .run(fixture.workspaceId);
    expectRecoveryError(() => cutoverRestore(ldB, handleC, 12), "frontier_advanced_before_cutover");
    const retryHandleC = { ...handleC, committedFrontierSeq: 13 };
    const replayC = replayDeletionLedger(stB, ldB, retryHandleC, 12);
    assert.deepEqual(replayC.replayedSeqs, [13]);
    cutoverRestore(ldB, retryHandleC, 13);

    // Aborted restore keeps epoch monotonically bumped; stale epoch fails, adopted succeeds.
    const handleAbort = beginRestore(ldB, fixture.workspaceId, "rst-abort");
    const staleTopic = br.review(
      approve(bw.propose({ ...draft, request: "ab-1", topic: "ops/ab", summary: "Abort test." })),
    );
    assert.ok(staleTopic.id);
    purgeKnowledge(stB, admin, full, {
      workspace: fixture.workspaceId,
      scope: "project/fern",
      requestId: "req-ab-14",
      target: { kind: "topic", topic: "ops/ab" },
      confirmation: "purge:project/fern:ops/ab",
      fenceEpoch: handleC.fenceEpoch, // stale epoch
    });
    abortRestore(ldB, handleAbort);
    const frontierAfterAbort = ldB
      .prepare("SELECT restore_in_progress, restore_fence_epoch FROM team_deletion_frontier WHERE workspace_id=?")
      .get(fixture.workspaceId) as { restore_in_progress: number; restore_fence_epoch: number };
    assert.equal(frontierAfterAbort.restore_in_progress, 0);
    assert.equal(frontierAfterAbort.restore_fence_epoch, handleAbort.fenceEpoch);
    expectRecoveryError(() => relayPurgeOutbox(stB, ldB, fixture.workspaceId), "stale_restore_epoch");
    assert.equal(
      relayPurgeOutbox(stB, ldB, fixture.workspaceId, { adoptedEpoch: handleAbort.fenceEpoch }).committedFrontierSeq,
      14,
    );
    stB.close();
    ldB.close();

    // 3d. Fail-closed coverage cases, legacy snapshot, and scope purge recreation.
    const runCoverage = (
      name: string,
      oldest: number,
      frontier: number,
      watermark: number,
      seqs: number[],
      expectedError: RecoveryError["code"],
      extraOpts?: { hasStableGenerationIds?: boolean; duplicateConflict?: boolean },
    ) => {
      const s = new DatabaseSync(join(dir, `cov-${name}.sqlite`));
      migrateTeam(s);
      const l = new DatabaseSync(join(dir, `cov-ld-${name}.sqlite`));
      migrateDeletionLedger(l);
      l.prepare(
        `INSERT INTO team_deletion_frontier
        (workspace_id,oldest_retained_seq,committed_frontier_seq,restore_fence_epoch,restore_in_progress,active_restore_id)
        VALUES (?,?,?,0,0,NULL)`,
      ).run(fixture.workspaceId, oldest, frontier);
      for (const seq of seqs) {
        l.prepare(
          `INSERT INTO team_deletion_ledger
          (workspace_id,ledger_seq,generation_id,scope_hash,target_kind,purged_at,actor_hash,confirmation_hash)
          VALUES (?,?,?,?,?,?,?,?)`,
        ).run(
          fixture.workspaceId,
          seq,
          `gen-cov-${seq}`,
          ob.lostAckEntry.scopeHash,
          "topic_generation",
          1700000000000 + seq,
          ob.lostAckEntry.actorHash,
          ob.lostAckEntry.confirmationHash,
        );
      }
      if (extraOpts?.duplicateConflict) {
        l.exec("CREATE TABLE tmp_dup AS SELECT * FROM team_deletion_ledger; DROP TABLE team_deletion_ledger;");
        l.exec(`CREATE TABLE team_deletion_ledger (
          workspace_id TEXT NOT NULL, ledger_seq INTEGER NOT NULL, generation_id TEXT NOT NULL,
          scope_hash TEXT NOT NULL, target_kind TEXT NOT NULL, purged_at INTEGER NOT NULL,
          actor_hash TEXT NOT NULL, confirmation_hash TEXT NOT NULL
        );`);
        l.exec("INSERT INTO team_deletion_ledger SELECT * FROM tmp_dup; DROP TABLE tmp_dup;");
        l.prepare(
          `INSERT INTO team_deletion_ledger
          (workspace_id,ledger_seq,generation_id,scope_hash,target_kind,purged_at,actor_hash,confirmation_hash)
          VALUES (?,11,'gen-conflict',?,'topic_generation',1700000000999,?,?)`,
        ).run(fixture.workspaceId, ob.lostAckEntry.scopeHash, ob.lostAckEntry.actorHash, ob.lostAckEntry.confirmationHash);
      }
      const h = beginRestore(l, fixture.workspaceId, `rst-${name}`);
      expectRecoveryError(
        () => replayDeletionLedger(s, l, h, watermark, { hasStableGenerationIds: extraOpts?.hasStableGenerationIds }),
        expectedError,
      );
      abortRestore(l, h);
      s.close();
      l.close();
    };

    const cc = fixture.coverageCases;
    runCoverage(
      "trunc",
      cc.truncatedLowerBoundCase.oldestRetainedSeq,
      cc.truncatedLowerBoundCase.committedFrontierSeq,
      cc.truncatedLowerBoundCase.snapshotWatermarkLedgerSeq,
      [],
      cc.truncatedLowerBoundCase.expectedError,
    );
    runCoverage(
      "hole",
      cc.missingMiddleHoleCase.oldestRetainedSeq,
      cc.missingMiddleHoleCase.committedFrontierSeq,
      cc.missingMiddleHoleCase.snapshotWatermarkLedgerSeq,
      cc.missingMiddleHoleCase.seqs,
      cc.missingMiddleHoleCase.expectedError,
    );
    runCoverage(
      "tail",
      cc.missingTailCase.oldestRetainedSeq,
      cc.missingTailCase.committedFrontierSeq,
      cc.missingTailCase.snapshotWatermarkLedgerSeq,
      cc.missingTailCase.seqs,
      cc.missingTailCase.expectedError,
    );
    runCoverage(
      "dup-conflict",
      cc.duplicateConflictingEntryCase.oldestRetainedSeq,
      cc.duplicateConflictingEntryCase.committedFrontierSeq,
      cc.duplicateConflictingEntryCase.snapshotWatermarkLedgerSeq,
      [11],
      cc.duplicateConflictingEntryCase.expectedError,
      { duplicateConflict: true },
    );
    runCoverage("legacy", 1, 11, 10, [11], "missing_generation_id_mapping", { hasStableGenerationIds: false });

    // Scope purge enumerates existing generations and preserves later recreation.
    const spCase = fixture.scopePurgePreservesLaterRecreationCase;
    const spDb = new DatabaseSync(join(dir, "scope-purge.sqlite"));
    migrateTeam(spDb);
    const spLedger = new DatabaseSync(join(dir, "scope-ledger.sqlite"));
    migrateDeletionLedger(spLedger);
    const spW = team(spDb, writer, full);
    const spR = team(spDb, mod, full);
    for (const g of spCase.existingGenerations) {
      spR.review(
        approve(
          spW.propose({
            scope: spCase.scope,
            topic: g.topic,
            kind: "fact",
            summary: `Existing ${g.topic}.`,
            source: { scope: spCase.scope, ref: "doc/sp" },
            base: 0,
            request: `sp-${g.topic}`,
          }),
        ),
      );
    }
    const purgedScope = purgeKnowledge(spDb, admin, full, {
      workspace: fixture.workspaceId,
      scope: spCase.scope,
      requestId: "req-sp-enum",
      target: { kind: "scope" },
      confirmation: `purge:${spCase.scope}`,
    });
    assert.equal(purgedScope.generations.length, spCase.existingGenerations.length);
    relayPurgeOutbox(spDb, spLedger, fixture.workspaceId);
    const recScope = spR.review(
      approve(
        spW.propose({
          scope: spCase.scope,
          topic: spCase.recreatedAfterPurge.topic,
          kind: "fact",
          summary: "Recreated after scope purge.",
          source: { scope: spCase.scope, ref: "doc/sp-new" },
          base: 0,
          request: "sp-rec",
        }),
      ),
    );
    const spH = beginRestore(spLedger, fixture.workspaceId, "rst-sp");
    const spRes = replayDeletionLedger(spDb, spLedger, spH, 0);
    cutoverRestore(spLedger, spH, spRes.finalFrontierSeq);
    assert.equal(spR.get({ scope: spCase.scope, topic: spCase.recreatedAfterPurge.topic }).id, recScope.id);
    spDb.close();
    spLedger.close();

    // 3e. Real file-backed pre-generation_id legacy copy regression (refuse BEFORE migrateTeam; no cutover).
    const legSrcPath = join(dir, "legacy-src.sqlite");
    const legPrimaryPath = join(dir, "legacy-primary.sqlite");
    const legBackupPath = join(dir, "legacy-backup.sqlite");
    const legLedgerPath = join(dir, "legacy-ledger.sqlite");
    const legSrc = new DatabaseSync(legSrcPath);
    seedLegacyPreview(legSrc);
    legSrc.close();
    copyFileSync(legSrcPath, legPrimaryPath);
    copyFileSync(legSrcPath, legBackupPath);

    const legPrimary = new DatabaseSync(legPrimaryPath);
    migrateTeam(legPrimary);
    const legLedger = new DatabaseSync(legLedgerPath);
    migrateDeletionLedger(legLedger);
    purgeKnowledge(legPrimary, admin, full, {
      workspace: fixture.workspaceId,
      scope: "project/fern",
      requestId: "req-leg-purge",
      target: { kind: "topic", topic: "db/legacy" },
      confirmation: "purge:project/fern:db/legacy",
    });
    assert.equal(relayPurgeOutbox(legPrimary, legLedger, fixture.workspaceId).committedFrontierSeq, 1);
    legPrimary.close();

    // Run pre-migration provenance probe on backup BEFORE migrateTeam.
    const legBackup = new DatabaseSync(legBackupPath);
    const backupCols = new Set(
      (legBackup.prepare("PRAGMA table_info(team_topics)").all() as { name: string }[]).map((c) => c.name),
    );
    const hasStableGenerationIds = backupCols.has("generation_id");
    assert.equal(hasStableGenerationIds, false);
    const legH = beginRestore(legLedger, fixture.workspaceId, "rst-legacy-file");
    expectRecoveryError(
      () => replayDeletionLedger(legBackup, legLedger, legH, 0, { hasStableGenerationIds, hasDurableMapping: false }),
      "missing_generation_id_mapping",
    );
    abortRestore(legLedger, legH);
    const legFrontier = legLedger
      .prepare("SELECT restore_in_progress FROM team_deletion_frontier WHERE workspace_id=?")
      .get(fixture.workspaceId) as { restore_in_progress: number };
    assert.equal(legFrontier.restore_in_progress, 0);
    // Backup must remain untouched (no bogus UUID backfill / no migrateTeam executed).
    assert.equal(
      (legBackup.prepare("PRAGMA table_info(team_topics)").all() as { name: string }[]).some((c) => c.name === "generation_id"),
      false,
    );
    legBackup.close();
    legLedger.close();

    return {
      fixtureReplay: "pass",
      outboxReconciliation: "pass",
      failedCutoverRetry: "pass",
      abortedRestore: "pass",
      postCutoverFenceEpochRestart: "pass",
      legacyPreMigrationRefusal: "pass",
      coverageCases: ["incomplete_deletion_ledger", "ledger_sequence_gap", "ledger_missing_tail", "ledger_conflict", "missing_generation_id_mapping"],
      scopePurgePreservesRecreation: "pass",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function verifyEmbeddedIndependence() {
  // 1. Walk dist/index.js relative imports when built.
  const entry = join(repoRoot, "dist", "index.js");
  let scannedFiles = 0;
  if (existsSync(entry)) {
    const queue = [entry];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      scannedFiles++;
      const src = readFileSync(file, "utf8");
      const matches = src.matchAll(/(?:from|import)\s+["'](\.[^"']+)["']/g);
      for (const m of matches) {
        const spec = m[1]!;
        assert.ok(!/(?:^|\/)team(?:\/|$)/.test(spec), `embedded entrypoint imports team module: ${file} -> ${spec}`);
        const next = resolve(dirname(file), spec);
        if (existsSync(next)) queue.push(next);
      }
    }
  }

  // 2. Embedded memlet runs with zero team_* tables on file-backed node:sqlite.
  const dir = mkdtempSync(join(tmpdir(), "memlet-m6-emb-"));
  try {
    const db = new DatabaseSync(join(dir, "embedded.sqlite"));
    const sql = fromNodeSqlite(db);
    await migrate(sql);
    const store = memlet(sql, { scope: "user/ana" });
    const added = await store.add("Prefers concise answers");
    assert.ok(added.id);
    assert.equal((await store.list()).length, 1);
    assert.equal((await store.recall()).memories.length, 1);
    const hist = await store.history();
    assert.equal(hist.length, 1);
    await store.undo(hist[0]!.batch);
    assert.equal((await store.list()).length, 0);
    const again = await store.add("Uses pnpm");
    assert.equal(await store.forget(again.id, { purge: true }), true);
    const teamTables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'team_%'")
      .all() as { name: string }[];
    assert.deepEqual(teamTables, []);
    db.close();

    // Verify fromD1 / fromDurableObject adapters expose the Sql contract cleanly.
    const checkSqlAdapter = async (adapter: Sql) => {
      assert.equal(typeof adapter.all, "function");
      assert.deepEqual(await adapter.all("SELECT 1"), []);
    };
    await checkSqlAdapter(fromD1({ prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }) }) }) }));
    await checkSqlAdapter(fromDurableObject({ exec: () => ({ toArray: () => [] }) }));

    return { distFilesScanned: scannedFiles, teamImports: 0, teamTablesCreated: 0 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function measureLifecycleWrites() {
  const dir = mkdtempSync(join(tmpdir(), "memlet-m6-writes-"));
  try {
    const db = new DatabaseSync(join(dir, "writes.sqlite"));
    db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    migrateTeam(db);
    const full = makePolicy({ "project/fern": ["read", "propose", "approve", "admin", "automate"] });
    const w = team(db, { actor: "ana", client: "cli" }, full);
    const r = team(db, { actor: "mod", client: "cli" }, full);
    const bot: Principal = { actor: "bot", client: "host" };
    const admin: Principal = { actor: "admin", client: "ops" };

    registerEvidence(db, {
      workspace: "ws-m",
      scope: "project/fern",
      alias: "pr/1",
      sourceType: "pr",
      repoId: "gh:1",
      sourceId: "1",
      observedSourceSeq: 1,
    });
    registerEvidence(db, {
      workspace: "ws-m",
      scope: "project/fern",
      alias: "file/r1",
      sourceType: "file",
      repoId: "gh:1",
      path: "docs/r1.md",
      sourceRev: "1111111111111111111111111111111111111111",
    });
    registerEvidence(db, {
      workspace: "ws-m",
      scope: "project/fern",
      alias: "file/r2",
      sourceType: "file",
      repoId: "gh:1",
      path: "docs/r2.md",
      sourceRev: "2222222222222222222222222222222222222222",
    });

    const changes = () => Number(db.prepare("SELECT total_changes() AS n").get()!.n);
    const measure = <T>(fn: () => T): [T, number] => {
      const b = changes();
      const val = fn();
      return [val, changes() - b];
    };

    const [pWork, proposeWrites] = measure(() =>
      w.propose({
        scope: "project/fern",
        topic: "work/w1",
        kind: "working",
        summary: "Working item one.",
        source: { scope: "project/fern", ref: "pr/1" },
        base: 0,
        request: "mw-1",
      }),
    );
    const [, approveWrites] = measure(() =>
      r.review({ scope: "project/fern", id: pWork.id, base: 0, action: "approve", reason: "ok" }),
    );
    const [pRej] = measure(() =>
      w.propose({
        scope: "project/fern",
        topic: "work/rej",
        kind: "working",
        summary: "Rejected item.",
        source: { scope: "project/fern", ref: "pr/1" },
        base: 0,
        request: "mw-rej",
      }),
    );
    const [, rejectWrites] = measure(() =>
      r.review({ scope: "project/fern", id: pRej.id, base: 0, action: "reject", reason: "no" }),
    );

    const [, getWrites] = measure(() => r.get({ scope: "project/fern", topic: "work/w1" }));
    const [, orientWrites] = measure(() => r.orient({ scopes: ["project/fern"] }));
    const [, searchWrites] = measure(() => r.search({ scopes: ["project/fern"], query: "Working" }));
    assert.equal(getWrites, 0);
    assert.equal(orientWrites, 0);
    assert.equal(searchWrites, 0);

    const [, trackerWrites] = measure(() =>
      applyTrackerEvent(db, bot, full, {
        workspace: "ws-m",
        scope: "project/fern",
        eventId: "evt-mw-pr",
        eventType: "pr_merged",
        source: { sourceType: "pr", repoId: "gh:1", sourceId: "1" },
        ordering: { mode: "source_seq", sequence: 2 },
        observedAt: 100,
      }),
    );

    const pProc = w.propose({
      scope: "project/fern",
      topic: "ops/r1",
      kind: "procedure",
      summary: "Runbook procedure.",
      source: { scope: "project/fern", ref: "file/r1" },
      base: 0,
      request: "mw-proc",
    });
    r.review({ scope: "project/fern", id: pProc.id, base: 0, action: "approve", reason: "ok" });
    const [, fileEventWrites] = measure(() =>
      applyFileEvent(db, bot, full, {
        workspace: "ws-m",
        scope: "project/fern",
        eventId: "evt-mw-file",
        eventType: "file_changed",
        source: { repoId: "gh:1", path: "docs/r1.md" },
        ordering: { mode: "source_seq", sequence: 1 },
        observedAt: 101,
      }),
    );
    const [, reverifyWrites] = measure(() =>
      reverifyTopic(db, r ? { actor: "mod", client: "cli" } : admin, full, {
        workspace: "ws-m",
        scope: "project/fern",
        topic: "ops/r1",
        eventId: "evt-mw-rv",
        expectedRevision: 1,
        freshEvidenceAlias: "file/r2",
        verifiedSourceSeq: 1,
        observedAt: 102,
      }),
    );

    const pEp = w.propose({
      scope: "project/fern",
      topic: "ep/mw",
      kind: "episode",
      summary: "Temporary episode.",
      source: { scope: "project/fern", ref: "doc/ep" },
      base: 0,
      request: "mw-ep",
      expiresAt: 10,
    });
    r.review({ scope: "project/fern", id: pEp.id, base: 0, action: "approve", reason: "ok" });
    const [, archiveWrites] = measure(() =>
      archiveExpiredEpisodes(db, bot, full, {
        workspace: "ws-m",
        scope: "project/fern",
        batchId: "b-mw-exp",
        now: 20,
      }),
    );
    const [, purgeWrites] = measure(() =>
      purgeKnowledge(db, admin, full, {
        workspace: "ws-m",
        scope: "project/fern",
        requestId: "req-mw-purge",
        target: { kind: "topic", topic: "ops/r1" },
        confirmation: "purge:project/fern:ops/r1",
      }),
    );

    db.close();
    return {
      propose: proposeWrites,
      approve: approveWrites,
      reject: rejectWrites,
      trackerEvent: trackerWrites,
      fileEvent: fileEventWrites,
      reverify: reverifyWrites,
      archiveEpisode: archiveWrites,
      purgeTopic: purgeWrites,
      get: getWrites,
      orient: orientWrites,
      search: searchWrites,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function measureScaleWal10k() {
  const dir = mkdtempSync(join(tmpdir(), "memlet-m6-scale-"));
  try {
    const dbPath = join(dir, "scale-wal.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
    migrateTeam(db);
    const service = team(db, { actor: "operator", client: "scale" }, { allows: () => true, evidence: () => true });
    const scope = "project";
    const changes = () => Number(db.prepare("SELECT total_changes() AS n").get()!.n);
    const before = changes();
    for (let i = 0; i < 10000; i++) {
      const p = service.propose({
        scope,
        topic: "runbook/" + i,
        request: "seed-" + i,
        summary: "Inspect service" + i + " before deployment",
        kind: "procedure",
        base: 0,
        source: { scope, ref: "pr/" + i },
      });
      service.review({ scope, id: p.id, base: 0, reason: "Reviewed", action: "approve" });
    }
    const writes = changes() - before;
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    const fileBytes = statSync(dbPath).size;
    const plan = String(
      db
        .prepare("EXPLAIN QUERY PLAN SELECT * FROM team_topics WHERE scope=? AND topic=? AND status='current'")
        .get(scope, "runbook/1")!.detail,
    );
    assert.match(plan, /SEARCH .*INDEX/);
    const dbstat = db
      .prepare(
        "SELECT CASE WHEN name LIKE 'team_search%' THEN 'fts' ELSE 'data+indexes' END AS category, sum(pgsize) AS bytes FROM dbstat GROUP BY 1",
      )
      .all() as { category: string; bytes: number }[];

    const latencies: Record<string, { p50: number; p95: number }> = {};
    for (const [labelName, query] of [
      ["exact", "runbook/234"],
      ["rare", "service234"],
      ["common", "deployment"],
      ["multi_term", "deployment service234"],
    ] as const) {
      const times: number[] = [];
      for (let i = 0; i < 100; i++) {
        const start = performance.now();
        const packet = service.search({ scopes: [scope], query });
        times.push(performance.now() - start);
        assert.ok(packet.results.length);
        if (labelName === "exact" || labelName === "rare") assert.equal(packet.results[0]!.topic, "runbook/234");
      }
      times.sort((a, b) => a - b);
      latencies[labelName] = {
        p50: Number(times[49]!.toFixed(3)),
        p95: Number(times[94]!.toFixed(3)),
      };
    }
    assert.equal(changes() - before, writes);
    db.close();
    return {
      rows: 10000,
      journalMode: "WAL",
      fileBytes,
      dataAndIndexesBytes: dbstat.find((d) => d.category === "data+indexes")?.bytes ?? 0,
      ftsBytes: dbstat.find((d) => d.category === "fts")?.bytes ?? 0,
      totalSeedWrites: writes,
      plan,
      latenciesMs: latencies,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = {
    node: process.version,
    supportedMatrix: await verifySupportedMatrix(),
    unsupportedMatrix: verifyUnsupportedMatrix(),
    deletionRecovery: verifyDeletionRecoveryFromFixture(),
    embeddedIndependence: await verifyEmbeddedIndependence(),
    lifecycleWrites: measureLifecycleWrites(),
    scale10k: measureScaleWal10k(),
  };
  console.log(JSON.stringify(report, null, 2));
}
