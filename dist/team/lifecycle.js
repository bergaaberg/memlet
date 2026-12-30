import { looksSecret } from "../check.js";
import { TeamError } from "./contract.js";
import { sha256Hex } from "./hash.js";
import { atomic, checkBackend, rows } from "./storage.js";
import { integer, label, prose, requestKey, shape, valid } from "./validation.js";
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPO_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const SOURCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const CREDENTIAL_PATTERNS = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\b(?:sk|pk|rk)[-_](?:live|test|ant|proj)?[-_]?[A-Za-z0-9]{12,}/,
    /\b(?:ghp|gho|ghs|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{12,}/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\b(?:password|passord|passwd|pwd|secret|token|api[_-]?key)\s*[:=]/i,
    /:\/\/[^/\s]+:[^/\s]+@/,
];
function hasCredentialPattern(value) {
    return CREDENTIAL_PATTERNS.some((re) => re.test(value));
}
function isValidRepoPath(value) {
    if (!value || value.length > 1024)
        return false;
    if (value.startsWith("/") || value.includes("\\") || value.includes("\0") || value.includes("://"))
        return false;
    const parts = value.split("/");
    return !parts.some((part) => part === "" || part === "." || part === "..");
}
function toBinding(row) {
    return {
        workspace: row.workspace,
        scope: row.scope,
        alias: row.alias,
        sourceType: row.source_type,
        repoId: row.repo_id,
        sourceId: row.source_id,
        path: row.path,
        sourceRev: row.source_rev,
        priorAlias: row.prior_alias,
        created: row.created,
    };
}
/**
 * Host-only evidence registration implementing ADR-evidence-identity.md (#42).
 * Never expose to MCP, agent CLI, or unprivileged callers.
 */
