import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { team, migrateTeam, type Draft, type Policy, type RecordView } from "../src/team/index.ts";
import { EXPIRY_HINT, parseExpires } from "../src/team/durable.ts";
import { archiveExpiredEpisodes } from "../src/team/lifecycle.ts";
import { createTeamMcpHandler } from "../src/team/mcp.ts";
import { runTeamCli } from "../src/team/cli.ts";
import { taskFinish } from "../src/team/workflow.ts";
import { teamHttpHandler, teamHttpClient } from "../src/team/http.ts";

const policy: Policy = { allows: () => true, evidence: () => true };
const scope = "project/fern";
const identity = { actor: "ana", client: "test" };
const now = Date.UTC(2099, 0, 1, 12);
const expires = "2099-01-15";
const at = Date.UTC(2099, 0, 15);
const base = { scope, topic: "ops/outage", kind: "episode", summary: "Queue backlog after the region failover.", source: { scope, ref: "note/1" }, base: 0 } as const;

function setup() {
  const db = new DatabaseSync(":memory:");
  migrateTeam(db);
  const c = team(db, identity, policy);
  const handler = teamHttpHandler(() => c);
  const fetcher = ((url: string, init: RequestInit) => handler(new Request(url, init))) as typeof fetch;
  const http = teamHttpClient({ baseUrl: "http://team.test", headers: {}, fetch: fetcher });
  const mcp = createTeamMcpHandler(http, { now: () => now });
  const propose = async (args: object) =>
    (await mcp.handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memlet_propose", arguments: args },
    }))!.result as { structuredContent: { proposal: RecordView; error?: unknown } };
  return { db, c, http, fetcher, propose };
}
const count = (db: DatabaseSync) => db.prepare("SELECT count(*) AS n FROM team_topics").get()!.n;

test("expiry dates are real, future days in UTC", () => {
  assert.equal(parseExpires(expires, now), at);
  for (const bad of ["2099-01-01", "2098-12-31", "2099-02-30", "2099-13-01", "2099-1-15", "14 days", "", "2099-01-15T10:00:00Z"]) {
    assert.equal(parseExpires(bad, now), null, bad);
  }
});

test("an agent's episode carries its expiry through review and is archived on the day", async () => {
  const { db, c, propose } = setup();
  const args = { ...base, request: "e-1", expires };
  const { proposal } = (await propose(args)).structuredContent;
  assert.equal(proposal.expiresAt, at);
  assert.equal((await propose(args)).structuredContent.proposal.id, proposal.id);
  c.review({ scope, id: proposal.id, base: 0, action: "approve", reason: "Useful until the postmortem." });
  const archive = (batchId: string, time: number) =>
    archiveExpiredEpisodes(db, identity, policy, { workspace: "ws", scope, batchId, now: time }).archivedCount;
  assert.equal(archive("b-1", at - 1), 0);
  assert.equal(c.get({ scope, topic: base.topic }).id, proposal.id);
  assert.equal(archive("b-2", at), 1);
  assert.throws(() => c.get({ scope, topic: base.topic }), { code: "missing" });
  db.close();
});

test("MCP refuses an episode with no usable expiry, and an expiry on any other kind", async () => {
  const { db, propose } = setup();
  const refused = { code: "invalid", hint: EXPIRY_HINT };
  for (const args of [
    { ...base, request: "e-1" },
    { ...base, request: "e-1", expires: "2098-01-15" },
    { ...base, request: "e-1", expires: "soon" },
    { ...base, request: "e-1", kind: "decision", expires },
  ]) {
    assert.deepEqual((await propose(args)).structuredContent.error, refused);
  }
  assert.equal(count(db), 0);
  db.close();
});

test("CLI, HTTP and taskFinish pass an expiry on and refuse a bad one", async () => {
  const { db, http, fetcher } = setup();
  const cli = async (argv: string[], stdin?: object) => {
    let out = "", err = "";
    const code = await runTeamCli({
      argv: ["propose", "--scope", scope, ...argv], fetch: fetcher,
      env: { MEMLET_TEAM_URL: "http://team.test", MEMLET_TEAM_TOKEN: "t" },
      stdout: (s: string) => { out += s; }, stderr: (s: string) => { err += s; },
      ...(stdin ? { readStdin: async () => JSON.stringify(stdin) } : {}),
    } as Parameters<typeof runTeamCli>[0]);
    return { code, body: JSON.parse(out || err) };
  };
  const flags = (kind: string, date: string) =>
    ["--topic", "ops/cli", "--kind", kind, "--summary", base.summary, "--source-ref", "note/1", "--request", "c-1", "--base", "0", "--expires", date];
  assert.equal((await cli(flags("episode", expires))).body.expiresAt, at);
  for (const [kind, date] of [["episode", "2001-01-15"], ["fact", expires]] as const) {
    assert.deepEqual(await cli(flags(kind, date)), { code: 2, body: { code: "invalid", message: EXPIRY_HINT } });
  }
  const { scope: _, ...rest } = base;
  assert.equal((await cli(["--stdin"], { ...rest, topic: "ops/json", request: "c-2", expiresAt: at })).body.expiresAt, at);
  assert.equal((await cli(["--stdin"], { ...rest, topic: "ops/json", request: "c-3", expiresAt: expires })).code, 2);

  const done = await taskFinish(http, { outcome: "propose", taskId: "t-1", proposal: { ...base, expiresAt: at } });
  assert.equal(done.outcome === "proposed" && done.proposal.expiresAt, at);

  await assert.rejects(http.propose({ ...base, request: "h-1", expiresAt: "x" } as unknown as Draft), { code: "invalid" });
  await assert.rejects(http.propose({ ...base, request: "h-1", kind: "fact", expiresAt: at }), { code: "invalid" });
  assert.equal(count(db), 3);
  db.close();
});

test("restoring an episode keeps its expiry", () => {
  const { db, c } = setup();
  const first = c.propose({ ...base, request: "e-1", expiresAt: at });
  c.review({ scope, id: first.id, base: 0, action: "approve", reason: "Ok." });
  const next = c.propose({ ...base, summary: "Backlog cleared.", request: "e-2", base: 1, expiresAt: at + 1 });
  c.review({ scope, id: next.id, base: 1, action: "approve", reason: "Ok." });
  assert.equal(c.restore({ scope, topic: base.topic, revision: 1, base: 2, request: "e-3" }).expiresAt, at);
  db.close();
});
