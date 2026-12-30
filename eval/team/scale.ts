import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrateTeam, team } from "../../src/team/index.ts";

const db = new DatabaseSync(":memory:");
migrateTeam(db);
const service = team(db, { actor: "operator", client: "scale" }, { allows: () => true, evidence: () => true });
const scope = "project";
const changes = () => Number(db.prepare("SELECT total_changes() AS n").get()!.n);
const before = changes();
for (let i = 0; i < 10000; i++) {
  const p = service.propose({
    scope,
    topic: "runbook/" + i,
    request: "seed-" + i,
    summary: "Inspect service" + i + " before deployment",
    kind: "procedure",
    base: 0,
    source: { scope, ref: "pr/" + i },
  });
  service.review({ scope, id: p.id, base: 0, reason: "Reviewed", action: "approve" });
}
const writes = changes() - before;
const plan = db
  .prepare("EXPLAIN QUERY PLAN SELECT * FROM team_topics WHERE scope=? AND topic=? AND status='current'")
  .get(scope, "runbook/1")!.detail;
assert.match(String(plan), /SEARCH .*INDEX/);
console.log({ plan, writes });
console.log(
  db
    .prepare(
      "SELECT CASE WHEN name LIKE 'team_search%' THEN 'fts' ELSE 'data+indexes' END AS category, sum(pgsize) AS bytes FROM dbstat GROUP BY 1",
    )
    .all(),
);
for (const query of ["runbook/234", "service234", "deployment"]) {
  const times = [];
  for (let i = 0; i < 100; i++) {
    const start = performance.now();
    const packet = service.search({ scopes: [scope], query });
    times.push(performance.now() - start);
    assert.ok(packet.results.length);
    if (query !== "deployment") assert.equal(packet.results[0].topic, "runbook/234");
  }
  times.sort((a, b) => a - b);
  console.log({ query, p50: times[49], p95: times[94] });
}
assert.equal(changes() - before, writes);
db.close();
