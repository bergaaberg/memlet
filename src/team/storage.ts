import { TeamError } from "./contract.ts";
import type { SqlValue } from "../sql.ts";

// Synchronous operations on one dedicated connection. Never await inside a transaction.
export interface TeamDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...values: SqlValue[]): unknown[];
    run(...values: SqlValue[]): unknown;
  };
  /**
   * For a backend that refuses BEGIN: run fn in one transaction and roll back when it throws. Not called
   * `transaction`, which better-sqlite3 has with another meaning.
   */
  atomically?<T>(fn: () => T): T;
  /** For a backend that always has FTS5 but hides pragma_module_list, so it can't be asked. */
  fts5?: true;
}
export function rows<T>(db: TeamDatabase, query: string, ...values: SqlValue[]) {
  return db.prepare(query).all(...values) as T[];
}
export function atomic<T>(db: TeamDatabase, write: boolean, fn: () => T): T {
  if (db.atomically) return db.atomically(fn);
  db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // SQLite may already have aborted the transaction. Preserve the original failure.
    }
    throw error;
  }
}

type DurableObjectStorageLike = {
  sql: { exec(query: string, ...values: SqlValue[]): { toArray(): unknown[] } };
  transactionSync<T>(fn: () => T): T;
};

/** `ctx.storage` of a Durable Object with SQLite storage. One object is one workspace's authority. */
export function fromDurableObjectStorage(storage: DurableObjectStorageLike): TeamDatabase {
  const all = (query: string, values: SqlValue[] = []) => storage.sql.exec(query, ...values).toArray();
  return {
    exec: (query) => void all(query),
    prepare: (query) => ({
      all: (...values) => all(query, values),
      run(...values) {
        all(query, values);
        // The cursor's rowsWritten counts index and trigger writes too. Purge needs what node:sqlite's run answers.
        return all("SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid")[0];
      },
    }),
    atomically: (fn) => storage.transactionSync(fn),
    fts5: true,
  };
}

const schema = `
CREATE TABLE IF NOT EXISTS team_topics (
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
CREATE UNIQUE INDEX IF NOT EXISTS team_current ON team_topics(scope,topic) WHERE status='current';
CREATE INDEX IF NOT EXISTS team_pending ON team_topics(scope,seq DESC) WHERE status='pending';
CREATE INDEX IF NOT EXISTS team_pending_author ON team_topics(scope,author) WHERE status='pending';
CREATE VIRTUAL TABLE IF NOT EXISTS team_search USING fts5(topic,summary);`;

const triggers = `
CREATE TRIGGER IF NOT EXISTS team_insert AFTER INSERT ON team_topics WHEN new.status='current' AND new.availability='active'
BEGIN
  INSERT INTO team_search(rowid,topic,summary) VALUES(new.seq,new.topic,new.summary);
END;
CREATE TRIGGER IF NOT EXISTS team_update AFTER UPDATE ON team_topics
BEGIN
  DELETE FROM team_search WHERE rowid=old.seq;
  INSERT INTO team_search(rowid,topic,summary) SELECT new.seq,new.topic,new.summary WHERE new.status='current' AND new.availability='active';
END;
CREATE TRIGGER IF NOT EXISTS team_delete AFTER DELETE ON team_topics WHEN old.status='current'
BEGIN
  DELETE FROM team_search WHERE rowid=old.seq;
END;`;

export function checkBackend(db: TeamDatabase) {
  if (
    typeof db?.prepare !== "function" ||
    typeof db.exec !== "function" ||
    typeof db.prepare("SELECT 1").run !== "function" ||
    !(db.fts5 || rows(db, "SELECT 1 FROM pragma_module_list WHERE name='fts5'").length)
  )
    throw new TeamError("unsupported");
}
const m5Tables = `
CREATE TABLE IF NOT EXISTS team_evidence_registry (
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
CREATE INDEX IF NOT EXISTS team_evidence_source ON team_evidence_registry(workspace, source_type, repo_id, source_id);
CREATE INDEX IF NOT EXISTS team_evidence_path ON team_evidence_registry(workspace, source_type, repo_id, path);

CREATE TABLE IF NOT EXISTS team_lifecycle_events (
  workspace TEXT NOT NULL,
  scope TEXT NOT NULL,
  event_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (workspace, scope, event_id)
);

CREATE TABLE IF NOT EXISTS team_expiry_batches (
  workspace TEXT NOT NULL,
  scope TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  cutoff_now INTEGER NOT NULL,
  retained_count INTEGER NOT NULL,
  has_more INTEGER NOT NULL CHECK(has_more IN (0, 1)),
  next_cursor INTEGER,
  PRIMARY KEY (workspace, scope, batch_id)
);

CREATE TABLE IF NOT EXISTS team_lifecycle_outcomes (
  workspace TEXT NOT NULL,
  scope TEXT NOT NULL,
  event_id TEXT NOT NULL,
  generation_id TEXT NOT NULL,
  revision INTEGER,
  outcome TEXT NOT NULL CHECK(outcome IN ('applied', 'stale', 'needs_review', 'noop')),
  new_availability TEXT,
  fresh_evidence_alias TEXT,
  PRIMARY KEY (workspace, scope, event_id, generation_id),
  FOREIGN KEY (workspace, scope, event_id) REFERENCES team_lifecycle_events(workspace, scope, event_id)
);
CREATE INDEX IF NOT EXISTS team_lifecycle_outcomes_gen ON team_lifecycle_outcomes(workspace, generation_id);

CREATE TABLE IF NOT EXISTS team_topic_watermarks (
  workspace TEXT NOT NULL,
  scope TEXT NOT NULL,
  generation_id TEXT NOT NULL,
  effective_evidence_alias TEXT,
  effective_evidence_revision INTEGER,
  last_source_seq INTEGER NOT NULL DEFAULT 0,
  last_verified_rev TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace, scope, generation_id)
);

CREATE TABLE IF NOT EXISTS team_evidence_watermarks (
  workspace TEXT NOT NULL,
  scope TEXT NOT NULL,
  alias TEXT NOT NULL,
  affected_kind TEXT NOT NULL CHECK(affected_kind IN ('working', 'procedure')),
  last_event_type TEXT NOT NULL,
  last_source_seq INTEGER NOT NULL DEFAULT 0,
  retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN (0, 1)),
  non_seq_dirty INTEGER NOT NULL DEFAULT 0 CHECK(non_seq_dirty IN (0, 1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace, scope, alias, affected_kind)
);

CREATE TABLE IF NOT EXISTS team_purge_outbox (
  ledger_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  generation_id TEXT NOT NULL UNIQUE,
  scope_hash TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('topic_generation', 'scope')),
  purged_at INTEGER NOT NULL,
  actor_hash TEXT NOT NULL,
  confirmation_hash TEXT NOT NULL,
  fence_epoch INTEGER NOT NULL,
  delivered_at INTEGER
);

CREATE TABLE IF NOT EXISTS team_purge_requests (
  workspace_id TEXT NOT NULL,
  scope_hash TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('topic_generation', 'scope')),
  generations_json TEXT NOT NULL,
  counts_json TEXT NOT NULL,
  outbox_seqs_json TEXT NOT NULL,
  purged_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, scope_hash, request_id)
);`;

