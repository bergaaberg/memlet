import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  migrateTeam,
  team,
  TeamError,
  type Policy,
  type Principal,
  type Team,
} from "../src/team/index.ts";
import {
  teamHttpClient,
  teamHttpHandler,
  TeamHttpError,
  type TeamHttpLogEvent,
  type TeamHttpOptions,
} from "../src/team/http.ts";
import { conformance, draft, key } from "../eval/team/conformance.ts";

function startNodeServer(handler: (request: Request) => Promise<Response>) {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = `http://127.0.0.1${req.url ?? "/"}`;
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(name, item);
        } else if (value !== undefined) {
          headers.set(name, value);
        }
      }
      const init: RequestInit & { duplex?: "half" } = { method: req.method, headers };
      if (req.method !== "GET" && req.method !== "HEAD") {
        init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
        init.duplex = "half";
      }
      const response = await handler(new Request(url, init));
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      res.end(Buffer.from(await response.arrayBuffer()));
    })();
  });
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done()))),
      });
    });
  });
}

function spyTeam(override?: Partial<Team>): { service: Team; calls: string[] } {
  const calls: string[] = [];
  const noop = (name: string) => () => {
    calls.push(name);
    throw new TeamError("missing");
  };
  const service: Team = {
    propose: override?.propose
      ? (input) => {
          calls.push("propose");
          return override.propose!(input);
        }
      : noop("propose"),
    listPending: override?.listPending
      ? (input) => {
          calls.push("listPending");
          return override.listPending!(input);
        }
      : noop("listPending"),
    pending: override?.pending
      ? (input) => {
          calls.push("pending");
          return override.pending!(input);
        }
      : noop("pending"),
    review: override?.review
      ? (input) => {
          calls.push("review");
          return override.review!(input);
        }
      : noop("review"),
    get: override?.get
      ? (input) => {
          calls.push("get");
          return override.get!(input);
        }
      : noop("get"),
    history: override?.history
      ? (input) => {
          calls.push("history");
          return override.history!(input);
        }
      : noop("history"),
    restore: override?.restore
      ? (input) => {
          calls.push("restore");
          return override.restore!(input);
        }
      : noop("restore"),
    orient: override?.orient
      ? (input) => {
          calls.push("orient");
          return override.orient!(input);
        }
      : noop("orient"),
    search: override?.search
      ? (input) => {
          calls.push("search");
          return override.search!(input);
        }
      : noop("search"),
  };
  return { service, calls };
}

function bearer(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length);
}

