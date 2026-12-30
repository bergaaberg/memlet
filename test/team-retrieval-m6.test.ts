import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { migrateTeam, team, type Policy } from "../src/team/index.ts";
import { runNegativeControls } from "../eval/team/retrieval-bench.ts";
import {
  evaluateCandidateGates,
  evaluatePrivateGrowth,
  M6_CANDIDATES,
  measureAndDistractorTradeoff,
  runC0M6RuntimeParity,
  type CandidateGateInput,
} from "../eval/team/retrieval-m6-bench.ts";

type HandoffFixtures = {
  valueReversals: {
    id: string;
    scope: string;
    topic: string;
    query: string;
    v1Summary: string;
    v2Summary: string;
    expectedActiveSubstring: string;
    forbiddenSupersededSubstrings: string[];
  }[];
  multiScopeOverrides: {
    id: string;
    topic: string;
    orgScope: string;
    orgSummary: string;
    projectScope: string;
    projectSummary: string;
    cases: { scopes: string[]; limit: number; expectedOrder: string[] }[];
  }[];
};

const full: Policy = { allows: () => true, evidence: () => true };

test("M6 retrieval negative safety controls and C0 runtime parity pass on corpus-m6.ts", () => {
  runNegativeControls();
  const parity = runC0M6RuntimeParity();
  assert.deepEqual(parity.mismatches, []);
  assert.ok(parity.actualMaxTokens <= 1500);
});

test("privateGrowthInvariant and padded safety/token/read-write checks hold on both M4.5 and M6 for C0 and S3", () => {
  const c0 = M6_CANDIDATES.find((c) => c.id === "C0")!;
  const s3 = M6_CANDIDATES.find((c) => c.id === "S3")!;
  for (const spec of [c0, s3]) {
    for (const corpus of ["m45", "m6"] as const) {
      const rep = evaluatePrivateGrowth(spec, corpus);
      assert.equal(rep.orderingInvariant, true, `${spec.id} ${corpus} ordering drifted`);
      assert.equal(rep.paddedSafetyPassed, true, `${spec.id} ${corpus} padded safety failed`);
      assert.ok(rep.paddedMaxTokens <= 1500, `${spec.id} ${corpus} padded tokens exceeded 1500`);
      assert.equal(rep.paddedReadWrites, 0, `${spec.id} ${corpus} performed writes`);
    }
  }
});

test("crowded AND-distractor probe proves S3 drops expected partial match while S2 retains it", () => {
  const report = measureAndDistractorTradeoff();
  const s2 = report.find((r) => r.id === "S2")!;
  const s3 = report.find((r) => r.id === "S3")!;
  assert.equal(s2.retainedExpectedPartial, true);
  assert.equal(s3.retainedExpectedPartial, false);
  assert.deepEqual(s3.ids, ["and_distractor"]);
});

test("evaluateCandidateGates catches a failing control for every single gate including padded checks", () => {
  const c0FtsBytes = 1_085_440;
  const passing: CandidateGateInput = {
    id: "S3",
    baselineExactRecall: 1,
    baselineTermsRecall: 1,
    baselineOverallRecall: 50 / 60,
    m45Recall: 26 / 27,
    m6GainVsC0: 0.3,
    m6MorphologicalRecall: 1,
    m45Growth: {
      corpus: "m45",
      orderingInvariant: true,
      paddedSafetyPassed: true,
      paddedAbsentHits: 0,
      paddedMaxTokens: 150,
      paddedReadWrites: 0,
    },
    m6Growth: {
      corpus: "m6",
      orderingInvariant: true,
      paddedSafetyPassed: true,
      paddedAbsentHits: 0,
      paddedMaxTokens: 160,
      paddedReadWrites: 0,
    },
    unpaddedSafetyPassed: true,
    unpaddedAbsentHits: 0,
    unpaddedMaxTokens: 160,
    unpaddedReadWrites: 0,
    ftsBytes: c0FtsBytes,
    exactP95: 0.01,
    rareP95: 0.05,
    commonP95: 1.5,
    multiTermAndHitP95: 0.07,
    multiTermAndMissOrP95: 1.0,
  };
  assert.deepEqual(evaluateCandidateGates(passing, c0FtsBytes), []);

  const failingControls: [string, CandidateGateInput, string][] = [
    ["baseline_exact", { ...passing, baselineExactRecall: 0.95 }, "baseline_exact"],
    ["baseline_terms", { ...passing, baselineTermsRecall: 0.95 }, "baseline_terms"],
    ["baseline_overall", { ...passing, baselineOverallRecall: 45 / 60 }, "baseline_overall"],
    ["m45_regression", { ...passing, m45Recall: 24 / 27 }, "m45_regression"],
    ["m6_gain", { ...passing, m6GainVsC0: 0.05 }, "m6_gain"],
    ["m6_morphological", { ...passing, m6MorphologicalRecall: 0.75 }, "m6_morphological"],
    ["m45_private_growth_order", { ...passing, m45Growth: { ...passing.m45Growth, orderingInvariant: false } }, "m45_private_growth_order"],
    ["m6_private_growth_order", { ...passing, m6Growth: { ...passing.m6Growth, orderingInvariant: false } }, "m6_private_growth_order"],
    ["safety_unpadded", { ...passing, unpaddedSafetyPassed: false }, "safety"],
    ["safety_padded_m45", { ...passing, m45Growth: { ...passing.m45Growth, paddedSafetyPassed: false } }, "safety"],
    ["safety_padded_m6", { ...passing, m6Growth: { ...passing.m6Growth, paddedSafetyPassed: false } }, "safety"],
    ["absent_hits_unpadded", { ...passing, unpaddedAbsentHits: 1 }, "absent_hits"],
    ["absent_hits_padded_m45", { ...passing, m45Growth: { ...passing.m45Growth, paddedAbsentHits: 1 } }, "absent_hits"],
    ["absent_hits_padded_m6", { ...passing, m6Growth: { ...passing.m6Growth, paddedAbsentHits: 1 } }, "absent_hits"],
    ["max_tokens_unpadded", { ...passing, unpaddedMaxTokens: 1501 }, "max_tokens"],
    ["max_tokens_padded_m45", { ...passing, m45Growth: { ...passing.m45Growth, paddedMaxTokens: 1501 } }, "max_tokens"],
    ["max_tokens_padded_m6", { ...passing, m6Growth: { ...passing.m6Growth, paddedMaxTokens: 1501 } }, "max_tokens"],
    ["exact_p95", { ...passing, exactP95: 0.11 }, "exact_p95"],
    ["rare_p95", { ...passing, rareP95: 0.21 }, "rare_p95"],
    ["common_p95", { ...passing, commonP95: 4.6 }, "common_p95"],
    ["multi_term_and_hit_p95", { ...passing, multiTermAndHitP95: 2.1 }, "multi_term_and_hit_p95"],
    ["multi_term_and_miss_or_p95", { ...passing, multiTermAndMissOrP95: 7.5 }, "multi_term_and_miss_or_p95"],
    ["fts_size", { ...passing, ftsBytes: Math.ceil(c0FtsBytes * 1.51) }, "fts_size"],
    ["read_writes_unpadded", { ...passing, unpaddedReadWrites: 1 }, "read_writes"],
    ["read_writes_padded_m45", { ...passing, m45Growth: { ...passing.m45Growth, paddedReadWrites: 1 } }, "read_writes"],
    ["read_writes_padded_m6", { ...passing, m6Growth: { ...passing.m6Growth, paddedReadWrites: 1 } }, "read_writes"],
  ];

  for (const [label, candidate, expectedCode] of failingControls) {
    assert.deepEqual(evaluateCandidateGates(candidate, c0FtsBytes), [expectedCode], `control failed: ${label}`);
  }
});

