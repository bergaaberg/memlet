import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { looksSecret } from "../src/check.ts";
import {
  migrateTeam,
  rebuildTeamIndex,
  team,
  TeamError,
  type Policy,
  type Principal,
  type Right,
} from "../src/team/index.ts";
import { sha256Hex } from "../src/team/hash.ts";
import {
  applyTrackerEvent,
  registerEvidence,
  type LifecycleLogEntry,
  type TrackerEvent,
} from "../src/team/lifecycle.ts";

const WORKSPACE = "ws-acme";
const FERN = "project/fern";
const PINE = "project/pine";

const makePolicy = (grants: Record<string, Right[]>): Policy => ({
  allows: (_principal, scope, right) => (grants[scope] ?? []).includes(right),
  evidence: () => true,
});

const fullPolicy = makePolicy({
  [FERN]: ["read", "propose", "approve", "admin", "automate"],
  [PINE]: ["read", "propose", "approve", "admin", "automate"],
});
const humanPolicy = makePolicy({
  [FERN]: ["read", "propose", "approve", "admin"],
  [PINE]: ["read", "propose", "approve", "admin"],
});
const autoPolicy = makePolicy({
  [FERN]: ["automate"],
  [PINE]: ["automate"],
});

const bot: Principal = { actor: "bot-lifecycle", client: "host" };
const writer: Principal = { actor: "ana", client: "cli" };
const reviewer: Principal = { actor: "mod", client: "cli" };

function setupDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migrateTeam(db);
  return db;
}

function proposeAndApprove(
  db: DatabaseSync,
  input: {
    scope: string;
    topic: string;
    kind: "fact" | "procedure" | "decision" | "episode" | "working";
    summary: string;
    ref: string;
    request: string;
    base?: number;
    observedSourceSeq?: number;
  },
) {
  const w = team(db, writer, fullPolicy);
  const r = team(db, reviewer, fullPolicy);
  const draft = w.propose({
    scope: input.scope,
    topic: input.topic,
    kind: input.kind,
    summary: input.summary,
    source: { scope: input.scope, ref: input.ref },
    base: input.base ?? 0,
    request: input.request,
    ...(input.observedSourceSeq !== undefined ? { observedSourceSeq: input.observedSourceSeq } : {}),
  });
  return r.review({
    scope: input.scope,
    id: draft.id,
    base: input.base ?? 0,
    action: "approve",
    reason: "verified",
  });
}

function hasError(code: TeamError["code"]) {
  return (err: unknown) => err instanceof TeamError && err.code === code;
}

test("pure synchronous sha256Hex matches node:crypto across empty, ASCII, multi-block, and UTF-8 inputs", () => {
  for (const input of [
    "",
    "abc",
    "memlet-lifecycle-v1",
    "a".repeat(55),
    "a".repeat(56),
    "a".repeat(64),
    "a".repeat(130),
    "Østfold lønnskjøring 🚀",
  ]) {
    assert.equal(sha256Hex(input), createHash("sha256").update(input, "utf8").digest("hex"));
  }
});

