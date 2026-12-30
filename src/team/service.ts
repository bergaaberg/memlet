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

type Row = Omit<RecordView, "source"> & { sourceScope: string; ref: string; request: string; seq: number };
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
    };
  }
  const byId = (scope: string, id: string) =>
    found(rows<Row>(db, "SELECT * FROM team_topics WHERE scope=? AND id=?", scope, recordId(id))[0]);
  const current = ({ scope, topic }: Key) =>
    rows<Row>(db, "SELECT * FROM team_topics WHERE scope=? AND topic=? AND status='current'", scope, topic)[0];

  // Also used by restore, within the caller's transaction.
  function submit(input: Draft, restoredFrom: number | null = null) {
    shape(input, "scope topic summary kind source base request");
    key(input, "propose");
    const { scope, topic, kind, source } = input;
    shape(source, "scope ref");
    valid(kinds.includes(kind) && source.scope === scope);
    const ref = label(source.ref);
    if (!visible(scope, ref)) throw new TeamError("missing");
    const request = requestKey(input.request),
      summary = prose(input.summary),
      base = integer(input.base);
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
          prior.restoredFrom === restoredFrom,
      );
      return view(prior);
    }
    match((current(input)?.revision ?? 0) === base);
    const [queue] = rows<{ n: number }>(
      db,
      "SELECT count(*) AS n FROM team_topics WHERE scope=? AND author=? AND status='pending'",
      scope,
      actor,
    );
    if (queue.n >= 100) throw new TeamError("full");
    const id = crypto.randomUUID();
    db.prepare(
      `INSERT INTO team_topics
      (id,scope,topic,kind,summary,sourceScope,ref,author,client,request,created,base,restoredFrom,status)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'pending')`,
    ).run(id, scope, topic, kind, summary, scope, ref, actor, client, request, Date.now(), base, restoredFrom);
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
        if (accept) {
          if (!visible(row.sourceScope, row.ref)) throw new TeamError("missing");
          match((current(row)?.revision ?? 0) === row.base);
          db.prepare(
            "UPDATE team_topics SET status='superseded' WHERE scope=? AND topic=? AND status='current'",
          ).run(scope, row.topic);
        }
        db.prepare(
          "UPDATE team_topics SET status=?, revision=?, reviewer=?, reason=?, reviewed=? WHERE scope=? AND id=?",
        ).run(accept ? "current" : "rejected", accept ? row.base + 1 : null, actor, reason, Date.now(), scope, id);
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
          },
          input.revision,
        );
      }),
    orient: (input) => retrieve(db, input, pins, (scope) => allowed(scope, "read"), false),
    search: (input) => retrieve(db, input, pins, (scope) => allowed(scope, "read"), true),
  };
}
