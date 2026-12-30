import { TeamError } from "./contract.js";
import { sha256Hex } from "./hash.js";
import { atomic, checkBackend, rebuildTeamIndex, rows } from "./storage.js";
import { integer, label, shape, valid } from "./validation.js";
export class RecoveryError extends Error {
    code;
    constructor(code) {
        super(code);
        this.code = code;
    }
}
const ledgerSchema = `
CREATE TABLE IF NOT EXISTS team_deletion_ledger (
  workspace_id TEXT NOT NULL,
  ledger_seq INTEGER NOT NULL,
  generation_id TEXT NOT NULL,
  scope_hash TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('topic_generation', 'scope')),
  purged_at INTEGER NOT NULL,
  actor_hash TEXT NOT NULL,
  confirmation_hash TEXT NOT NULL,
  PRIMARY KEY (workspace_id, ledger_seq)
);
CREATE TABLE IF NOT EXISTS team_deletion_frontier (
  workspace_id TEXT PRIMARY KEY,
  oldest_retained_seq INTEGER NOT NULL,
  committed_frontier_seq INTEGER NOT NULL,
  restore_fence_epoch INTEGER NOT NULL DEFAULT 0,
  restore_in_progress INTEGER NOT NULL DEFAULT 0 CHECK(restore_in_progress IN (0, 1)),
  active_restore_id TEXT
);`;
/**
 * Initialize the independent deletion ledger database schema (ADR-deletion-recovery.md, #44).
 */
export function migrateDeletionLedger(ledgerDb) {
    checkBackend(ledgerDb);
    atomic(ledgerDb, true, () => {
        ledgerDb.exec(ledgerSchema);
    });
}
function initFrontier(ledgerDb, workspace) {
    ledgerDb
        .prepare(`INSERT INTO team_deletion_frontier
      (workspace_id, oldest_retained_seq, committed_frontier_seq, restore_fence_epoch, restore_in_progress, active_restore_id)
      VALUES (?, 1, 0, 0, 0, NULL)
      ON CONFLICT(workspace_id) DO NOTHING`)
        .run(workspace);
}
function requireAdmin(identity, policy, scope) {
    const principal = Object.freeze({ actor: label(identity.actor), client: label(identity.client) });
    if (policy.allows(principal, scope, "read") !== true || policy.allows(principal, scope, "admin") !== true) {
        throw new TeamError("missing");
    }
    return principal;
}
const LIVE_ALIASES_CTE = `
  WITH RECURSIVE live_aliases(workspace, scope, alias) AS (
    SELECT ?, scope, ref FROM team_topics
    UNION
    SELECT workspace, scope, effective_evidence_alias FROM team_topic_watermarks
      WHERE effective_evidence_alias IS NOT NULL
    UNION
    SELECT workspace, scope, fresh_evidence_alias FROM team_lifecycle_outcomes
      WHERE fresh_evidence_alias IS NOT NULL
    UNION
    SELECT r.workspace, r.scope, r.prior_alias
      FROM team_evidence_registry r
      JOIN live_aliases l
        ON r.workspace = l.workspace AND r.scope = l.scope AND r.alias = l.alias
      WHERE r.prior_alias IS NOT NULL
  )
`;
function cleanupUnreferencedEvidence(db, workspace) {
    const wmBefore = rows(db, "SELECT count(*) AS n FROM team_evidence_watermarks WHERE workspace=?", workspace)[0].n;
    db.prepare(`${LIVE_ALIASES_CTE}
    DELETE FROM team_evidence_watermarks
    WHERE workspace=?
      AND NOT EXISTS (
        SELECT 1 FROM live_aliases l
        WHERE l.workspace = team_evidence_watermarks.workspace
          AND l.scope = team_evidence_watermarks.scope
          AND l.alias = team_evidence_watermarks.alias
      )`).run(workspace, workspace);
    const wmAfter = rows(db, "SELECT count(*) AS n FROM team_evidence_watermarks WHERE workspace=?", workspace)[0].n;
    const regBefore = rows(db, "SELECT count(*) AS n FROM team_evidence_registry WHERE workspace=?", workspace)[0].n;
    // Delete unreferenced registry entries leaf-first so PRAGMA foreign_keys = ON holds across rename chains.
    while (true) {
        const res = db
            .prepare(`${LIVE_ALIASES_CTE}
        DELETE FROM team_evidence_registry
        WHERE workspace=?
          AND NOT EXISTS (
            SELECT 1 FROM live_aliases l
            WHERE l.workspace = team_evidence_registry.workspace
              AND l.scope = team_evidence_registry.scope
              AND l.alias = team_evidence_registry.alias
          )
          AND NOT EXISTS (
            SELECT 1 FROM team_evidence_registry child
            WHERE child.workspace = team_evidence_registry.workspace
              AND child.scope = team_evidence_registry.scope
              AND child.prior_alias = team_evidence_registry.alias
          )`)
            .run(workspace, workspace);
        if (!res?.changes)
            break;
    }
    const regAfter = rows(db, "SELECT count(*) AS n FROM team_evidence_registry WHERE workspace=?", workspace)[0].n;
    return { aliases: regBefore - regAfter, watermarks: wmBefore - wmAfter };
}
function purgeGenerationLocal(db, workspace, scope, generationId) {
    if (scope !== null) {
        db.prepare("DELETE FROM team_topics WHERE scope=? AND generation_id=?").run(scope, generationId);
    }
    else {
        db.prepare("DELETE FROM team_topics WHERE generation_id=?").run(generationId);
    }
    db.prepare("DELETE FROM team_lifecycle_outcomes WHERE workspace=? AND generation_id=?").run(workspace, generationId);
    db.prepare("DELETE FROM team_topic_watermarks WHERE workspace=? AND generation_id=?").run(workspace, generationId);
    db.prepare(`DELETE FROM team_lifecycle_events
    WHERE workspace=?
      AND NOT EXISTS (
        SELECT 1 FROM team_lifecycle_outcomes o
        WHERE o.workspace = team_lifecycle_events.workspace
          AND o.scope = team_lifecycle_events.scope
          AND o.event_id = team_lifecycle_events.event_id
      )`).run(workspace);
}
function advanceSqliteSequence(db, table, target) {
    const existing = rows(db, "SELECT seq FROM sqlite_sequence WHERE name=?", table)[0];
    if (!existing) {
        db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(table, target);
    }
    else if (existing.seq < target) {
        db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name=?").run(target, table);
    }
}
/**
 * Host-only scoped portable export (#21). Requires `read` + `admin` on `scope`.
 * Excludes inaccessible evidence and never emits credentials.
 */
