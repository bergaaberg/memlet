import type { SqlValue } from "../sql.ts";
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
export declare function rows<T>(db: TeamDatabase, query: string, ...values: SqlValue[]): T[];
export declare function atomic<T>(db: TeamDatabase, write: boolean, fn: () => T): T;
type DurableObjectStorageLike = {
    sql: {
        exec(query: string, ...values: SqlValue[]): {
            toArray(): unknown[];
        };
    };
    transactionSync<T>(fn: () => T): T;
};
/** `ctx.storage` of a Durable Object with SQLite storage. One object is one workspace's authority. */
export declare function fromDurableObjectStorage(storage: DurableObjectStorageLike): TeamDatabase;
export declare function checkBackend(db: TeamDatabase): void;
export declare function migrateTeam(db: TeamDatabase): void;
export declare function rebuildTeamIndex(db: TeamDatabase): void;
export {};
