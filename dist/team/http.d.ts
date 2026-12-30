import { TeamError, type Team } from "./contract.ts";
export declare const TEAM_HTTP_OPERATIONS: readonly ["propose", "listPending", "pending", "review", "get", "history", "restore", "orient", "search"];
export type TeamOperation = (typeof TEAM_HTTP_OPERATIONS)[number];
export type AsyncTeam = {
    [K in keyof Team]: (input: Parameters<Team[K]>[0]) => Promise<ReturnType<Team[K]>>;
};
export type TeamAuthenticator = (request: Request) => Team | null | undefined | Promise<Team | null | undefined>;
export type TeamHttpLogEvent = {
    method: string;
    operation: TeamOperation | null;
    status: number;
    code: string | null;
    durationMs: number;
};
export type TeamHttpOptions = {
    basePath?: string;
    maxBodyBytes?: number;
    onRequest?: (event: TeamHttpLogEvent) => void;
};
export type TeamHttpHeaders = Headers | Record<string, string> | readonly (readonly [string, string])[];
export type TeamHttpClientOptions = {
    baseUrl: string;
    basePath?: string;
    headers?: TeamHttpHeaders | (() => TeamHttpHeaders | Promise<TeamHttpHeaders>);
    fetch?: typeof fetch;
};
export declare class TeamHttpError extends Error {
    readonly status: number;
    readonly code: string;
    readonly retryable: boolean;
    constructor(status: number, code: string, retryable?: boolean);
}
export declare function teamErrorStatus(code: TeamError["code"]): number;
export declare function teamHttpHandler(authenticate: TeamAuthenticator, options?: TeamHttpOptions): (request: Request) => Promise<Response>;
export declare function teamHttpClient(options: TeamHttpClientOptions): AsyncTeam;