export function exportScope(db, identity, policy, input, options = {}) {
    checkBackend(db);
    shape(input, "workspace scope");
    const workspace = label(input.workspace);
    const scope = label(input.scope);
    const principal = requireAdmin(identity, policy, scope);
    const exportedAt = (options.now ?? Date.now)();
    const canSeeEvidence = (ref) => policy.evidence(principal, { scope, ref }) === true;
    return atomic(db, false, () => {
        const watermarkRow = rows(db, "SELECT MAX(ledger_seq) AS seq FROM team_purge_outbox WHERE workspace_id=?", workspace)[0];
        const records = rows(db, "SELECT * FROM team_topics WHERE scope=? ORDER BY seq ASC", scope).map((r) => ({
            generationId: r.generation_id,
            scope: r.scope,
            topic: r.topic,
            id: r.id,
            kind: r.kind,
            summary: r.summary,
            base: r.base,
            revision: r.revision,
            restoredFrom: r.restoredFrom,
            availability: r.availability,
            source: canSeeEvidence(r.ref) ? { scope: r.sourceScope, ref: r.ref } : null,
            author: r.author,
            client: r.client,
            created: r.created,
            reviewer: r.reviewer,
            reason: r.reason,
            reviewed: r.reviewed,
            status: r.status,
            ...(r.expires_at !== null ? { expiresAt: r.expires_at } : {}),
        }));
        const evidenceRegistry = rows(db, "SELECT * FROM team_evidence_registry WHERE workspace=? AND scope=? ORDER BY created ASC, alias ASC", workspace, scope)
            .filter((r) => canSeeEvidence(r.alias))
            .map((r) => ({
            workspace: r.workspace,
            scope: r.scope,
            alias: r.alias,
            sourceType: r.source_type,
            repoId: r.repo_id,
            sourceId: r.source_id,
            path: r.path,
            sourceRev: r.source_rev,
            priorAlias: r.prior_alias && canSeeEvidence(r.prior_alias) ? r.prior_alias : null,
            created: r.created,
        }));
        const lifecycleEvents = rows(db, "SELECT event_id, payload_hash, event_type, actor, observed_at, applied_at FROM team_lifecycle_events WHERE workspace=? AND scope=? ORDER BY applied_at ASC, event_id ASC", workspace, scope).map((r) => ({
            eventId: r.event_id,
            payloadHash: r.payload_hash,
            eventType: r.event_type,
            actor: r.actor,
            observedAt: r.observed_at,
            appliedAt: r.applied_at,
        }));
        const lifecycleOutcomes = rows(db, "SELECT event_id, generation_id, revision, outcome, new_availability, fresh_evidence_alias FROM team_lifecycle_outcomes WHERE workspace=? AND scope=? ORDER BY event_id ASC, generation_id ASC", workspace, scope).map((r) => ({
            eventId: r.event_id,
            generationId: r.generation_id,
            revision: r.revision,
            outcome: r.outcome,
            newAvailability: r.new_availability,
            freshEvidenceAlias: r.fresh_evidence_alias && canSeeEvidence(r.fresh_evidence_alias) ? r.fresh_evidence_alias : null,
        }));
        const topicWatermarks = rows(db, "SELECT generation_id, effective_evidence_alias, effective_evidence_revision, last_source_seq, last_verified_rev, updated_at FROM team_topic_watermarks WHERE workspace=? AND scope=? ORDER BY generation_id ASC", workspace, scope).map((r) => ({
            generationId: r.generation_id,
            effectiveEvidenceAlias: r.effective_evidence_alias && canSeeEvidence(r.effective_evidence_alias) ? r.effective_evidence_alias : null,
            effectiveEvidenceRevision: r.effective_evidence_revision,
            lastSourceSeq: r.last_source_seq,
            lastVerifiedRev: r.last_verified_rev,
            updatedAt: r.updated_at,
        }));
        return {
            version: 1,
            workspace,
            scope,
            exportedAt,
            watermarkLedgerSeq: watermarkRow?.seq ?? 0,
            records,
            evidenceRegistry,
            lifecycleEvents,
            lifecycleOutcomes,
            topicWatermarks,
        };
    });
}
/**
 * Host-only privileged purge (#21, ADR-deletion-recovery.md).
 * Requires `read` + `admin` on `scope`, explicit target, and exact confirmation string.
 * Enqueues opaque tombstones (no plaintext topic, summary, scope, actor, or evidence).
 */
