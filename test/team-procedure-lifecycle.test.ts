import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  migrateTeam,
  rebuildTeamIndex,
  team,
  TeamError,
  type Policy,
  type Principal,
  type Right,
} from "../src/team/index.ts";
import {
  applyFileEvent,
  lifecycleHistory,
  recordEvidenceObservation,
  registerEvidence,
  reverifyTopic,
  type LifecycleLogEntry,
} from "../src/team/lifecycle.ts";

const WS = "ws-acme";
const FERN = "project/fern";
const REV1 = "1111111111111111111111111111111111111111";
const REV2 = "2222222222222222222222222222222222222222";
const REV3 = "3333333333333333333333333333333333333333";

const makePolicy = (grants: Record<string, Right[]>, evidenceAllow?: (ref: string) => boolean): Policy => ({
  allows: (_p, scope, right) => (grants[scope] ?? []).includes(right),
  evidence: (_p, src) => (evidenceAllow ? evidenceAllow(src.ref) : true),
});

const full = makePolicy({ [FERN]: ["read", "propose", "approve", "admin", "automate"] });
const reviewerOnly = makePolicy({ [FERN]: ["read", "approve"] });
const autoOnly = makePolicy({ [FERN]: ["automate"] });

const bot: Principal = { actor: "bot-proc", client: "host" };
const writer: Principal = { actor: "ana", client: "cli" };
const mod: Principal = { actor: "reviewer-1", client: "cli" };

const isErr = (code: TeamError["code"]) => (err: unknown) => err instanceof TeamError && err.code === code;

function setupDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migrateTeam(db);
  return db;
}

function seedTopic(
  db: DatabaseSync,
  input: {
    topic: string;
    kind: "procedure" | "decision" | "working";
    summary: string;
    ref: string;
    request: string;
    base?: number;
  },
) {
  const w = team(db, writer, full);
  const r = team(db, mod, full);
  const d = w.propose({
    scope: FERN,
    topic: input.topic,
    kind: input.kind,
    summary: input.summary,
    source: { scope: FERN, ref: input.ref },
    base: input.base ?? 0,
    request: input.request,
  });
  return r.review({ scope: FERN, id: d.id, base: input.base ?? 0, action: "approve", reason: "ok" });
}

