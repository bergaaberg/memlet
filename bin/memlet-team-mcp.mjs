#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { teamHttpClient } from "../dist/team/http.js";
import { createTeamMcpHandler } from "../dist/team/mcp.js";

const MAX_LINE_BYTES = 65_536;

class ConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function parseOrigin(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ConfigError("invalid_config", "Invalid service URL.");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin === "null") {
    throw new ConfigError("invalid_config", "Invalid service URL.");
  }
  return parsed.origin;
}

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
        throw new ConfigError("invalid_config", "Failed to read config file.");
      }
    }
    if (stat) {
      if ((stat.mode & 0o077) !== 0) {
        throw new ConfigError("insecure_config", "Config file must not be group- or world-readable (chmod 600).");
      }
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        throw new ConfigError("invalid_config", "Invalid config file.");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ConfigError("invalid_config", "Invalid config file.");
      }
      fileConfig = parsed;
    }
  }

  // Bind config-file credentials to their configured URL origin.
  if (!envToken && fileConfig && typeof fileConfig.token === "string" && fileConfig.token && envUrl) {
    if (typeof fileConfig.url !== "string" || !fileConfig.url) {
      throw new ConfigError(
        "origin_mismatch",
        "Refusing to send config credentials without a configured URL origin; provide MEMLET_TEAM_TOKEN for that destination.",
      );
    }
    const configOrigin = parseOrigin(fileConfig.url);
    const overrideOrigin = parseOrigin(envUrl);
    if (overrideOrigin !== configOrigin) {
      throw new ConfigError(
        "origin_mismatch",
        "Refusing to send config credentials to a different origin; provide MEMLET_TEAM_TOKEN for that destination.",
      );
    }
  }

  const url = envUrl ?? fileConfig?.url;
  const token = envToken ?? fileConfig?.token;
  const basePath = typeof fileConfig?.basePath === "string" ? fileConfig.basePath : undefined;

  if (typeof url !== "string" || !url || typeof token !== "string" || !token) {
    throw new ConfigError("invalid_config", "Missing MEMLET_TEAM_URL/MEMLET_TEAM_TOKEN or protected config file.");
  }
  parseOrigin(url);
  return { url, token, basePath };
}

let config;
try {
  config = loadConfig();
} catch (error) {
  const code = error instanceof ConfigError ? error.code : "invalid_config";
  const message = error instanceof ConfigError ? error.message : "Configuration error.";
  process.stderr.write(`${JSON.stringify({ code, message })}\n`);
  process.exit(1);
}

const client = teamHttpClient({
  baseUrl: config.url,
  basePath: config.basePath,
  headers: { authorization: `Bearer ${config.token}` },
});
const handler = createTeamMcpHandler(client);

let chunks = [];
let bufferedBytes = 0;
let dropping = false;
let chain = Promise.resolve();

function emitTooLarge() {
  chain = chain.then(() => {
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } })}\n`,
    );
  });
}

function dispatchFrame(frameChunks, totalBytes) {
  if (totalBytes === 0) return;
  let frame = Buffer.concat(frameChunks, totalBytes);
  if (frame.length > 0 && frame[frame.length - 1] === 0x0d) {
    frame = frame.subarray(0, frame.length - 1);
  }
  const line = frame.toString("utf8");
  if (!line.trim()) return;
  chain = chain.then(async () => {
    const response = await handler.handleLine(line);
    if (response !== null) {
      process.stdout.write(`${response}\n`);
    }
  });
}

function appendSegment(segment) {
  if (dropping || segment.length === 0) return;
  if (bufferedBytes + segment.length > MAX_LINE_BYTES) {
    dropping = true;
    chunks = [];
    bufferedBytes = 0;
    return;
  }
  chunks.push(segment);
  bufferedBytes += segment.length;
}

process.stdin.on("data", (chunk) => {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
  let start = 0;
  while (start < buf.length) {
    const nl = buf.indexOf(0x0a, start);
    if (nl === -1) {
      appendSegment(buf.subarray(start));
      break;
    }
    const segment = buf.subarray(start, nl);
    appendSegment(segment);
    if (dropping) {
      dropping = false;
      emitTooLarge();
    } else {
      const doneChunks = chunks;
      const doneBytes = bufferedBytes;
      chunks = [];
      bufferedBytes = 0;
      dispatchFrame(doneChunks, doneBytes);
    }
    start = nl + 1;
  }
});

process.stdin.on("end", () => {
  if (dropping) {
    dropping = false;
    emitTooLarge();
  } else if (bufferedBytes > 0) {
    const doneChunks = chunks;
    const doneBytes = bufferedBytes;
    chunks = [];
    bufferedBytes = 0;
    dispatchFrame(doneChunks, doneBytes);
  }
  void chain.then(() => {
    process.exitCode = 0;
  });
});