export function purgeKnowledge(db, identity, policy, input, options = {}) {
    checkBackend(db);
    shape(input, "workspace scope target confirmation dryRun fenceEpoch");
    const workspace = label(input.workspace);
    const scope = label(input.scope);
    const principal = requireAdmin(identity, policy, scope);
    const dryRun = input.dryRun === undefined ? false : input.dryRun;
    valid(typeof dryRun === "boolean");
    const fenceEpoch = input.fenceEpoch === undefined ? 0 : integer(input.fenceEpoch, 0);
    valid(input.target && typeof input.target === "object" && !Array.isArray(input.target));
    let target;
    let expectedConfirm;
    if (input.target.kind === "topic") {
        shape(input.target, "kind topic");
        const topic = label(input.target.topic);
        target = { kind: "topic", topic };
        expectedConfirm = `purge:${scope}:${topic}`;
    }
    else if (input.target.kind === "scope") {
        shape(input.target, "kind");
        target = { kind: "scope" };
        expectedConfirm = `purge:${scope}`;
    }
    else {
        throw new TeamError("invalid");
    }
    valid(typeof input.confirmation === "string" && input.confirmation === expectedConfirm);
    if (dryRun) {
        return atomic(db, false, () => {
            const gens = target.kind === "topic"
                ? rows(db, "SELECT DISTINCT generation_id FROM team_topics WHERE scope=? AND topic=? ORDER BY generation_id ASC", scope, target.topic)
                : rows(db, "SELECT DISTINCT generation_id FROM team_topics WHERE scope=? ORDER BY generation_id ASC", scope);
            const genIds = gens.map((g) => g.generation_id);
            const counts = {
                current: 0,
                superseded: 0,
                pending: 0,
                rejected: 0,
                lifecycleOutcomes: 0,
                topicWatermarks: 0,
                unreferencedAliases: 0,
                unreferencedEvidenceWatermarks: 0,
            };
            if (genIds.length > 0) {
                const ph = genIds.map(() => "?").join(",");
                for (const r of rows(db, `SELECT status, count(*) AS n FROM team_topics WHERE scope=? AND generation_id IN (${ph}) GROUP BY status`, scope, ...genIds)) {
                    counts[r.status] = r.n;
                }
                counts.lifecycleOutcomes = rows(db, `SELECT count(*) AS n FROM team_lifecycle_outcomes WHERE workspace=? AND generation_id IN (${ph})`, workspace, ...genIds)[0].n;
                counts.topicWatermarks = rows(db, `SELECT count(*) AS n FROM team_topic_watermarks WHERE workspace=? AND generation_id IN (${ph})`, workspace, ...genIds)[0].n;
            }
            return { dryRun: true, workspace, scope, target, generations: genIds, counts, outboxSeqs: [] };
        });
    }
    const purgedAt = (options.now ?? Date.now)();
    const scopeHash = sha256Hex(`${workspace}:${scope}`);
    const actorHash = sha256Hex(`${workspace}:${principal.actor}`);
    const confirmationHash = sha256Hex(`${workspace}:${input.confirmation}`);
    const targetKind = target.kind === "scope" ? "scope" : "topic_generation";
    return atomic(db, true, () => {
        const gens = target.kind === "topic"
            ? rows(db, "SELECT DISTINCT generation_id FROM team_topics WHERE scope=? AND topic=? ORDER BY generation_id ASC", scope, target.topic)
            : rows(db, "SELECT DISTINCT generation_id FROM team_topics WHERE scope=? ORDER BY generation_id ASC", scope);
        const genIds = gens.map((g) => g.generation_id);
        const counts = {
            current: 0,
            superseded: 0,
            pending: 0,
            rejected: 0,
            lifecycleOutcomes: 0,
            topicWatermarks: 0,
            unreferencedAliases: 0,
            unreferencedEvidenceWatermarks: 0,
        };
        const outboxSeqs = [];
        if (genIds.length > 0) {
            const ph = genIds.map(() => "?").join(",");
            for (const r of rows(db, `SELECT status, count(*) AS n FROM team_topics WHERE scope=? AND generation_id IN (${ph}) GROUP BY status`, scope, ...genIds)) {
                counts[r.status] = r.n;
            }
            counts.lifecycleOutcomes = rows(db, `SELECT count(*) AS n FROM team_lifecycle_outcomes WHERE workspace=? AND generation_id IN (${ph})`, workspace, ...genIds)[0].n;
            counts.topicWatermarks = rows(db, `SELECT count(*) AS n FROM team_topic_watermarks WHERE workspace=? AND generation_id IN (${ph})`, workspace, ...genIds)[0].n;
            for (const genId of genIds) {
                purgeGenerationLocal(db, workspace, scope, genId);
                const res = db
                    .prepare(`INSERT INTO team_purge_outbox
            (workspace_id, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash, fence_epoch, delivered_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
                    .run(workspace, genId, scopeHash, targetKind, purgedAt, actorHash, confirmationHash, fenceEpoch);
                outboxSeqs.push(Number(res.lastInsertRowid));
            }
            const cleaned = cleanupUnreferencedEvidence(db, workspace);
            counts.unreferencedAliases = cleaned.aliases;
            counts.unreferencedEvidenceWatermarks = cleaned.watermarks;
        }
        return { dryRun: false, workspace, scope, target, generations: genIds, counts, outboxSeqs };
    });
}
function sameLedgerPayload(a, b) {
    return (a.generation_id === b.generation_id &&
        a.scope_hash === b.scope_hash &&
        a.target_kind === b.target_kind &&
        a.purged_at === b.purged_at &&
        a.actor_hash === b.actor_hash &&
        a.confirmation_hash === b.confirmation_hash);
}
/**
 * Relay undelivered local outbox entries to the independent deletion ledger in ascending order.
 */
export function relayPurgeOutbox(db, ledgerDb, workspace, options = {}) {
    checkBackend(db);
    checkBackend(ledgerDb);
    const ws = label(workspace);
    const nowMs = (options.now ?? Date.now)();
    return atomic(ledgerDb, true, () => {
        initFrontier(ledgerDb, ws);
        const frontier = rows(ledgerDb, "SELECT committed_frontier_seq, restore_fence_epoch, restore_in_progress, active_restore_id FROM team_deletion_frontier WHERE workspace_id=?", ws)[0];
        const isAuthorizedRestore = options.restoreId !== undefined &&
            frontier.restore_in_progress === 1 &&
            frontier.active_restore_id === options.restoreId &&
            options.adoptedEpoch === frontier.restore_fence_epoch;
        const undelivered = rows(db, `SELECT ledger_seq, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash, fence_epoch
      FROM team_purge_outbox WHERE workspace_id=? AND delivered_at IS NULL ORDER BY ledger_seq ASC`, ws);
        let currentFrontier = frontier.committed_frontier_seq;
        let deliveredCount = 0;
        for (const entry of undelivered) {
            if (entry.ledger_seq <= currentFrontier) {
                const existing = rows(ledgerDb, "SELECT generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash FROM team_deletion_ledger WHERE workspace_id=? AND ledger_seq=?", ws, entry.ledger_seq)[0];
                if (!existing || !sameLedgerPayload(existing, entry)) {
                    throw new RecoveryError("ledger_conflict");
                }
                db.prepare("UPDATE team_purge_outbox SET delivered_at=? WHERE ledger_seq=?").run(nowMs, entry.ledger_seq);
                deliveredCount++;
                continue;
            }
            const effectiveEpoch = options.adoptedEpoch ?? entry.fence_epoch;
            if (effectiveEpoch < frontier.restore_fence_epoch) {
                throw new RecoveryError("stale_restore_epoch");
            }
            if (!isAuthorizedRestore && frontier.restore_in_progress === 1) {
                throw new RecoveryError("restore_in_progress");
            }
            if (entry.ledger_seq !== currentFrontier + 1) {
                throw new RecoveryError("outbox_sequence_gap");
            }
            ledgerDb
                .prepare(`INSERT INTO team_deletion_ledger
          (workspace_id, ledger_seq, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(ws, entry.ledger_seq, entry.generation_id, entry.scope_hash, entry.target_kind, entry.purged_at, entry.actor_hash, entry.confirmation_hash);
            currentFrontier = entry.ledger_seq;
            ledgerDb
                .prepare("UPDATE team_deletion_frontier SET committed_frontier_seq=? WHERE workspace_id=?")
                .run(currentFrontier, ws);
            db.prepare("UPDATE team_purge_outbox SET delivered_at=?, fence_epoch=? WHERE ledger_seq=?").run(nowMs, effectiveEpoch, entry.ledger_seq);
            deliveredCount++;
        }
        advanceSqliteSequence(db, "team_purge_outbox", currentFrontier);
        return { committedFrontierSeq: currentFrontier, deliveredCount };
    });
}
export function beginRestore(ledgerDb, workspace, restoreId) {
    checkBackend(ledgerDb);
    const ws = label(workspace);
    const rId = label(restoreId);
    return atomic(ledgerDb, true, () => {
        initFrontier(ledgerDb, ws);
        const row = rows(ledgerDb, "SELECT oldest_retained_seq, committed_frontier_seq, restore_fence_epoch, restore_in_progress FROM team_deletion_frontier WHERE workspace_id=?", ws)[0];
        if (row.restore_in_progress !== 0) {
            throw new RecoveryError("restore_in_progress");
        }
        const nextEpoch = row.restore_fence_epoch + 1;
        ledgerDb
            .prepare("UPDATE team_deletion_frontier SET restore_in_progress=1, active_restore_id=?, restore_fence_epoch=? WHERE workspace_id=?")
            .run(rId, nextEpoch, ws);
        return {
            workspace: ws,
            restoreId: rId,
            oldestRetainedSeq: row.oldest_retained_seq,
            committedFrontierSeq: row.committed_frontier_seq,
            fenceEpoch: nextEpoch,
        };
    });
}
export function abortRestore(ledgerDb, handle) {
    checkBackend(ledgerDb);
    atomic(ledgerDb, true, () => {
        const row = rows(ledgerDb, "SELECT restore_in_progress, active_restore_id FROM team_deletion_frontier WHERE workspace_id=?", handle.workspace)[0];
        if (!row || row.restore_in_progress !== 1 || row.active_restore_id !== handle.restoreId) {
            throw new RecoveryError("invalid_restore_state");
        }
        ledgerDb
            .prepare("UPDATE team_deletion_frontier SET restore_in_progress=0, active_restore_id=NULL WHERE workspace_id=?")
            .run(handle.workspace);
    });
}
export function cutoverRestore(ledgerDb, handle, expectedFrontierSeq) {
    checkBackend(ledgerDb);
    atomic(ledgerDb, true, () => {
        const row = rows(ledgerDb, "SELECT committed_frontier_seq, restore_in_progress, active_restore_id FROM team_deletion_frontier WHERE workspace_id=?", handle.workspace)[0];
        if (!row || row.restore_in_progress !== 1 || row.active_restore_id !== handle.restoreId) {
            throw new RecoveryError("invalid_restore_state");
        }
        if (row.committed_frontier_seq !== expectedFrontierSeq) {
            throw new RecoveryError("frontier_advanced_before_cutover");
        }
        ledgerDb
            .prepare("UPDATE team_deletion_frontier SET restore_in_progress=0, active_restore_id=NULL WHERE workspace_id=?")
            .run(handle.workspace);
    });
}
/**
 * Prove contiguous ledger coverage `[W + 1 .. F]`, replay all tombstones into staging DB,
 * reconcile any populated outbox rows, advance `sqlite_sequence`, and rebuild FTS.
 */
export function replayDeletionLedger(stagingDb, ledgerDb, handle, watermarkLedgerSeq, options = {}) {
    checkBackend(stagingDb);
    checkBackend(ledgerDb);
    const W = integer(watermarkLedgerSeq, 0);
    if (options.hasStableGenerationIds === false && options.hasDurableMapping !== true) {
        throw new RecoveryError("missing_generation_id_mapping");
    }
    const F = handle.committedFrontierSeq;
    if (handle.oldestRetainedSeq > W + 1 || F < W) {
        throw new RecoveryError("incomplete_deletion_ledger");
    }
    const fetched = rows(ledgerDb, `SELECT ledger_seq, workspace_id, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash
    FROM team_deletion_ledger
    WHERE workspace_id=? AND ledger_seq > ? AND ledger_seq <= ?
    ORDER BY ledger_seq ASC`, handle.workspace, W, F);
    const bySeq = new Map();
    for (const row of fetched) {
        const prev = bySeq.get(row.ledger_seq);
        if (prev) {
            if (!sameLedgerPayload(prev, row))
                throw new RecoveryError("ledger_conflict");
            continue;
        }
        bySeq.set(row.ledger_seq, row);
    }
    const ordered = [];
    for (let seq = W + 1; seq <= F; seq++) {
        const entry = bySeq.get(seq);
        if (!entry) {
            throw new RecoveryError(seq === F ? "ledger_missing_tail" : "ledger_sequence_gap");
        }
        ordered.push(entry);
    }
    atomic(stagingDb, true, () => {
        for (const entry of ordered) {
            purgeGenerationLocal(stagingDb, handle.workspace, null, entry.generation_id);
        }
        cleanupUnreferencedEvidence(stagingDb, handle.workspace);
    });
    const reconciled = relayPurgeOutbox(stagingDb, ledgerDb, handle.workspace, {
        adoptedEpoch: handle.fenceEpoch,
        restoreId: handle.restoreId,
        now: options.now,
    });
    advanceSqliteSequence(stagingDb, "team_purge_outbox", reconciled.committedFrontierSeq);
    rebuildTeamIndex(stagingDb);
    return {
        replayedSeqs: ordered.map((e) => e.ledger_seq),
        finalFrontierSeq: reconciled.committedFrontierSeq,
    };
}
