import { TeamError, type Policy, type Principal, type RecordView } from "./contract.ts";
import { sha256Hex } from "./hash.ts";
import { atomic, checkBackend, rebuildTeamIndex, rows, type TeamDatabase } from "./storage.ts";
import { integer, label, requestKey, shape, valid } from "./validation.ts";

export type ExportRecord = RecordView & { generationId: string };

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

export type PurgeTarget = { kind: "topic"; topic: string } | { kind: "scope" };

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

export class RecoveryError extends Error {
  readonly code:
    | "incomplete_deletion_ledger"
    | "ledger_sequence_gap"
    | "ledger_missing_tail"
    | "ledger_conflict"
    | "stale_restore_epoch"
    | "restore_in_progress"
    | "frontier_advanced_before_cutover"
    | "outbox_sequence_gap"
    | "missing_generation_id_mapping"
    | "invalid_restore_state";

  constructor(code: RecoveryError["code"]) {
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
export function migrateDeletionLedger(ledgerDb: TeamDatabase) {
  checkBackend(ledgerDb);
  atomic(ledgerDb, true, () => {
    ledgerDb.exec(ledgerSchema);
  });
}

function initFrontier(ledgerDb: TeamDatabase, workspace: string) {
  ledgerDb
    .prepare(
      `INSERT INTO team_deletion_frontier
      (workspace_id, oldest_retained_seq, committed_frontier_seq, restore_fence_epoch, restore_in_progress, active_restore_id)
      VALUES (?, 1, 0, 0, 0, NULL)
      ON CONFLICT(workspace_id) DO NOTHING`,
    )
    .run(workspace);
}

function requireAdmin(identity: Principal, policy: Policy, scope: string): Principal {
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

type AttributedMetadata = {
  aliases: { scope: string; alias: string }[];
  events: { scope: string; eventId: string }[];
};

function collectAttributedMetadata(
  db: TeamDatabase,
  workspace: string,
  scope: string | null,
  generationIds: string[],
): AttributedMetadata {
  if (generationIds.length === 0) {
    return { aliases: [], events: [] };
  }
  const ph = generationIds.map(() => "?").join(",");
  const aliasMap = new Map<string, { scope: string; alias: string }>();
  const addAlias = (s: string, a: string | null) => {
    if (!a) return;
    const k = `${s}\0${a}`;
    if (!aliasMap.has(k)) aliasMap.set(k, { scope: s, alias: a });
  };

  const topicRows =
    scope !== null
      ? rows<{ scope: string; ref: string }>(
          db,
          `SELECT DISTINCT scope, ref FROM team_topics WHERE scope=? AND generation_id IN (${ph})`,
          scope,
          ...generationIds,
        )
      : rows<{ scope: string; ref: string }>(
          db,
          `SELECT DISTINCT scope, ref FROM team_topics WHERE generation_id IN (${ph})`,
          ...generationIds,
        );
  for (const r of topicRows) addAlias(r.scope, r.ref);

  const wmRows =
    scope !== null
      ? rows<{ scope: string; alias: string | null }>(
          db,
          `SELECT DISTINCT scope, effective_evidence_alias AS alias FROM team_topic_watermarks
          WHERE workspace=? AND scope=? AND generation_id IN (${ph}) AND effective_evidence_alias IS NOT NULL`,
          workspace,
          scope,
          ...generationIds,
        )
      : rows<{ scope: string; alias: string | null }>(
          db,
          `SELECT DISTINCT scope, effective_evidence_alias AS alias FROM team_topic_watermarks
          WHERE workspace=? AND generation_id IN (${ph}) AND effective_evidence_alias IS NOT NULL`,
          workspace,
          ...generationIds,
        );
  for (const r of wmRows) addAlias(r.scope, r.alias);

  const outcomeRows =
    scope !== null
      ? rows<{ scope: string; event_id: string; alias: string | null }>(
          db,
          `SELECT DISTINCT scope, event_id, fresh_evidence_alias AS alias FROM team_lifecycle_outcomes
          WHERE workspace=? AND scope=? AND generation_id IN (${ph})`,
          workspace,
          scope,
          ...generationIds,
        )
      : rows<{ scope: string; event_id: string; alias: string | null }>(
          db,
          `SELECT DISTINCT scope, event_id, fresh_evidence_alias AS alias FROM team_lifecycle_outcomes
          WHERE workspace=? AND generation_id IN (${ph})`,
          workspace,
          ...generationIds,
        );

  const eventMap = new Map<string, { scope: string; eventId: string }>();
  for (const r of outcomeRows) {
    addAlias(r.scope, r.alias);
    const ek = `${r.scope}\0${r.event_id}`;
    if (!eventMap.has(ek)) eventMap.set(ek, { scope: r.scope, eventId: r.event_id });
  }

  // Expand candidate aliases upward along same-(workspace, scope) prior_alias rename chains.
  const queue = [...aliasMap.values()];
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i]!;
    const prior = rows<{ prior_alias: string | null }>(
      db,
      "SELECT prior_alias FROM team_evidence_registry WHERE workspace=? AND scope=? AND alias=?",
      workspace,
      cur.scope,
      cur.alias,
    )[0];
    if (prior?.prior_alias) {
      const k = `${cur.scope}\0${prior.prior_alias}`;
      if (!aliasMap.has(k)) {
        const entry = { scope: cur.scope, alias: prior.prior_alias };
        aliasMap.set(k, entry);
        queue.push(entry);
      }
    }
  }

  return { aliases: [...aliasMap.values()], events: [...eventMap.values()] };
}

function cleanupAttributedEvents(
  db: TeamDatabase,
  workspace: string,
  candidateEvents: { scope: string; eventId: string }[],
) {
  if (candidateEvents.length === 0) return;
  const delEvent = db.prepare(
    `DELETE FROM team_lifecycle_events
    WHERE workspace=? AND scope=? AND event_id=?
      AND NOT EXISTS (
        SELECT 1 FROM team_lifecycle_outcomes o
        WHERE o.workspace = team_lifecycle_events.workspace
          AND o.scope = team_lifecycle_events.scope
          AND o.event_id = team_lifecycle_events.event_id
      )`,
  );
  for (const ev of candidateEvents) {
    delEvent.run(workspace, ev.scope, ev.eventId);
  }
}

function cleanupAttributedEvidence(
  db: TeamDatabase,
  workspace: string,
  candidateAliases: { scope: string; alias: string }[],
): { aliases: number; watermarks: number } {
  if (candidateAliases.length === 0) {
    return { aliases: 0, watermarks: 0 };
  }

  const delWm = db.prepare(
    `${LIVE_ALIASES_CTE}
    DELETE FROM team_evidence_watermarks
    WHERE workspace=? AND scope=? AND alias=?
      AND NOT EXISTS (
        SELECT 1 FROM live_aliases l
        WHERE l.workspace = team_evidence_watermarks.workspace
          AND l.scope = team_evidence_watermarks.scope
          AND l.alias = team_evidence_watermarks.alias
      )`,
  );
  let watermarks = 0;
  for (const c of candidateAliases) {
    const res = delWm.run(workspace, workspace, c.scope, c.alias) as { changes?: number };
    watermarks += Number(res?.changes ?? 0);
  }

  // Delete attributed unreferenced registry entries leaf-first so PRAGMA foreign_keys = ON holds across rename chains.
  const delReg = db.prepare(
    `${LIVE_ALIASES_CTE}
    DELETE FROM team_evidence_registry
    WHERE workspace=? AND scope=? AND alias=?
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
      )`,
  );
  let aliases = 0;
  while (true) {
    let deletedThisPass = 0;
    for (const c of candidateAliases) {
      const res = delReg.run(workspace, workspace, c.scope, c.alias) as { changes?: number };
      deletedThisPass += Number(res?.changes ?? 0);
    }
    aliases += deletedThisPass;
    if (deletedThisPass === 0) break;
  }

  return { aliases, watermarks };
}

function purgeGenerationRows(db: TeamDatabase, workspace: string, scope: string | null, generationId: string) {
  if (scope !== null) {
    db.prepare("DELETE FROM team_topics WHERE scope=? AND generation_id=?").run(scope, generationId);
  } else {
    db.prepare("DELETE FROM team_topics WHERE generation_id=?").run(generationId);
  }
  db.prepare("DELETE FROM team_lifecycle_outcomes WHERE workspace=? AND generation_id=?").run(workspace, generationId);
  db.prepare("DELETE FROM team_topic_watermarks WHERE workspace=? AND generation_id=?").run(workspace, generationId);
}

function advanceSqliteSequence(db: TeamDatabase, table: string, target: number) {
  const existing = rows<{ seq: number }>(db, "SELECT seq FROM sqlite_sequence WHERE name=?", table)[0];
  if (!existing) {
    db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(table, target);
  } else if (existing.seq < target) {
    db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name=?").run(target, table);
  }
}

/**
 * Host-only scoped portable export (#21). Requires `read` + `admin` on `scope`.
 * Excludes inaccessible evidence and never emits credentials.
 */
export function exportScope(
  db: TeamDatabase,
  identity: Principal,
  policy: Policy,
  input: { workspace: string; scope: string },
  options: { now?: () => number } = {},
): ScopeExport {
  checkBackend(db);
  shape(input, "workspace scope");
  const workspace = label(input.workspace);
  const scope = label(input.scope);
  const principal = requireAdmin(identity, policy, scope);
  const exportedAt = (options.now ?? Date.now)();
  const canSeeEvidence = (ref: string) => policy.evidence(principal, { scope, ref }) === true;

  return atomic(db, false, () => {
    const watermarkRow = rows<{ seq: number | null }>(
      db,
      "SELECT MAX(ledger_seq) AS seq FROM team_purge_outbox WHERE workspace_id=?",
      workspace,
    )[0];
    const records: ExportRecord[] = rows<{
      generation_id: string;
      scope: string;
      topic: string;
      id: string;
      kind: RecordView["kind"];
      summary: string;
      base: number;
      revision: number | null;
      restoredFrom: number | null;
      availability: RecordView["availability"];
      sourceScope: string;
      ref: string;
      author: string;
      client: string;
      created: number;
      reviewer: string | null;
      reason: string | null;
      reviewed: number | null;
      status: RecordView["status"];
      expires_at: number | null;
    }>(db, "SELECT * FROM team_topics WHERE scope=? ORDER BY seq ASC", scope).map((r) => ({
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

    const evidenceRegistry: ExportEvidence[] = rows<{
      workspace: string;
      scope: string;
      alias: string;
      source_type: "issue" | "pr" | "file";
      repo_id: string;
      source_id: string | null;
      path: string | null;
      source_rev: string | null;
      prior_alias: string | null;
      created: number;
    }>(
      db,
      "SELECT * FROM team_evidence_registry WHERE workspace=? AND scope=? ORDER BY created ASC, alias ASC",
      workspace,
      scope,
    )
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

    const lifecycleEvents = rows<{
      event_id: string;
      payload_hash: string;
      event_type: string;
      actor: string;
      observed_at: number;
      applied_at: number;
    }>(
      db,
      "SELECT event_id, payload_hash, event_type, actor, observed_at, applied_at FROM team_lifecycle_events WHERE workspace=? AND scope=? ORDER BY applied_at ASC, event_id ASC",
      workspace,
      scope,
    ).map((r) => ({
      eventId: r.event_id,
      payloadHash: r.payload_hash,
      eventType: r.event_type,
      actor: r.actor,
      observedAt: r.observed_at,
      appliedAt: r.applied_at,
    }));

    const lifecycleOutcomes = rows<{
      event_id: string;
      generation_id: string;
      revision: number | null;
      outcome: string;
      new_availability: string | null;
      fresh_evidence_alias: string | null;
    }>(
      db,
      "SELECT event_id, generation_id, revision, outcome, new_availability, fresh_evidence_alias FROM team_lifecycle_outcomes WHERE workspace=? AND scope=? ORDER BY event_id ASC, generation_id ASC",
      workspace,
      scope,
    ).map((r) => ({
      eventId: r.event_id,
      generationId: r.generation_id,
      revision: r.revision,
      outcome: r.outcome,
      newAvailability: r.new_availability,
      freshEvidenceAlias: r.fresh_evidence_alias && canSeeEvidence(r.fresh_evidence_alias) ? r.fresh_evidence_alias : null,
    }));

    const currentRefByGen = new Map<string, string>();
    for (const r of rows<{ generation_id: string; ref: string }>(
      db,
      "SELECT generation_id, ref FROM team_topics WHERE scope=? AND status='current'",
      scope,
    )) {
      currentRefByGen.set(r.generation_id, r.ref);
    }

    const topicWatermarks = rows<{
      generation_id: string;
      effective_evidence_alias: string | null;
      effective_evidence_revision: number | null;
      last_source_seq: number;
      last_verified_rev: string | null;
      updated_at: number;
    }>(
      db,
      "SELECT generation_id, effective_evidence_alias, effective_evidence_revision, last_source_seq, last_verified_rev, updated_at FROM team_topic_watermarks WHERE workspace=? AND scope=? ORDER BY generation_id ASC",
      workspace,
      scope,
    ).map((r) => {
      const governingAlias = r.effective_evidence_alias ?? currentRefByGen.get(r.generation_id) ?? null;
      const visible = governingAlias !== null && canSeeEvidence(governingAlias);
      return {
        generationId: r.generation_id,
        effectiveEvidenceAlias: visible ? r.effective_evidence_alias : null,
        effectiveEvidenceRevision: visible ? r.effective_evidence_revision : null,
        lastSourceSeq: r.last_source_seq,
        lastVerifiedRev: visible ? r.last_verified_rev : null,
        updatedAt: r.updated_at,
      };
    });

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
export function purgeKnowledge(
  db: TeamDatabase,
  identity: Principal,
  policy: Policy,
  input: PurgeInput,
  options: { now?: () => number } = {},
): PurgeResult {
  checkBackend(db);
  shape(input, "workspace scope requestId target confirmation dryRun fenceEpoch expectedGenerations");
  const workspace = label(input.workspace);
  const scope = label(input.scope);
  const principal = requireAdmin(identity, policy, scope);
  const requestId = requestKey(input.requestId);
  const dryRun = input.dryRun === undefined ? false : input.dryRun;
  valid(typeof dryRun === "boolean");
  const fenceEpoch = input.fenceEpoch === undefined ? 0 : integer(input.fenceEpoch, 0);

  let normalizedExpectedGenerations: string[] | null = null;
  if (input.expectedGenerations !== undefined) {
    valid(Array.isArray(input.expectedGenerations) && input.expectedGenerations.length <= 1000);
    const seen = new Set<string>();
    for (const g of input.expectedGenerations) {
      valid(typeof g === "string" && g.length > 0 && g.length <= 120 && !seen.has(g));
      seen.add(g);
    }
    normalizedExpectedGenerations = [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  valid(input.target && typeof input.target === "object" && !Array.isArray(input.target));
  let target: PurgeTarget;
  let expectedConfirm: string;
  if (input.target.kind === "topic") {
    shape(input.target, "kind topic");
    const topic = label(input.target.topic);
    target = { kind: "topic", topic };
    expectedConfirm = `purge:${scope}:${topic}`;
  } else if (input.target.kind === "scope") {
    shape(input.target, "kind");
    target = { kind: "scope" };
    expectedConfirm = `purge:${scope}`;
  } else {
    throw new TeamError("invalid");
  }
  valid(typeof input.confirmation === "string" && input.confirmation === expectedConfirm);

  if (dryRun) {
    return atomic(db, false, () => {
      const gens =
        target.kind === "topic"
          ? rows<{ generation_id: string }>(
              db,
              "SELECT DISTINCT generation_id FROM team_topics WHERE scope=? AND topic=? ORDER BY generation_id ASC",
              scope,
              target.topic,
            )
          : rows<{ generation_id: string }>(
              db,
              "SELECT DISTINCT generation_id FROM team_topics WHERE scope=? ORDER BY generation_id ASC",
              scope,
            );
      const genIds = gens.map((g) => g.generation_id);
      const counts: PurgeCounts = {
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
        for (const r of rows<{ status: "current" | "superseded" | "pending" | "rejected"; n: number }>(
          db,
          `SELECT status, count(*) AS n FROM team_topics WHERE scope=? AND generation_id IN (${ph}) GROUP BY status`,
          scope,
          ...genIds,
        )) {
          counts[r.status] = r.n;
        }
        counts.lifecycleOutcomes = rows<{ n: number }>(
          db,
          `SELECT count(*) AS n FROM team_lifecycle_outcomes WHERE workspace=? AND generation_id IN (${ph})`,
          workspace,
          ...genIds,
        )[0]!.n;
        counts.topicWatermarks = rows<{ n: number }>(
          db,
          `SELECT count(*) AS n FROM team_topic_watermarks WHERE workspace=? AND generation_id IN (${ph})`,
          workspace,
          ...genIds,
        )[0]!.n;
      }
      return { dryRun: true, status: "preview", workspace, scope, target, generations: genIds, counts, outboxSeqs: [] };
    });
  }

  const scopeHash = sha256Hex(`${workspace}:${scope}`);
  const actorHash = sha256Hex(`${workspace}:${principal.actor}`);
  const confirmationHash = sha256Hex(`${workspace}:${input.confirmation}`);
  const targetKind: "topic_generation" | "scope" = target.kind === "scope" ? "scope" : "topic_generation";
  const payloadHash = sha256Hex(
    JSON.stringify([
      "memlet-purge-v1",
      scope,
      target,
      input.confirmation,
      normalizedExpectedGenerations,
      fenceEpoch,
    ]),
  );

  return atomic(db, true, () => {
    const existingReq = rows<{
      payload_hash: string;
      generations_json: string;
      counts_json: string;
      outbox_seqs_json: string;
    }>(
      db,
      `SELECT payload_hash, generations_json, counts_json, outbox_seqs_json
      FROM team_purge_requests
      WHERE workspace_id=? AND scope_hash=? AND request_id=?`,
      workspace,
      scopeHash,
      requestId,
    )[0];
    if (existingReq) {
      if (existingReq.payload_hash !== payloadHash) {
        throw new TeamError("conflict");
      }
      return {
        dryRun: false,
        status: "duplicate",
        workspace,
        scope,
        target,
        generations: JSON.parse(existingReq.generations_json) as string[],
        counts: JSON.parse(existingReq.counts_json) as PurgeCounts,
        outboxSeqs: JSON.parse(existingReq.outbox_seqs_json) as number[],
      };
    }

    const purgedAt = (options.now ?? Date.now)();
    const gens =
      target.kind === "topic"
        ? rows<{ generation_id: string }>(
            db,
            "SELECT DISTINCT generation_id FROM team_topics WHERE scope=? AND topic=? ORDER BY generation_id ASC",
            scope,
            target.topic,
          )
        : rows<{ generation_id: string }>(
            db,
            "SELECT DISTINCT generation_id FROM team_topics WHERE scope=? ORDER BY generation_id ASC",
            scope,
          );
    const genIds = gens.map((g) => g.generation_id);
    if (normalizedExpectedGenerations !== null) {
      const sameLength = genIds.length === normalizedExpectedGenerations.length;
      const exactMatch = sameLength && genIds.every((g, i) => g === normalizedExpectedGenerations![i]);
      if (!exactMatch) {
        throw new TeamError("conflict");
      }
    }

    const counts: PurgeCounts = {
      current: 0,
      superseded: 0,
      pending: 0,
      rejected: 0,
      lifecycleOutcomes: 0,
      topicWatermarks: 0,
      unreferencedAliases: 0,
      unreferencedEvidenceWatermarks: 0,
    };
    const outboxSeqs: number[] = [];

    if (genIds.length > 0) {
      const ph = genIds.map(() => "?").join(",");
      for (const r of rows<{ status: "current" | "superseded" | "pending" | "rejected"; n: number }>(
        db,
        `SELECT status, count(*) AS n FROM team_topics WHERE scope=? AND generation_id IN (${ph}) GROUP BY status`,
        scope,
        ...genIds,
      )) {
        counts[r.status] = r.n;
      }
      counts.lifecycleOutcomes = rows<{ n: number }>(
        db,
        `SELECT count(*) AS n FROM team_lifecycle_outcomes WHERE workspace=? AND generation_id IN (${ph})`,
        workspace,
        ...genIds,
      )[0]!.n;
      counts.topicWatermarks = rows<{ n: number }>(
        db,
        `SELECT count(*) AS n FROM team_topic_watermarks WHERE workspace=? AND generation_id IN (${ph})`,
        workspace,
        ...genIds,
      )[0]!.n;

      const attributed = collectAttributedMetadata(db, workspace, scope, genIds);
      for (const genId of genIds) {
        purgeGenerationRows(db, workspace, scope, genId);
        const res = db
          .prepare(
            `INSERT INTO team_purge_outbox
            (workspace_id, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash, fence_epoch, delivered_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(workspace, genId, scopeHash, targetKind, purgedAt, actorHash, confirmationHash, fenceEpoch) as {
          lastInsertRowid: number | bigint;
        };
        outboxSeqs.push(Number(res.lastInsertRowid));
      }

      cleanupAttributedEvents(db, workspace, attributed.events);
      const cleaned = cleanupAttributedEvidence(db, workspace, attributed.aliases);
      counts.unreferencedAliases = cleaned.aliases;
      counts.unreferencedEvidenceWatermarks = cleaned.watermarks;
    }

    db.prepare(
      `INSERT INTO team_purge_requests
      (workspace_id, scope_hash, request_id, payload_hash, target_kind, generations_json, counts_json, outbox_seqs_json, purged_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      workspace,
      scopeHash,
      requestId,
      payloadHash,
      targetKind,
      JSON.stringify(genIds),
      JSON.stringify(counts),
      JSON.stringify(outboxSeqs),
      purgedAt,
    );

    return { dryRun: false, status: "processed", workspace, scope, target, generations: genIds, counts, outboxSeqs };
  });
}

function sameLedgerPayload(
  a: { generation_id: string; scope_hash: string; target_kind: string; purged_at: number; actor_hash: string; confirmation_hash: string },
  b: { generation_id: string; scope_hash: string; target_kind: string; purged_at: number; actor_hash: string; confirmation_hash: string },
): boolean {
  return (
    a.generation_id === b.generation_id &&
    a.scope_hash === b.scope_hash &&
    a.target_kind === b.target_kind &&
    a.purged_at === b.purged_at &&
    a.actor_hash === b.actor_hash &&
    a.confirmation_hash === b.confirmation_hash
  );
}

/**
 * Relay undelivered local outbox entries to the independent deletion ledger in ascending order.
 */
export function relayPurgeOutbox(
  db: TeamDatabase,
  ledgerDb: TeamDatabase,
  workspace: string,
  options: { adoptedEpoch?: number; restoreId?: string; now?: () => number } = {},
): { committedFrontierSeq: number; deliveredCount: number } {
  checkBackend(db);
  checkBackend(ledgerDb);
  const ws = label(workspace);
  const nowMs = (options.now ?? Date.now)();

  const undelivered = rows<{
    ledger_seq: number;
    generation_id: string;
    scope_hash: string;
    target_kind: string;
    purged_at: number;
    actor_hash: string;
    confirmation_hash: string;
    fence_epoch: number;
  }>(
    db,
    `SELECT ledger_seq, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash, fence_epoch
    FROM team_purge_outbox WHERE workspace_id=? AND delivered_at IS NULL ORDER BY ledger_seq ASC`,
    ws,
  );

  // Commit all ledger entries and frontier updates durably before acknowledging any row in db.
  const committed = atomic(ledgerDb, true, () => {
    initFrontier(ledgerDb, ws);
    const frontier = rows<{
      committed_frontier_seq: number;
      restore_fence_epoch: number;
      restore_in_progress: number;
      active_restore_id: string | null;
    }>(
      ledgerDb,
      "SELECT committed_frontier_seq, restore_fence_epoch, restore_in_progress, active_restore_id FROM team_deletion_frontier WHERE workspace_id=?",
      ws,
    )[0]!;

    const isAuthorizedRestore =
      options.restoreId !== undefined &&
      frontier.restore_in_progress === 1 &&
      frontier.active_restore_id === options.restoreId &&
      options.adoptedEpoch === frontier.restore_fence_epoch;

    let currentFrontier = frontier.committed_frontier_seq;
    const acked: { ledgerSeq: number; effectiveEpoch: number; updateEpoch: boolean }[] = [];

    for (const entry of undelivered) {
      if (entry.ledger_seq <= currentFrontier) {
        const existing = rows<{
          generation_id: string;
          scope_hash: string;
          target_kind: string;
          purged_at: number;
          actor_hash: string;
          confirmation_hash: string;
        }>(
          ledgerDb,
          "SELECT generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash FROM team_deletion_ledger WHERE workspace_id=? AND ledger_seq=?",
          ws,
          entry.ledger_seq,
        )[0];
        if (!existing || !sameLedgerPayload(existing, entry)) {
          throw new RecoveryError("ledger_conflict");
        }
        acked.push({ ledgerSeq: entry.ledger_seq, effectiveEpoch: entry.fence_epoch, updateEpoch: false });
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
        .prepare(
          `INSERT INTO team_deletion_ledger
          (workspace_id, ledger_seq, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ws,
          entry.ledger_seq,
          entry.generation_id,
          entry.scope_hash,
          entry.target_kind,
          entry.purged_at,
          entry.actor_hash,
          entry.confirmation_hash,
        );
      currentFrontier = entry.ledger_seq;
      ledgerDb
        .prepare("UPDATE team_deletion_frontier SET committed_frontier_seq=? WHERE workspace_id=?")
        .run(currentFrontier, ws);
      acked.push({ ledgerSeq: entry.ledger_seq, effectiveEpoch, updateEpoch: true });
    }

    return { committedFrontierSeq: currentFrontier, acked };
  });

  // Ledger transaction has committed durably; now acknowledge locally in db.
  atomic(db, true, () => {
    const ackOnly = db.prepare("UPDATE team_purge_outbox SET delivered_at=? WHERE ledger_seq=?");
    const ackWithEpoch = db.prepare("UPDATE team_purge_outbox SET delivered_at=?, fence_epoch=? WHERE ledger_seq=?");
    for (const item of committed.acked) {
      if (item.updateEpoch) {
        ackWithEpoch.run(nowMs, item.effectiveEpoch, item.ledgerSeq);
      } else {
        ackOnly.run(nowMs, item.ledgerSeq);
      }
    }
    advanceSqliteSequence(db, "team_purge_outbox", committed.committedFrontierSeq);
  });

  return { committedFrontierSeq: committed.committedFrontierSeq, deliveredCount: committed.acked.length };
}

export function beginRestore(ledgerDb: TeamDatabase, workspace: string, restoreId: string): RestoreHandle {
  checkBackend(ledgerDb);
  const ws = label(workspace);
  const rId = label(restoreId);
  return atomic(ledgerDb, true, () => {
    initFrontier(ledgerDb, ws);
    const row = rows<{
      oldest_retained_seq: number;
      committed_frontier_seq: number;
      restore_fence_epoch: number;
      restore_in_progress: number;
    }>(
      ledgerDb,
      "SELECT oldest_retained_seq, committed_frontier_seq, restore_fence_epoch, restore_in_progress FROM team_deletion_frontier WHERE workspace_id=?",
      ws,
    )[0]!;
    if (row.restore_in_progress !== 0) {
      throw new RecoveryError("restore_in_progress");
    }
    const nextEpoch = row.restore_fence_epoch + 1;
    ledgerDb
      .prepare(
        "UPDATE team_deletion_frontier SET restore_in_progress=1, active_restore_id=?, restore_fence_epoch=? WHERE workspace_id=?",
      )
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

export function abortRestore(ledgerDb: TeamDatabase, handle: RestoreHandle) {
  checkBackend(ledgerDb);
  atomic(ledgerDb, true, () => {
    const row = rows<{ restore_in_progress: number; active_restore_id: string | null }>(
      ledgerDb,
      "SELECT restore_in_progress, active_restore_id FROM team_deletion_frontier WHERE workspace_id=?",
      handle.workspace,
    )[0];
    if (!row || row.restore_in_progress !== 1 || row.active_restore_id !== handle.restoreId) {
      throw new RecoveryError("invalid_restore_state");
    }
    ledgerDb
      .prepare("UPDATE team_deletion_frontier SET restore_in_progress=0, active_restore_id=NULL WHERE workspace_id=?")
      .run(handle.workspace);
  });
}

export function cutoverRestore(ledgerDb: TeamDatabase, handle: RestoreHandle, expectedFrontierSeq: number) {
  checkBackend(ledgerDb);
  atomic(ledgerDb, true, () => {
    const row = rows<{
      committed_frontier_seq: number;
      restore_in_progress: number;
      active_restore_id: string | null;
    }>(
      ledgerDb,
      "SELECT committed_frontier_seq, restore_in_progress, active_restore_id FROM team_deletion_frontier WHERE workspace_id=?",
      handle.workspace,
    )[0];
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
export function replayDeletionLedger(
  stagingDb: TeamDatabase,
  ledgerDb: TeamDatabase,
  handle: RestoreHandle,
  watermarkLedgerSeq: number,
  options: { hasStableGenerationIds?: boolean; hasDurableMapping?: boolean; now?: () => number } = {},
): { replayedSeqs: number[]; finalFrontierSeq: number } {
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

  const fetched = rows<{
    ledger_seq: number;
    workspace_id: string;
    generation_id: string;
    scope_hash: string;
    target_kind: string;
    purged_at: number;
    actor_hash: string;
    confirmation_hash: string;
  }>(
    ledgerDb,
    `SELECT ledger_seq, workspace_id, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash
    FROM team_deletion_ledger
    WHERE workspace_id=? AND ledger_seq > ? AND ledger_seq <= ?
    ORDER BY ledger_seq ASC`,
    handle.workspace,
    W,
    F,
  );

  const bySeq = new Map<number, (typeof fetched)[number]>();
  for (const row of fetched) {
    const prev = bySeq.get(row.ledger_seq);
    if (prev) {
      if (!sameLedgerPayload(prev, row)) throw new RecoveryError("ledger_conflict");
      continue;
    }
    bySeq.set(row.ledger_seq, row);
  }

  const ordered: (typeof fetched)[number][] = [];
  for (let seq = W + 1; seq <= F; seq++) {
    const entry = bySeq.get(seq);
    if (!entry) {
      throw new RecoveryError(seq === F ? "ledger_missing_tail" : "ledger_sequence_gap");
    }
    ordered.push(entry);
  }

  atomic(stagingDb, true, () => {
    const genIds = ordered.map((e) => e.generation_id);
    const attributed = collectAttributedMetadata(stagingDb, handle.workspace, null, genIds);
    for (const entry of ordered) {
      purgeGenerationRows(stagingDb, handle.workspace, null, entry.generation_id);
    }
    cleanupAttributedEvents(stagingDb, handle.workspace, attributed.events);
    cleanupAttributedEvidence(stagingDb, handle.workspace, attributed.aliases);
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
