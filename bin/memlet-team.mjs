#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runTeamCli } from "../dist/team/cli.js";

const MAX_STDIN_BYTES = 65_536;

function defaultConfigPath() {
  return join(homedir(), ".config", "memlet", "team.json");
}

async function readConfig(explicitPath) {
  const path = explicitPath ?? defaultConfigPath();
  let mode;
  try {
    mode = statSync(path).mode;
  } catch (error) {
    if (!explicitPath && error && error.code === "ENOENT") return null;
    throw error;
  }
  if ((mode & 0o077) !== 0) {
    const err = new Error("insecure_config");
    err.code = "insecure_config";
    throw err;
  }
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid_config");
  }
  return {
    url: typeof parsed.url === "string" ? parsed.url : "",
    token: typeof parsed.token === "string" ? parsed.token : "",
    basePath: typeof parsed.basePath === "string" ? parsed.basePath : undefined,
  };
}

async function readStdin() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    total += buf.byteLength;
    if (total > MAX_STDIN_BYTES) {
      throw new Error("stdin_too_large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const code = await runTeamCli({
  argv: process.argv.slice(2),
  env: process.env,
  readStdin,
  readConfig,
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
});

process.exitCode = code;