export function registerEvidence(db, input, options = {}) {
    checkBackend(db);
    shape(input, "workspace scope alias sourceType repoId sourceId path sourceRev priorAlias observedSourceSeq");
    const workspace = label(input.workspace);
    const scope = label(input.scope);
    const alias = label(input.alias);
    const sourceType = input.sourceType;
    valid(sourceType === "issue" || sourceType === "pr" || sourceType === "file");
    const repoId = input.repoId;
    valid(typeof repoId === "string" && REPO_RE.test(repoId) && !looksSecret(repoId) && !hasCredentialPattern(repoId));
    let sourceId = null;
    let path = null;
    let sourceRev = null;
    if (sourceType === "issue" || sourceType === "pr") {
        valid(typeof input.sourceId === "string" && input.sourceId.length > 0);
        valid(SOURCE_ID_RE.test(input.sourceId) &&
            !looksSecret(input.sourceId) &&
            !hasCredentialPattern(input.sourceId));
        valid(input.path === undefined || input.path === null);
        if (input.sourceRev !== undefined && input.sourceRev !== null) {
            valid(typeof input.sourceRev === "string" && SHA_RE.test(input.sourceRev));
            sourceRev = input.sourceRev;
        }
        sourceId = input.sourceId;
    }
    else {
        valid(input.sourceId === undefined || input.sourceId === null);
        valid(typeof input.path === "string" && isValidRepoPath(input.path) && !hasCredentialPattern(input.path));
        valid(typeof input.sourceRev === "string" && SHA_RE.test(input.sourceRev));
        path = input.path;
        sourceRev = input.sourceRev;
    }
    let priorAlias = null;
    if (input.priorAlias !== undefined && input.priorAlias !== null) {
        priorAlias = label(input.priorAlias);
        valid(priorAlias !== alias);
    }
    let observedSourceSeq = null;
    if (input.observedSourceSeq !== undefined && input.observedSourceSeq !== null) {
        observedSourceSeq = integer(input.observedSourceSeq, 1);
    }
    const now = options.now ?? Date.now;
    return atomic(db, true, () => {
        const existing = rows(db, "SELECT * FROM team_evidence_registry WHERE workspace=? AND scope=? AND alias=?", workspace, scope, alias)[0];
        if (existing) {
            if (existing.source_type === sourceType &&
                existing.repo_id === repoId &&
                existing.source_id === sourceId &&
                existing.path === path &&
                existing.source_rev === sourceRev &&
                existing.prior_alias === priorAlias) {
                return toBinding(existing);
            }
            throw new TeamError("conflict");
        }
        // Legacy anti-hijack rule: reject registering an alias already used by an unregistered topic ref.
        const legacy = rows(db, "SELECT 1 AS hit FROM team_topics WHERE scope=? AND ref=? LIMIT 1", scope, alias)[0];
        if (legacy) {
            throw new TeamError("conflict");
        }
        if (priorAlias !== null) {
            const prior = rows(db, "SELECT source_type, repo_id FROM team_evidence_registry WHERE workspace=? AND scope=? AND alias=?", workspace, scope, priorAlias)[0];
            if (!prior) {
                throw new TeamError("invalid");
            }
            if (prior.repo_id !== repoId || prior.source_type !== sourceType) {
                throw new TeamError("conflict");
            }
        }
        const created = now();
        db.prepare(`INSERT INTO team_evidence_registry
      (workspace, scope, alias, source_type, repo_id, source_id, path, source_rev, prior_alias, created)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(workspace, scope, alias, sourceType, repoId, sourceId, path, sourceRev, priorAlias, created);
        if (observedSourceSeq !== null) {
            const affectedKind = sourceType === "file" ? "procedure" : "working";
            db.prepare(`INSERT INTO team_evidence_watermarks
        (workspace, scope, alias, affected_kind, last_event_type, last_source_seq, retired, updated_at)
        VALUES (?, ?, ?, ?, 'observed', ?, 0, ?)`).run(workspace, scope, alias, affectedKind, observedSourceSeq, created);
        }
        return {
            workspace,
            scope,
            alias,
            sourceType,
            repoId,
            sourceId,
            path,
            sourceRev,
            priorAlias,
            created,
        };
    });
}
/**
 * Host-only observation watermark recorder for verified source sequences.
 * Requires the explicit `automate` grant on the target scope. Never clears retirement or overwrites closing events.
 */
export function recordEvidenceObservation(db, identity, policy, input, options = {}) {
    checkBackend(db);
    const principal = Object.freeze({ actor: label(identity.actor), client: label(identity.client) });
    shape(input, "workspace scope alias affectedKind sourceSeq");
    const workspace = label(input.workspace);
    const scope = label(input.scope);
    if (policy.allows(principal, scope, "automate") !== true) {
        throw new TeamError("missing");
    }
    const alias = label(input.alias);
    const affectedKind = input.affectedKind;
    valid(affectedKind === "working" || affectedKind === "procedure");
    const sourceSeq = integer(input.sourceSeq, 1);
    const now = options.now ?? Date.now;
    return atomic(db, true, () => {
        const reg = rows(db, "SELECT alias FROM team_evidence_registry WHERE workspace=? AND scope=? AND alias=?", workspace, scope, alias)[0];
        if (!reg)
            throw new TeamError("invalid");
        const updatedAt = now();
        const existing = rows(db, `SELECT last_event_type, last_source_seq, retired, updated_at
      FROM team_evidence_watermarks
      WHERE workspace=? AND scope=? AND alias=? AND affected_kind=?`, workspace, scope, alias, affectedKind)[0];
        if (!existing) {
            db.prepare(`INSERT INTO team_evidence_watermarks
        (workspace, scope, alias, affected_kind, last_event_type, last_source_seq, retired, updated_at)
        VALUES (?, ?, ?, ?, 'observed', ?, 0, ?)`).run(workspace, scope, alias, affectedKind, sourceSeq, updatedAt);
            return {
                workspace,
                scope,
                alias,
                affectedKind,
                lastEventType: "observed",
                lastSourceSeq: sourceSeq,
                retired: false,
                updatedAt,
            };
        }
        const closing = existing.last_event_type === "pr_merged" ||
            existing.last_event_type === "issue_closed" ||
            existing.last_event_type === "file_deleted" ||
            existing.last_event_type === "file_renamed";
        if (!closing && existing.retired === 0 && sourceSeq > existing.last_source_seq) {
            db.prepare(`UPDATE team_evidence_watermarks
        SET last_event_type='observed', last_source_seq=?, updated_at=?
        WHERE workspace=? AND scope=? AND alias=? AND affected_kind=?`).run(sourceSeq, updatedAt, workspace, scope, alias, affectedKind);
            return {
                workspace,
                scope,
                alias,
                affectedKind,
                lastEventType: "observed",
                lastSourceSeq: sourceSeq,
                retired: false,
                updatedAt,
            };
        }
        return {
            workspace,
            scope,
            alias,
            affectedKind,
            lastEventType: existing.last_event_type,
            lastSourceSeq: existing.last_source_seq,
            retired: existing.retired === 1,
            updatedAt: existing.updated_at,
        };
    });
}
/**
 * Host-only pure handler for normalized tracker lifecycle events (#18, ADR-lifecycle-events.md).
 * Requires the explicit `automate` grant on the target scope. Never exposed on MCP, CLI, or HTTP.
 */
export function applyTrackerEvent(db, identity, policy, event, options = {}) {
    checkBackend(db);
    const principal = Object.freeze({ actor: label(identity.actor), client: label(identity.client) });
    shape(event, "workspace scope eventId eventType source ordering observedAt reason");
    const workspace = label(event.workspace);
    const scope = label(event.scope);
    if (policy.allows(principal, scope, "automate") !== true) {
        throw new TeamError("missing");
    }
    const eventId = requestKey(event.eventId);
    const eventType = event.eventType;
    valid(eventType === "issue_closed" || eventType === "pr_merged" || eventType === "reopened");
    shape(event.source, "sourceType repoId sourceId");
    valid(event.source.sourceType === "issue" || event.source.sourceType === "pr");
    if (eventType === "issue_closed")
        valid(event.source.sourceType === "issue");
    if (eventType === "pr_merged")
        valid(event.source.sourceType === "pr");
    const repoId = event.source.repoId;
    valid(typeof repoId === "string" && REPO_RE.test(repoId) && !looksSecret(repoId) && !hasCredentialPattern(repoId));
    const sourceId = event.source.sourceId;
    valid(typeof sourceId === "string" &&
        SOURCE_ID_RE.test(sourceId) &&
        !looksSecret(sourceId) &&
        !hasCredentialPattern(sourceId));
    shape(event.ordering, "mode sequence");
    valid(event.ordering.mode === "source_seq");
    const sequence = integer(event.ordering.sequence, 1);
    const observedAt = integer(event.observedAt, 0);
    if (event.reason !== undefined) {
        prose(event.reason);
    }
    const payloadHash = sha256Hex(JSON.stringify([
        "memlet-lifecycle-v1",
        eventType,
        event.source.sourceType,
        repoId,
        sourceId,
        event.ordering.mode,
        sequence,
    ]));
    const now = options.now ?? Date.now;
    const result = atomic(db, true, () => {
        const existing = rows(db, "SELECT payload_hash, applied_at FROM team_lifecycle_events WHERE workspace=? AND scope=? AND event_id=?", workspace, scope, eventId)[0];
        if (existing) {
            if (existing.payload_hash !== payloadHash) {
                throw new TeamError("conflict");
            }
            const priorOutcomes = rows(db, `SELECT generation_id, revision, outcome, new_availability, fresh_evidence_alias
        FROM team_lifecycle_outcomes
        WHERE workspace=? AND scope=? AND event_id=?
        ORDER BY generation_id ASC`, workspace, scope, eventId).map((o) => ({
                generationId: o.generation_id,
                revision: o.revision,
                outcome: o.outcome,
                newAvailability: o.new_availability,
                freshEvidenceAlias: o.fresh_evidence_alias,
            }));
            return {
                workspace,
                scope,
                eventId,
                eventType,
                status: "duplicate",
                outcomes: priorOutcomes,
                appliedAt: existing.applied_at,
            };
        }
        const appliedAt = now();
        // Resolve exclusively through team_evidence_registry; orphaned legacy aliases never match.
        const matchingAliases = new Set(rows(db, `SELECT alias FROM team_evidence_registry
        WHERE workspace=? AND scope=? AND source_type=? AND repo_id=? AND source_id=?`, workspace, scope, event.source.sourceType, repoId, sourceId).map((r) => r.alias));
        // Update kind- and ordering-scoped evidence watermarks even when zero current rows exist yet.
        for (const alias of matchingAliases) {
            const curWm = rows(db, `SELECT last_source_seq, retired FROM team_evidence_watermarks
        WHERE workspace=? AND scope=? AND alias=? AND affected_kind='working'`, workspace, scope, alias)[0];
            if (!curWm) {
                db.prepare(`INSERT INTO team_evidence_watermarks
          (workspace, scope, alias, affected_kind, last_event_type, last_source_seq, retired, updated_at)
          VALUES (?, ?, ?, 'working', ?, ?, 0, ?)`).run(workspace, scope, alias, eventType, sequence, appliedAt);
            }
            else if (sequence > curWm.last_source_seq) {
                db.prepare(`UPDATE team_evidence_watermarks
          SET last_event_type=?, last_source_seq=?, updated_at=?
          WHERE workspace=? AND scope=? AND alias=? AND affected_kind='working'`).run(eventType, sequence, appliedAt, workspace, scope, alias);
            }
        }
        const outcomes = [];
        if (matchingAliases.size > 0) {
            const currentRows = rows(db, "SELECT seq, generation_id, kind, revision, availability, ref, observed_source_seq FROM team_topics WHERE scope=? AND status='current' ORDER BY seq ASC", scope);
            for (const row of currentRows) {
                const wm = rows(db, `SELECT effective_evidence_alias, effective_evidence_revision, last_source_seq
          FROM team_topic_watermarks
          WHERE workspace=? AND scope=? AND generation_id=?`, workspace, scope, row.generation_id)[0];
                const effectiveAlias = wm && wm.effective_evidence_alias && wm.effective_evidence_revision === row.revision
                    ? wm.effective_evidence_alias
                    : row.ref;
                if (!matchingAliases.has(effectiveAlias))
                    continue;
                if (row.kind !== "working") {
                    outcomes.push({
                        generationId: row.generation_id,
                        revision: row.revision,
                        outcome: "noop",
                        newAvailability: row.availability,
                        freshEvidenceAlias: null,
                    });
                    continue;
                }
                const lastSeq = Math.max(wm?.last_source_seq ?? 0, row.observed_source_seq);
                if (sequence <= lastSeq) {
                    outcomes.push({
                        generationId: row.generation_id,
                        revision: row.revision,
                        outcome: "stale",
                        newAvailability: row.availability,
                        freshEvidenceAlias: null,
                    });
                    continue;
                }
                // issue_closed / pr_merged -> invalidated; reopened -> needs_review (never silently restores active).
                const nextAvailability = eventType === "reopened" ? "needs_review" : "invalidated";
                db.prepare("UPDATE team_topics SET availability=? WHERE seq=?").run(nextAvailability, row.seq);
                if (wm) {
                    db.prepare("UPDATE team_topic_watermarks SET last_source_seq=?, updated_at=? WHERE workspace=? AND scope=? AND generation_id=?").run(sequence, appliedAt, workspace, scope, row.generation_id);
                }
                else {
                    db.prepare(`INSERT INTO team_topic_watermarks
            (workspace, scope, generation_id, effective_evidence_alias, effective_evidence_revision, last_source_seq, last_verified_rev, updated_at)
            VALUES (?, ?, ?, NULL, NULL, ?, NULL, ?)`).run(workspace, scope, row.generation_id, sequence, appliedAt);
                }
                outcomes.push({
                    generationId: row.generation_id,
                    revision: row.revision,
                    outcome: "applied",
                    newAvailability: nextAvailability,
                    freshEvidenceAlias: null,
                });
            }
        }
        db.prepare(`INSERT INTO team_lifecycle_events
      (workspace, scope, event_id, payload_hash, event_type, actor, observed_at, applied_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(workspace, scope, eventId, payloadHash, eventType, principal.actor, observedAt, appliedAt);
        const insertOutcome = db.prepare(`INSERT INTO team_lifecycle_outcomes
      (workspace, scope, event_id, generation_id, revision, outcome, new_availability, fresh_evidence_alias)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const o of outcomes) {
            insertOutcome.run(workspace, scope, eventId, o.generationId, o.revision, o.outcome, o.newAvailability, o.freshEvidenceAlias);
        }
        return {
            workspace,
            scope,
            eventId,
            eventType,
            status: "processed",
            outcomes,
            appliedAt,
        };
    });
    // Emit event identity only — never payload content, summaries, repo/source IDs, reasons, or secrets.
    options.onEvent?.({
        workspace: result.workspace,
        scope: result.scope,
        eventId: result.eventId,
        eventType: result.eventType,
        actor: principal.actor,
        status: result.status,
        outcomeCount: result.outcomes.length,
        appliedAt: result.appliedAt,
    });
    return result;
}
