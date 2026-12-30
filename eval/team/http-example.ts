// Run with node eval/team/http-example.ts after pnpm build.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { migrateTeam, team, TeamError, type Draft, type Policy, type Principal } from "memlet/team";
import { teamHttpClient, teamHttpHandler, TeamHttpError } from "memlet/team/http";

const db = new DatabaseSync(":memory:");
migrateTeam(db);

// Tokens live exclusively inside the trusted host and bind both actor and client.
const tokens = new Map<string, { principal: Principal; active: boolean }>([
  ["tok-ana", { principal: { actor: "ana", client: "builder" }, active: true }],
  ["tok-maintainer", { principal: { actor: "maintainer", client: "console" }, active: true }],
  ["tok-ben", { principal: { actor: "ben", client: "helper" }, active: true }],
]);

const policy: Policy = {
  allows: ({ actor }, scope, right) => {
    if (scope === "private/ana") return actor === "ana" && (right === "read" || right === "propose");
    if (scope !== "project/fern") return false;
    return (
      (right === "read" && ["ana", "ben", "maintainer"].includes(actor)) ||
      (right === "propose" && actor === "ana") ||
      (right === "approve" && actor === "maintainer")
    );
  },
  evidence: (_, source) => source.ref === "pr/17" || source.ref === "note/1",
};

const handler = teamHttpHandler(async (request) => {
  const auth = request.headers.get("authorization");
  if (!auth?.startsWith("Bearer ")) return null;
  const record = tokens.get(auth.slice("Bearer ".length));
  if (!record?.active) return null;
  return team(db, record.principal, policy);
});

async function bridge(req: IncomingMessage, res: ServerResponse) {
  const url = `http://127.0.0.1${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (value !== undefined) {
      headers.set(key, value);
    }
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const init: RequestInit & { duplex?: "half" } = { method: req.method, headers };
  if (hasBody) {
    init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
    init.duplex = "half";
  }
  const response = await handler(new Request(url, init));
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  const buf = Buffer.from(await response.arrayBuffer());
  res.end(buf);
}

const server = createServer((req, res) => {
  void bridge(req, res);
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as AddressInfo;
const baseUrl = `http://127.0.0.1:${port}`;

try {
  const writer = teamHttpClient({ baseUrl, headers: { authorization: "Bearer tok-ana" } });
  const reviewer = teamHttpClient({ baseUrl, headers: { authorization: "Bearer tok-maintainer" } });
  const reader = teamHttpClient({ baseUrl, headers: { authorization: "Bearer tok-ben" } });
  const anon = teamHttpClient({ baseUrl });

  const proposal: Draft = {
    scope: "project/fern",
    topic: "db/moves",
    request: randomUUID(),
    base: 0,
    kind: "decision",
    summary: "Transfer ownership through site_moves.",
    source: { scope: "project/fern", ref: "pr/17" },
  };
  await writer.propose({
    ...proposal,
    scope: "private/ana",
    request: randomUUID(),
    kind: "working",
    summary: "Check the rollout tomorrow.",
    source: { scope: "private/ana", ref: "note/1" },
  });
  const created = await writer.propose(proposal);
  const queued = await reviewer.listPending({ scope: "project/fern" });
  assert.deepEqual(
    queued.map((p) => p.id),
    [created.id],
  );
  await reviewer.review({
    scope: created.scope,
    id: created.id,
    base: created.base,
    action: "approve",
    reason: "Reviewed the merged change.",
  });
  const packet = await reader.search({ scopes: ["project/fern", "private/ana"], query: "site_moves" });
  assert.deepEqual(
    packet.results.map((h) => h.id),
    [created.id],
  );
  console.log(packet.prompt);
  assert.equal((await reader.get({ scope: "project/fern", topic: "db/moves" })).source?.ref, "pr/17");

  await assert.rejects(() => reader.get({ scope: "private/ana", topic: "db/moves" }), new TeamError("missing"));
  await assert.rejects(() => anon.get({ scope: "project/fern", topic: "db/moves" }), (err: unknown) => {
    return err instanceof TeamHttpError && err.status === 401 && err.code === "unauthorized";
  });
  await assert.rejects(
    () =>
      reader.get({
        scope: "project/fern",
        topic: "db/moves",
        actor: "maintainer",
      } as { scope: string; topic: string }),
    new TeamError("invalid"),
  );
} finally {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  db.close();
}
