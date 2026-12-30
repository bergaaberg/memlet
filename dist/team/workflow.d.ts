import { type Draft, type Packet, type RecordView } from "./contract.ts";
import { type AsyncTeam } from "./http.ts";
export type WorkflowClient = Pick<AsyncTeam, "orient" | "search" | "get" | "propose">;
export type TaskStartInput = {
    taskId: string;
    scopes: string[];
    query?: string;
    budget?: number;
    limit?: number;
};
export type TaskStartResult = {
    taskId: string;
    mode: "orient" | "search";
    packet: Packet;
    requests: 1;
    tokens: number;
};
export type TaskFinishInput = {
    outcome: "no_change";
    taskId: string;
    reason: string;
} | {
    outcome: "propose";
    taskId: string;
    proposal: Omit<Draft, "request"> & {
        request?: string;
    };
};
export type TaskFinishResult = {
    outcome: "no_change";
    taskId: string;
    reason: string;
    requests: 0;
} | {
    outcome: "proposed";
    taskId: string;
    request: string;
    proposal: RecordView;
    requests: 1;
};
/**
 * Adapters throw this error to explicitly signal a transient transport failure
 * (for example a lost response or timeout). Unknown errors default to non-retryable.
 */
export declare class WorkflowTransientError extends Error {
    readonly code: string;
    constructor(code?: string, message?: string);
}
export declare class WorkflowRetryError extends Error {
    readonly taskId: string;
    readonly request: string;
    readonly code: string;
    readonly retryable: boolean;
    readonly guidance: string;
    constructor(taskId: string, request: string, code: string, retryable: boolean, guidance: string);
}
/**
 * Deterministic RFC 4122 v5-shaped UUID derived from (taskId, scope, topic, base)
 * so replaying a completion hook maps to the exact same idempotency key without
 * tripping secret heuristics.
 */
export declare function workflowRequestKey(input: {
    taskId: string;
    scope: string;
    topic: string;
    base: number;
}): Promise<string>;
export declare function taskStart(client: WorkflowClient, input: TaskStartInput): Promise<TaskStartResult>;
export declare function taskFinish(client: WorkflowClient, input: TaskFinishInput): Promise<TaskFinishResult>;