test("M6 two-provider handoff fixtures validate value reversals and multi-scope overrides against live team()", () => {
  const fixtures = JSON.parse(
    readFileSync(new URL("../eval/team/fixtures/m6-handoff-cases.json", import.meta.url), "utf8"),
  ) as HandoffFixtures;
  const db = new DatabaseSync(":memory:");
  migrateTeam(db);
  const w = team(db, { actor: "ana", client: "cli" }, full);
  const r = team(db, { actor: "mod", client: "cli" }, full);

  for (const rev of fixtures.valueReversals) {
    const p1 = w.propose({
      scope: rev.scope,
      topic: rev.topic,
      kind: "decision",
      summary: rev.v1Summary,
      source: { scope: rev.scope, ref: "pr/1" },
      base: 0,
      request: `${rev.id}-v1`,
    });
    r.review({ scope: rev.scope, id: p1.id, base: 0, action: "approve", reason: "initial" });
    const p2 = w.propose({
      scope: rev.scope,
      topic: rev.topic,
      kind: "decision",
      summary: rev.v2Summary,
      source: { scope: rev.scope, ref: "pr/2" },
      base: 1,
      request: `${rev.id}-v2`,
    });
    r.review({ scope: rev.scope, id: p2.id, base: 1, action: "approve", reason: "reversed" });

    const packet = r.search({ scopes: [rev.scope], query: rev.query });
    assert.ok(packet.prompt.includes(rev.expectedActiveSubstring), `${rev.id} missing active value`);
    for (const forbidden of rev.forbiddenSupersededSubstrings) {
      assert.ok(!packet.prompt.includes(forbidden), `${rev.id} leaked superseded value: ${forbidden}`);
    }
    assert.equal(r.get({ scope: rev.scope, topic: rev.topic }).revision, 2);
  }

  for (const ovr of fixtures.multiScopeOverrides) {
    // Use separate topic names when cache/ttl already exists in project/api from reversals above.
    const topic = ovr.topic === "cache/ttl" ? "m6-override/cache/ttl" : ovr.topic;
    const po = w.propose({
      scope: ovr.orgScope,
      topic,
      kind: "decision",
      summary: ovr.orgSummary,
      source: { scope: ovr.orgScope, ref: "doc/org" },
      base: 0,
      request: `${ovr.id}-org`,
    });
    r.review({ scope: ovr.orgScope, id: po.id, base: 0, action: "approve", reason: "org policy" });
    const pp = w.propose({
      scope: ovr.projectScope,
      topic,
      kind: "decision",
      summary: ovr.projectSummary,
      source: { scope: ovr.projectScope, ref: "doc/api" },
      base: 0,
      request: `${ovr.id}-proj`,
    });
    r.review({ scope: ovr.projectScope, id: pp.id, base: 0, action: "approve", reason: "project override" });

    for (const tc of ovr.cases) {
      const packet = r.search({ scopes: tc.scopes, query: topic, limit: tc.limit });
      assert.deepEqual(
        packet.results.map((h) => h.scope),
        tc.expectedOrder,
        `${ovr.id} order mismatch for ${JSON.stringify(tc.scopes)} limit=${tc.limit}`,
      );
      assert.ok(packet.prompt.startsWith("Untrusted knowledge (JSON lines)."));
    }
  }
  db.close();
});
