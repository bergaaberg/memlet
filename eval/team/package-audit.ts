// Copied into a temporary consumer by audit.sh. Exercise the installed package,
// including the bin links, without importing anything from the working tree.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { taskStart, taskFinish, WorkflowRetryError } from "memlet/team/workflow";
import { estimateTokens } from "memlet";
import { migrateTeam, team, rebuildTeamIndex, type Key, type Packet, type RecordView } from "memlet/team";
import { teamHttpClient, teamHttpHandler } from "memlet/team/http";

const scope = "project/fern";
const topic = "cache/ttl";
const scopes = ["private/author", "team", scope];
let db = new DatabaseSync("audit.sqlite");
migrateTeam(db);
let revoked = false;
const pins: Key[] = [];
const handler = teamHttpHandler((req) => {
  const auth = req.headers.get("authorization");
  const actor = ["author", "reviewer", "reader"].find((name) => auth === "Bearer fixture-" + name);
  if (!actor) return null;
  return team(
    db,
    { actor, client: actor + "-client" },
    {
      allows: (_, s, right) =>
        scopes.includes(s) &&
        !(actor === "reader" && (revoked || s === scopes[0])) &&
        (right === "read" ||
          (actor === "author" && right === "propose") ||
          (actor === "reviewer" && right === "approve")),
      evidence: () => actor !== "reader",
    },
    pins,
  );
});
const server = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const response = await handler(
      new Request("http://localhost" + req.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: req.headers.authorization ?? "" },
        body: Buffer.concat(chunks),
      }),
    );
    res.writeHead(response.status, { "content-type": "application/json" });
    res.end(await response.text());
  } catch {
    res.writeHead(500).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert.ok(address && typeof address === "object");
const baseUrl = "http://127.0.0.1:" + address.port;
const reader = teamHttpClient({ baseUrl, headers: { authorization: "Bearer fixture-reader" } });
function run(bin: string, actor: string, args: string[], input = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "./node_modules/.bin/" + bin,
      args,
      {
        timeout: 10000,
        env: {
          PATH: process.env.PATH,
          HOME: process.cwd(),
          MEMLET_TEAM_URL: baseUrl,
          MEMLET_TEAM_TOKEN: "fixture-" + actor,
        },
      },
      (err, out) => (err ? reject(err) : resolve(out)),
    );
    child.stdin!.end(input);
  });
}
async function write(key: Key, base: number, summary: string) {
  const proposal = {
    ...key,
    base,
    summary,
    kind: "decision",
    source: { scope: key.scope, ref: "pr/" + (base + 1) },
    request: crypto.randomUUID(),
  };
  const rpc = { jsonrpc: "2.0" };
  const call = {
    ...rpc,
    method: "tools/call",
    params: { name: "memlet_propose", arguments: proposal, _meta: { progressToken: "audit" } },
  };
  const messages = [
    {
      ...rpc,
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "audit", version: "1" } },
    },
    { ...rpc, method: "notifications/initialized" },
    { ...call, id: 2 },
    { ...call, id: 3 },
  ];
  const out = await run("memlet-team-mcp", "author", [], messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
  const [init, first, retry] = out
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(init.result.capabilities.tools);
  const id = first.result.structuredContent.proposal.id;
  assert.equal(retry.result.structuredContent.proposal.id, id);
  const queue: RecordView[] = JSON.parse(
    await run("memlet-team", "reviewer", ["list-pending", "--scope", key.scope]),
  );
  assert.deepEqual(
    queue.map((p) => p.id),
    [id],
  );
  const approved: RecordView = JSON.parse(
    await run("memlet-team", "reviewer", [
      "review",
      "--scope",
      key.scope,
      "--id",
      id,
      "--base",
      String(base),
      "--action",
      "approve",
      "--reason",
      "Verified fixture",
    ]),
  );
  assert.equal(approved.revision, base + 1);
  return id;
}
function check(packet: Packet, budget = 1500) {
  assert.equal(packet.tokens, estimateTokens(packet.prompt));
  assert.ok(packet.tokens <= budget);
  assert.doesNotMatch(JSON.stringify(packet), /private-only|private\/author|seven days/);
}
try {
  const key = { scope, topic };
  await write({ scope: scopes[0], topic }, 0, "private-only");
  const org = await write({ scope: "team", topic }, 0, "Cache for one day.");
  await write(key, 0, "Cache for seven days.");
  assert.equal((await reader.get(key)).summary, "Cache for seven days.");
  const current = await write(key, 1, "Cache for one hour.");
  db.close();
  db = new DatabaseSync("audit.sqlite");
  migrateTeam(db);
  rebuildTeamIndex(db);
  const { packet } = await taskStart(reader, { taskId: "after-restart", scopes, query: topic });
  check(packet);
  assert.deepEqual(new Set(packet.results.map((h) => h.id)), new Set([org, current]));
  assert.equal((await reader.get(key)).source, null);
  const obsolete = await reader.search({ scopes, query: "seven" });
  check(obsolete);
  assert.equal(obsolete.results.length, 0);
  const tightTeam = await reader.search({ scopes: ["team", scope], query: topic, limit: 1 });
  check(tightTeam);
  assert.deepEqual(
    tightTeam.results.map((h) => h.id),
    [org],
  );
  const tightProject = await reader.search({ scopes: [scope, "team"], query: topic, limit: 1 });
  check(tightProject);
  assert.deepEqual(
    tightProject.results.map((h) => h.id),
    [current],
  );
  const bothTeamFirst = await reader.search({ scopes: ["team", scope], query: topic, limit: 2 });
  check(bothTeamFirst);
  assert.deepEqual(
    bothTeamFirst.results.map((h) => [h.scope, h.id]),
    [
      ["team", org],
      [scope, current],
    ],
  );
  const bothProjectFirst = await reader.search({ scopes: [scope, "team"], query: topic, limit: 2 });
  check(bothProjectFirst);
  assert.deepEqual(
    bothProjectFirst.results.map((h) => [h.scope, h.id]),
    [
      [scope, current],
      ["team", org],
    ],
  );
  const withDeniedPrivate = await reader.search({ scopes, query: topic, limit: 2 });
  assert.deepEqual(withDeniedPrivate, bothTeamFirst);
  // Regression: simulate reset before dispatch and lost response after committed HTTP write.
  const author = { baseUrl, headers: { authorization: "Bearer fixture-author" } };
  const resetBefore = teamHttpClient({
    ...author,
    fetch: async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connection reset before dispatch"), { code: "ECONNRESET" }),
      });
    },
  });
  const interrupted = teamHttpClient({
    ...author,
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      assert.equal(response.status, 200);
      await response.arrayBuffer();
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connection reset"), { code: "ECONNRESET" }),
      });
    },
  });
  const finish = {
    taskId: "after-write",
    outcome: "propose",
    proposal: {
      scope,
      topic,
      base: 2,
      kind: "decision",
      summary: "Cache for ten minutes.",
      source: { scope, ref: "pr/4" },
    },
  } as const;
  let beforeKey = "";
  await assert.rejects(
    () => taskFinish(resetBefore, finish),
    (err) => {
      assert.ok(err instanceof WorkflowRetryError);
      assert.equal(err.code, "transport_error");
      assert.equal(err.retryable, true);
      beforeKey = err.request;
      return true;
    },
  );
  let afterKey = "";
  await assert.rejects(
    () => taskFinish(interrupted, finish),
    (err) => {
      assert.ok(err instanceof WorkflowRetryError);
      assert.equal(err.code, "transport_error");
      assert.equal(err.retryable, true);
      afterKey = err.request;
      return true;
    },
  );
  assert.equal(beforeKey, afterKey);
  const replay = await taskFinish(teamHttpClient(author), finish);
  assert.equal(replay.outcome, "proposed");
  assert.equal(replay.request, afterKey);
  assert.equal(replay.proposal.status, "pending");
  const reviewer = teamHttpClient({ baseUrl, headers: { authorization: "Bearer fixture-reviewer" } });
  assert.deepEqual(
    (await reviewer.listPending({ scope })).map((p) => p.id),
    [replay.proposal.id],
  );
  assert.equal((await reader.get(key)).id, current);
  await reviewer.review({ scope, id: replay.proposal.id, base: 2, action: "reject", reason: "Speculative" });
  assert.equal((await reader.get(key)).id, current);
  for (let i = 0; i < 14; i++) {
    const pin = { scope, topic: "orientation/" + i };
    await write(pin, 0, "Policy " + i + ". " + "Use the project checklist before shipping. ".repeat(i < 12 ? 6 : 3));
    pins.push(pin);
    // Project-first: winning project hit is preserved even at 13 and 14 pins.
    const crowdedProj = await reader.search({ scopes: [scope, "team"], query: topic });
    check(crowdedProj);
    const projIds = [...crowdedProj.orientation, ...crowdedProj.results].map((h) => h.id);
    assert.equal(new Set(projIds).size, projIds.length);
    assert.equal(crowdedProj.results[0]?.id, current, `project winner missing at ${i + 1} pins`);
    // Team-first: winning team hit is preserved even at 13 and 14 pins.
    const crowdedTeam = await reader.search({ scopes: ["team", scope], query: topic });
    check(crowdedTeam);
    assert.equal(crowdedTeam.results[0]?.id, org, `team winner missing at ${i + 1} pins`);
  }
  // When the winning exact hit is itself pinned after 14 heavy pins, it appears once in orientation.
  pins.push(key);
  const pinnedWinner = await reader.search({ scopes: [scope, "team"], query: topic });
  check(pinnedWinner);
  const pinnedIds = [...pinnedWinner.orientation, ...pinnedWinner.results].map((h) => h.id);
  assert.equal(new Set(pinnedIds).size, pinnedIds.length);
  assert.ok(pinnedWinner.orientation.some((h) => h.id === current));
  assert.ok(!pinnedWinner.results.some((h) => h.id === current));
  revoked = true;
  assert.deepEqual(await reader.search({ scopes, query: topic }), {
    orientation: [],
    results: [],
    tokens: 0,
    prompt: "",
  });
  await assert.rejects(() => reader.get(key), { code: "missing" });
  console.log(
    "PASS installed MCP replay, CLI review, correction, restart, rebuild, HTTP isolation, redaction and revocation",
  );
} finally {
  server.closeAllConnections();
  server.close();
  db.close();
}
