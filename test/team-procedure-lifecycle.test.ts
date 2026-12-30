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

test("reverifyTopic rejects retired, incompatible, and stale-sequence bindings before any writes (finding 1)", () => {
  const dir = mkdtempSync(join(tmpdir(), "memlet-rv-guard-"));
  const file = join(dir, "team.sqlite");
  try {
    let db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTeam(db);
    registerEvidence(db, {
      workspace: WS,
      scope: FERN,
      alias: "file/ret-a",
      sourceType: "file",
      repoId: "gh:1001",
      path: "docs/ret-a.md",
      sourceRev: REV1,
      observedSourceSeq: 5,
    });
    registerEvidence(db, {
      workspace: WS,
      scope: FERN,
      alias: "pr/wrong-kind",
      sourceType: "pr",
      repoId: "gh:1001",
      sourceId: "123",
    });
    registerEvidence(db, {
      workspace: WS,
      scope: FERN,
      alias: "file/ret-b",
      sourceType: "file",
      repoId: "gh:1001",
      path: "docs/ret-b.md",
      sourceRev: REV2,
    });
    seedTopic(db, {
      topic: "ops/retired",
      kind: "procedure",
      summary: "Runbook citing file ret-a.",
      ref: "file/ret-a",
      request: "ret-1",
    });
    applyFileEvent(db, bot, autoOnly, {
      workspace: WS,
      scope: FERN,
      eventId: "evt-ret-del",
      eventType: "file_deleted",
      source: { repoId: "gh:1001", path: "docs/ret-a.md" },
      ordering: { mode: "source_seq", sequence: 10 },
      observedAt: 500,
    });

    const eventsBefore = Number(db.prepare("SELECT count(*) AS n FROM team_lifecycle_events").get()!.n);
    const reader = team(db, writer, full);

    // Retired alias A must conflict with zero writes.
    assert.throws(
      () =>
        reverifyTopic(db, mod, reviewerOnly, {
          workspace: WS,
          scope: FERN,
          topic: "ops/retired",
          eventId: "evt-rv-retired",
          expectedRevision: 1,
          freshEvidenceAlias: "file/ret-a",
          verifiedSourceSeq: 10,
          observedAt: 501,
        }),
      isErr("conflict"),
    );
    // Incompatible PR alias for procedure must conflict with zero writes.
    assert.throws(
      () =>
        reverifyTopic(db, mod, reviewerOnly, {
          workspace: WS,
          scope: FERN,
          topic: "ops/retired",
          eventId: "evt-rv-kind",
          expectedRevision: 1,
          freshEvidenceAlias: "pr/wrong-kind",
          verifiedSourceSeq: 10,
          observedAt: 502,
        }),
      isErr("conflict"),
    );
    // Stale verifiedSourceSeq below latest invalidation sequence must conflict with zero writes.
    assert.throws(
      () =>
        reverifyTopic(db, mod, reviewerOnly, {
          workspace: WS,
          scope: FERN,
          topic: "ops/retired",
          eventId: "evt-rv-stale",
          expectedRevision: 1,
          freshEvidenceAlias: "file/ret-b",
          verifiedSourceSeq: 9,
          observedAt: 503,
        }),
      isErr("conflict"),
    );

    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM team_lifecycle_events").get()!.n), eventsBefore);
    assert.equal(reader.history({ scope: FERN, topic: "ops/retired" })[0]!.availability, "needs_review");
    assert.throws(() => reader.get({ scope: FERN, topic: "ops/retired" }), isErr("missing"));
    assert.equal(reader.search({ scopes: [FERN], query: "ret-a" }).results.length, 0);

    // Valid replacement alias B restores visibility and remains tracked after restart.
    const rv = reverifyTopic(db, mod, reviewerOnly, {
      workspace: WS,
      scope: FERN,
      topic: "ops/retired",
      eventId: "evt-rv-b",
      expectedRevision: 1,
      freshEvidenceAlias: "file/ret-b",
      verifiedSourceSeq: 10,
      observedAt: 504,
    });
    assert.equal(rv.availability, "active");
    assert.equal(reader.get({ scope: FERN, topic: "ops/retired" }).availability, "active");
    db.close();

    db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys = ON;");
    const chgB = applyFileEvent(db, bot, autoOnly, {
      workspace: WS,
      scope: FERN,
      eventId: "evt-ret-b-chg",
      eventType: "file_changed",
      source: { repoId: "gh:1001", path: "docs/ret-b.md" },
      ordering: { mode: "source_seq", sequence: 11 },
      observedAt: 505,
    });
    assert.equal(chgB.outcomes[0]?.outcome, "needs_review");
    const r2 = team(db, writer, full);
    assert.throws(() => r2.get({ scope: FERN, topic: "ops/retired" }), isErr("missing"));
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-sequenced file changes (ambiguous and verified descendant) block pending approval in both orders (finding 2)", () => {
  const cases = [
    {
      name: "ambiguous",
      ordering: { mode: "ambiguous" as const, rev: REV2 },
    },
    {
      name: "git_descendant",
      ordering: {
        mode: "git_ancestry" as const,
        rev: REV2,
        supersedesRev: REV1,
        verifiedAncestor: true as const,
        relation: "event_descends_from_verified" as const,
      },
    },
  ];

  for (const tc of cases) {
    for (const order of ["change_then_approve", "approve_then_change"] as const) {
      const db = setupDb();
      registerEvidence(db, {
        workspace: WS,
        scope: FERN,
        alias: "file/ns-a",
        sourceType: "file",
        repoId: "gh:1001",
        path: "docs/ns-a.md",
        sourceRev: REV1,
      });
      const w = team(db, writer, full);
      const r = team(db, mod, full);
      const pending = w.propose({
        scope: FERN,
        topic: "ops/nonseq",
        kind: "procedure",
        summary: "Procedure pending during non-sequenced edit.",
        source: { scope: FERN, ref: "file/ns-a" },
        base: 0,
        request: "ns-1",
      });

      const deliverChange = () =>
        applyFileEvent(db, bot, autoOnly, {
          workspace: WS,
          scope: FERN,
          eventId: `evt-ns-${tc.name === "ambiguous" ? "amb" : "git"}-${order === "change_then_approve" ? "c" : "a"}`,
          eventType: "file_changed",
          source: { repoId: "gh:1001", path: "docs/ns-a.md" },
          ordering: tc.ordering,
          observedAt: 600,
        });

      if (order === "change_then_approve") {
        deliverChange();
        assert.throws(
          () => r.review({ scope: FERN, id: pending.id, base: 0, action: "approve", reason: "try" }),
          isErr("conflict"),
        );
        // Host observation cannot clear non_seq_dirty.
        const obs = recordEvidenceObservation(db, bot, autoOnly, {
          workspace: WS,
          scope: FERN,
          alias: "file/ns-a",
          affectedKind: "procedure",
          sourceSeq: 50,
        });
        assert.equal(obs.lastSourceSeq, 0);
        for (const rebuild of [false, true]) {
          if (rebuild) rebuildTeamIndex(db);
          assert.throws(() => r.get({ scope: FERN, topic: "ops/nonseq" }), isErr("missing"));
          assert.equal(r.search({ scopes: [FERN], query: "non-sequenced" }).results.length, 0);
        }
        // Reconcile by registering fresh alias file/ns-a-v2 and approving on it.
        registerEvidence(db, {
          workspace: WS,
          scope: FERN,
          alias: "file/ns-a-v2",
          sourceType: "file",
          repoId: "gh:1001",
          path: "docs/ns-a.md",
          sourceRev: REV2,
        });
        const reconciled = seedTopic(db, {
          topic: "ops/nonseq",
          kind: "procedure",
          summary: "Reconciled procedure on non-sequenced v2.",
          ref: "file/ns-a-v2",
          request: "ns-2",
        });
        assert.equal(reconciled.availability, "active");
        for (const rebuild of [false, true]) {
          if (rebuild) rebuildTeamIndex(db);
          assert.equal(r.get({ scope: FERN, topic: "ops/nonseq" }).id, reconciled.id);
          assert.equal(r.search({ scopes: [FERN], query: "non-sequenced" }).results.length, 1);
        }
      } else {
        r.review({ scope: FERN, id: pending.id, base: 0, action: "approve", reason: "ok" });
        deliverChange();
        assert.equal(r.history({ scope: FERN, topic: "ops/nonseq" })[0]!.availability, "needs_review");
        for (const rebuild of [false, true]) {
          if (rebuild) rebuildTeamIndex(db);
          assert.throws(() => r.get({ scope: FERN, topic: "ops/nonseq" }), isErr("missing"));
          assert.equal(r.search({ scopes: [FERN], query: "non-sequenced" }).results.length, 0);
        }
      }
      db.close();
    }
  }

  // Verified older ancestor must NOT block approval of the newer revision.
  const db = setupDb();
  registerEvidence(db, {
    workspace: WS,
    scope: FERN,
    alias: "file/old-anc",
    sourceType: "file",
    repoId: "gh:1001",
    path: "docs/old-anc.md",
    sourceRev: REV2,
  });
  const w = team(db, writer, full);
  const r = team(db, mod, full);
  const p = w.propose({
    scope: FERN,
    topic: "ops/old-anc",
    kind: "procedure",
    summary: "Current procedure citing REV2.",
    source: { scope: FERN, ref: "file/old-anc" },
    base: 0,
    request: "oa-1",
  });
  applyFileEvent(db, bot, autoOnly, {
    workspace: WS,
    scope: FERN,
    eventId: "evt-old-anc",
    eventType: "file_changed",
    source: { repoId: "gh:1001", path: "docs/old-anc.md" },
    ordering: {
      mode: "git_ancestry",
      rev: REV1,
      supersedesRev: REV2,
      verifiedAncestor: true,
      relation: "event_is_older_ancestor",
    },
    observedAt: 601,
  });
  const approved = r.review({ scope: FERN, id: p.id, base: 0, action: "approve", reason: "ok" });
  assert.equal(approved.availability, "active");
  db.close();
});

test("reverifyTopic carries replacement observedSourceSeq into effective watermark and rejects lower explicit seq across restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "memlet-rv-obs-"));
  const file = join(dir, "team.sqlite");
  try {
    let db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys = ON;");
    migrateTeam(db);
    registerEvidence(db, {
      workspace: WS,
      scope: FERN,
      alias: "file/obs-a",
      sourceType: "file",
      repoId: "gh:1001",
      path: "docs/obs-a.md",
      sourceRev: REV1,
    });
    seedTopic(db, {
      topic: "ops/obs-rv",
      kind: "procedure",
      summary: "Procedure replaced with higher observed sequence.",
      ref: "file/obs-a",
      request: "obs-1",
    });
    applyFileEvent(db, bot, autoOnly, {
      workspace: WS,
      scope: FERN,
      eventId: "evt-obs-del",
      eventType: "file_deleted",
      source: { repoId: "gh:1001", path: "docs/obs-a.md" },
      ordering: { mode: "source_seq", sequence: 10 },
      observedAt: 700,
    });

    registerEvidence(db, {
      workspace: WS,
      scope: FERN,
      alias: "file/obs-b",
      sourceType: "file",
      repoId: "gh:1001",
      path: "docs/obs-b.md",
      sourceRev: REV2,
      observedSourceSeq: 30,
    });

    const eventsBefore = Number(db.prepare("SELECT count(*) AS n FROM team_lifecycle_events").get()!.n);

    // Explicit verifiedSourceSeq below replacement's trusted observation (25 < 30) must conflict with zero writes.
    assert.throws(
      () =>
        reverifyTopic(db, mod, reviewerOnly, {
          workspace: WS,
          scope: FERN,
          topic: "ops/obs-rv",
          eventId: "evt-obs-low",
          expectedRevision: 1,
          freshEvidenceAlias: "file/obs-b",
          verifiedSourceSeq: 25,
          observedAt: 701,
        }),
      isErr("conflict"),
    );
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM team_lifecycle_events").get()!.n), eventsBefore);
    assert.equal(team(db, writer, full).history({ scope: FERN, topic: "ops/obs-rv" })[0]!.availability, "needs_review");

    // Reverify omitting optional verifiedSourceSeq — must carry file/obs-b's trusted observedSourceSeq=30.
    const rv = reverifyTopic(db, mod, reviewerOnly, {
      workspace: WS,
      scope: FERN,
      topic: "ops/obs-rv",
      eventId: "evt-obs-ok",
      expectedRevision: 1,
      freshEvidenceAlias: "file/obs-b",
      observedAt: 702,
    });
    assert.equal(rv.availability, "active");
    db.close();

    // Restart SQLite and verify late sequence 20 is stale while sequence 31 withdraws the procedure.
    db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys = ON;");
    const late = applyFileEvent(db, bot, autoOnly, {
      workspace: WS,
      scope: FERN,
      eventId: "evt-obs-20",
      eventType: "file_changed",
      source: { repoId: "gh:1001", path: "docs/obs-b.md" },
      ordering: { mode: "source_seq", sequence: 20 },
      observedAt: 703,
    });
    assert.equal(late.outcomes[0]?.outcome, "stale");
    const reader = team(db, writer, full);
    for (const rebuild of [false, true]) {
      if (rebuild) rebuildTeamIndex(db);
      assert.equal(reader.get({ scope: FERN, topic: "ops/obs-rv" }).availability, "active");
      assert.equal(reader.search({ scopes: [FERN], query: "observed" }).results.length, 1);
    }

    const newer = applyFileEvent(db, bot, autoOnly, {
      workspace: WS,
      scope: FERN,
      eventId: "evt-obs-31",
      eventType: "file_changed",
      source: { repoId: "gh:1001", path: "docs/obs-b.md" },
      ordering: { mode: "source_seq", sequence: 31 },
      observedAt: 704,
    });
    assert.equal(newer.outcomes[0]?.outcome, "needs_review");
    for (const rebuild of [false, true]) {
      if (rebuild) rebuildTeamIndex(db);
      assert.throws(() => reader.get({ scope: FERN, topic: "ops/obs-rv" }), isErr("missing"));
      assert.equal(reader.search({ scopes: [FERN], query: "observed" }).results.length, 0);
    }
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