const generationTriggers = `
CREATE TRIGGER IF NOT EXISTS team_topics_require_gen_insert
BEFORE INSERT ON team_topics WHEN new.generation_id IS NULL OR new.generation_id = ''
BEGIN SELECT RAISE(ABORT, 'generation_id required'); END;
CREATE TRIGGER IF NOT EXISTS team_topics_require_gen_update
BEFORE UPDATE OF generation_id ON team_topics WHEN new.generation_id IS NULL OR new.generation_id = ''
BEGIN SELECT RAISE(ABORT, 'generation_id required'); END;`;

export function migrateTeam(db: TeamDatabase) {
  checkBackend(db);
  atomic(db, true, () => {
    db.exec(schema);
    const columns = new Set(rows<{ name: string }>(db, "PRAGMA table_info(team_topics)").map((c) => c.name));
    if (!columns.has("availability")) {
      // Older preview databases have status-only triggers. Replace them in the same transaction.
      db.exec(`ALTER TABLE team_topics ADD COLUMN availability TEXT NOT NULL DEFAULT 'active'
        CHECK(availability IN ('active','needs_review','invalidated','archived'));
        DROP TRIGGER IF EXISTS team_insert;
        DROP TRIGGER IF EXISTS team_update;`);
    }
    if (!columns.has("restoredFrom")) {
      db.exec(
        "ALTER TABLE team_topics ADD COLUMN restoredFrom INTEGER DEFAULT NULL CHECK(restoredFrom > 0 AND restoredFrom < base)",
      );
    }
    if (!columns.has("generation_id")) {
      db.exec("ALTER TABLE team_topics ADD COLUMN generation_id TEXT;");
      const pairs = rows<{ scope: string; topic: string }>(
        db,
        "SELECT DISTINCT scope, topic FROM team_topics WHERE generation_id IS NULL",
      );
      const backfill = db.prepare(
        "UPDATE team_topics SET generation_id=? WHERE scope=? AND topic=? AND generation_id IS NULL",
      );
      for (const pair of pairs) {
        backfill.run(crypto.randomUUID(), pair.scope, pair.topic);
      }
    }
    if (!columns.has("observed_source_seq")) {
      db.exec("ALTER TABLE team_topics ADD COLUMN observed_source_seq INTEGER NOT NULL DEFAULT 0;");
    }
    if (!columns.has("base_availability")) {
      db.exec(
        "ALTER TABLE team_topics ADD COLUMN base_availability TEXT NOT NULL DEFAULT 'active' CHECK(base_availability IN ('active','needs_review','invalidated','archived'));",
      );
    }
    if (!columns.has("expires_at")) {
      db.exec("ALTER TABLE team_topics ADD COLUMN expires_at INTEGER DEFAULT NULL CHECK(expires_at IS NULL OR expires_at > 0);");
    }
    db.exec("CREATE INDEX IF NOT EXISTS team_topics_generation ON team_topics(generation_id);");
    db.exec(
      "CREATE INDEX IF NOT EXISTS team_episodes_expiry ON team_topics(scope, expires_at, seq) WHERE kind='episode' AND status='current' AND availability='active' AND expires_at IS NOT NULL;",
    );
    db.exec(triggers);
    db.exec(generationTriggers);
    db.exec(m5Tables);
    const wmCols = new Set(
      rows<{ name: string }>(db, "PRAGMA table_info(team_evidence_watermarks)").map((c) => c.name),
    );
    if (!wmCols.has("non_seq_dirty")) {
      db.exec(
        "ALTER TABLE team_evidence_watermarks ADD COLUMN non_seq_dirty INTEGER NOT NULL DEFAULT 0 CHECK(non_seq_dirty IN (0, 1));",
      );
    }
  });
}
// Operator-only recovery, never exposed to agent clients.
export function rebuildTeamIndex(db: TeamDatabase) {
  checkBackend(db);
  atomic(db, true, () =>
    db.exec(`
    DELETE FROM team_search;
    INSERT INTO team_search(rowid,topic,summary)
    SELECT seq,topic,summary FROM team_topics WHERE status='current' AND availability='active';`),
  );
}
