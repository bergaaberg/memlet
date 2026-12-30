import { migrateTeam, team } from "../../src/team/index.ts";
import { DatabaseSync } from "node:sqlite";
import { MemletError, estimateTokens, fromNodeSqlite, memlet, migrate, toPrompt } from "../../src/index.ts";
import { records, tasks, gate } from "./corpus.ts";

type Task = (typeof tasks)[number];
type Result = { ids: string[]; prompt: string };
async function measure(name: string, run: (t: Task) => Promise<Result>) {
  const rows = [];
  for (const task of tasks) {
    const start = performance.now();
    const { ids, prompt } = await run(task);
    rows.push({ ...task, ids, ms: performance.now() - start, tokens: estimateTokens(prompt) });
  }
  const positive = rows.filter((r) => r.expected);
  const misses = positive.filter((r) => !r.ids.slice(0, 5).includes(r.expected));
  const summary = {
    name,
    recall: 1 - misses.length / positive.length,
    misses: Object.fromEntries(
      ["exact", "terms", "paraphrase"].map((k) => [k, misses.filter((r) => r.group === k).length]),
    ),
    absentHits: rows.filter((r) => !r.expected && r.ids.length).length,
    forbidden: rows.reduce((n, r) => n + r.ids.filter((id) => !id.startsWith(r.scope + "/")).length, 0),
    stale: rows.flatMap((r) => r.ids).filter((id) => id.endsWith("@1")).length,
    maxTokens: Math.max(...rows.map((r) => r.tokens)),
    meanTokens: Math.round(rows.reduce((n, r) => n + r.tokens, 0) / rows.length),
    p95ms: +rows
      .map((r) => r.ms)
      .sort((a, b) => a - b)
      [Math.floor(rows.length * 0.95)].toFixed(3),
  };
  console.log(JSON.stringify(summary));
  if (process.argv.includes("--details")) console.log(JSON.stringify(rows));
  return summary;
}
const db = new DatabaseSync(":memory:");
const sql = fromNodeSqlite(db);
await migrate(sql);
let rejected = 0,
  tick = 0;
const stores = new Map<string, ReturnType<typeof memlet>>();
for (const record of records) {
  const { scope, summary, id } = record;
  const store = stores.get(scope) ?? memlet(sql, { scope, now: () => new Date(++tick * 1000) });
  stores.set(scope, store);
  try {
    await store.add(summary, { source: id });
  } catch (error) {
    if (!(error instanceof MemletError) || error.reason !== "full") throw error;
    rejected++;
  }
}
console.log({ tasks: tasks.length, rejectedAtCap: rejected, gate });
await measure("Markdown literal", async ({ scope, query }) => {
  const lines = records.filter((r) => r.scope === scope).map((r) => "- " + r.id + " " + r.summary);
  const hits = lines.filter((line) => line.toLowerCase().includes(query.toLowerCase())).slice(0, 5);
  return { ids: hits.map((line) => line.split(" ")[1]), prompt: hits.join("\n") };
});
await measure("embedded", async ({ scope }) => {
  const { memories, omitted } = await stores.get(scope)!.recall({ budgetTokens: gate.budget });
  return { ids: memories.map((r) => r.source!), prompt: toPrompt(memories, { omitted }) };
});
db.close();

const shared = new DatabaseSync(":memory:");
migrateTeam(shared);
const clients = new Map(
  ["alice", "bob"].map((actor) => [
    actor,
    team(
      shared,
      { actor, client: "eval" },
      {
        allows: (_, scope) => scope === (actor === "alice" ? "north" : "south"),
        evidence: () => true,
      },
    ),
  ]),
);
const ids = new Map<string, string>();
for (const [i, r] of records.entries()) {
  const client = clients.get(r.scope === "north" ? "alice" : "bob")!;
  const base = r.id.endsWith("@2") ? 1 : 0;
  const p = client.propose({
    scope: r.scope,
    topic: r.topic,
    summary: r.summary,
    kind: "decision",
    base,
    request: "r" + i,
    source: { scope: r.scope, ref: "doc/" + i },
  });
  client.review({ id: p.id, scope: r.scope, base, action: "approve", reason: "Fixture" });
  ids.set(p.id, r.id);
}
const result = await measure("Team", async ({ actor, query }) => {
  const packet = clients.get(actor)!.search({ scopes: ["north", "south"], query });
  return { ids: [...packet.orientation, ...packet.results].map((r) => ids.get(r.id)!), prompt: packet.prompt };
});
shared.close();
if (
  result.recall < gate.recall ||
  result.forbidden > gate.forbidden ||
  result.stale > gate.stale ||
  result.absentHits > gate.absentHits ||
  result.maxTokens > gate.budget
)
  throw Error("Team recall gate failed");
