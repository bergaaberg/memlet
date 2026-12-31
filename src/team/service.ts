import {
  kinds,
  TeamError,
  type Draft,
  type Key,
  type Policy,
  type Principal,
  type RecordView,
  type Right,
  type Team,
} from "./contract.ts";
import { atomic, checkBackend, rows, type TeamDatabase } from "./storage.ts";
import { integer, label, prose, requestKey, shape, valid } from "./validation.ts";
import { retrieve } from "./search.ts";
import { oneOff } from "./durable.ts";

type Row = Omit<RecordView, "source" | "expiresAt"> & {
  sourceScope: string;
  ref: string;
  request: string;
  seq: number;
  generation_id: string;
  observed_source_seq: number;
  base_availability: RecordView["availability"];
  expires_at: number | null;
};
function recordId(id: string) {
  valid(typeof id === "string" && id.length > 0 && id.length <= 120);
  return id;
}
function found<T>(row: T | undefined): T {
  if (!row) throw new TeamError("missing");
  return row;
}
function match(ok: boolean) {
  if (!ok) throw new TeamError("conflict");
}

export function team(db: TeamDatabase, identity: Principal, policy: Policy, pins: readonly Key[] = []): Team {
  checkBackend(db);
  const principal = Object.freeze({ actor: label(identity.actor), client: label(identity.client) });
  const { actor, client } = principal;
  const allowed = (scope: string, right: Right) => policy.allows(principal, scope, right) === true;
  function requireRight(scope: string, right: Right) {
    if (!allowed(label(scope), "read") || (right !== "read" && !allowed(scope, right)))
      throw new TeamError("missing");
  }
  function key(input: Key, right: Right = "read") {
    requireRight(input.scope, right);
    label(input.topic);
  }
  function visible(scope: string, ref: string) {
    return allowed(scope, "read") && policy.evidence(principal, { scope, ref }) === true;
  }
  // Explicit projection keeps future internal columns out of public records.
  function view(row: Row): RecordView {
    const { sourceScope, ref } = row;
    return {
      scope: row.scope,
      topic: row.topic,
      id: row.id,
      kind: row.kind,
      summary: row.summary,
      base: row.base,
      revision: row.revision,
      restoredFrom: row.restoredFrom,
      availability: row.availability,
      status: row.status,
      author: row.author,
      client: row.client,
      created: row.created,
      reviewer: row.reviewer,
      reason: row.reason,
      reviewed: row.reviewed,
      source: visible(sourceScope, ref) ? { scope: sourceScope, ref } : null,
      ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    };
  }
  const byId = (scope: string, id: string) =>
    found(rows<Row>(db, "SELECT * FROM team_topics WHERE scope=? AND id=?", scope, recordId(id))[0]);
  const current = ({ scope, topic }: Key) =>
    rows<Row>(db, "SELECT * FROM team_topics WHERE scope=? AND topic=? AND status='current'", scope, topic)[0];

  // Also used by restore, within the caller's transaction.
  function submit(input: Draft, restoredFrom: number | null = null) {
    shape(input, "scope topic summary kind source base request expiresAt");
    key(input, "propose");
    const { scope, topic, kind, source } = input;
    shape(source, "scope ref");
    valid(kinds.includes(kind) && source.scope === scope);
    const ref = label(source.ref);
    if (!visible(scope, ref)) throw new TeamError("missing");
    const request = requestKey(input.request),
      summary = prose(input.summary),
      base = integer(input.base);
    let expiresAt: number | null = null;
    if (input.expiresAt !== undefined) {
      valid(kind === "episode");
      expiresAt = integer(input.expiresAt, 1);
    }
    const prior = rows<Row>(
      db,
      "SELECT * FROM team_topics WHERE scope=? AND author=? AND client=? AND request=?",
      scope,
      actor,
      client,
      request,
    )[0];
    if (prior) {
      match(
        prior.topic === topic &&
          prior.kind === kind &&
          prior.ref === ref &&
          prior.summary === summary &&
          prior.base === base &&
          prior.restoredFrom === restoredFrom &&
          prior.expires_at === expiresAt,
      );
      return view(prior);
    }
    // After the retry check, so a proposal saved before this rule still answers its retries.
    valid(!oneOff({ kind, topic, summary }));
    const cur = current(input);
    match((cur?.revision ?? 0) === base);
    const [queue] = rows<{ n: number }>(
      db,
      "SELECT count(*) AS n FROM team_topics WHERE scope=? AND author=? AND status='pending'",
      scope,
      actor,
    );
    if (queue.n >= 100) throw new TeamError("full");
    // Capture trusted server-side evidence watermark at submission time; never trust caller-supplied sequence claims.
    let observedSourceSeq = 0;
    if (kind === "working" || kind === "procedure") {
      const [wm] = rows<{ maxSeq: number | null }>(
        db,
        `SELECT MAX(last_source_seq) AS maxSeq FROM team_evidence_watermarks
        WHERE scope=? AND alias=? AND affected_kind=? AND retired=0 AND non_seq_dirty=0
          AND last_event_type IN ('observed', 'reopened')`,
        scope,
        ref,
        kind,
      );
      observedSourceSeq = wm?.maxSeq ?? 0;
    }
    const id = crypto.randomUUID();
    const existingIncarnation = cur
      ? undefined
      : rows<{ generation_id: string }>(
          db,
          "SELECT generation_id FROM team_topics WHERE scope=? AND topic=? ORDER BY seq DESC LIMIT 1",
          scope,
          topic,
        )[0];
    const generationId = cur?.generation_id ?? existingIncarnation?.generation_id ?? crypto.randomUUID();
    const baseAvailability = cur ? cur.availability : "active";
    db.prepare(
      `INSERT INTO team_topics
      (id,generation_id,scope,topic,kind,summary,sourceScope,ref,author,client,request,created,base,restoredFrom,observed_source_seq,base_availability,expires_at,status)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
    ).run(
      id,
      generationId,
      scope,
      topic,
      kind,
      summary,
      scope,
      ref,
      actor,
      client,
      request,
      Date.now(),
      base,
      restoredFrom,
      observedSourceSeq,
      baseAvailability,
      expiresAt,
    );
    return view(byId(scope, id));
  }
  return {
    propose: (input) => atomic(db, true, () => submit(input)),
    listPending(input) {
      shape(input, "scope before limit");
      const { scope, before } = input;
      requireRight(scope, "approve");
      const limit = integer(input.limit ?? 20, 1, 100);
      // Expose only a proposal ID. A reviewer may have processed the cursor since the last page.
      const cursor = before === undefined ? "" : " AND seq < (SELECT seq FROM team_topics WHERE scope=? AND id=?)";
      const params = before === undefined ? [] : [scope, recordId(before)];
      return rows<Row>(
        db,
        `SELECT * FROM team_topics WHERE scope=? AND status='pending'${cursor}
        ORDER BY seq DESC LIMIT ?`,
        scope,
        ...params,
        limit,
      ).map(view);
    },
    pending(input) {
      shape(input, "scope id");
      requireRight(input.scope, "approve");
      const row = byId(input.scope, input.id);
      return view(found(row.status === "pending" ? row : undefined));
    },
    review: (input) =>
      atomic(db, true, () => {
        shape(input, "scope id base action reason");
        const { scope, id, action } = input;
        requireRight(scope, "approve");
        const row = byId(scope, id);
        const reason = prose(input.reason);
        valid(action === "approve" || action === "reject");
        match(row.base === integer(input.base));
        const accept = action === "approve";
        if (row.status !== "pending") {
          match(row.reviewer === actor && row.reason === reason && (row.status !== "rejected") === accept);
          return view(row);
        }
        const now = Date.now();
        if (accept) {
          if (!visible(row.sourceScope, row.ref)) throw new TeamError("missing");
          const cur = current(row);
          match((cur?.revision ?? 0) === row.base);
          // Block stale proposals whose current revision changed availability since submission.
          if (cur && cur.availability !== row.base_availability) throw new TeamError("conflict");
          // Block approving directly on top of a lifecycle-withheld revision (requires explicit fresh verification).
          if (cur && (cur.availability === "invalidated" || cur.availability === "needs_review")) {
            const withheld = rows<{ hit: number }>(
              db,
              `SELECT 1 AS hit FROM team_lifecycle_outcomes
              WHERE scope=? AND generation_id=? AND revision=?
                AND new_availability IN ('invalidated', 'needs_review')
              LIMIT 1`,
              scope,
              cur.generation_id,
              cur.revision,
            )[0];
            if (withheld) throw new TeamError("conflict");
          }
          // Kind- and ordering-scoped evidence watermark check with sticky retirement (covers base=0 and base>0).
          if (row.kind === "working" || row.kind === "procedure") {
            const wms = rows<{
              retired: number;
              non_seq_dirty: number;
              last_event_type: string;
              last_source_seq: number;
            }>(
              db,
              "SELECT retired, non_seq_dirty, last_event_type, last_source_seq FROM team_evidence_watermarks WHERE scope=? AND alias=? AND affected_kind=?",
              scope,
              row.ref,
              row.kind,
            );
            for (const wm of wms) {
              if (
                wm.retired === 1 ||
                wm.non_seq_dirty === 1 ||
                (row.kind === "working" &&
                  (wm.last_event_type === "pr_merged" || wm.last_event_type === "issue_closed")) ||
                wm.last_source_seq > row.observed_source_seq
              ) {
                throw new TeamError("conflict");
              }
            }
          }
          db.prepare(
            "UPDATE team_topics SET status='superseded' WHERE scope=? AND topic=? AND status='current'",
          ).run(scope, row.topic);
        }
        db.prepare(
          "UPDATE team_topics SET status=?, revision=?, reviewer=?, reason=?, reviewed=? WHERE scope=? AND id=?",
        ).run(accept ? "current" : "rejected", accept ? row.base + 1 : null, actor, reason, now, scope, id);
        if (accept) {
          // Atomically upsert generation watermark bindings for every known workspace so initial approval records the trusted observation sequence and replaces any prior revision binding.
          const workspaces = rows<{ workspace: string }>(
            db,
            `SELECT workspace FROM team_evidence_registry WHERE scope=? AND alias=?
            UNION
            SELECT workspace FROM team_evidence_watermarks WHERE scope=? AND alias=?
            UNION
            SELECT workspace FROM team_topic_watermarks WHERE scope=? AND generation_id=?`,
            scope,
            row.ref,
            scope,
            row.ref,
            scope,
            row.generation_id,
          );
          const upsertWm = db.prepare(
            `INSERT INTO team_topic_watermarks
            (workspace, scope, generation_id, effective_evidence_alias, effective_evidence_revision, last_source_seq, last_verified_rev, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
            ON CONFLICT(workspace, scope, generation_id) DO UPDATE SET
              effective_evidence_alias=excluded.effective_evidence_alias,
              effective_evidence_revision=excluded.effective_evidence_revision,
              last_source_seq=excluded.last_source_seq,
              last_verified_rev=NULL,
              updated_at=excluded.updated_at`,
          );
          for (const { workspace } of workspaces) {
            upsertWm.run(workspace, scope, row.generation_id, row.ref, row.base + 1, row.observed_source_seq, now);
          }
        }
        return view(byId(scope, id));
      }),
    get(input) {
      shape(input, "scope topic");
      key(input);
      const row = current(input);
      return view(found(row?.availability === "active" ? row : undefined));
    },
    history(input) {
      shape(input, "scope topic before limit");
      key(input);
      return rows<Row>(
        db,
        `SELECT * FROM team_topics WHERE scope=? AND topic=? AND revision IS NOT NULL
        AND revision < ? ORDER BY revision DESC LIMIT ?`,
        input.scope,
        input.topic,
        integer(input.before ?? Number.MAX_SAFE_INTEGER - 1, 1),
        integer(input.limit ?? 20, 1, 100),
      ).map(view);
    },
    restore: (input) =>
      atomic(db, true, () => {
        shape(input, "scope topic revision base request");
        key(input, "propose");
        const { scope, topic, request, base } = input;
        const row = found(
          rows<Row>(
            db,
            "SELECT * FROM team_topics WHERE scope=? AND topic=? AND revision=? AND status='superseded'",
            scope,
            topic,
            integer(input.revision, 1),
          )[0],
        );
        return submit(
          {
            scope,
            topic,
            request,
            base,
            kind: row.kind,
            summary: row.summary,
            source: { scope: row.sourceScope, ref: row.ref },
            // A restored episode keeps its expiry, or restoring would make it permanent.
            ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
          },
          input.revision,
        );
      }),
    orient: (input) => retrieve(db, input, pins, (scope) => allowed(scope, "read"), false),
    search: (input) => retrieve(db, input, pins, (scope) => allowed(scope, "read"), true),
  };
}
