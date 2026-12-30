import type { SqlValue } from "../sql.ts";
export interface TeamDatabase {
    exec(sql: string): void;
    prepare(sql: string): {
        all(...values: SqlValue[]): unknown[];
        run(...values: SqlValue[]): unknown;
    };
}
export declare function rows<T>(db: TeamDatabase, query: string, ...values: SqlValue[]): T[];
export declare function atomic<T>(db: TeamDatabase, write: boolean, fn: () => T): T;
export declare function checkBackend(db: TeamDatabase): void;
export declare function migrateTeam(db: TeamDatabase): void;
export declare function rebuildTeamIndex(db: TeamDatabase): void;
