import { TeamError } from "./contract.ts";
import type { SqlValue } from "../sql.ts";

// Synchronous operations on one dedicated connection. Never await inside a transaction.
export interface TeamDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...values: SqlValue[]): unknown[];
    run(...values: SqlValue[]): unknown;
  };
}
export function rows<T>(db: TeamDatabase, query: string, ...values: SqlValue[]) {
  return db.prepare(query).all(...values) as T[];
}
export function atomic<T>(db: TeamDatabase, write: boolean, fn: () => T): T {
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
    !rows(db, "SELECT 1 FROM pragma_module_list WHERE name='fts5'").length
  )
    throw new TeamError("unsupported");
}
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
    db.exec(triggers);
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