test("HTTP adapter passes Team conformance suite across restart and live revocation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "memlet-http-"));
  const dbPath = join(dir, "team.sqlite");
  let db = new DatabaseSync(dbPath);
  migrateTeam(db);
  let revoked = false;
  const tokens = new Map<string, "writer" | "reader" | "reviewer">([
    ["tok-writer", "writer"],
    ["tok-reader", "reader"],
    ["tok-reviewer", "reviewer"],
  ]);

  const makeHandler = () =>
    teamHttpHandler((request) => {
      const token = bearer(request);
      const role = token ? tokens.get(token) : undefined;
      if (!role) return null;
      const principal: Principal = { actor: role, client: `http-${role}` };
      const policy: Policy = {
        allows: (_, scope, right) =>
          role === "reader"
            ? !revoked && scope === key.scope && right === "read"
            : right === "read" || right === (role === "writer" ? "propose" : "approve"),
        evidence: () => true,
      };
      return team(db, principal, policy);
    });

  let srv = await startNodeServer(makeHandler());
  t.after(async () => {
    await srv.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await conformance({
    connect: (role) =>
      teamHttpClient({
        baseUrl: srv.url,
        headers: { authorization: `Bearer tok-${role}` },
      }),
    async restart() {
      await srv.close();
      db.close();
      db = new DatabaseSync(dbPath);
      srv = await startNodeServer(makeHandler());
    },
    revoke() {
      revoked = true;
    },
  });
});

test("HTTP authentication fails closed, rejects revoked tokens, and ignores spoofed identity headers", async (t) => {
  const db = new DatabaseSync(":memory:");
  migrateTeam(db);
  t.after(() => db.close());

  const activeTokens = new Map<string, { principal: Principal; active: boolean }>([
    ["secret-writer", { principal: { actor: "ana", client: "builder" }, active: true }],
    ["secret-reader", { principal: { actor: "ben", client: "helper" }, active: true }],
    ["secret-reviewer", { principal: { actor: "maintainer", client: "console" }, active: true }],
  ]);
  const policy: Policy = {
    allows: ({ actor }, scope, right) =>
      scope === key.scope &&
      (right === "read" || (right === "propose" && actor === "ana") || (right === "approve" && actor === "maintainer")),
    evidence: () => true,
  };
  let authHits = 0;
  const handler = teamHttpHandler(async (request) => {
    authHits++;
    const token = bearer(request);
    const entry = token ? activeTokens.get(token) : undefined;
    if (!entry?.active) return null;
    return team(db, entry.principal, policy);
  });

  const srv = await startNodeServer(handler);
  t.after(() => srv.close());

  for (const headers of [
    {},
    { authorization: "Basic dXNlcjpwYXNz" },
    { authorization: "Bearer unknown-token" },
  ] as Record<string, string>[]) {
    const res = await fetch(`${srv.url}/v1/get`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(key),
    });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(await res.json(), { code: "unauthorized" });
  }

  // Reader cannot spoof actor/client via headers to obtain propose rights.
  const spoofed = await fetch(`${srv.url}/v1/propose`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer secret-reader",
      "x-actor": "ana",
      "x-client": "builder",
      "x-memlet-actor": "maintainer",
    },
    body: JSON.stringify(draft),
  });
  assert.equal(spoofed.status, 404);
  assert.deepEqual(await spoofed.json(), { code: "missing" });

  // Revoke token mid-session and confirm immediate 401.
  activeTokens.get("secret-reader")!.active = false;
  const afterRevoke = await fetch(`${srv.url}/v1/search`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer secret-reader" },
    body: JSON.stringify({ scopes: [key.scope], query: "site_moves" }),
  });
  assert.equal(afterRevoke.status, 401);
  assert.deepEqual(await afterRevoke.json(), { code: "unauthorized" });
  assert.equal(authHits, 5);

  // Writer succeeds and client-side error mapping matches.
  const writer = teamHttpClient({ baseUrl: srv.url, headers: { authorization: "Bearer secret-writer" } });
  const created = await writer.propose(draft);
  assert.equal(created.author, "ana");
  assert.equal(created.client, "builder");
});

