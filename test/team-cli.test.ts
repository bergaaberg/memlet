import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { migrateTeam, team, type Policy, type Principal } from "../src/team/index.ts";
import { teamHttpHandler } from "../src/team/http.ts";
import { CLI_EXIT_CODES, runTeamCli } from "../src/team/cli.ts";

const cliBin = fileURLToPath(new URL("../bin/memlet-team.mjs", import.meta.url));

function startServer(handler: (request: Request) => Promise<Response>) {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) for (const item of v) headers.append(k, item);
        else if (v !== undefined) headers.set(k, v);
      }
      const init: RequestInit & { duplex?: "half" } = { method: req.method, headers };
      if (req.method !== "GET" && req.method !== "HEAD") {
        init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
        init.duplex = "half";
      }
      const response = await handler(new Request(`http://127.0.0.1${req.url ?? "/"}`, init));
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

function runCli(
  args: string[],
  opts: { env?: Record<string, string>; stdin?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [cliBin, ...args],
      { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...opts.env } },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === "number" ? error.code : error ? 1 : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
    if (opts.stdin !== undefined) {
      child.stdin?.end(opts.stdin);
    } else {
      child.stdin?.end();
    }
  });
}

test("CLI runs full cross-process handoff, conflict, denied read, and credential checks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "memlet-cli-"));
  const dbPath = join(dir, "team.sqlite");
  const db = new DatabaseSync(dbPath);
  migrateTeam(db);

  const tokens = new Map<string, { principal: Principal; active: boolean }>([
    ["tok-writer-secret", { principal: { actor: "ana", client: "cli-writer" }, active: true }],
    ["tok-reviewer-secret", { principal: { actor: "maintainer", client: "cli-review" }, active: true }],
    ["tok-reader-secret", { principal: { actor: "ben", client: "cli-reader" }, active: true }],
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

  const handler = teamHttpHandler((req) => {
    const auth = req.headers.get("authorization");
    if (!auth?.startsWith("Bearer ")) return null;
    const record = tokens.get(auth.slice("Bearer ".length));
    if (!record?.active) return null;
    return team(db, record.principal, policy, [{ scope: "project/fern", topic: "db/site_moves" }]);
  });
  const srv = await startServer(handler);
  t.after(async () => {
    await srv.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Protected config file (0600) works.
  const writerCfg = join(dir, "writer.json");
  writeFileSync(writerCfg, JSON.stringify({ url: srv.url, token: "tok-writer-secret" }), { mode: 0o600 });
  chmodSync(writerCfg, 0o600);

  // World-readable config file (0644) is rejected without echoing token.
  const badCfg = join(dir, "insecure.json");
  writeFileSync(badCfg, JSON.stringify({ url: srv.url, token: "super-secret-leaked-check" }), { mode: 0o644 });
  chmodSync(badCfg, 0o644);
  const insecure = await runCli(["get", "--config", badCfg, "--scope", "project/fern", "--topic", "db/site_moves"]);
  assert.equal(insecure.code, CLI_EXIT_CODES.invalid);
  assert.equal(insecure.stdout, "");
  assert.equal(JSON.parse(insecure.stderr).code, "insecure_config");
  assert.ok(!insecure.stderr.includes("super-secret-leaked-check"));

  // Passing --token flag is rejected without echoing secret.
  const flagTok = await runCli(["get", "--url", srv.url, "--token", "never-echo-me", "--scope", "project/fern", "--topic", "db/site_moves"]);
  assert.equal(flagTok.code, CLI_EXIT_CODES.invalid);
  assert.equal(flagTok.stdout, "");
  assert.equal(JSON.parse(flagTok.stderr).code, "invalid");
  assert.ok(!flagTok.stderr.includes("never-echo-me"));

  // Writer proposes a private note and a shared decision via stdin JSON.
  const privProp = await runCli(["propose", "--config", writerCfg, "--scope", "private/ana", "--stdin"], {
    stdin: JSON.stringify({
      topic: "db/site_moves",
      kind: "working",
      summary: "Internal rollout note.",
      source: { scope: "private/ana", ref: "note/1" },
      request: randomUUID(),
      base: 0,
    }),
  });
  assert.equal(privProp.code, 0, privProp.stderr);
  assert.equal(JSON.parse(privProp.stdout).scope, "private/ana");

  const propRes = await runCli(["propose", "--config", writerCfg, "--scope", "project/fern", "--stdin"], {
    stdin: JSON.stringify({
      topic: "db/site_moves",
      kind: "decision",
      summary: "Transfer ownership through site_moves.",
      sourceRef: "pr/17",
      request: randomUUID(),
      base: 0,
    }),
  });
  assert.equal(propRes.code, 0, propRes.stderr);
  const proposed = JSON.parse(propRes.stdout);
  assert.equal(proposed.status, "pending");

  // Reviewer discovers and approves in separate process.
  const reviewerEnv = { MEMLET_TEAM_URL: srv.url, MEMLET_TEAM_TOKEN: "tok-reviewer-secret" };
  const listRes = await runCli(["list-pending", "--scope", "project/fern"], { env: reviewerEnv });
  assert.equal(listRes.code, 0, listRes.stderr);
  assert.deepEqual(
    JSON.parse(listRes.stdout).map((r: { id: string }) => r.id),
    [proposed.id],
  );

  const approveRes = await runCli(
    ["review", "--scope", "project/fern", "--id", proposed.id, "--base", "0", "--action", "approve", "--reason", "Verified in PR 17."],
    { env: reviewerEnv },
  );
  assert.equal(approveRes.code, 0, approveRes.stderr);
  assert.equal(JSON.parse(approveRes.stdout).status, "current");

  // Reader reads via orient, search, get, and history.
  const readerEnv = { MEMLET_TEAM_URL: srv.url, MEMLET_TEAM_TOKEN: "tok-reader-secret" };
  const orientRes = await runCli(["orient", "--scope", "project/fern", "--scope", "private/ana"], { env: readerEnv });
  assert.equal(orientRes.code, 0, orientRes.stderr);
  assert.deepEqual(
    JSON.parse(orientRes.stdout).orientation.map((h: { id: string }) => h.id),
    [proposed.id],
  );

  const searchRes = await runCli(["search", "--scope", "project/fern", "--scope", "private/ana", "--query", "site_moves"], {
    env: readerEnv,
  });
  assert.equal(searchRes.code, 0, searchRes.stderr);
  assert.equal(JSON.parse(searchRes.stdout).tokens > 0, true);

  const getRes = await runCli(["get", "--scope", "project/fern", "--topic", "db/site_moves"], { env: readerEnv });
  assert.equal(getRes.code, 0, getRes.stderr);
  assert.equal(JSON.parse(getRes.stdout).id, proposed.id);

  const histRes = await runCli(["history", "--scope", "project/fern", "--topic", "db/site_moves"], { env: readerEnv });
  assert.equal(histRes.code, 0, histRes.stderr);
  assert.deepEqual(
    JSON.parse(histRes.stdout).map((r: { revision: number }) => r.revision),
    [1],
  );

  // Denied read -> exit code 4, empty stdout, JSON stderr.
  const denied = await runCli(["get", "--scope", "private/ana", "--topic", "db/site_moves"], { env: readerEnv });
  assert.equal(denied.code, CLI_EXIT_CODES.missing);
  assert.equal(denied.stdout, "");
  assert.equal(JSON.parse(denied.stderr).code, "missing");

  // Revision conflict -> exit code 5, empty stdout, JSON stderr.
  const conflict = await runCli(["propose", "--config", writerCfg, "--scope", "project/fern", "--stdin"], {
    stdin: JSON.stringify({
      topic: "db/site_moves",
      kind: "decision",
      summary: "Stale update.",
      sourceRef: "pr/17",
      request: randomUUID(),
      base: 0,
    }),
  });
  assert.equal(conflict.code, CLI_EXIT_CODES.conflict);
  assert.equal(conflict.stdout, "");
  assert.equal(JSON.parse(conflict.stderr).code, "conflict");

  // Revoked token -> exit code 3, empty stdout, token not echoed.
  tokens.get("tok-reader-secret")!.active = false;
  const revoked = await runCli(["get", "--scope", "project/fern", "--topic", "db/site_moves"], { env: readerEnv });
  assert.equal(revoked.code, CLI_EXIT_CODES.unauthorized);
  assert.equal(revoked.stdout, "");
  assert.equal(JSON.parse(revoked.stderr).code, "unauthorized");
  assert.ok(!revoked.stderr.includes("tok-reader-secret"));
});

test("CLI binds config-file credentials to configured origin and allows same-origin or explicit replacement", async () => {
  const primaryToken = "synthetic-primary-tok-999";
  const stagingToken = "synthetic-staging-tok-111";
  const config = { url: "https://primary.invalid", token: primaryToken };
  const okPacket = JSON.stringify({ orientation: [], results: [], prompt: "", tokens: 0 });

  async function invoke(argv: string[], env: Record<string, string> = {}) {
    const requests: { url: string; auth: string | null }[] = [];
    const out: string[] = [];
    const err: string[] = [];
    const exit = await runTeamCli({
      argv,
      env,
      readConfig: async () => config,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        requests.push({ url: String(input), auth: headers.get("authorization") });
        return new Response(okPacket, { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    return { exit, out: out.join("\n"), err: err.join("\n"), requests };
  }

  for (const [label, argv, env] of [
    ["host override via --url", ["orient", "--scope", "team", "--url", "https://staging.invalid"], {}],
    ["scheme override via --url", ["orient", "--scope", "team", "--url", "http://primary.invalid"], {}],
    ["port override via --url", ["orient", "--scope", "team", "--url", "https://primary.invalid:8443"], {}],
    ["host override via MEMLET_TEAM_URL", ["orient", "--scope", "team"], { MEMLET_TEAM_URL: "https://staging.invalid" }],
    ["scheme override via MEMLET_TEAM_URL", ["orient", "--scope", "team"], { MEMLET_TEAM_URL: "http://primary.invalid" }],
    ["port override via MEMLET_TEAM_URL", ["orient", "--scope", "team"], { MEMLET_TEAM_URL: "https://primary.invalid:8443" }],
  ] as [string, string[], Record<string, string>][]) {
    const res = await invoke(argv, env);
    assert.equal(res.exit, CLI_EXIT_CODES.unauthorized, label);
    assert.equal(res.requests.length, 0, `${label}: must not send request`);
    assert.equal(res.out, "", label);
    assert.equal(JSON.parse(res.err).code, "origin_mismatch", label);
    assert.ok(!res.err.includes(primaryToken), `${label}: leaked primary token`);
  }

  // Cross-origin override with explicit replacement credential is allowed.
  const replaced = await invoke(["orient", "--scope", "team"], {
    MEMLET_TEAM_URL: "https://staging.invalid",
    MEMLET_TEAM_TOKEN: stagingToken,
  });
  assert.equal(replaced.exit, CLI_EXIT_CODES.ok);
  assert.deepEqual(replaced.requests, [
    { url: "https://staging.invalid/v1/orient", auth: `Bearer ${stagingToken}` },
  ]);

  // Same-origin path override keeps using config-file credential.
  const sameOrigin = await invoke(["orient", "--scope", "team", "--url", "https://primary.invalid/custom"]);
  assert.equal(sameOrigin.exit, CLI_EXIT_CODES.ok);
  assert.deepEqual(sameOrigin.requests, [
    { url: "https://primary.invalid/custom/v1/orient", auth: `Bearer ${primaryToken}` },
  ]);
});

test("src/team/cli.ts avoids node:* and cloudflare:* imports", () => {
  const source = readFileSync(new URL("../src/team/cli.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /from\s+["'](?:node|cloudflare):/);
});