test("applyFileEvent flags procedures only, handles idempotency, git ancestry, and ambiguous ordering", () => {
  const db = setupDb();
  registerEvidence(db, {
    workspace: WS,
    scope: FERN,
    alias: "file/runbook-v1",
    sourceType: "file",
    repoId: "gh:1001",
    path: "docs/runbook.md",
    sourceRev: REV2,
  });
  const proc = seedTopic(db, {
    topic: "ops/runbook",
    kind: "procedure",
    summary: "Rotate TLS certificates with timer.",
    ref: "file/runbook-v1",
    request: "p1",
  });
  const dec = seedTopic(db, {
    topic: "dec/runbook",
    kind: "decision",
    summary: "Adopt automated TLS certificates.",
    ref: "file/runbook-v1",
    request: "d1",
  });

  // Unrelated path/repo is noop.
  const logs: LifecycleLogEntry[] = [];
  const noop = applyFileEvent(
    db,
    bot,
    autoOnly,
    {
      workspace: WS,
      scope: FERN,
      eventId: "evt-unrel",
      eventType: "file_changed",
      source: { repoId: "gh:9999", path: "docs/runbook.md" },
      ordering: { mode: "source_seq", sequence: 1 },
      observedAt: 100,
      reason: "secret-file-reason",
    },
    { onEvent: (e) => logs.push(e) },
  );
  assert.deepEqual(noop.outcomes, []);

  // Verified older ancestor is stale and leaves procedure active.
  const staleGit = applyFileEvent(db, bot, autoOnly, {
    workspace: WS,
    scope: FERN,
    eventId: "evt-git-old",
    eventType: "file_changed",
    source: { repoId: "gh:1001", path: "docs/runbook.md" },
    ordering: {
      mode: "git_ancestry",
      rev: REV1,
      supersedesRev: REV2,
      verifiedAncestor: true,
      relation: "event_is_older_ancestor",
    },
    observedAt: 101,
  });
  assert.equal(staleGit.outcomes.find((o) => o.outcome === "stale")?.newAvailability, "active");
  assert.equal(staleGit.outcomes.find((o) => o.outcome === "noop")?.newAvailability, "active");
  const reader = team(db, writer, full, [{ scope: FERN, topic: "ops/runbook" }]);
  assert.equal(reader.get({ scope: FERN, topic: "ops/runbook" }).id, proc.id);

  // Ambiguous git revision flags needs_review (even if SHA sorts lexically lower than REV2).
  const ambigEv = {
    workspace: WS,
    scope: FERN,
    eventId: "evt-ambig",
    eventType: "file_changed" as const,
    source: { repoId: "gh:1001", path: "docs/runbook.md" },
    ordering: { mode: "ambiguous" as const, rev: "0000000000000000000000000000000000000001" },
    observedAt: 102,
  };
  const ambig = applyFileEvent(db, bot, autoOnly, ambigEv, { onEvent: (e) => logs.push(e) });
  assert.equal(ambig.outcomes.find((o) => o.generationId && o.outcome === "needs_review")?.newAvailability, "needs_review");
  assert.equal(ambig.outcomes.find((o) => o.outcome === "noop")?.newAvailability, "active");

  // Duplicate eventId is idempotent; mismatched payload conflicts.
  const dup = applyFileEvent(db, bot, autoOnly, ambigEv);
  assert.equal(dup.status, "duplicate");
  assert.deepEqual(dup.outcomes, ambig.outcomes);
  assert.throws(
    () =>
      applyFileEvent(db, bot, autoOnly, {
        ...ambigEv,
        eventType: "file_deleted",
      }),
    isErr("conflict"),
  );

  // Withdrawn procedure disappears from get, orient, search, and rebuilt FTS; decision stays active.
  for (const rebuild of [false, true]) {
    if (rebuild) rebuildTeamIndex(db);
    assert.throws(() => reader.get({ scope: FERN, topic: "ops/runbook" }), isErr("missing"));
    assert.equal(reader.orient({ scopes: [FERN] }).orientation.length, 0);
    assert.deepEqual(reader.search({ scopes: [FERN], query: "certificates" }).results.map((h) => h.id), [dec.id]);
    assert.equal(reader.history({ scope: FERN, topic: "ops/runbook" })[0]!.availability, "needs_review");
  }

  // Logs never leak paths, reasons, or summaries.
  const logStr = JSON.stringify(logs);
  assert.ok(!logStr.includes("docs/runbook.md"));
  assert.ok(!logStr.includes("secret-file-reason"));
  assert.ok(!logStr.includes("Rotate TLS"));
  db.close();
});

