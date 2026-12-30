import { type Policy, type Principal, type RecordView } from "./contract.ts";
import { type TeamDatabase } from "./storage.ts";
export type ExportRecord = RecordView & {
    generationId: string;
};
export type ExportEvidence = {
    workspace: string;
    scope: string;
    alias: string;
    sourceType: "issue" | "pr" | "file";
    repoId: string;
    sourceId: string | null;
    path: string | null;
    sourceRev: string | null;
    priorAlias: string | null;
    created: number;
};
export type ScopeExport = {
    version: 1;
    workspace: string;
    scope: string;
    exportedAt: number;
    watermarkLedgerSeq: number;
    records: ExportRecord[];
    evidenceRegistry: ExportEvidence[];
    lifecycleEvents: {
        eventId: string;
        payloadHash: string;
        eventType: string;
        actor: string;
        observedAt: number;
        appliedAt: number;
    }[];
    lifecycleOutcomes: {
        eventId: string;
        generationId: string;
        revision: number | null;
        outcome: string;
        newAvailability: string | null;
        freshEvidenceAlias: string | null;
    }[];
    topicWatermarks: {
        generationId: string;
        effectiveEvidenceAlias: string | null;
        effectiveEvidenceRevision: number | null;
        lastSourceSeq: number;
        lastVerifiedRev: string | null;
        updatedAt: number;
    }[];
};
export type PurgeTarget = {
    kind: "topic";
    topic: string;
} | {
    kind: "scope";
};
export type PurgeInput = {
    workspace: string;
    scope: string;
    requestId: string;
    target: PurgeTarget;
    confirmation: string;
    dryRun?: boolean;
    fenceEpoch?: number;
    expectedGenerations?: string[];
};
export type PurgeCounts = {
    current: number;
    superseded: number;
    pending: number;
    rejected: number;
    lifecycleOutcomes: number;
    topicWatermarks: number;
    unreferencedAliases: number;
    unreferencedEvidenceWatermarks: number;
};
export type PurgeResult = {
    dryRun: boolean;
    status: "preview" | "processed" | "duplicate";
    workspace: string;
    scope: string;
    target: PurgeTarget;
    generations: string[];
    counts: PurgeCounts;
    outboxSeqs: number[];
};
export type LedgerEntry = {
    ledgerSeq: number;
    workspaceId: string;
    generationId: string;
    scopeHash: string;
    targetKind: "topic_generation" | "scope";
    purgedAt: number;
    actorHash: string;
    confirmationHash: string;
};
export type RestoreHandle = {
    workspace: string;
    restoreId: string;
    oldestRetainedSeq: number;
    committedFrontierSeq: number;
    fenceEpoch: number;
};
export declare class RecoveryError extends Error {
    readonly code: "incomplete_deletion_ledger" | "ledger_sequence_gap" | "ledger_missing_tail" | "ledger_conflict" | "stale_restore_epoch" | "restore_in_progress" | "frontier_advanced_before_cutover" | "outbox_sequence_gap" | "missing_generation_id_mapping" | "invalid_restore_state";
    constructor(code: RecoveryError["code"]);
}
/**
 * Initialize the independent deletion ledger database schema (ADR-deletion-recovery.md, #44).
 */
export declare function migrateDeletionLedger(ledgerDb: TeamDatabase): void;
/**
 * Host-only scoped portable export (#21). Requires `read` + `admin` on `scope`.
 * Excludes inaccessible evidence and never emits credentials.
 */
export declare function exportScope(db: TeamDatabase, identity: Principal, policy: Policy, input: {
    workspace: string;
    scope: string;
}, options?: {
    now?: () => number;
}): ScopeExport;
/**
 * Host-only privileged purge (#21, ADR-deletion-recovery.md).
 * Requires `read` + `admin` on `scope`, explicit target, and exact confirmation string.
 * Enqueues opaque tombstones (no plaintext topic, summary, scope, actor, or evidence).
 */
export declare function purgeKnowledge(db: TeamDatabase, identity: Principal, policy: Policy, input: PurgeInput, options?: {
    now?: () => number;
}): PurgeResult;
/**
 * Relay undelivered local outbox entries to the independent deletion ledger in ascending order.
 */
export declare function relayPurgeOutbox(db: TeamDatabase, ledgerDb: TeamDatabase, workspace: string, options?: {
    adoptedEpoch?: number;
    restoreId?: string;
    now?: () => number;
}): {
    committedFrontierSeq: number;
    deliveredCount: number;
};
export declare function beginRestore(ledgerDb: TeamDatabase, workspace: string, restoreId: string): RestoreHandle;
export declare function abortRestore(ledgerDb: TeamDatabase, handle: RestoreHandle): void;
export declare function cutoverRestore(ledgerDb: TeamDatabase, handle: RestoreHandle, expectedFrontierSeq: number): void;
/**
 * Prove contiguous ledger coverage `[W + 1 .. F]`, replay all tombstones into staging DB,
 * reconcile any populated outbox rows, advance `sqlite_sequence`, and rebuild FTS.
 */
export declare function replayDeletionLedger(stagingDb: TeamDatabase, ledgerDb: TeamDatabase, handle: RestoreHandle, watermarkLedgerSeq: number, options?: {
    hasStableGenerationIds?: boolean;
    hasDurableMapping?: boolean;
    now?: () => number;
}): {
    replayedSeqs: number[];
    finalFrontierSeq: number;
};