test("src/team/lifecycle.ts and src/team/hash.ts avoid node:*, cloudflare:*, and SDK imports", () => {
  for (const rel of ["../src/team/lifecycle.ts", "../src/team/hash.ts"]) {
    const source = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(source, /from\s+["'](?:node|cloudflare|@anthropic-ai|openai):/);
  }
});

test("migrateTeam additively backfills generation_id on populated legacy tables and enforces non-null triggers", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE team_topics (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      scope TEXT NOT NULL, topic TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL,
      sourceScope TEXT NOT NULL, ref TEXT NOT NULL,
      author TEXT NOT NULL, client TEXT NOT NULL, request TEXT NOT NULL,
      created INTEGER NOT NULL, base INTEGER NOT NULL, revision INTEGER,
      status TEXT NOT NULL CHECK(status IN ('pending','rejected','current','superseded')),
      reviewer TEXT, reason TEXT, reviewed INTEGER,
      UNIQUE(scope, author, client, request),
      UNIQUE(scope, topic, revision)
    );
    CREATE UNIQUE INDEX team_current ON team_topics(scope,topic) WHERE status='current';
    CREATE VIRTUAL TABLE team_search USING fts5(topic,summary);
    INSERT INTO team_topics (id,scope,topic,kind,summary,sourceScope,ref,author,client,request,created,base,revision,status,reviewer,reason,reviewed)
    VALUES
      ('old-1','project/fern','db/moves','decision','Old summary.','project/fern','pr/17','ana','c','r1',1,0,1,'superseded','mod','ok',2),
      ('old-2','project/fern','db/moves','decision','New summary.','project/fern','pr/17','ana','c','r2',3,1,2,'current','mod','ok',4),
      ('old-3','project/fern','ops/a','procedure','Guide.','project/fern','doc/1','ana','c','r3',5,0,1,'current','mod','ok',6);
  `);
  migrateTeam(db);
  const gens = db
    .prepare("SELECT id, generation_id, observed_source_seq, base_availability FROM team_topics ORDER BY id")
    .all() as { id: string; generation_id: string; observed_source_seq: number; base_availability: string }[];
  assert.equal(gens[0]!.generation_id, gens[1]!.generation_id);
  assert.notEqual(gens[1]!.generation_id, gens[2]!.generation_id);
  assert.equal(gens[0]!.observed_source_seq, 0);
  assert.equal(gens[0]!.base_availability, "active");

  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO team_topics (id,generation_id,scope,topic,kind,summary,sourceScope,ref,author,client,request,created,base,status)
          VALUES ('bad',NULL,'project/fern','x','fact','s','project/fern','r','a','c','req',1,0,'pending')`,
        )
        .run(),
    /generation_id required/,
  );

  // Legacy unregistered alias cannot be hijacked by registerEvidence().
  assert.throws(
    () =>
      registerEvidence(db, {
        workspace: WORKSPACE,
        scope: FERN,
        alias: "pr/17",
        sourceType: "pr",
        repoId: "gh:9999",
        sourceId: "17",
      }),
    hasError("conflict"),
  );
  // Existing legacy topic remains readable via team().get() and ignored by tracker automation.
  const reader = team(db, writer, fullPolicy);
  assert.equal(reader.get({ scope: FERN, topic: "db/moves" }).source?.ref, "pr/17");
  const ev = applyTrackerEvent(db, bot, autoPolicy, {
    workspace: WORKSPACE,
    scope: FERN,
    eventId: "evt-legacy-ignored",
    eventType: "pr_merged",
    source: { sourceType: "pr", repoId: "gh:1001", sourceId: "17" },
    ordering: { mode: "source_seq", sequence: 1 },
    observedAt: 100,
  });
  assert.deepEqual(ev.outcomes, []);
  db.close();
});

