// Run with node eval/team/example.ts after pnpm build.
import { DatabaseSync } from "node:sqlite";
import { migrateTeam, team, TeamError, type Policy, type Draft } from "memlet/team";
import assert from "node:assert/strict";

const db = new DatabaseSync(":memory:");
migrateTeam(db);
const policy: Policy = {
  allows: ({ actor }, scope, right) => {
    if (scope === "private/ana") return actor === "ana" && ["read", "propose"].includes(right);
    if (scope !== "project/fern") return false;
    return (
      (right === "read" && ["ana", "ben", "maintainer"].includes(actor)) ||
      (right === "propose" && actor === "ana") ||
      (right === "approve" && actor === "maintainer")
    );
  },
  evidence: (_, source) => source.ref === "pr/17" || source.ref === "note/1",
};
// In a server, resolve identity from the authenticated session.
const writer = team(db, { actor: "ana", client: "builder" }, policy);
const reviewer = team(db, { actor: "maintainer", client: "console" }, policy);
const reader = team(db, { actor: "ben", client: "helper" }, policy);
const proposal: Draft = {
  scope: "project/fern",
  topic: "db/moves",
  request: "job-1",
  base: 0,
  kind: "decision",
  summary: "Transfer ownership through site_moves.",
  source: { scope: "project/fern", ref: "pr/17" },
};
const privateNote: Draft = {
  ...proposal,
  scope: "private/ana",
  summary: "Check the rollout tomorrow.",
  kind: "working",
  source: { scope: "private/ana", ref: "note/1" },
};
writer.propose(privateNote);
writer.propose(proposal);
const [{ scope, id }] = reviewer.listPending({ scope: proposal.scope });
const pending = reviewer.pending({ scope, id });
assert.equal(pending.source?.ref, "pr/17");
reviewer.review({ scope, id, base: 0, action: "approve", reason: "Reviewed the merged change." });
const result = reader.search({ scopes: [scope, "private/ana"], query: "site_moves" });
assert.deepEqual(
  result.results.map((h) => h.id),
  [id],
);
console.log(result.prompt);
assert.throws(() => reader.get({ scope: "private/ana", topic: "db/moves" }), new TeamError("missing"));
assert.throws(() => writer.propose({ ...proposal, request: "job-2" }), new TeamError("conflict"));
db.close();
