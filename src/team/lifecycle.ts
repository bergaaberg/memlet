import { looksSecret } from "../check.ts";
import { TeamError, type Policy, type Principal, type RecordView, type TopicKind } from "./contract.ts";
import { sha256Hex } from "./hash.ts";
import { atomic, checkBackend, rows, type TeamDatabase } from "./storage.ts";
import { integer, label, prose, requestKey, shape, valid } from "./validation.ts";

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

export type FileOrderingEvidence =
  | { mode: "source_seq"; sequence: number }
  | {
      mode: "git_ancestry";
      rev: string;
      supersedesRev: string;
      verifiedAncestor: true;
      relation: "event_is_older_ancestor" | "event_descends_from_verified";
    }
  | { mode: "ambiguous"; rev: string };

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

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPO_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const SOURCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const CREDENTIAL_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk|pk|rk)[-_](?:live|test|ant|proj)?[-_]?[A-Za-z0-9]{12,}/,
  /\b(?:ghp|gho|ghs|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{12,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:password|passord|passwd|pwd|secret|token|api[_-]?key)\s*[:=]/i,
  /:\/\/[^/\s]+:[^/\s]+@/,
];

function hasCredentialPattern(value: string): boolean {
  return CREDENTIAL_PATTERNS.some((re) => re.test(value));
}

function isValidRepoPath(value: string): boolean {
  if (!value || value.length > 1024) return false;
  if (value.startsWith("/") || value.includes("\\") || value.includes("\0") || value.includes("://")) return false;
  const parts = value.split("/");
  return !parts.some((part) => part === "" || part === "." || part === "..");
}

