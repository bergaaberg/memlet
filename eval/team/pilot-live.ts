// Explicit opt-in only. Run from the repo root. Never persist provider transcripts.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateTokens } from "../../src/index.ts";
import { models, parseSession, preflight } from "./pilot-clients.ts";
import { audit, fixture, handoff, methods, readerPrompt, score, strings, writerPrompt, type Client } from "./pilot.ts";

const mode = process.argv.slice(2).join(" ");
if (mode !== "--live" && mode !== "--codex-smoke") {
  console.error("Supply --live for all three clients or --codex-smoke for a single-provider diagnostic.");
  process.exit(2);
}
const smoke = mode === "--codex-smoke";
const clients: Client[] = smoke ? ["codex"] : ["codex", "claude", "agy"];
function run(client: Client, args: string[], cwd: string, input = "") {
  try {
    return execFileSync(client, args, {
      input, cwd, encoding: "utf8", stdio: "pipe", timeout: 120_000, maxBuffer: 4_000_000,
    }).trim();
  } catch {
    // Child-process errors can contain the entire transcript.
    throw Error(client + " failed. Check CLI version, login and model access.");
  }
}

function ask(client: Client, prompt: string) {
  const cwd = mkdtempSync(join(tmpdir(), "memlet-session-"));
  try {
    const start = performance.now();
    const raw = client === "codex"
      ? run(client, ["exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check",
          "--no-read-memories", "--no-subagents", "--web-search", "disabled", "--sandbox", "read-only",
          "--effort", "low", "--json", "-m", models.codex, "-"], cwd, prompt)
      : client === "agy"
      ? run(client, ["--model", models.agy, "--sandbox", "--disable-slash-commands", "--output-format",
          "stream-json", "--print-timeout", "100s", "-p", prompt], cwd)
      : run(client, ["-p", "--model", models.claude, "--safe-mode", "--tools", "", "--strict-mcp-config", "--no-session-persistence",
          "--output-format", "json", "--system-prompt", "Follow the user's JSON instructions exactly. No tools."], cwd, prompt);
    const elapsedMs = Math.round(performance.now() - start);
    const { answer, inputTokens } = parseSession(client, raw);
    return { answer, metrics: { client, model: models[client], elapsedMs, inputTokens, promptEstimate: estimateTokens(prompt) } };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const report = (data: object) => console.log(JSON.stringify(data));
const root = mkdtempSync(join(tmpdir(), "memlet-pilot-"));
try {
  const versions: Partial<Record<Client, string>> = {};
  preflight(clients, (client, args) => run(client, args, root));
  for (const client of clients) {
    const version = run(client, ["--version"], root).match(/\d+\.\d+\.\d+[\w.-]*/)?.[0];
    if (!version) throw Error("Unknown CLI version");
    versions[client] = version;
  }
  report({ mode, versions, node: process.version });
  let providerRequests = 0, directions = 0;
  const writers: Client[] = smoke ? ["codex", "claude"] : clients;
  for (const writer of writers) {
    const { notes } = fixture(writer);
    const written = smoke && writer === "claude" ? null : ask(writer, writerPrompt(writer));
    if (written) providerRequests++;
    const drafts = written ? strings(written.answer, notes.length) : notes.map(n => n.topic + "|" + n.text);
    const readers = smoke && writer === "codex" ? ["claude" as const] : clients.filter(c => c !== writer);
    for (const reader of readers) {
      const packets = await handoff(join(root, writer + "-" + reader + ".db"), writer, drafts, reader);
      for (const method of methods) audit(writer, method, packets[method]);
      const source = written ? writer : "fixture";
      if (reader === readers[0]) report({ writer: source, proposals: drafts.length, ...written?.metrics });
      if (smoke && reader === "claude") continue;
      for (const method of methods) {
        const data = packets[method];
        const result = ask(reader, readerPrompt(writer, data));
        providerRequests++;
        report({ from: source, reader, method, ...result.metrics, ...score(writer, method, data, result.answer) });
      }
      if (written) directions++;
    }
  }
  report({ completed: smoke ? "single-provider diagnostic only" : "all directions", directions, providerRequests });
} finally {
  rmSync(root, { recursive: true, force: true });
}
