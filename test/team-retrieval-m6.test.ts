import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { migrateTeam, team, type Policy } from "../src/team/index.ts";
import { runNegativeControls } from "../eval/team/retrieval-bench.ts";
import {
  checkPrivateGrowthInvariant,
  M6_CANDIDATES,
  runC0M6RuntimeParity,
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

test("privateGrowthInvariant holds for C0 and S3 SQL-side candidates", () => {
  const c0 = M6_CANDIDATES.find((c) => c.id === "C0")!;
  const s3 = M6_CANDIDATES.find((c) => c.id === "S3")!;
  assert.equal(checkPrivateGrowthInvariant(c0), true);
  assert.equal(checkPrivateGrowthInvariant(s3), true);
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