test("HTTP handler enforces route, method, media type, body bounds, and strict pre-service validation", async () => {
  const { service, calls } = spyTeam({
    get: () => {
      throw new TeamError("conflict");
    },
    listPending: () => {
      throw new TeamError("full");
    },
    pending: () => {
      throw new TeamError("unsupported");
    },
    history: () => {
      throw new Error("SQLITE_CORRUPT: sensitive database details");
    },
  });
  const opts: TeamHttpOptions = { maxBodyBytes: 260 };
  const handler = teamHttpHandler((req) => (bearer(req) === "ok" ? service : null), opts);

  const call = (path: string, init: RequestInit & { duplex?: "half" }) =>
    handler(
      new Request(`http://127.0.0.1${path}`, {
        ...init,
        headers: { authorization: "Bearer ok", ...(init.headers as Record<string, string>) },
      }),
    );

  // Unknown route -> 404.
  let res = await call("/v1/unknown", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { code: "missing" });

  // Wrong method -> 405 with Allow: POST.
  res = await call("/v1/search", { method: "GET" });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "POST");
  assert.deepEqual(await res.json(), { code: "method_not_allowed" });

  // Wrong Content-Type -> 415.
  res = await call("/v1/get", {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify(key),
  });
  assert.equal(res.status, 415);
  assert.deepEqual(await res.json(), { code: "unsupported_media_type" });

  // Oversized Content-Length -> 413.
  res = await call("/v1/get", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "999" },
    body: "{}",
  });
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { code: "payload_too_large" });

  // Oversized streaming body without Content-Length -> 413.
  const largeStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"scope":"' + "a".repeat(300) + '","topic":"x"}'));
      controller.close();
    },
  });
  res = await call("/v1/get", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: largeStream,
    duplex: "half",
  });
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { code: "payload_too_large" });

  // Malformed JSON, wrong shapes, and forged identity fields -> 400 without invoking service.
  const badPayloads: [string, string][] = [
    ["/v1/get", "{not-json"],
    ["/v1/get", "[]"],
    ["/v1/get", "null"],
    ["/v1/get", JSON.stringify({ scope: key.scope })],
    ["/v1/get", JSON.stringify({ ...key, topic: 123 })],
    ["/v1/get", JSON.stringify({ ...key, extra: true })],
    ["/v1/get", JSON.stringify({ ...key, actor: "admin" })],
    ["/v1/propose", JSON.stringify({ ...draft, author: "mallory" })],
    ["/v1/propose", JSON.stringify({ ...draft, client: "other" })],
    ["/v1/propose", JSON.stringify({ ...draft, principal: { actor: "root" } })],
    ["/v1/propose", JSON.stringify({ ...draft, source: { ...draft.source, actor: "root" } })],
    ["/v1/search", JSON.stringify({ scopes: [123], query: "hi" })],
    ["/v1/history", JSON.stringify({ ...key, limit: 1.5 })],
  ];
  for (const [path, body] of badPayloads) {
    res = await call(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    assert.equal(res.status, 400, `expected 400 for ${path} ${body}`);
    assert.deepEqual(await res.json(), { code: "invalid" });
  }
  assert.deepEqual(calls, []);

  // Mapped TeamError codes and redacted 500 error.
  const client = teamHttpClient({
    baseUrl: "http://127.0.0.1",
    headers: { authorization: "Bearer ok" },
    fetch: (input, init) => handler(new Request(input, init)),
  });
  await assert.rejects(() => client.get(key), new TeamError("conflict"));
  await assert.rejects(() => client.listPending({ scope: key.scope }), new TeamError("full"));
  await assert.rejects(() => client.pending({ scope: key.scope, id: "id-1" }), new TeamError("unsupported"));
  await assert.rejects(() => client.history(key), (err: unknown) => {
    return err instanceof TeamHttpError && err.status === 500 && err.code === "internal";
  });

  res = await call("/v1/history", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(key),
  });
  assert.equal(res.status, 500);
  const internalText = await res.text();
  assert.equal(internalText, '{"code":"internal"}');
  assert.ok(!internalText.includes("SQLITE_CORRUPT"));
  assert.deepEqual(calls, ["get", "listPending", "pending", "history", "history"]);
});

test("onRequest logs omit credentials, headers, and memory bodies", async () => {
  const logs: TeamHttpLogEvent[] = [];
  const token = "super-secret-bearer-token-value";
  const secretSummary = "Confidential rollout plan alpha";
  const secretRef = "pr/98765";
  const { service } = spyTeam({
    propose: (input) => ({
      scope: input.scope,
      topic: input.topic,
      id: "id-1",
      kind: input.kind,
      summary: input.summary,
      base: input.base,
      revision: null,
      restoredFrom: null,
      availability: "active",
      source: input.source,
      author: "ana",
      client: "cli",
      created: 1,
      reviewer: null,
      reason: null,
      reviewed: null,
      status: "pending",
    }),
  });
  const handler = teamHttpHandler((req) => (bearer(req) === token ? service : null), {
    onRequest: (event) => logs.push(event),
  });

  await handler(
    new Request("http://127.0.0.1/v1/propose", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...draft, summary: secretSummary, source: { scope: key.scope, ref: secretRef } }),
    }),
  );
  await handler(
    new Request("http://127.0.0.1/v1/get", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong-token" },
      body: JSON.stringify(key),
    }),
  );

  assert.equal(logs.length, 2);
  for (const event of logs) {
    assert.deepEqual(Object.keys(event).sort(), ["code", "durationMs", "method", "operation", "status"]);
  }
  const serialized = JSON.stringify(logs);
  assert.ok(!serialized.includes(token));
  assert.ok(!serialized.includes("wrong-token"));
  assert.ok(!serialized.includes(secretSummary));
  assert.ok(!serialized.includes(secretRef));
});

