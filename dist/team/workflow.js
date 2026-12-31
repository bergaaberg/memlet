import { kinds, TeamError } from "./contract.js";
import { ONE_OFF_HINT, oneOff } from "./durable.js";
import { TeamHttpError } from "./http.js";
const RETRY_GUIDANCE = "Retry taskFinish with the same authenticated client identity and the same request key. Do not switch clients on retry and do not auto-approve.";
const TOPIC_KINDS = new Set(kinds);
/**
 * Adapters throw this error to explicitly signal a transient transport failure
 * (for example a lost response or timeout). Unknown errors default to non-retryable.
 */
export class WorkflowTransientError extends Error {
    code;
    constructor(code = "transient", message = "Transient transport failure") {
        super(message);
        this.code = code;
    }
}
export class WorkflowRetryError extends Error {
    taskId;
    request;
    code;
    retryable;
    guidance;
    constructor(taskId, request, code, retryable, guidance) {
        super(guidance);
        this.taskId = taskId;
        this.request = request;
        this.code = code;
        this.retryable = retryable;
        this.guidance = guidance;
    }
}
function isPlainObject(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}
function hasOnlyKeys(obj, allowed) {
    const allowedSet = new Set(allowed);
    return Object.keys(obj).every((k) => allowedSet.has(k));
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
function isSafeInt(value, min = 0) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}
function isAbortError(error) {
    return ((typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") ||
        (typeof error === "object" && error !== null && error.name === "AbortError"));
}
function classifyFailure(taskId, request, error) {
    if (error instanceof WorkflowTransientError) {
        return new WorkflowRetryError(taskId, request, error.code, true, RETRY_GUIDANCE);
    }
    if (error instanceof TeamError) {
        switch (error.code) {
            case "conflict":
                return new WorkflowRetryError(taskId, request, error.code, false, "Proposal conflicted with an existing revision or mismatched retry. Fetch current state before submitting a new proposal; never auto-approve.");
            case "full":
                return new WorkflowRetryError(taskId, request, error.code, true, "Pending queue is full for this actor in this scope. Wait for review to clear capacity, then retry with the same authenticated client and request key.");
            case "invalid":
            case "missing":
            case "unsupported":
                return new WorkflowRetryError(taskId, request, error.code, false, `Proposal refused (${error.code}). Fix the input or verify grants/evidence before retrying; never auto-approve.`);
        }
    }
    if (error instanceof TeamHttpError) {
        const retryable = error.retryable || error.status >= 500 || error.status === 429 || error.status === 408;
        return new WorkflowRetryError(taskId, request, error.code, retryable, retryable
            ? RETRY_GUIDANCE
            : `Proposal failed (${error.code}, HTTP ${error.status}). Resolve credentials or request issue before retrying; never auto-approve.`);
    }
    return new WorkflowRetryError(taskId, request, "unexpected_error", false, "Proposal failed with an unexpected error. Inspect local configuration or adapter logs before retrying; never auto-approve.");
}
/**
 * Deterministic RFC 4122 v5-shaped UUID derived from (taskId, scope, topic, base)
 * so replaying a completion hook maps to the exact same idempotency key without
 * tripping secret heuristics.
 */
export async function workflowRequestKey(input) {
    if (!isPlainObject(input) || !hasOnlyKeys(input, ["taskId", "scope", "topic", "base"])) {
        throw new TeamError("invalid");
    }
    if (!isNonEmptyString(input.taskId) || !isNonEmptyString(input.scope) || !isNonEmptyString(input.topic)) {
        throw new TeamError("invalid");
    }
    if (!isSafeInt(input.base, 0)) {
        throw new TeamError("invalid");
    }
    const canonical = JSON.stringify(["memlet-workflow-v1", input.taskId, input.scope, input.topic, input.base]);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
    const bytes = digest.slice(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
export async function taskStart(client, input) {
    if (!isPlainObject(input) || !hasOnlyKeys(input, ["taskId", "scopes", "query", "budget", "limit"])) {
        throw new TeamError("invalid");
    }
    if (!isNonEmptyString(input.taskId)) {
        throw new TeamError("invalid");
    }
    if (!Array.isArray(input.scopes) || input.scopes.length === 0 || !input.scopes.every(isNonEmptyString)) {
        throw new TeamError("invalid");
    }
    if (input.query !== undefined && typeof input.query !== "string") {
        throw new TeamError("invalid");
    }
    if (input.budget !== undefined && !isSafeInt(input.budget, 0)) {
        throw new TeamError("invalid");
    }
    if (input.limit !== undefined && !isSafeInt(input.limit, 1)) {
        throw new TeamError("invalid");
    }
    const query = input.query?.trim() ?? "";
    if (query.length > 0) {
        const packet = await client.search({
            scopes: input.scopes,
            query,
            ...(input.budget !== undefined ? { budget: input.budget } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
        });
        return { taskId: input.taskId, mode: "search", packet, requests: 1, tokens: packet.tokens };
    }
    if (input.limit !== undefined) {
        throw new TeamError("invalid");
    }
    const packet = await client.orient({
        scopes: input.scopes,
        ...(input.budget !== undefined ? { budget: input.budget } : {}),
    });
    return { taskId: input.taskId, mode: "orient", packet, requests: 1, tokens: packet.tokens };
}
export async function taskFinish(client, input) {
    if (!isPlainObject(input) || !isNonEmptyString(input.taskId)) {
        throw new TeamError("invalid");
    }
    if (input.outcome === "no_change") {
        if (!hasOnlyKeys(input, ["outcome", "taskId", "reason"]))
            throw new TeamError("invalid");
        if (typeof input.reason !== "string")
            throw new TeamError("invalid");
        const reason = input.reason.trim();
        if (!reason || reason.length > 280)
            throw new TeamError("invalid");
        return { outcome: "no_change", taskId: input.taskId, reason, requests: 0 };
    }
    if (input.outcome === "propose") {
        if (!hasOnlyKeys(input, ["outcome", "taskId", "proposal"]))
            throw new TeamError("invalid");
        const p = input.proposal;
        if (!isPlainObject(p) ||
            !hasOnlyKeys(p, ["scope", "topic", "kind", "summary", "source", "base", "request", "expiresAt"])) {
            throw new TeamError("invalid");
        }
        if (!isNonEmptyString(p.scope) || !isNonEmptyString(p.topic))
            throw new TeamError("invalid");
        if (typeof p.kind !== "string" || !TOPIC_KINDS.has(p.kind))
            throw new TeamError("invalid");
        if (typeof p.summary !== "string")
            throw new TeamError("invalid");
        if (!isSafeInt(p.base, 0))
            throw new TeamError("invalid");
        if (p.request !== undefined && !isNonEmptyString(p.request))
            throw new TeamError("invalid");
        if (p.expiresAt !== undefined && !isSafeInt(p.expiresAt, 1))
            throw new TeamError("invalid");
        if (!isPlainObject(p.source) ||
            !hasOnlyKeys(p.source, ["scope", "ref"]) ||
            typeof p.source.scope !== "string" ||
            typeof p.source.ref !== "string") {
            throw new TeamError("invalid");
        }
        const proposalInput = p;
        const request = proposalInput.request ??
            (await workflowRequestKey({
                taskId: input.taskId,
                scope: proposalInput.scope,
                topic: proposalInput.topic,
                base: proposalInput.base,
            }));
        try {
            const proposal = await client.propose({ ...proposalInput, request });
            return { outcome: "proposed", taskId: input.taskId, request, proposal, requests: 1 };
        }
        catch (error) {
            if (isAbortError(error))
                throw error;
            if (error instanceof TeamError && error.code === "invalid" && oneOff(proposalInput)) {
                throw new WorkflowRetryError(input.taskId, request, error.code, false, ONE_OFF_HINT);
            }
            throw classifyFailure(input.taskId, request, error);
        }
    }
    throw new TeamError("invalid");
}
