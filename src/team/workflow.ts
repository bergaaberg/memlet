import { TeamError, type Draft, type Packet, type RecordView } from "./contract.ts";
import { TeamHttpError, type AsyncTeam } from "./http.ts";

// Orchestrators only receive read + propose rights and can never silently approve knowledge.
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

export type TaskFinishInput =
  | {
      outcome: "no_change";
      taskId: string;
      reason: string;
    }
  | {
      outcome: "propose";
      taskId: string;
      proposal: Omit<Draft, "request"> & { request?: string };
    };

export type TaskFinishResult =
  | {
      outcome: "no_change";
      taskId: string;
      reason: string;
      requests: 0;
    }
  | {
      outcome: "proposed";
      taskId: string;
      request: string;
      proposal: RecordView;
      requests: 1;
    };

const RETRY_GUIDANCE =
  "Retry taskFinish with the same authenticated client identity and the same request key. Do not switch clients on retry and do not auto-approve.";

export class WorkflowRetryError extends Error {
  readonly taskId: string;
  readonly request: string;
  readonly code: string;
  readonly retryable: boolean;
  readonly guidance: string;

  constructor(taskId: string, request: string, code: string, retryable: boolean, guidance: string) {
    super(guidance);
    this.taskId = taskId;
    this.request = request;
    this.code = code;
    this.retryable = retryable;
    this.guidance = guidance;
  }
}

function classifyFailure(taskId: string, request: string, error: unknown): WorkflowRetryError {
  if (error instanceof TeamError) {
    switch (error.code) {
      case "conflict":
        return new WorkflowRetryError(
          taskId,
          request,
          error.code,
          false,
          "Proposal conflicted with an existing revision or mismatched retry. Fetch current state before submitting a new proposal; never auto-approve.",
        );
      case "full":
        return new WorkflowRetryError(
          taskId,
          request,
          error.code,
          true,
          "Pending queue is full for this actor in this scope. Wait for review to clear capacity, then retry with the same authenticated client and request key.",
        );
      case "invalid":
      case "missing":
      case "unsupported":
        return new WorkflowRetryError(
          taskId,
          request,
          error.code,
          false,
          `Proposal refused (${error.code}). Fix the input or verify grants/evidence before retrying; never auto-approve.`,
        );
    }
  }
  if (error instanceof TeamHttpError) {
    const retryable = error.status >= 500 || error.status === 429 || error.status === 408;
    return new WorkflowRetryError(
      taskId,
      request,
      error.code,
      retryable,
      retryable
        ? RETRY_GUIDANCE
        : `Proposal failed (${error.code}, HTTP ${error.status}). Resolve credentials or request issue before retrying; never auto-approve.`,
    );
  }
  return new WorkflowRetryError(taskId, request, "network_error", true, RETRY_GUIDANCE);
}

/**
 * Deterministic RFC 4122 v5-shaped UUID derived from (taskId, scope, topic, base)
 * so replaying a completion hook maps to the exact same idempotency key without
 * tripping secret heuristics.
 */
export async function workflowRequestKey(input: {
  taskId: string;
  scope: string;
  topic: string;
  base: number;
}): Promise<string> {
  if (!input.taskId.trim() || !input.scope.trim() || !input.topic.trim()) {
    throw new TeamError("invalid");
  }
  if (!Number.isSafeInteger(input.base) || input.base < 0) {
    throw new TeamError("invalid");
  }
  const canonical = JSON.stringify(["memlet-workflow-v1", input.taskId, input.scope, input.topic, input.base]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
  const bytes = digest.slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function taskStart(client: WorkflowClient, input: TaskStartInput): Promise<TaskStartResult> {
  if (!input || typeof input !== "object" || typeof input.taskId !== "string" || !input.taskId.trim()) {
    throw new TeamError("invalid");
  }
  if (!Array.isArray(input.scopes) || input.scopes.length === 0) {
    throw new TeamError("invalid");
  }
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (query.length > 0) {
    const packet = await client.search({
      scopes: input.scopes,
      query,
      ...(input.budget !== undefined ? { budget: input.budget } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
    return { taskId: input.taskId, mode: "search", packet, requests: 1, tokens: packet.tokens };
  }
  const packet = await client.orient({
    scopes: input.scopes,
    ...(input.budget !== undefined ? { budget: input.budget } : {}),
  });
  return { taskId: input.taskId, mode: "orient", packet, requests: 1, tokens: packet.tokens };
}

export async function taskFinish(client: WorkflowClient, input: TaskFinishInput): Promise<TaskFinishResult> {
  if (!input || typeof input !== "object" || typeof input.taskId !== "string" || !input.taskId.trim()) {
    throw new TeamError("invalid");
  }
  if (input.outcome === "no_change") {
    if (typeof input.reason !== "string") throw new TeamError("invalid");
    const reason = input.reason.trim();
    if (!reason || reason.length > 280) throw new TeamError("invalid");
    return { outcome: "no_change", taskId: input.taskId, reason, requests: 0 };
  }
  if (input.outcome === "propose") {
    if (!input.proposal || typeof input.proposal !== "object") throw new TeamError("invalid");
    const request =
      input.proposal.request ??
      (await workflowRequestKey({
        taskId: input.taskId,
        scope: input.proposal.scope,
        topic: input.proposal.topic,
        base: input.proposal.base,
      }));
    try {
      const proposal = await client.propose({ ...input.proposal, request });
      return { outcome: "proposed", taskId: input.taskId, request, proposal, requests: 1 };
    } catch (error) {
      throw classifyFailure(input.taskId, request, error);
    }
  }
  throw new TeamError("invalid");
}