test("teamHttpClient rejects malformed or mismatched HTTP 200 responses without echoing body", async () => {
  const cases: { name: string; body: string; call: (c: ReturnType<typeof teamHttpClient>) => Promise<unknown>; leak: string }[] = [
    {
      name: "orient with non-packet object",
      body: JSON.stringify({ message: "not a packet sentinel-1" }),
      call: (c) => c.orient({ scopes: [key.scope] }),
      leak: "sentinel-1",
    },
    {
      name: "search with bad hit entry",
      body: JSON.stringify({ orientation: [], results: [{ id: "only-id-sentinel-2" }], prompt: "", tokens: 0 }),
      call: (c) => c.search({ scopes: [key.scope], query: "site_moves" }),
      leak: "sentinel-2",
    },
    {
      name: "get with non-JSON HTML body",
      body: "<html>sentinel-body-leak</html>",
      call: (c) => c.get(key),
      leak: "sentinel-body-leak",
    },
    {
      name: "get with partial record",
      body: JSON.stringify({ scope: key.scope, topic: key.topic, summary: "sentinel-partial" }),
      call: (c) => c.get(key),
      leak: "sentinel-partial",
    },
    {
      name: "propose with unknown status",
      body: JSON.stringify({
        scope: key.scope,
        topic: key.topic,
        id: "id-1",
        kind: "decision",
        summary: "sentinel-status",
        base: 0,
        revision: null,
        restoredFrom: null,
        availability: "active",
        source: null,
        author: "ana",
        client: "cli",
        created: 1,
        reviewer: null,
        reason: null,
        reviewed: null,
        status: "approved",
      }),
      call: (c) => c.propose(draft),
      leak: "sentinel-status",
    },
    {
      name: "listPending with non-array body",
      body: JSON.stringify({ items: [], note: "sentinel-list" }),
      call: (c) => c.listPending({ scope: key.scope }),
      leak: "sentinel-list",
    },
    {
      name: "history with invalid array item",
      body: JSON.stringify([{ scope: key.scope, sentinel: "sentinel-hist" }]),
      call: (c) => c.history(key),
      leak: "sentinel-hist",
    },
  ];

  for (const tc of cases) {
    const client = teamHttpClient({
      baseUrl: "http://127.0.0.1",
      fetch: async () =>
        new Response(tc.body, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    await assert.rejects(
      () => tc.call(client),
      (err: unknown) => {
        assert.ok(err instanceof TeamHttpError, `${tc.name}: expected TeamHttpError`);
        assert.equal(err.status, 200, tc.name);
        assert.equal(err.code, "invalid_response", tc.name);
        assert.ok(!err.message.includes(tc.leak), `${tc.name}: leaked body`);
        return true;
      },
    );
  }
});

test("HTTP client matches direct service scope precedence with and without denied scopes", async (t) => {
  const db = new DatabaseSync(":memory:");
  migrateTeam(db);
  t.after(() => db.close());

  const adminPolicy: Policy = { allows: () => true, evidence: () => true };
  const admin = team(db, { actor: "admin", client: "seed" }, adminPolicy);
  const pins: { scope: string; topic: string }[] = [{ scope: "team", topic: key.topic }];
  const privDraft = admin.propose({ ...draft, scope: "private/author", request: "p1", summary: "Private", source: { scope: "private/author", ref: "n/1" } });
  admin.review({ scope: "private/author", id: privDraft.id, base: 0, action: "approve", reason: "ok" });
  const teamDraft = admin.propose({ ...draft, scope: "team", request: "t1", summary: "Team one day.", source: { scope: "team", ref: "pr/1" } });
  const teamHit = admin.review({ scope: "team", id: teamDraft.id, base: 0, action: "approve", reason: "ok" });
  const projDraft = admin.propose({ ...draft, scope: key.scope, request: "f1", summary: "Project one hour.", source: { scope: key.scope, ref: "pr/2" } });
  const projHit = admin.review({ scope: key.scope, id: projDraft.id, base: 0, action: "approve", reason: "ok" });

  const readerPolicy: Policy = {
    allows: (_, scope, right) => right === "read" && (scope === "team" || scope === key.scope),
    evidence: () => true,
  };
  const direct = team(db, { actor: "reader", client: "direct" }, readerPolicy, pins);
  const http = teamHttpClient({
    baseUrl: "http://127.0.0.1",
    fetch: (input, init) =>
      teamHttpHandler(() => team(db, { actor: "reader", client: "http" }, readerPolicy, pins))(new Request(input, init)),
  });

  for (const input of [
    { scopes: [key.scope, "team"], query: key.topic, limit: 2 },
    { scopes: [key.scope, "team"], query: key.topic, limit: 1 },
    { scopes: ["team", key.scope], query: key.topic, limit: 2 },
    { scopes: ["team", key.scope], query: key.topic, limit: 1 },
    { scopes: ["private/author", key.scope, "team", key.scope], query: key.topic, limit: 2 },
  ]) {
    assert.deepEqual(await http.search(input), JSON.parse(JSON.stringify(direct.search(input))));
  }
  assert.equal((await http.search({ scopes: [key.scope, "team"], query: key.topic, limit: 1 })).results[0]!.id, projHit.id);
  assert.equal((await http.search({ scopes: ["team", key.scope], query: key.topic, limit: 1 })).orientation[0]!.id, teamHit.id);
});

test("teamHttpClient classifies transient transport resets without leaking raw errors, preserves AbortError and unknown errors", async () => {
  const token = "secret-http-token-xyz";
  const secretDetail = "secret-reset-detail";

  for (const code of ["ECONNRESET", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET"]) {
    const client = teamHttpClient({
      baseUrl: "http://127.0.0.1",
      headers: { authorization: `Bearer ${token}` },
      fetch: async () => {
        throw new TypeError(`fetch failed ${secretDetail}`, {
          cause: Object.assign(new Error(`socket ${code} ${secretDetail}`), { code }),
        });
      },
    });
    await assert.rejects(
      () => client.propose(draft),
      (err: unknown) => {
        assert.ok(err instanceof TeamHttpError);
        assert.equal(err.status, 0);
        assert.equal(err.code, "transport_error");
        assert.equal(err.retryable, true);
        assert.ok(!err.message.includes(secretDetail));
        assert.ok(!err.message.includes(token));
        return true;
      },
    );
  }

  // AbortError propagates directly.
  const abortErr = new DOMException("aborted", "AbortError");
  const abortClient = teamHttpClient({
    baseUrl: "http://127.0.0.1",
    fetch: async () => {
      throw abortErr;
    },
  });
  await assert.rejects(() => abortClient.propose(draft), (err: unknown) => err === abortErr);

  // AbortError while reading a non-2xx response stream propagates directly (429 and 500).
  for (const status of [429, 500]) {
    const streamAbort = new DOMException(`aborted ${status}`, "AbortError");
    const streamAbortClient = teamHttpClient({
      baseUrl: "http://127.0.0.1",
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(streamAbort);
            },
          }),
          { status, headers: { "content-type": "application/json" } },
        ),
    });
    await assert.rejects(() => streamAbortClient.propose(draft), (err: unknown) => err === streamAbort);
  }

  // Malformed non-JSON error body keeps HTTP status fallback.
  const badJsonErrClient = teamHttpClient({
    baseUrl: "http://127.0.0.1",
    fetch: async () => new Response("not-json", { status: 500, headers: { "content-type": "text/plain" } }),
  });
  await assert.rejects(
    () => badJsonErrClient.propose(draft),
    (err: unknown) =>
      err instanceof TeamHttpError && err.status === 500 && err.code === "internal" && err.retryable === true,
  );

  // Unknown TypeError without transient code is not misclassified as retryable.
  const unknownErr = new TypeError("invalid header value");
  const unknownClient = teamHttpClient({
    baseUrl: "http://127.0.0.1",
    fetch: async () => {
      throw unknownErr;
    },
  });
  await assert.rejects(() => unknownClient.propose(draft), (err: unknown) => err === unknownErr);

  // 401 is non-retryable; 503 is retryable.
  const unauthClient = teamHttpClient({
    baseUrl: "http://127.0.0.1",
    fetch: async () => new Response(JSON.stringify({ code: "unauthorized" }), { status: 401 }),
  });
  await assert.rejects(
    () => unauthClient.propose(draft),
    (err: unknown) => err instanceof TeamHttpError && err.status === 401 && err.retryable === false,
  );
  const busyClient = teamHttpClient({
    baseUrl: "http://127.0.0.1",
    fetch: async () => new Response(JSON.stringify({ code: "internal" }), { status: 503 }),
  });
  await assert.rejects(
    () => busyClient.propose(draft),
    (err: unknown) => err instanceof TeamHttpError && err.status === 503 && err.retryable === true,
  );
});

test("src/team/http.ts avoids node:* and cloudflare:* imports", () => {
  const source = readFileSync(new URL("../src/team/http.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /from\s+["'](?:node|cloudflare):/);
});
