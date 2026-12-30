#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { teamHttpClient } from "../dist/team/http.js";
import { createTeamMcpHandler } from "../dist/team/mcp.js";

const MAX_LINE_BYTES = 65_536;

function loadConfig() {
  const envUrl = process.env.MEMLET_TEAM_URL;
  const envToken = process.env.MEMLET_TEAM_TOKEN;
  const explicitPath = process.env.MEMLET_TEAM_CONFIG;
  let fileConfig = null;

  if (!envUrl || !envToken || explicitPath) {
    const path = explicitPath ?? join(homedir(), ".config", "memlet", "team.json");
    let stat;
    try {
      stat = statSync(path);
    } catch (error) {
      if (!explicitPath && error && error.code === "ENOENT") {
        stat = null;
      } else {
        throw new Error("Failed to read config file");
      }
    }
    if (stat) {
      if ((stat.mode & 0o077) !== 0) {
        throw new Error("Config file must not be group- or world-readable (chmod 600)");
      }
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Invalid config file");
      }
      fileConfig = parsed;
    }
  }

  const url = envUrl ?? fileConfig?.url;
  const token = envToken ?? fileConfig?.token;
  const basePath = typeof fileConfig?.basePath === "string" ? fileConfig.basePath : undefined;

  if (typeof url !== "string" || !url || typeof token !== "string" || !token) {
    throw new Error("Missing MEMLET_TEAM_URL/MEMLET_TEAM_TOKEN or protected config file");
  }
  return { url, token, basePath };
}

let config;
try {
  config = loadConfig();
} catch (error) {
  const message = error instanceof Error ? error.message : "Configuration error";
  process.stderr.write(`${JSON.stringify({ code: "invalid_config", message })}\n`);
  process.exit(1);
}

const client = teamHttpClient({
  baseUrl: config.url,
  basePath: config.basePath,
  headers: { authorization: `Bearer ${config.token}` },
});
const handler = createTeamMcpHandler(client);

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();

rl.on("line", (line) => {
  if (!line.trim()) return;
  chain = chain.then(async () => {
    if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } })}\n`);
      return;
    }
    const response = await handler.handleLine(line);
    if (response !== null) {
      process.stdout.write(`${response}\n`);
    }
  });
});

rl.on("close", () => {
  void chain.then(() => {
    process.exitCode = 0;
  });
});