test("registerEvidence validates #42 rules independently without weakening looksSecret()", () => {
  const db = setupDb();
  const longPath =
    "services/edge/workers/authentication/providers/oauth/docs/very-long-nested-operational-directory-structure/runbooks/certificate-rotation-and-disaster-recovery-procedure.md";
  const fullSha = "a3f4c8d9e0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5";
  assert.ok(longPath.length > 120);
  assert.equal(looksSecret(fullSha), true);

  const fileV1 = registerEvidence(db, {
    workspace: WORKSPACE,
    scope: FERN,
    alias: "file/runbook-v1",
    sourceType: "file",
    repoId: "gh:1001",
    path: longPath,
    sourceRev: fullSha,
  });
  assert.equal(fileV1.sourceId, null);
  assert.equal(fileV1.path, longPath);

  // Idempotent identical registration succeeds; conflicting rebind fails.
  assert.deepEqual(
    registerEvidence(db, {
      workspace: WORKSPACE,
      scope: FERN,
      alias: "file/runbook-v1",
      sourceType: "file",
      repoId: "gh:1001",
      path: longPath,
      sourceRev: fullSha,
    }),
    fileV1,
  );
  assert.throws(
    () =>
      registerEvidence(db, {
        workspace: WORKSPACE,
        scope: FERN,
        alias: "file/runbook-v1",
        sourceType: "file",
        repoId: "gh:1001",
        path: "docs/other.md",
        sourceRev: fullSha,
      }),
    hasError("conflict"),
  );

  // Independent invalid refusals.
  assert.throws(
    () =>
      registerEvidence(db, {
        workspace: WORKSPACE,
        scope: FERN,
        alias: "file/non-null-id",
        sourceType: "file",
        repoId: "gh:1001",
        sourceId: "17",
        path: "docs/a.md",
        sourceRev: fullSha,
      }),
    hasError("invalid"),
  );
  assert.throws(
    () =>
      registerEvidence(db, {
        workspace: WORKSPACE,
        scope: FERN,
        alias: "file/cred-path",
        sourceType: "file",
        repoId: "gh:1001",
        path: "dir/password=fixture.txt",
        sourceRev: fullSha,
      }),
    hasError("invalid"),
  );
  assert.throws(
    () =>
      registerEvidence(db, {
        workspace: WORKSPACE,
        scope: FERN,
        alias: "issue/cred-id",
        sourceType: "issue",
        repoId: "gh:1001",
        sourceId: "ghp_1234567890abcdef1234567890abcdef",
      }),
    hasError("invalid"),
  );
  assert.throws(
    () =>
      registerEvidence(db, {
        workspace: WORKSPACE,
        scope: FERN,
        alias: "pr/bad-repo",
        sourceType: "pr",
        repoId: "https://alice:hunter2@github.com/org/repo",
        sourceId: "17",
      }),
    hasError("invalid"),
  );
  assert.throws(
    () =>
      registerEvidence(db, {
        workspace: WORKSPACE,
        scope: FERN,
        alias: "file/traversal",
        sourceType: "file",
        repoId: "gh:1001",
        path: "docs/../../etc/passwd",
        sourceRev: fullSha,
      }),
    hasError("invalid"),
  );
  assert.throws(
    () =>
      registerEvidence(db, {
        workspace: WORKSPACE,
        scope: FERN,
        alias: "file/bad-sha",
        sourceType: "file",
        repoId: "gh:1001",
        path: "docs/a.md",
        sourceRev: "short-sha",
      }),
    hasError("invalid"),
  );

  // Cross-scope and cross-repo priorAlias rejected; valid same-scope rename accepted.
  registerEvidence(db, {
    workspace: WORKSPACE,
    scope: PINE,
    alias: "pr/pine-17",
    sourceType: "pr",
    repoId: "gh:2002",
    sourceId: "17",
  });
  assert.throws(
    () =>
      registerEvidence(db, {
        workspace: WORKSPACE,
        scope: FERN,
        alias: "file/missing-prior",
        sourceType: "file",
        repoId: "gh:1001",
        path: "docs/b.md",
        sourceRev: fullSha,
        priorAlias: "file/does-not-exist",
      }),
    hasError("invalid"),
  );
  assert.throws(
    () =>
      registerEvidence(db, {
        workspace: WORKSPACE,
        scope: FERN,
        alias: "pr/cross-scope",
        sourceType: "pr",
        repoId: "gh:2002",
        sourceId: "18",
        priorAlias: "pr/pine-17",
      }),
    hasError("invalid"),
  );
  assert.throws(
    () =>
      registerEvidence(db, {
        workspace: WORKSPACE,
        scope: FERN,
        alias: "file/cross-repo",
        sourceType: "file",
        repoId: "gh:2002",
        path: "docs/c.md",
        sourceRev: fullSha,
        priorAlias: "file/runbook-v1",
      }),
    hasError("conflict"),
  );
  const renamed = registerEvidence(db, {
    workspace: WORKSPACE,
    scope: FERN,
    alias: "file/runbook-v2",
    sourceType: "file",
    repoId: "gh:1001",
    path: "docs/runbooks/cert-rotation.md",
    sourceRev: "b4e5d6c7f8a90123456789abcdef0123456789ab",
    priorAlias: "file/runbook-v1",
  });
  assert.equal(renamed.priorAlias, "file/runbook-v1");
  db.close();
});

