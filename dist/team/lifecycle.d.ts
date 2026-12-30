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
export type FileEventType = "file_changed" | "file_deleted" | "file_renamed";
export type LifecycleEventType = TrackerEventType | FileEventType | "reverified" | "episode_expired";
export type FileOrderingEvidence = {
    mode: "source_seq";
    sequence: number;
} | {
    mode: "git_ancestry";
    rev: string;
    supersedesRev: string;
    verifiedAncestor: true;
    relation: "event_is_older_ancestor" | "event_descends_from_verified";
} | {
    mode: "ambiguous";
    rev: string;
};
export type FileEvent = {
    workspace: string;
    scope: string;
    eventId: string;
    eventType: FileEventType;
    source: {
        repoId: string;
        path: string;
        newPath?: string;
        newAlias?: string;
        newSourceRev?: string;
    };
    ordering: FileOrderingEvidence;
    observedAt: number;
    reason?: string;
};
export type ReverifyInput = {
    workspace: string;
    scope: string;
    topic: string;
    eventId: string;
    expectedRevision: number;
    freshEvidenceAlias: string;
    verifiedSourceSeq?: number;
    observedAt: number;
    reason?: string;
};
export type ReverifyResult = {
    workspace: string;
    scope: string;
    eventId: string;
    eventType: "reverified";
    status: "processed" | "duplicate";
    generationId: string;
    revision: number;
    availability: RecordView["availability"];
    freshEvidenceAlias: string;
    appliedAt: number;
};
export type LifecycleHistoryEntry = {
    eventId: string;
    eventType: LifecycleEventType;
    actor: string;
    generationId: string;
    revision: number | null;
    outcome: LifecycleOutcome["outcome"];
    newAvailability: RecordView["availability"] | null;
    freshEvidenceAlias: string | null;
    observedAt: number;
    appliedAt: number;
};
export type ArchiveExpiredEpisodesInput = {
    workspace: string;
    scope: string;
    batchId: string;
    dryRun?: boolean;
    batchSize?: number;
    cursor?: number;
    now?: number;
};
export type ArchiveExpiredEpisodesResult = {
    dryRun: boolean;
    workspace: string;
    scope: string;
    batchId: string;
    status: "preview" | "processed" | "duplicate";
    now: number;
    eligibleIds: string[];
    eligibleCount: number;
    archivedIds: string[];
    archivedCount: number;
    retainedCount: number;
    hasMore: boolean;
    nextCursor: number | null;
};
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
    eventType: LifecycleEventType;
    status: "processed" | "duplicate";
    outcomes: LifecycleOutcome[];
    appliedAt: number;
};
export type LifecycleLogEntry = {
    workspace: string;
    scope: string;
    eventId: string;
    eventType: LifecycleEventType;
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
/**
 * Host-only pure handler for normalized file change/deletion/rename events (#19, ADR-lifecycle-events.md).
 * Requires the explicit `automate` grant on the target scope. Never exposed on MCP, CLI, or HTTP.
 */
export declare function applyFileEvent(db: TeamDatabase, identity: Principal, policy: Policy, event: FileEvent, options?: LifecycleOptions): LifecycleResult;
/**
 * Separate human reviewer operation to re-verify a needs_review/invalidated topic against fresh registered evidence (#19).
 * Requires `read` + `approve` + `policy.evidence`. Automation-only principals are denied.
 */
export declare function reverifyTopic(db: TeamDatabase, identity: Principal, policy: Policy, input: ReverifyInput, options?: LifecycleOptions): ReverifyResult;
/**
 * Read append-only lifecycle transition history for a topic, redacting freshEvidenceAlias when unauthorized.
 */
export declare function lifecycleHistory(db: TeamDatabase, identity: Principal, policy: Policy, input: {
    workspace: string;
    scope: string;
    topic: string;
    limit?: number;
}): LifecycleHistoryEntry[];
/**
 * Explicit maintenance command for archiving expired temporary episodes in bounded resumable batches (#20).
 * Uses an injected clock; never expires decisions, facts, procedures, or working memory.
 */
export declare function archiveExpiredEpisodes(db: TeamDatabase, identity: Principal, policy: Policy, input: ArchiveExpiredEpisodesInput, options?: LifecycleOptions): ArchiveExpiredEpisodesResult;
