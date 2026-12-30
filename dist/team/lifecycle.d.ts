import { type Policy, type Principal, type RecordView } from "./contract.ts";
import { type TeamDatabase } from "./storage.ts";
export type EvidenceSourceType = "issue" | "pr" | "file";
export type EvidenceBinding = {
    workspace: string;
    scope: string;
    alias: string;
    sourceType: EvidenceSourceType;
    repoId: string;
    sourceId: string | null;
    path: string | null;
    sourceRev: string | null;
    priorAlias: string | null;
    created: number;
};
export type RegisterEvidenceInput = {
    workspace: string;
    scope: string;
    alias: string;
    sourceType: EvidenceSourceType;
    repoId: string;
    sourceId?: string | null;
    path?: string | null;
    sourceRev?: string | null;
    priorAlias?: string | null;
    observedSourceSeq?: number;
};
export type RecordEvidenceObservationInput = {
    workspace: string;
    scope: string;
    alias: string;
    affectedKind: "working" | "procedure";
    sourceSeq: number;
};
export type EvidenceObservation = {
    workspace: string;
    scope: string;
    alias: string;
    affectedKind: "working" | "procedure";
    lastEventType: string;
    lastSourceSeq: number;
    retired: boolean;
    updatedAt: number;
};
export type TrackerEventType = "issue_closed" | "pr_merged" | "reopened";
export type TrackerEvent = {
    workspace: string;
    scope: string;
    eventId: string;
    eventType: TrackerEventType;
    source: {
        sourceType: "issue" | "pr";
        repoId: string;
        sourceId: string;
    };
    ordering: {
        mode: "source_seq";
        sequence: number;
    };
    observedAt: number;
    reason?: string;
};
export type LifecycleOutcome = {
    generationId: string;
    revision: number | null;
    outcome: "applied" | "stale" | "needs_review" | "noop";
    newAvailability: RecordView["availability"] | null;
    freshEvidenceAlias: string | null;
};
export type LifecycleResult = {
    workspace: string;
    scope: string;
    eventId: string;
    eventType: TrackerEventType;
    status: "processed" | "duplicate";
    outcomes: LifecycleOutcome[];
    appliedAt: number;
};
export type LifecycleLogEntry = {
    workspace: string;
    scope: string;
    eventId: string;
    eventType: TrackerEventType;
    actor: string;
    status: "processed" | "duplicate";
    outcomeCount: number;
    appliedAt: number;
};
export type LifecycleOptions = {
    now?: () => number;
    onEvent?: (entry: LifecycleLogEntry) => void;
};
/**
 * Host-only evidence registration implementing ADR-evidence-identity.md (#42).
 * Never expose to MCP, agent CLI, or unprivileged callers.
 */
export declare function registerEvidence(db: TeamDatabase, input: RegisterEvidenceInput, options?: {
    now?: () => number;
}): EvidenceBinding;
/**
 * Host-only observation watermark recorder for verified source sequences.
 * Requires the explicit `automate` grant on the target scope. Never clears retirement or overwrites closing events.
 */
export declare function recordEvidenceObservation(db: TeamDatabase, identity: Principal, policy: Policy, input: RecordEvidenceObservationInput, options?: {
    now?: () => number;
}): EvidenceObservation;
/**
 * Host-only pure handler for normalized tracker lifecycle events (#18, ADR-lifecycle-events.md).
 * Requires the explicit `automate` grant on the target scope. Never exposed on MCP, CLI, or HTTP.
 */
export declare function applyTrackerEvent(db: TeamDatabase, identity: Principal, policy: Policy, event: TrackerEvent, options?: LifecycleOptions): LifecycleResult;