test("applyTrackerEvent enforces automate right, multi-scope working-only invalidation, search/history/rebuild parity, and redacted logs", () => {
  const db = setupDb();
  registerEvidence(db, {
    workspace: WORKSPACE,
    scope: FERN,
    alias: "pr/fern-17",
    sourceType: "pr",
    repoId: "gh:1001",
    sourceId: "17",
  });
  registerEvidence(db, {
    workspace: WORKSPACE,
    scope: PINE,
    alias: "pr/pine-17",
    sourceType: "pr",
    repoId: "gh:1001",
    sourceId: "17",
  });

  const wA = proposeAndApprove(db, {
    scope: FERN,
    topic: "work/pr-17-a",
    kind: "working",
    summary: "Working state alpha for PR seventeen.",
    ref: "pr/fern-17",
    request: "wa",
  });
  const wB = proposeAndApprove(db, {
    scope: FERN,
    topic: "work/pr-17-b",
    kind: "working",
    summary: "Working state beta for PR seventeen.",
    ref: "pr/fern-17",
    request: "wb",
  });
  const dec = proposeAndApprove(db, {
    scope: FERN,
    topic: "db/moves",
    kind: "decision",
    summary: "Accepted decision citing PR seventeen.",
    ref: "pr/fern-17",
    request: "dec",
  });
  const pineW = proposeAndApprove(db, {
    scope: PINE,
    topic: "work/pine-17",
    kind: "working",
    summary: "Pine working state citing PR seventeen.",
    ref: "pr/pine-17",
    request: "pw",
  });

  // Ordinary read/propose/approve/admin without automate fail closed.
  assert.throws(
    () =>
      applyTrackerEvent(db, reviewer, humanPolicy, {
        workspace: WORKSPACE,
        scope: FERN,
        eventId: "evt-unauth",
        eventType: "pr_merged",
        source: { sourceType: "pr", repoId: "gh:1001", sourceId: "17" },
        ordering: { mode: "source_seq", sequence: 10 },
        observedAt: 1000,
      }),
    hasError("missing"),
  );

  // Unrelated repo or source ID is a noop.
  const logs: LifecycleLogEntry[] = [];
  const unrelated = applyTrackerEvent(
    db,
    bot,
    autoPolicy,
    {
      workspace: WORKSPACE,
      scope: FERN,
      eventId: "evt-unrelated",
      eventType: "pr_merged",
      source: { sourceType: "pr", repoId: "gh:9999", sourceId: "17" },
      ordering: { mode: "source_seq", sequence: 10 },
      observedAt: 1001,
      reason: "secret-reason-must-not-log",
    },
    { onEvent: (e) => logs.push(e) },
  );
  assert.deepEqual(unrelated.outcomes, []);
  const reader = team(db, writer, fullPolicy, [{ scope: FERN, topic: "work/pr-17-a" }]);
  assert.equal(reader.get({ scope: FERN, topic: "work/pr-17-a" }).availability, "active");

  // Deliver pr_merged to BOTH scopes citing the same PR.
  const resFern = applyTrackerEvent(
    db,
    bot,
    autoPolicy,
    {
      workspace: WORKSPACE,
      scope: FERN,
      eventId: "evt-pr17-merged",
      eventType: "pr_merged",
      source: { sourceType: "pr", repoId: "gh:1001", sourceId: "17" },
      ordering: { mode: "source_seq", sequence: 10 },
      observedAt: 1002,
      reason: "merged-secret-payload-marker",
    },
    { onEvent: (e) => logs.push(e) },
  );
  assert.equal(resFern.status, "processed");
  assert.equal(resFern.outcomes.filter((o) => o.outcome === "applied").length, 2);
  assert.equal(resFern.outcomes.filter((o) => o.outcome === "noop").length, 1);

  const resPine = applyTrackerEvent(db, bot, autoPolicy, {
    workspace: WORKSPACE,
    scope: PINE,
    eventId: "evt-pr17-merged",
    eventType: "pr_merged",
    source: { sourceType: "pr", repoId: "gh:1001", sourceId: "17" },
    ordering: { mode: "source_seq", sequence: 10 },
    observedAt: 1002,
  });
  assert.equal(resPine.status, "processed");
  assert.equal(resPine.outcomes[0]?.newAvailability, "invalidated");

  // Verify live search, orient, get, history, and rebuildTeamIndex match after transition.
  for (const rebuild of [false, true]) {
    if (rebuild) rebuildTeamIndex(db);
    assert.throws(() => reader.get({ scope: FERN, topic: "work/pr-17-a" }), hasError("missing"));
    assert.throws(() => reader.get({ scope: FERN, topic: "work/pr-17-b" }), hasError("missing"));
    assert.throws(() => reader.get({ scope: PINE, topic: "work/pine-17" }), hasError("missing"));
    assert.equal(reader.get({ scope: FERN, topic: "db/moves" }).id, dec.id);
    assert.equal(reader.orient({ scopes: [FERN] }).orientation.length, 0);
    const searchHits = reader.search({ scopes: [FERN, PINE], query: "seventeen" }).results.map((h) => h.id);
    assert.deepEqual(searchHits, [dec.id]);
    assert.equal(reader.history({ scope: FERN, topic: "work/pr-17-a" })[0]!.availability, "invalidated");
    assert.equal(reader.history({ scope: FERN, topic: "work/pr-17-b" })[0]!.availability, "invalidated");
    assert.equal(reader.history({ scope: PINE, topic: "work/pine-17" })[0]!.availability, "invalidated");
    assert.equal(reader.history({ scope: FERN, topic: "db/moves" })[0]!.availability, "active");
  }
  assert.ok(wA.id && wB.id && pineW.id);

  // Reopen requires fresh confirmation (transitions to needs_review, stays excluded from search/get).
  const reopened = applyTrackerEvent(db, bot, autoPolicy, {
    workspace: WORKSPACE,
    scope: FERN,
    eventId: "evt-pr17-reopened",
    eventType: "reopened",
    source: { sourceType: "pr", repoId: "gh:1001", sourceId: "17" },
    ordering: { mode: "source_seq", sequence: 11 },
    observedAt: 1005,
  });
  assert.equal(reopened.outcomes.filter((o) => o.newAvailability === "needs_review").length, 2);
  rebuildTeamIndex(db);
  assert.throws(() => reader.get({ scope: FERN, topic: "work/pr-17-a" }), hasError("missing"));
  assert.equal(reader.history({ scope: FERN, topic: "work/pr-17-a" })[0]!.availability, "needs_review");
  assert.deepEqual(reader.search({ scopes: [FERN], query: "seventeen" }).results.map((h) => h.id), [dec.id]);

  // Structured log contains event identity only — zero payload/reason/summary/repo/source leakage.
  const serializedLogs = JSON.stringify(logs);
  assert.ok(serializedLogs.includes("evt-pr17-merged"));
  assert.ok(!serializedLogs.includes("merged-secret-payload-marker"));
  assert.ok(!serializedLogs.includes("secret-reason-must-not-log"));
  assert.ok(!serializedLogs.includes("gh:1001"));
  assert.ok(!serializedLogs.includes("Working state alpha"));
  db.close();
});