function toBinding(row: {
  workspace: string;
  scope: string;
  alias: string;
  source_type: EvidenceSourceType;
  repo_id: string;
  source_id: string | null;
  path: string | null;
  source_rev: string | null;
  prior_alias: string | null;
  created: number;
}): EvidenceBinding {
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
export function registerEvidence(
  db: TeamDatabase,
  input: RegisterEvidenceInput,
  options: { now?: () => number } = {},
): EvidenceBinding {
  checkBackend(db);
  shape(input, "workspace scope alias sourceType repoId sourceId path sourceRev priorAlias observedSourceSeq");
  const workspace = label(input.workspace);
  const scope = label(input.scope);
  const alias = label(input.alias);
  const sourceType = input.sourceType;
  valid(sourceType === "issue" || sourceType === "pr" || sourceType === "file");

  const repoId = input.repoId;
  valid(
    typeof repoId === "string" && REPO_RE.test(repoId) && !looksSecret(repoId) && !hasCredentialPattern(repoId),
  );

  let sourceId: string | null = null;
  let path: string | null = null;
  let sourceRev: string | null = null;

  if (sourceType === "issue" || sourceType === "pr") {
    valid(typeof input.sourceId === "string" && input.sourceId.length > 0);
    valid(
      SOURCE_ID_RE.test(input.sourceId) &&
        !looksSecret(input.sourceId) &&
        !hasCredentialPattern(input.sourceId),
    );
    valid(input.path === undefined || input.path === null);
    if (input.sourceRev !== undefined && input.sourceRev !== null) {
      valid(typeof input.sourceRev === "string" && SHA_RE.test(input.sourceRev));
      sourceRev = input.sourceRev;
    }
    sourceId = input.sourceId;
  } else {
    valid(input.sourceId === undefined || input.sourceId === null);
    valid(typeof input.path === "string" && isValidRepoPath(input.path) && !hasCredentialPattern(input.path));
    valid(typeof input.sourceRev === "string" && SHA_RE.test(input.sourceRev));
    path = input.path;
    sourceRev = input.sourceRev;
  }

  let priorAlias: string | null = null;
  if (input.priorAlias !== undefined && input.priorAlias !== null) {
    priorAlias = label(input.priorAlias);
    valid(priorAlias !== alias);
  }

  let observedSourceSeq: number | null = null;
  if (input.observedSourceSeq !== undefined && input.observedSourceSeq !== null) {
    observedSourceSeq = integer(input.observedSourceSeq, 1);
  }

  const now = options.now ?? Date.now;

  return atomic(db, true, () => {
    const existing = rows<{
      workspace: string;
      scope: string;
      alias: string;
      source_type: EvidenceSourceType;
      repo_id: string;
      source_id: string | null;
      path: string | null;
      source_rev: string | null;
      prior_alias: string | null;
      created: number;
    }>(db, "SELECT * FROM team_evidence_registry WHERE workspace=? AND scope=? AND alias=?", workspace, scope, alias)[0];

    if (existing) {
      if (
        existing.source_type === sourceType &&
        existing.repo_id === repoId &&
        existing.source_id === sourceId &&
        existing.path === path &&
        existing.source_rev === sourceRev &&
        existing.prior_alias === priorAlias
      ) {
        return toBinding(existing);
      }
      throw new TeamError("conflict");
    }

    // Legacy anti-hijack rule: reject registering an alias already used by an unregistered topic ref.
    const legacy = rows<{ hit: number }>(
      db,
      "SELECT 1 AS hit FROM team_topics WHERE scope=? AND ref=? LIMIT 1",
      scope,
      alias,
    )[0];
    if (legacy) {
      throw new TeamError("conflict");
    }

    if (priorAlias !== null) {
      const prior = rows<{
        source_type: EvidenceSourceType;
        repo_id: string;
      }>(
        db,
        "SELECT source_type, repo_id FROM team_evidence_registry WHERE workspace=? AND scope=? AND alias=?",
        workspace,
        scope,
        priorAlias,
      )[0];
      if (!prior) {
        throw new TeamError("invalid");
      }
      if (prior.repo_id !== repoId || prior.source_type !== sourceType) {
        throw new TeamError("conflict");
      }
    }

    const created = now();
    db.prepare(
      `INSERT INTO team_evidence_registry
      (workspace, scope, alias, source_type, repo_id, source_id, path, source_rev, prior_alias, created)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(workspace, scope, alias, sourceType, repoId, sourceId, path, sourceRev, priorAlias, created);

    if (observedSourceSeq !== null) {
      const affectedKind = sourceType === "file" ? "procedure" : "working";
      db.prepare(
        `INSERT INTO team_evidence_watermarks
        (workspace, scope, alias, affected_kind, last_event_type, last_source_seq, retired, updated_at)
        VALUES (?, ?, ?, ?, 'observed', ?, 0, ?)`,
      ).run(workspace, scope, alias, affectedKind, observedSourceSeq, created);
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
export function recordEvidenceObservation(
  db: TeamDatabase,
  identity: Principal,
  policy: Policy,
  input: RecordEvidenceObservationInput,
  options: { now?: () => number } = {},
): EvidenceObservation {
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
    const reg = rows<{ alias: string }>(
      db,
      "SELECT alias FROM team_evidence_registry WHERE workspace=? AND scope=? AND alias=?",
      workspace,
      scope,
      alias,
    )[0];
    if (!reg) throw new TeamError("invalid");

    const updatedAt = now();
    const existing = rows<{
      last_event_type: string;
      last_source_seq: number;
      retired: number;
      non_seq_dirty: number;
      updated_at: number;
    }>(
      db,
      `SELECT last_event_type, last_source_seq, retired, non_seq_dirty, updated_at
      FROM team_evidence_watermarks
      WHERE workspace=? AND scope=? AND alias=? AND affected_kind=?`,
      workspace,
      scope,
      alias,
      affectedKind,
    )[0];

    if (!existing) {
      db.prepare(
        `INSERT INTO team_evidence_watermarks
        (workspace, scope, alias, affected_kind, last_event_type, last_source_seq, retired, updated_at)
        VALUES (?, ?, ?, ?, 'observed', ?, 0, ?)`,
      ).run(workspace, scope, alias, affectedKind, sourceSeq, updatedAt);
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

    const closing =
      existing.last_event_type === "pr_merged" ||
      existing.last_event_type === "issue_closed" ||
      existing.last_event_type === "file_deleted" ||
      existing.last_event_type === "file_renamed";
    if (!closing && existing.retired === 0 && existing.non_seq_dirty === 0 && sourceSeq > existing.last_source_seq) {
      db.prepare(
        `UPDATE team_evidence_watermarks
        SET last_event_type='observed', last_source_seq=?, updated_at=?
        WHERE workspace=? AND scope=? AND alias=? AND affected_kind=?`,
      ).run(sourceSeq, updatedAt, workspace, scope, alias, affectedKind);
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
export function applyTrackerEvent(
  db: TeamDatabase,
  identity: Principal,
  policy: Policy,
  event: TrackerEvent,
  options: LifecycleOptions = {},
): LifecycleResult {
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
  if (eventType === "issue_closed") valid(event.source.sourceType === "issue");
  if (eventType === "pr_merged") valid(event.source.sourceType === "pr");
  const repoId = event.source.repoId;
  valid(
    typeof repoId === "string" && REPO_RE.test(repoId) && !looksSecret(repoId) && !hasCredentialPattern(repoId),
  );
  const sourceId = event.source.sourceId;
  valid(
    typeof sourceId === "string" &&
      SOURCE_ID_RE.test(sourceId) &&
      !looksSecret(sourceId) &&
      !hasCredentialPattern(sourceId),
  );

  shape(event.ordering, "mode sequence");
  valid(event.ordering.mode === "source_seq");
  const sequence = integer(event.ordering.sequence, 1);
  const observedAt = integer(event.observedAt, 0);
  if (event.reason !== undefined) {
    prose(event.reason);
  }

  const payloadHash = sha256Hex(
    JSON.stringify([
      "memlet-lifecycle-v1",
      eventType,
      event.source.sourceType,
      repoId,
      sourceId,
      event.ordering.mode,
      sequence,
    ]),
  );

  const now = options.now ?? Date.now;

  const result = atomic(db, true, (): LifecycleResult => {
    const existing = rows<{
      payload_hash: string;
      applied_at: number;
    }>(
      db,
      "SELECT payload_hash, applied_at FROM team_lifecycle_events WHERE workspace=? AND scope=? AND event_id=?",
      workspace,
      scope,
      eventId,
    )[0];

    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        throw new TeamError("conflict");
      }
      const priorOutcomes = rows<{
        generation_id: string;
        revision: number | null;
        outcome: LifecycleOutcome["outcome"];
        new_availability: RecordView["availability"] | null;
        fresh_evidence_alias: string | null;
      }>(
        db,
        `SELECT generation_id, revision, outcome, new_availability, fresh_evidence_alias
        FROM team_lifecycle_outcomes
        WHERE workspace=? AND scope=? AND event_id=?
        ORDER BY generation_id ASC`,
        workspace,
        scope,
        eventId,
      ).map((o) => ({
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
    const matchingAliases = new Set(
      rows<{ alias: string }>(
        db,
        `SELECT alias FROM team_evidence_registry
        WHERE workspace=? AND scope=? AND source_type=? AND repo_id=? AND source_id=?`,
        workspace,
        scope,
        event.source.sourceType,
        repoId,
        sourceId,
      ).map((r) => r.alias),
    );

    // Update kind- and ordering-scoped evidence watermarks even when zero current rows exist yet.
    for (const alias of matchingAliases) {
      const curWm = rows<{ last_source_seq: number; retired: number }>(
        db,
        `SELECT last_source_seq, retired FROM team_evidence_watermarks
        WHERE workspace=? AND scope=? AND alias=? AND affected_kind='working'`,
        workspace,
        scope,
        alias,
      )[0];
      if (!curWm) {
        db.prepare(
          `INSERT INTO team_evidence_watermarks
          (workspace, scope, alias, affected_kind, last_event_type, last_source_seq, retired, updated_at)
          VALUES (?, ?, ?, 'working', ?, ?, 0, ?)`,
        ).run(workspace, scope, alias, eventType, sequence, appliedAt);
      } else if (sequence > curWm.last_source_seq) {
        db.prepare(
          `UPDATE team_evidence_watermarks
          SET last_event_type=?, last_source_seq=?, updated_at=?
          WHERE workspace=? AND scope=? AND alias=? AND affected_kind='working'`,
        ).run(eventType, sequence, appliedAt, workspace, scope, alias);
      }
    }

    const outcomes: LifecycleOutcome[] = [];
    if (matchingAliases.size > 0) {
      const currentRows = rows<{
        seq: number;
        generation_id: string;
        kind: TopicKind;
        revision: number;
        availability: RecordView["availability"];
        ref: string;
        observed_source_seq: number;
      }>(
        db,
        "SELECT seq, generation_id, kind, revision, availability, ref, observed_source_seq FROM team_topics WHERE scope=? AND status='current' ORDER BY seq ASC",
        scope,
      );

      for (const row of currentRows) {
        const wm = rows<{
          effective_evidence_alias: string | null;
          effective_evidence_revision: number | null;
          last_source_seq: number;
        }>(
          db,
          `SELECT effective_evidence_alias, effective_evidence_revision, last_source_seq
          FROM team_topic_watermarks
          WHERE workspace=? AND scope=? AND generation_id=?`,
          workspace,
          scope,
          row.generation_id,
        )[0];

        const effectiveAlias =
          wm && wm.effective_evidence_alias && wm.effective_evidence_revision === row.revision
            ? wm.effective_evidence_alias
            : row.ref;
        if (!matchingAliases.has(effectiveAlias)) continue;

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
        const nextAvailability: RecordView["availability"] =
          eventType === "reopened" ? "needs_review" : "invalidated";

        db.prepare("UPDATE team_topics SET availability=? WHERE seq=?").run(nextAvailability, row.seq);
        if (wm) {
          db.prepare(
            "UPDATE team_topic_watermarks SET last_source_seq=?, updated_at=? WHERE workspace=? AND scope=? AND generation_id=?",
          ).run(sequence, appliedAt, workspace, scope, row.generation_id);
        } else {
          db.prepare(
            `INSERT INTO team_topic_watermarks
            (workspace, scope, generation_id, effective_evidence_alias, effective_evidence_revision, last_source_seq, last_verified_rev, updated_at)
            VALUES (?, ?, ?, NULL, NULL, ?, NULL, ?)`,
          ).run(workspace, scope, row.generation_id, sequence, appliedAt);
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

    db.prepare(
      `INSERT INTO team_lifecycle_events
      (workspace, scope, event_id, payload_hash, event_type, actor, observed_at, applied_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(workspace, scope, eventId, payloadHash, eventType, principal.actor, observedAt, appliedAt);

    outcomes.sort((a, b) => (a.generationId < b.generationId ? -1 : a.generationId > b.generationId ? 1 : 0));
    const insertOutcome = db.prepare(
      `INSERT INTO team_lifecycle_outcomes
      (workspace, scope, event_id, generation_id, revision, outcome, new_availability, fresh_evidence_alias)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const o of outcomes) {
      insertOutcome.run(
        workspace,
        scope,
        eventId,
        o.generationId,
        o.revision,
        o.outcome,
        o.newAvailability,
        o.freshEvidenceAlias,
      );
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

/**
 * Host-only pure handler for normalized file change/deletion/rename events (#19, ADR-lifecycle-events.md).
 * Requires the explicit `automate` grant on the target scope. Never exposed on MCP, CLI, or HTTP.
 */
export function applyFileEvent(
  db: TeamDatabase,
  identity: Principal,
  policy: Policy,
  event: FileEvent,
  options: LifecycleOptions = {},
): LifecycleResult {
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
  valid(eventType === "file_changed" || eventType === "file_deleted" || eventType === "file_renamed");

  shape(event.source, "repoId path newPath newAlias newSourceRev");
  const repoId = event.source.repoId;
  valid(typeof repoId === "string" && REPO_RE.test(repoId) && !looksSecret(repoId) && !hasCredentialPattern(repoId));
  const path = event.source.path;
  valid(typeof path === "string" && isValidRepoPath(path) && !hasCredentialPattern(path));

  let newPath: string | null = null;
  let newAlias: string | null = null;
  let newSourceRev: string | null = null;
  if (eventType === "file_renamed") {
    valid(typeof event.source.newPath === "string" && isValidRepoPath(event.source.newPath) && !hasCredentialPattern(event.source.newPath));
    newPath = event.source.newPath;
    if (event.source.newAlias !== undefined) {
      newAlias = label(event.source.newAlias);
    }
    if (event.source.newSourceRev !== undefined) {
      valid(typeof event.source.newSourceRev === "string" && SHA_RE.test(event.source.newSourceRev));
      newSourceRev = event.source.newSourceRev;
    }
  } else {
    valid(
      event.source.newPath === undefined &&
        event.source.newAlias === undefined &&
        event.source.newSourceRev === undefined,
    );
  }

  const ordering = event.ordering;
  valid(ordering && typeof ordering === "object" && !Array.isArray(ordering));
  let eventSeq: number | null = null;
  if (ordering.mode === "source_seq") {
    shape(ordering, "mode sequence");
    eventSeq = integer(ordering.sequence, 1);
  } else if (ordering.mode === "git_ancestry") {
    shape(ordering, "mode rev supersedesRev verifiedAncestor relation");
    valid(
      typeof ordering.rev === "string" &&
        SHA_RE.test(ordering.rev) &&
        typeof ordering.supersedesRev === "string" &&
        SHA_RE.test(ordering.supersedesRev) &&
        ordering.verifiedAncestor === true &&
        (ordering.relation === "event_is_older_ancestor" || ordering.relation === "event_descends_from_verified"),
    );
  } else if (ordering.mode === "ambiguous") {
    shape(ordering, "mode rev");
    valid(typeof ordering.rev === "string" && SHA_RE.test(ordering.rev));
  } else {
    throw new TeamError("invalid");
  }

  const observedAt = integer(event.observedAt, 0);
  if (event.reason !== undefined) {
    prose(event.reason);
  }

  const payloadHash = sha256Hex(
    JSON.stringify([
      "memlet-lifecycle-v1",
      eventType,
      "file",
      repoId,
      path,
      newPath,
      newAlias,
      newSourceRev,
      ordering,
    ]),
  );

  const now = options.now ?? Date.now;
  const isRetirement = eventType === "file_deleted" || eventType === "file_renamed";

  const result = atomic(db, true, (): LifecycleResult => {
    const existing = rows<{ payload_hash: string; applied_at: number }>(
      db,
      "SELECT payload_hash, applied_at FROM team_lifecycle_events WHERE workspace=? AND scope=? AND event_id=?",
      workspace,
      scope,
      eventId,
    )[0];
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        throw new TeamError("conflict");
      }
      const priorOutcomes = rows<{
        generation_id: string;
        revision: number | null;
        outcome: LifecycleOutcome["outcome"];
        new_availability: RecordView["availability"] | null;
        fresh_evidence_alias: string | null;
      }>(
        db,
        `SELECT generation_id, revision, outcome, new_availability, fresh_evidence_alias
        FROM team_lifecycle_outcomes
        WHERE workspace=? AND scope=? AND event_id=?
        ORDER BY generation_id ASC`,
        workspace,
        scope,
        eventId,
      ).map((o) => ({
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
    const matchedBindings = rows<{ alias: string; source_rev: string | null }>(
      db,
      `SELECT alias, source_rev FROM team_evidence_registry
      WHERE workspace=? AND scope=? AND source_type='file' AND repo_id=? AND path=?
      ORDER BY created ASC, alias ASC`,
      workspace,
      scope,
      repoId,
      path,
    );
    const matchingMap = new Map(matchedBindings.map((b) => [b.alias, b.source_rev]));

    // On file_renamed, mint the new registry alias linking prior_alias even when zero current topic rows exist.
    if (eventType === "file_renamed" && matchedBindings.length > 0 && newAlias && newPath) {
      const prior = matchedBindings[matchedBindings.length - 1]!;
      const revForNew =
        newSourceRev ?? (ordering.mode === "source_seq" ? prior.source_rev : ordering.rev);
      valid(typeof revForNew === "string" && SHA_RE.test(revForNew));
      const existingNew = rows<{
        source_type: EvidenceSourceType;
        repo_id: string;
        path: string | null;
        source_rev: string | null;
        prior_alias: string | null;
      }>(
        db,
        "SELECT source_type, repo_id, path, source_rev, prior_alias FROM team_evidence_registry WHERE workspace=? AND scope=? AND alias=?",
        workspace,
        scope,
        newAlias,
      )[0];
      if (existingNew) {
        if (
          existingNew.source_type !== "file" ||
          existingNew.repo_id !== repoId ||
          existingNew.path !== newPath ||
          existingNew.source_rev !== revForNew ||
          existingNew.prior_alias !== prior.alias
        ) {
          throw new TeamError("conflict");
        }
      } else {
        const legacy = rows<{ hit: number }>(
          db,
          "SELECT 1 AS hit FROM team_topics WHERE scope=? AND ref=? LIMIT 1",
          scope,
          newAlias,
        )[0];
        if (legacy) throw new TeamError("conflict");
        db.prepare(
          `INSERT INTO team_evidence_registry
          (workspace, scope, alias, source_type, repo_id, source_id, path, source_rev, prior_alias, created)
          VALUES (?, ?, ?, 'file', ?, NULL, ?, ?, ?, ?)`,
        ).run(workspace, scope, newAlias, repoId, newPath, revForNew, prior.alias, appliedAt);
      }
    }

    // Update kind- and ordering-scoped evidence watermarks even when zero current rows exist yet.
    // Advance (last_event_type, last_source_seq) together only when eventSeq > last_source_seq; keep retirement and non-sequenced dirtiness sticky.
    for (const b of matchedBindings) {
      const isNonSeqChange =
        ordering.mode === "ambiguous"
          ? true
          : ordering.mode === "git_ancestry"
            ? !(
                ordering.rev === b.source_rev ||
                (ordering.supersedesRev === b.source_rev && ordering.relation === "event_is_older_ancestor")
              )
            : false;

      const curWm = rows<{ last_source_seq: number; retired: number; non_seq_dirty: number }>(
        db,
        `SELECT last_source_seq, retired, non_seq_dirty FROM team_evidence_watermarks
        WHERE workspace=? AND scope=? AND alias=? AND affected_kind='procedure'`,
        workspace,
        scope,
        b.alias,
      )[0];
      if (!curWm) {
        if (eventSeq !== null || isRetirement || isNonSeqChange) {
          db.prepare(
            `INSERT INTO team_evidence_watermarks
            (workspace, scope, alias, affected_kind, last_event_type, last_source_seq, retired, non_seq_dirty, updated_at)
            VALUES (?, ?, ?, 'procedure', ?, ?, ?, ?, ?)`,
          ).run(
            workspace,
            scope,
            b.alias,
            eventType,
            eventSeq ?? 0,
            isRetirement ? 1 : 0,
            isNonSeqChange ? 1 : 0,
            appliedAt,
          );
        }
      } else {
        const nextRetired = curWm.retired === 1 || isRetirement ? 1 : 0;
        const nextDirty = curWm.non_seq_dirty === 1 || isNonSeqChange ? 1 : 0;
        if (eventSeq !== null && eventSeq > curWm.last_source_seq) {
          db.prepare(
            `UPDATE team_evidence_watermarks
            SET last_event_type=?, last_source_seq=?, retired=?, non_seq_dirty=?, updated_at=?
            WHERE workspace=? AND scope=? AND alias=? AND affected_kind='procedure'`,
          ).run(eventType, eventSeq, nextRetired, nextDirty, appliedAt, workspace, scope, b.alias);
        } else if (nextRetired !== curWm.retired || nextDirty !== curWm.non_seq_dirty) {
          db.prepare(
            `UPDATE team_evidence_watermarks
            SET retired=?, non_seq_dirty=?, updated_at=?
            WHERE workspace=? AND scope=? AND alias=? AND affected_kind='procedure'`,
          ).run(nextRetired, nextDirty, appliedAt, workspace, scope, b.alias);
        }
      }
    }

    const outcomes: LifecycleOutcome[] = [];
    if (matchingMap.size > 0) {
      const currentRows = rows<{
        seq: number;
        generation_id: string;
        kind: TopicKind;
        revision: number;
        availability: RecordView["availability"];
        ref: string;
        observed_source_seq: number;
      }>(
        db,
        "SELECT seq, generation_id, kind, revision, availability, ref, observed_source_seq FROM team_topics WHERE scope=? AND status='current' ORDER BY seq ASC",
        scope,
      );

      for (const row of currentRows) {
        const wm = rows<{
          effective_evidence_alias: string | null;
          effective_evidence_revision: number | null;
          last_source_seq: number;
          last_verified_rev: string | null;
        }>(
          db,
          `SELECT effective_evidence_alias, effective_evidence_revision, last_source_seq, last_verified_rev
          FROM team_topic_watermarks
          WHERE workspace=? AND scope=? AND generation_id=?`,
          workspace,
          scope,
          row.generation_id,
        )[0];

        const effectiveAlias =
          wm && wm.effective_evidence_alias && wm.effective_evidence_revision === row.revision
            ? wm.effective_evidence_alias
            : row.ref;
        if (!matchingMap.has(effectiveAlias)) continue;

        if (row.kind !== "procedure") {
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
        const verifiedRev = wm?.last_verified_rev ?? matchingMap.get(effectiveAlias) ?? null;

        let isStale = false;
        if (ordering.mode === "source_seq") {
          if (eventSeq! <= lastSeq) isStale = true;
        } else if (ordering.mode === "git_ancestry") {
          if (
            ordering.rev === verifiedRev ||
            (ordering.supersedesRev === verifiedRev && ordering.relation === "event_is_older_ancestor")
          ) {
            isStale = true;
          }
        }
        // mode === "ambiguous" never suppresses as stale; always flags needs_review.

        if (isStale) {
          outcomes.push({
            generationId: row.generation_id,
            revision: row.revision,
            outcome: "stale",
            newAvailability: row.availability,
            freshEvidenceAlias: null,
          });
          continue;
        }

        db.prepare("UPDATE team_topics SET availability='needs_review' WHERE seq=?").run(row.seq);
        const nextSeq = eventSeq !== null ? Math.max(lastSeq, eventSeq) : lastSeq;
        if (wm) {
          db.prepare(
            "UPDATE team_topic_watermarks SET last_source_seq=?, updated_at=? WHERE workspace=? AND scope=? AND generation_id=?",
          ).run(nextSeq, appliedAt, workspace, scope, row.generation_id);
        } else {
          db.prepare(
            `INSERT INTO team_topic_watermarks
            (workspace, scope, generation_id, effective_evidence_alias, effective_evidence_revision, last_source_seq, last_verified_rev, updated_at)
            VALUES (?, ?, ?, NULL, NULL, ?, ?, ?)`,
          ).run(workspace, scope, row.generation_id, nextSeq, verifiedRev, appliedAt);
        }

        outcomes.push({
          generationId: row.generation_id,
          revision: row.revision,
          outcome: "needs_review",
          newAvailability: "needs_review",
          freshEvidenceAlias: null,
        });
      }
    }

    db.prepare(
      `INSERT INTO team_lifecycle_events
      (workspace, scope, event_id, payload_hash, event_type, actor, observed_at, applied_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(workspace, scope, eventId, payloadHash, eventType, principal.actor, observedAt, appliedAt);

    outcomes.sort((a, b) => (a.generationId < b.generationId ? -1 : a.generationId > b.generationId ? 1 : 0));
    const insertOutcome = db.prepare(
      `INSERT INTO team_lifecycle_outcomes
      (workspace, scope, event_id, generation_id, revision, outcome, new_availability, fresh_evidence_alias)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const o of outcomes) {
      insertOutcome.run(
        workspace,
        scope,
        eventId,
        o.generationId,
        o.revision,
        o.outcome,
        o.newAvailability,
        o.freshEvidenceAlias,
      );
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

/**
 * Separate human reviewer operation to re-verify a needs_review/invalidated topic against fresh registered evidence (#19).
 * Requires `read` + `approve` + `policy.evidence`. Automation-only principals are denied.
 */
export function reverifyTopic(
  db: TeamDatabase,
  identity: Principal,
  policy: Policy,
  input: ReverifyInput,
  options: LifecycleOptions = {},
): ReverifyResult {
  checkBackend(db);
  const principal = Object.freeze({ actor: label(identity.actor), client: label(identity.client) });
  shape(input, "workspace scope topic eventId expectedRevision freshEvidenceAlias verifiedSourceSeq observedAt reason");
  const workspace = label(input.workspace);
  const scope = label(input.scope);
  const topic = label(input.topic);
  const eventId = requestKey(input.eventId);
  const expectedRevision = integer(input.expectedRevision, 1);
  const freshEvidenceAlias = label(input.freshEvidenceAlias);
  const verifiedSourceSeq = input.verifiedSourceSeq === undefined ? undefined : integer(input.verifiedSourceSeq, 0);
  const observedAt = integer(input.observedAt, 0);
  if (input.reason !== undefined) {
    prose(input.reason);
  }

  if (
    policy.allows(principal, scope, "read") !== true ||
    policy.allows(principal, scope, "approve") !== true ||
    policy.evidence(principal, { scope, ref: freshEvidenceAlias }) !== true
  ) {
    throw new TeamError("missing");
  }

  const payloadHash = sha256Hex(
    JSON.stringify([
      "memlet-reverify-v1",
      topic,
      expectedRevision,
      freshEvidenceAlias,
      verifiedSourceSeq ?? null,
    ]),
  );

  const now = options.now ?? Date.now;

  const result = atomic(db, true, (): ReverifyResult => {
    const existing = rows<{ payload_hash: string; applied_at: number }>(
      db,
      "SELECT payload_hash, applied_at FROM team_lifecycle_events WHERE workspace=? AND scope=? AND event_id=?",
      workspace,
      scope,
      eventId,
    )[0];
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        throw new TeamError("conflict");
      }
      const prior = rows<{ generation_id: string; revision: number; new_availability: RecordView["availability"]; fresh_evidence_alias: string }>(
        db,
        `SELECT generation_id, revision, new_availability, fresh_evidence_alias
        FROM team_lifecycle_outcomes WHERE workspace=? AND scope=? AND event_id=?`,
        workspace,
        scope,
        eventId,
      )[0];
      if (!prior) throw new TeamError("conflict");
      return {
        workspace,
        scope,
        eventId,
        eventType: "reverified",
        status: "duplicate",
        generationId: prior.generation_id,
        revision: prior.revision,
        availability: prior.new_availability,
        freshEvidenceAlias: prior.fresh_evidence_alias,
        appliedAt: existing.applied_at,
      };
    }

    const freshBinding = rows<{ source_type: EvidenceSourceType; source_rev: string | null }>(
      db,
      "SELECT source_type, source_rev FROM team_evidence_registry WHERE workspace=? AND scope=? AND alias=?",
      workspace,
      scope,
      freshEvidenceAlias,
    )[0];
    if (!freshBinding) {
      throw new TeamError("invalid");
    }

    const current = rows<{
      seq: number;
      generation_id: string;
      kind: TopicKind;
      revision: number;
      availability: RecordView["availability"];
      ref: string;
    }>(
      db,
      "SELECT seq, generation_id, kind, revision, availability, ref FROM team_topics WHERE scope=? AND topic=? AND status='current'",
      scope,
      topic,
    )[0];
    if (!current || current.revision !== expectedRevision) {
      throw new TeamError("conflict");
    }
    if (current.availability !== "needs_review" && current.availability !== "invalidated") {
      throw new TeamError("conflict");
    }

    // Reject incompatible binding types before any writes.
    if (current.kind === "procedure" && freshBinding.source_type !== "file") {
      throw new TeamError("conflict");
    }
    if (current.kind === "working" && freshBinding.source_type !== "issue" && freshBinding.source_type !== "pr") {
      throw new TeamError("conflict");
    }

    const wm = rows<{ last_source_seq: number }>(
      db,
      "SELECT last_source_seq FROM team_topic_watermarks WHERE workspace=? AND scope=? AND generation_id=?",
      workspace,
      scope,
      current.generation_id,
    )[0];
    if (verifiedSourceSeq !== undefined && wm && verifiedSourceSeq < wm.last_source_seq) {
      throw new TeamError("conflict");
    }

    const affectedKind =
      current.kind === "procedure" ? "procedure" : current.kind === "working" ? "working" : null;
    let trustedObservedSeq = 0;
    if (affectedKind !== null) {
      const evWm = rows<{
        retired: number;
        non_seq_dirty: number;
        last_event_type: string;
        last_source_seq: number;
      }>(
        db,
        `SELECT retired, non_seq_dirty, last_event_type, last_source_seq
        FROM team_evidence_watermarks
        WHERE workspace=? AND scope=? AND alias=? AND affected_kind=?`,
        workspace,
        scope,
        freshEvidenceAlias,
        affectedKind,
      )[0];
      if (evWm) {
        if (evWm.retired === 1 || evWm.non_seq_dirty === 1) {
          throw new TeamError("conflict");
        }
        if (
          current.kind === "working" &&
          (evWm.last_event_type === "pr_merged" || evWm.last_event_type === "issue_closed")
        ) {
          throw new TeamError("conflict");
        }
        if (verifiedSourceSeq !== undefined && verifiedSourceSeq < evWm.last_source_seq) {
          throw new TeamError("conflict");
        }
        if (evWm.last_event_type !== "observed" && verifiedSourceSeq === undefined && evWm.last_source_seq > 0) {
          throw new TeamError("conflict");
        }
        if (evWm.last_event_type === "observed") {
          trustedObservedSeq = evWm.last_source_seq;
        }
      }
    }

    const appliedAt = now();
    db.prepare("UPDATE team_topics SET availability='active' WHERE seq=?").run(current.seq);

    // Persist revision-scoped effective verified alias and trusted observation sequence without rewriting historical ref/author/reviewer.
    const nextSeq = Math.max(wm?.last_source_seq ?? 0, trustedObservedSeq, verifiedSourceSeq ?? 0);
    if (wm) {
      db.prepare(
        `UPDATE team_topic_watermarks
        SET effective_evidence_alias=?, effective_evidence_revision=?, last_source_seq=?, last_verified_rev=?, updated_at=?
        WHERE workspace=? AND scope=? AND generation_id=?`,
      ).run(freshEvidenceAlias, current.revision, nextSeq, freshBinding.source_rev, appliedAt, workspace, scope, current.generation_id);
    } else {
      db.prepare(
        `INSERT INTO team_topic_watermarks
        (workspace, scope, generation_id, effective_evidence_alias, effective_evidence_revision, last_source_seq, last_verified_rev, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(workspace, scope, current.generation_id, freshEvidenceAlias, current.revision, nextSeq, freshBinding.source_rev, appliedAt);
    }

    db.prepare(
      `INSERT INTO team_lifecycle_events
      (workspace, scope, event_id, payload_hash, event_type, actor, observed_at, applied_at)
      VALUES (?, ?, ?, ?, 'reverified', ?, ?, ?)`,
    ).run(workspace, scope, eventId, payloadHash, principal.actor, observedAt, appliedAt);

    db.prepare(
      `INSERT INTO team_lifecycle_outcomes
      (workspace, scope, event_id, generation_id, revision, outcome, new_availability, fresh_evidence_alias)
      VALUES (?, ?, ?, ?, ?, 'applied', 'active', ?)`,
    ).run(workspace, scope, eventId, current.generation_id, current.revision, freshEvidenceAlias);

    return {
      workspace,
      scope,
      eventId,
      eventType: "reverified",
      status: "processed",
      generationId: current.generation_id,
      revision: current.revision,
      availability: "active",
      freshEvidenceAlias,
      appliedAt,
    };
  });

  options.onEvent?.({
    workspace: result.workspace,
    scope: result.scope,
    eventId: result.eventId,
    eventType: "reverified",
    actor: principal.actor,
    status: result.status,
    outcomeCount: 1,
    appliedAt: result.appliedAt,
  });

  return result;
}

/**
 * Read append-only lifecycle transition history for a topic, redacting freshEvidenceAlias when unauthorized.
 */
export function lifecycleHistory(
  db: TeamDatabase,
  identity: Principal,
  policy: Policy,
  input: { workspace: string; scope: string; topic: string; limit?: number },
): LifecycleHistoryEntry[] {
  checkBackend(db);
  const principal = Object.freeze({ actor: label(identity.actor), client: label(identity.client) });
  shape(input, "workspace scope topic limit");
  const workspace = label(input.workspace);
  const scope = label(input.scope);
  const topic = label(input.topic);
  const limit = integer(input.limit ?? 50, 1, 100);
  if (policy.allows(principal, scope, "read") !== true) {
    throw new TeamError("missing");
  }
  return rows<{
    event_id: string;
    event_type: LifecycleEventType;
    actor: string;
    generation_id: string;
    revision: number | null;
    outcome: LifecycleOutcome["outcome"];
    new_availability: RecordView["availability"] | null;
    fresh_evidence_alias: string | null;
    observed_at: number;
    applied_at: number;
  }>(
    db,
    `SELECT e.event_id, e.event_type, e.actor, o.generation_id, o.revision, o.outcome, o.new_availability,
            o.fresh_evidence_alias, e.observed_at, e.applied_at
    FROM team_lifecycle_outcomes o
    JOIN team_lifecycle_events e
      ON e.workspace = o.workspace AND e.scope = o.scope AND e.event_id = o.event_id
    WHERE o.workspace=? AND o.scope=?
      AND o.generation_id IN (SELECT DISTINCT generation_id FROM team_topics WHERE scope=? AND topic=?)
    ORDER BY e.applied_at DESC, e.rowid DESC
    LIMIT ?`,
    workspace,
    scope,
    scope,
    topic,
    limit,
  ).map((r) => ({
    eventId: r.event_id,
    eventType: r.event_type,
    actor: r.actor,
    generationId: r.generation_id,
    revision: r.revision,
    outcome: r.outcome,
    newAvailability: r.new_availability,
    freshEvidenceAlias:
      r.fresh_evidence_alias && policy.evidence(principal, { scope, ref: r.fresh_evidence_alias }) === true
        ? r.fresh_evidence_alias
        : null,
    observedAt: r.observed_at,
    appliedAt: r.applied_at,
  }));
}

/**
 * Explicit maintenance command for archiving expired temporary episodes in bounded resumable batches (#20).
 * Uses an injected clock; never expires decisions, facts, procedures, or working memory.
 */
export function archiveExpiredEpisodes(
  db: TeamDatabase,
  identity: Principal,
  policy: Policy,
  input: ArchiveExpiredEpisodesInput,
  options: LifecycleOptions = {},
): ArchiveExpiredEpisodesResult {
  checkBackend(db);
  const principal = Object.freeze({ actor: label(identity.actor), client: label(identity.client) });
  shape(input, "workspace scope batchId dryRun batchSize cursor now");
  const workspace = label(input.workspace);
  const scope = label(input.scope);
  if (policy.allows(principal, scope, "automate") !== true) {
    throw new TeamError("missing");
  }
  const batchId = requestKey(input.batchId);
  const dryRun = input.dryRun === undefined ? false : input.dryRun;
  valid(typeof dryRun === "boolean");
  const batchSize = integer(input.batchSize ?? 50, 1, 100);
  const cursor = integer(input.cursor ?? 0, 0);
  const explicitNow = input.now === undefined ? null : integer(input.now, 0);

  if (dryRun) {
    const nowMs = explicitNow ?? integer((options.now ?? Date.now)(), 0);
    return atomic(db, false, () => {
      const eligible = rows<{ seq: number; id: string }>(
        db,
        `SELECT seq, id FROM team_topics
        WHERE scope=? AND kind='episode' AND status='current' AND availability='active'
          AND expires_at IS NOT NULL AND expires_at <= ? AND seq > ?
        ORDER BY seq ASC
        LIMIT ?`,
        scope,
        nowMs,
        cursor,
        batchSize + 1,
      );
      const hasMore = eligible.length > batchSize;
      const slice = eligible.slice(0, batchSize);
      const [retained] = rows<{ n: number }>(
        db,
        `SELECT count(*) AS n FROM team_topics
        WHERE scope=? AND kind='episode' AND status='current' AND availability='active'
          AND (expires_at IS NULL OR expires_at > ?)`,
        scope,
        nowMs,
      );
      return {
        dryRun: true,
        workspace,
        scope,
        batchId,
        status: "preview",
        now: nowMs,
        eligibleIds: slice.map((r) => r.id),
        eligibleCount: slice.length,
        archivedIds: [],
        archivedCount: 0,
        retainedCount: retained!.n,
        hasMore,
        nextCursor: hasMore ? slice[slice.length - 1]!.seq : null,
      };
    });
  }

  // Hash explicitNow (null when omitted) so retries with a ticking clock still match and replay the frozen cutoff.
  const payloadHash = sha256Hex(
    JSON.stringify(["memlet-episode-expiry-v1", scope, batchSize, cursor, explicitNow]),
  );

  const result = atomic(db, true, (): ArchiveExpiredEpisodesResult => {
    const existingBatch = rows<{
      payload_hash: string;
      cutoff_now: number;
      retained_count: number;
      has_more: number;
      next_cursor: number | null;
    }>(
      db,
      `SELECT payload_hash, cutoff_now, retained_count, has_more, next_cursor
      FROM team_expiry_batches
      WHERE workspace=? AND scope=? AND batch_id=?`,
      workspace,
      scope,
      batchId,
    )[0];
    if (existingBatch) {
      if (existingBatch.payload_hash !== payloadHash) {
        throw new TeamError("conflict");
      }
      const priorIds = rows<{ id: string }>(
        db,
        `SELECT t.id FROM team_lifecycle_outcomes o
        JOIN team_topics t ON t.generation_id = o.generation_id AND t.revision = o.revision AND t.scope = o.scope
        WHERE o.workspace=? AND o.scope=? AND o.event_id=?
        ORDER BY t.seq ASC`,
        workspace,
        scope,
        batchId,
      ).map((r) => r.id);
      return {
        dryRun: false,
        workspace,
        scope,
        batchId,
        status: "duplicate",
        now: existingBatch.cutoff_now,
        eligibleIds: priorIds,
        eligibleCount: priorIds.length,
        archivedIds: priorIds,
        archivedCount: priorIds.length,
        retainedCount: existingBatch.retained_count,
        hasMore: existingBatch.has_more === 1,
        nextCursor: existingBatch.next_cursor,
      };
    }

    const existingEvent = rows<{ payload_hash: string }>(
      db,
      "SELECT payload_hash FROM team_lifecycle_events WHERE workspace=? AND scope=? AND event_id=?",
      workspace,
      scope,
      batchId,
    )[0];
    if (existingEvent) {
      throw new TeamError("conflict");
    }

    const cutoffNow = explicitNow ?? integer((options.now ?? Date.now)(), 0);
    const candidates = rows<{ seq: number; id: string; generation_id: string; revision: number }>(
      db,
      `SELECT seq, id, generation_id, revision FROM team_topics
      WHERE scope=? AND kind='episode' AND status='current' AND availability='active'
        AND expires_at IS NOT NULL AND expires_at <= ? AND seq > ?
      ORDER BY seq ASC
      LIMIT ?`,
      scope,
      cutoffNow,
      cursor,
      batchSize + 1,
    );
    const hasMore = candidates.length > batchSize;
    const batch = candidates.slice(0, batchSize);
    const nextCursor = hasMore ? batch[batch.length - 1]!.seq : null;
    const appliedAt = (options.now ?? Date.now)();

    const archiveStmt = db.prepare("UPDATE team_topics SET availability='archived' WHERE seq=?");
    for (const row of batch) {
      archiveStmt.run(row.seq);
    }

    db.prepare(
      `INSERT INTO team_lifecycle_events
      (workspace, scope, event_id, payload_hash, event_type, actor, observed_at, applied_at)
      VALUES (?, ?, ?, ?, 'episode_expired', ?, ?, ?)`,
    ).run(workspace, scope, batchId, payloadHash, principal.actor, cutoffNow, appliedAt);

    const insertOutcome = db.prepare(
      `INSERT INTO team_lifecycle_outcomes
      (workspace, scope, event_id, generation_id, revision, outcome, new_availability, fresh_evidence_alias)
      VALUES (?, ?, ?, ?, ?, 'applied', 'archived', NULL)`,
    );
    for (const row of batch) {
      insertOutcome.run(workspace, scope, batchId, row.generation_id, row.revision);
    }

    const [retained] = rows<{ n: number }>(
      db,
      `SELECT count(*) AS n FROM team_topics
      WHERE scope=? AND kind='episode' AND status='current' AND availability='active'`,
      scope,
    );

    db.prepare(
      `INSERT INTO team_expiry_batches
      (workspace, scope, batch_id, payload_hash, cutoff_now, retained_count, has_more, next_cursor)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(workspace, scope, batchId, payloadHash, cutoffNow, retained!.n, hasMore ? 1 : 0, nextCursor);

    const ids = batch.map((r) => r.id);
    return {
      dryRun: false,
      workspace,
      scope,
      batchId,
      status: "processed",
      now: cutoffNow,
      eligibleIds: ids,
      eligibleCount: ids.length,
      archivedIds: ids,
      archivedCount: ids.length,
      retainedCount: retained!.n,
      hasMore,
      nextCursor,
    };
  });

  if (result.status !== "preview") {
    options.onEvent?.({
      workspace: result.workspace,
      scope: result.scope,
      eventId: result.batchId,
      eventType: "episode_expired",
      actor: principal.actor,
      status: result.status,
      outcomeCount: result.archivedCount,
      appliedAt: (options.now ?? Date.now)(),
    });
  }

  return result;
}