test("rename -> reverify -> restart -> file_changed(new) works, provenance stays immutable, and lifecycleHistory redacts", () => {
  const dir = mkdtempSync(join(tmpdir(), "memlet-proc-"));
  const file = join(dir, "team.sqlite");
  try {
    let db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTeam(db);
    registerEvidence(db, {
      workspace: WS,
      scope: FERN,
      alias: "file/old",
      sourceType: "file",
      repoId: "gh:1001",
      path: "docs/old.md",
      sourceRev: REV1,
    });
    const initial = seedTopic(db, {
      topic: "ops/deploy",
      kind: "procedure",
      summary: "Deploy workers from runbook.",
      ref: "file/old",
      request: "dep1",
    });

    // Rename mints new alias preserving old alias immutably.
    const ren = applyFileEvent(db, bot, autoOnly, {
      workspace: WS,
      scope: FERN,
      eventId: "evt-ren",
      eventType: "file_renamed",
      source: {
        repoId: "gh:1001",
        path: "docs/old.md",
        newPath: "docs/new.md",
        newAlias: "file/new",
        newSourceRev: REV2,
      },
      ordering: { mode: "source_seq", sequence: 10 },
      observedAt: 200,
    });
    assert.equal(ren.outcomes[0]?.newAvailability, "needs_review");

    // Automation-only principal denied on reverifyTopic; unregistered alias fails with invalid.
    assert.throws(
      () =>
        reverifyTopic(db, bot, autoOnly, {
          workspace: WS,
          scope: FERN,
          topic: "ops/deploy",
          eventId: "evt-rv-deny",
          expectedRevision: 1,
          freshEvidenceAlias: "file/new",
          observedAt: 201,
        }),
      isErr("missing"),
    );
    assert.throws(
      () =>
        reverifyTopic(db, mod, reviewerOnly, {
          workspace: WS,
          scope: FERN,
          topic: "ops/deploy",
          eventId: "evt-rv-unreg",
          expectedRevision: 1,
          freshEvidenceAlias: "file/unregistered",
          observedAt: 202,
        }),
      isErr("invalid"),
    );

    // Human reviewer-only succeeds without rewriting historical ref/author/reviewer.
    const rv = reverifyTopic(db, mod, reviewerOnly, {
      workspace: WS,
      scope: FERN,
      topic: "ops/deploy",
      eventId: "evt-rv-ok",
      expectedRevision: 1,
      freshEvidenceAlias: "file/new",
      verifiedSourceSeq: 10,
      observedAt: 203,
    });
    assert.equal(rv.availability, "active");
    db.close();

    // Restart SQLite and send file_changed on NEW path -> must flag needs_review (not noop).
    db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys = ON;");
    const after = applyFileEvent(db, bot, autoOnly, {
      workspace: WS,
      scope: FERN,
      eventId: "evt-chg-new",
      eventType: "file_changed",
      source: { repoId: "gh:1001", path: "docs/new.md" },
      ordering: { mode: "source_seq", sequence: 11 },
      observedAt: 204,
    });
    assert.equal(after.outcomes[0]?.outcome, "needs_review");

    const reader = team(db, writer, full);
    const hist = reader.history({ scope: FERN, topic: "ops/deploy" })[0]!;
    assert.equal(hist.availability, "needs_review");
    assert.equal(hist.source?.ref, "file/old");
    assert.equal(hist.author, initial.author);
    assert.equal(hist.reviewer, initial.reviewer);

    // lifecycleHistory shows trigger & reviewer; redacts freshEvidenceAlias when unauthorized.
    const lcFull = lifecycleHistory(db, mod, full, { workspace: WS, scope: FERN, topic: "ops/deploy" });
    assert.equal(lcFull.length, 3);
    const rvEntry = lcFull.find((e) => e.eventType === "reverified")!;
    assert.equal(rvEntry.actor, mod.actor);
    assert.equal(rvEntry.freshEvidenceAlias, "file/new");

    const lcRedacted = lifecycleHistory(db, writer, makePolicy({ [FERN]: ["read"] }, () => false), {
      workspace: WS,
      scope: FERN,
      topic: "ops/deploy",
    });
    assert.equal(lcRedacted.find((e) => e.eventType === "reverified")!.freshEvidenceAlias, null);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sticky retirement blocks base=0 pending procedure after late file_changed, and rev2 approval replaces verified alias", () => {
  const db = setupDb();
  registerEvidence(db, {
    workspace: WS,
    scope: FERN,
    alias: "file/del-a",
    sourceType: "file",
    repoId: "gh:1001",
    path: "docs/del-a.md",
    sourceRev: REV1,
    observedSourceSeq: 20,
  });
  const w = team(db, writer, full);
  const r = team(db, mod, full);
  const p = w.propose({
    scope: FERN,
    topic: "ops/deleted",
    kind: "procedure",
    summary: "Deleted procedure draft.",
    source: { scope: FERN, ref: "file/del-a" },
    base: 0,
    request: "del-p",
  });

  applyFileEvent(db, bot, autoOnly, {
    workspace: WS,
    scope: FERN,
    eventId: "evt-del-20",
    eventType: "file_deleted",
    source: { repoId: "gh:1001", path: "docs/del-a.md" },
    ordering: { mode: "source_seq", sequence: 20 },
    observedAt: 300,
  });
  applyFileEvent(db, bot, autoOnly, {
    workspace: WS,
    scope: FERN,
    eventId: "evt-late-chg-15",
    eventType: "file_changed",
    source: { repoId: "gh:1001", path: "docs/del-a.md" },
    ordering: { mode: "source_seq", sequence: 15 },
    observedAt: 301,
  });

  assert.throws(() => r.review({ scope: FERN, id: p.id, base: 0, action: "approve", reason: "ok" }), isErr("conflict"));
  // Even a host observation attempt after deletion cannot clear sticky retirement.
  const obsRetired = recordEvidenceObservation(db, bot, autoOnly, {
    workspace: WS,
    scope: FERN,
    alias: "file/del-a",
    affectedKind: "procedure",
    sourceSeq: 25,
  });
  assert.equal(obsRetired.retired, true);
  const pHigh = w.propose({
    scope: FERN,
    topic: "ops/deleted",
    kind: "procedure",
    summary: "Retry with higher seq still blocked.",
    source: { scope: FERN, ref: "file/del-a" },
    base: 0,
    request: "del-p2",
  });
  assert.throws(
    () => r.review({ scope: FERN, id: pHigh.id, base: 0, action: "approve", reason: "ok" }),
    isErr("conflict"),
  );

  // Revision 1 reverified A->B, then revision 2 approved citing C replaces binding with C.
  for (const [alias, path, rev, observedSourceSeq] of [
    ["file/a", "docs/a.md", REV1, undefined],
    ["file/b", "docs/b.md", REV2, undefined],
    ["file/c", "docs/c.md", REV3, 1],
  ] as const) {
    registerEvidence(db, {
      workspace: WS,
      scope: FERN,
      alias,
      sourceType: "file",
      repoId: "gh:1001",
      path,
      sourceRev: rev,
      ...(observedSourceSeq !== undefined ? { observedSourceSeq } : {}),
    });
  }
  seedTopic(db, { topic: "ops/evolve", kind: "procedure", summary: "Initial rev 1.", ref: "file/a", request: "ev1" });
  applyFileEvent(db, bot, autoOnly, {
    workspace: WS,
    scope: FERN,
    eventId: "evt-ev-chg",
    eventType: "file_changed",
    source: { repoId: "gh:1001", path: "docs/a.md" },
    ordering: { mode: "source_seq", sequence: 1 },
    observedAt: 400,
  });
  reverifyTopic(db, mod, reviewerOnly, {
    workspace: WS,
    scope: FERN,
    topic: "ops/evolve",
    eventId: "evt-ev-rv",
    expectedRevision: 1,
    freshEvidenceAlias: "file/b",
    verifiedSourceSeq: 50,
    observedAt: 401,
  });
  seedTopic(db, {
    topic: "ops/evolve",
    kind: "procedure",
    summary: "Updated rev 2 on C.",
    ref: "file/c",
    request: "ev2",
    base: 1,
  });

  const onB = applyFileEvent(db, bot, autoOnly, {
    workspace: WS,
    scope: FERN,
    eventId: "evt-ev-b",
    eventType: "file_changed",
    source: { repoId: "gh:1001", path: "docs/b.md" },
    ordering: { mode: "source_seq", sequence: 60 },
    observedAt: 402,
  });
  assert.deepEqual(onB.outcomes, []);
  assert.equal(r.get({ scope: FERN, topic: "ops/evolve" }).revision, 2);

  const onC = applyFileEvent(db, bot, autoOnly, {
    workspace: WS,
    scope: FERN,
    eventId: "evt-ev-c",
    eventType: "file_changed",
    source: { repoId: "gh:1001", path: "docs/c.md" },
    ordering: { mode: "source_seq", sequence: 2 },
    observedAt: 403,
  });
  assert.equal(onC.outcomes[0]?.outcome, "needs_review");
  assert.throws(() => r.get({ scope: FERN, topic: "ops/evolve" }), isErr("missing"));
  db.close();
});