test("duplicate replays survive restart, mismatched eventId payload conflicts, and out-of-order sequences converge", () => {
  const dir = mkdtempSync(join(tmpdir(), "memlet-lifecycle-"));
  const file = join(dir, "team.sqlite");
  try {
    let db = new DatabaseSync(file);
    migrateTeam(db);
    registerEvidence(db, {
      workspace: WORKSPACE,
      scope: FERN,
      alias: "issue/42",
      sourceType: "issue",
      repoId: "gh:1001",
      sourceId: "42",
    });
    proposeAndApprove(db, {
      scope: FERN,
      topic: "work/issue-42",
      kind: "working",
      summary: "Investigate timeout in worker.",
      ref: "issue/42",
      request: "i42",
    });
    const ev: TrackerEvent = {
      workspace: WORKSPACE,
      scope: FERN,
      eventId: "evt-issue-42-close",
      eventType: "issue_closed",
      source: { sourceType: "issue", repoId: "gh:1001", sourceId: "42" },
      ordering: { mode: "source_seq", sequence: 10 },
      observedAt: 2000,
    };
    const first = applyTrackerEvent(db, bot, autoPolicy, ev);
    assert.equal(first.status, "processed");
    db.close();

    // Reopen SQLite file (simulate restart).
    db = new DatabaseSync(file);
    const replay = applyTrackerEvent(db, bot, autoPolicy, ev);
    assert.equal(replay.status, "duplicate");
    assert.deepEqual(replay.outcomes, first.outcomes);

    // Reused eventId with different payload must fail closed with conflict.
    assert.throws(
      () =>
        applyTrackerEvent(db, bot, autoPolicy, {
          ...ev,
          eventType: "reopened",
          ordering: { mode: "source_seq", sequence: 11 },
        }),
      hasError("conflict"),
    );
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Out-of-order convergence: all permutations of [close(10), reopen(11)] and [close(10), reopen(11), close(12)].
  const runSequence = (seqEvents: { id: string; type: TrackerEvent["eventType"]; seq: number }[]) => {
    const db = setupDb();
    registerEvidence(db, {
      workspace: WORKSPACE,
      scope: FERN,
      alias: "issue/99",
      sourceType: "issue",
      repoId: "gh:1001",
      sourceId: "99",
    });
    proposeAndApprove(db, {
      scope: FERN,
      topic: "work/issue-99",
      kind: "working",
      summary: "Transient rollout check.",
      ref: "issue/99",
      request: "i99",
    });
    for (const item of seqEvents) {
      applyTrackerEvent(db, bot, autoPolicy, {
        workspace: WORKSPACE,
        scope: FERN,
        eventId: item.id,
        eventType: item.type,
        source: { sourceType: "issue", repoId: "gh:1001", sourceId: "99" },
        ordering: { mode: "source_seq", sequence: item.seq },
        observedAt: 3000 + item.seq,
      });
    }
    rebuildTeamIndex(db);
    const r = team(db, writer, fullPolicy);
    const state = {
      availability: r.history({ scope: FERN, topic: "work/issue-99" })[0]!.availability,
      searchCount: r.search({ scopes: [FERN], query: "rollout" }).results.length,
    };
    db.close();
    return state;
  };

  const e10 = { id: "e10", type: "issue_closed" as const, seq: 10 };
  const e11 = { id: "e11", type: "reopened" as const, seq: 11 };
  const e12 = { id: "e12", type: "issue_closed" as const, seq: 12 };

  const ordered2 = runSequence([e10, e11]);
  assert.deepEqual(ordered2, { availability: "needs_review", searchCount: 0 });
  assert.deepEqual(runSequence([e11, e10]), ordered2);

  const ordered3 = runSequence([e10, e11, e12]);
  assert.deepEqual(ordered3, { availability: "invalidated", searchCount: 0 });
  for (const perm of [
    [e10, e12, e11],
    [e11, e10, e12],
    [e11, e12, e10],
    [e12, e10, e11],
    [e12, e11, e10],
  ]) {
    assert.deepEqual(runSequence(perm), ordered3);
  }
});

test("approval freshness guard handles base=1 and base=0 races without blocking decisions", () => {
  for (const base of [0, 1] as const) {
    for (const order of ["invalidate_then_approve", "approve_then_invalidate"] as const) {
      const db = setupDb();
      registerEvidence(db, {
        workspace: WORKSPACE,
        scope: FERN,
        alias: "pr/race",
        sourceType: "pr",
        repoId: "gh:1001",
        sourceId: "77",
      });
      if (base === 1) {
        proposeAndApprove(db, {
          scope: FERN,
          topic: "work/race",
          kind: "working",
          summary: "Initial working state.",
          ref: "pr/race",
          request: "r0",
          observedSourceSeq: 1,
        });
      }
      const w = team(db, writer, fullPolicy);
      const r = team(db, reviewer, fullPolicy);
      const pending = w.propose({
        scope: FERN,
        topic: "work/race",
        kind: "working",
        summary: "Updated working state.",
        source: { scope: FERN, ref: "pr/race" },
        base,
        request: "r-pending",
        observedSourceSeq: 1,
      });
      const pendingDecision = w.propose({
        scope: FERN,
        topic: "dec/race",
        kind: "decision",
        summary: "Decision citing the same PR.",
        source: { scope: FERN, ref: "pr/race" },
        base: 0,
        request: "d-pending",
        observedSourceSeq: 1,
      });

      const invalidate = () =>
        applyTrackerEvent(db, bot, autoPolicy, {
          workspace: WORKSPACE,
          scope: FERN,
          eventId: `evt-r-${base}-${order === "invalidate_then_approve" ? "inv" : "app"}`,
          eventType: "pr_merged",
          source: { sourceType: "pr", repoId: "gh:1001", sourceId: "77" },
          ordering: { mode: "source_seq", sequence: 2 },
          observedAt: 4000,
        });

      if (order === "invalidate_then_approve") {
        invalidate();
        assert.throws(
          () => r.review({ scope: FERN, id: pending.id, base, action: "approve", reason: "ok" }),
          hasError("conflict"),
        );
        // Pending working proposal stays pending; decision citing the same PR approves cleanly.
        assert.equal(r.pending({ scope: FERN, id: pending.id }).status, "pending");
        const approvedDec = r.review({
          scope: FERN,
          id: pendingDecision.id,
          base: 0,
          action: "approve",
          reason: "decision still valid",
        });
        assert.equal(approvedDec.availability, "active");
      } else {
        r.review({ scope: FERN, id: pending.id, base, action: "approve", reason: "ok" });
        r.review({ scope: FERN, id: pendingDecision.id, base: 0, action: "approve", reason: "ok" });
        invalidate();
        assert.equal(r.history({ scope: FERN, topic: "work/race" })[0]!.availability, "invalidated");
        assert.equal(r.get({ scope: FERN, topic: "dec/race" }).availability, "active");
      }

      rebuildTeamIndex(db);
      assert.throws(() => r.get({ scope: FERN, topic: "work/race" }), hasError("missing"));
      assert.equal(r.search({ scopes: [FERN], query: "working" }).results.length, 0);
      assert.equal(r.get({ scope: FERN, topic: "dec/race" }).availability, "active");
      db.close();
    }
  }
});
