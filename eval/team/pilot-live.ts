// Explicit opt-in only. Run from the repo root. Never persist provider transcripts.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateTokens } from "../../src/index.ts";
import { audit, fixture, handoff, methods, readerPrompt, score, strings, writerPrompt, type Client } from "./pilot.ts";

const mode = process.argv.slice(2).join(" ");
if (mode !== "--live" && mode !== "--codex-smoke") {
  console.error("Supply --live for both clients or --codex-smoke for a single-provider diagnostic.");
  process.exit(2);
}
const smoke = mode === "--codex-smoke";
const model = "gpt-6.3-astra";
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
          "--effort", "low", "--json", "-m", model, "-"], cwd, prompt)
      : run(client, ["-p", "--safe-mode", "--tools", "", "--strict-mcp-config", "--no-session-persistence",
          "--output-format", "json", "--system-prompt", "Follow the user's JSON instructions exactly. No tools."], cwd, prompt);
    const elapsedMs = Math.round(performance.now() - start);
    let answer: string, inputTokens: number, modelId: string;
    try {
      if (client === "codex") {
        const events = raw.split("\n").map(line => JSON.parse(line));
        const items = events.filter(e => e.type === "item.completed").map(e => e.item);
        if (items.some(i => !["agent_message", "reasoning"].includes(i.type))) throw Error();
        const messages = items.filter(i => i.type === "agent_message");
        const turns = events.filter(e => e.type === "turn.completed");
        if (messages.length !== 1 || turns.length !== 1) throw Error();
        answer = messages[0].text;
        modelId = model;
        inputTokens = turns[0].usage.input_tokens;
      } else {
        const result = JSON.parse(raw);
        const models = Object.keys(result.modelUsage);
        if (result.is_error || result.num_turns !== 1 || models.length !== 1) throw Error();
        modelId = models[0];
        answer = result.result;
        const u = result.usage;
        inputTokens = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      }
      if (!/^[\w.-]+$/.test(modelId) || !Number.isSafeInteger(inputTokens) || inputTokens <= 0 || typeof answer !== "string")
        throw Error();
    } catch {
      throw Error(client + " returned unexpected session metadata or used tools.");
    }
    return { answer, metrics: { client, model: modelId, elapsedMs, inputTokens, promptEstimate: estimateTokens(prompt) } };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const report = (data: object) => console.log(JSON.stringify(data));
const root = mkdtempSync(join(tmpdir(), "memlet-pilot-"));
try {
  const versions: Partial<Record<Client, string>> = {};
  for (const client of ["codex", "claude"] as const) {
    if (smoke && client === "claude") continue;
    const version = run(client, ["--version"], root).match(/\d+\.\d+\.\d+[\w.-]*/)?.[0];
    if (!version) throw Error("Unknown CLI version");
    versions[client] = version;
  }
  report({ mode, versions, node: process.version });
  for (const writer of ["codex", "claude"] as const) {
    const reader = writer === "claude" ? "codex" : "claude";
    const { notes } = fixture(writer);
    const written = smoke && writer === "claude" ? null : ask(writer, writerPrompt(writer));
    const drafts = written ? strings(written.answer, notes.length) : notes.map(n => n.topic + "|" + n.text);
    const packets = await handoff(join(root, writer + ".db"), writer, drafts);
    for (const method of methods) audit(writer, method, packets[method]);
    report({ writer: written ? writer : "fixture", proposals: drafts.length, ...written?.metrics });
    if (smoke && reader === "claude") continue;
    for (const method of methods) {
      const data = packets[method];
      const result = ask(reader, readerPrompt(writer, data));
      report({ reader, method, ...result.metrics, ...score(writer, method, data, result.answer) });
    }
  }
  report({ completed: smoke ? "single-provider diagnostic only" : "both directions", providerRequests: smoke ? 4 : 8 });
} finally {
  rmSync(root, { recursive: true, force: true });
}
