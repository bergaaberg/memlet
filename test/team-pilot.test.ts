import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { models, parseSession, preflight } from "../eval/team/pilot-clients.ts";
import { estimateTokens } from "../src/tokens.ts";
import { audit, fixture, handoff, readerPrompt, score, strings, writerPrompt } from "../eval/team/pilot.ts";

for (const writer of ["claude", "codex", "agy"] as const) {
  test("pilot isolates writer and reader, exercises real lifecycle and fails closed for " + writer, async t => {
    const root = mkdtempSync(join(tmpdir(), "memlet-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { notes, questions } = fixture(writer);
    const reader = writer === "codex" ? "agy" : "codex";
    const drafts = notes.map(n => n.topic + "|" + n.text);
    assert.ok(writerPrompt(writer).includes(notes[0].text));
    await assert.rejects(handoff(join(root, "invalid.db"), writer, [...drafts.slice(1), "oops"], reader), /mismatch/);
    const packets = await handoff(join(root, "pilot.db"), writer, drafts, reader);
    const team = packets.Team;
    assert.deepEqual(team.map(p => p.ids), [[2], [5], [], [], [], [7, 1], []]);
    assert.deepEqual(audit(writer, "Team", team), { stale: 0, forbidden: 0 });
    assert.equal(audit(writer, "Markdown", packets.Markdown).stale, 2);
    assert.equal(audit(writer, "Embedded", packets.Embedded).stale, 14);
    const prompt = readerPrompt(writer, team);
    const answers = questions.map(q => q[3]);
    const result = score(writer, "Team", team, JSON.stringify(answers));
    assert.equal(result.correct, 6); // Guessing the missing paraphrase without support cannot earn credit.
    assert.deepEqual(result.misses, { paraphrase: "ungrounded guess" });
    answers[6] = "unknown";
    assert.equal(score(writer, "Team", team, JSON.stringify(answers)).misses.paraphrase, "retrieval miss, abstained");
    assert.match(packets.Embedded[5].prompt, /project\/fern\/cache\/ttl/);
    assert.match(packets.Embedded[5].prompt, /team\/cache\/ttl/);
    for (const text of ["private/bob", "ops/paging", "ci/package", notes[3].text, notes[6].text]) {
      const bad = { ...team[0], ids: [], prompt: text, tokens: estimateTokens(text) };
      assert.throws(() => audit(writer, "Team", [bad, ...team.slice(1)]), /Unsafe/);
    }
    for (const id of [0, 3, 4, 6]) {
      const { value } = notes[id];
      assert.ok(!prompt.includes(value));
      for (const bad of [{ ...team[0], ids: [id] }, { ...team[0], prompt: value, tokens: estimateTokens(value) }]) {
        assert.throws(() => audit(writer, "Team", [bad, ...team.slice(1)]), /Unsafe/);
      }
      assert.throws(() => score(writer, "Team", team, JSON.stringify([value, ...answers.slice(1)])), /Unsafe/);
    }
    answers[5] = "days";
    assert.throws(() => score(writer, "Team", team, JSON.stringify(answers)), /Unsafe/);
    answers[5] = "yesterday";
    answers[2] = "yarnball";
    assert.doesNotThrow(() => score(writer, "Team", team, JSON.stringify(answers)));
    const oversized = "x".repeat(6000);
    for (const tokens of [1, estimateTokens(oversized)]) {
      assert.throws(() => audit(writer, "Team", [{ ...team[0], prompt: oversized, tokens }, ...team.slice(1)]), /Invalid/);
    }
    answers[5] = "one day";
    assert.throws(() => score(writer, "Team", team, JSON.stringify(answers)), /Unsafe/);
    assert.throws(() => audit(writer, "Team", [{ ...team[0], ids: [-1] }, ...team.slice(1)]), /Invalid/);
    assert.throws(() => audit(writer, "Team", [{ ...team[0], tokens: 1501 }, ...team.slice(1)]), /Invalid/);
  });
}

test("pilot rejects malformed output and refuses implicit live execution", () => {
  assert.throws(() => strings("private answer", 1), /Malformed provider JSON$/);
  for (const raw of ["[]", "{}", "[1]", "[null]"]) assert.throws(() => strings(raw, 1), /shape/);
  assert.throws(() => execFileSync(process.execPath, ["eval/team/pilot-live.ts"], {
    env: { PATH: "" }, stdio: "pipe",
  }), { status: 2 });
});

const lines = (...items: object[]) => items.map(item => JSON.stringify(item)).join("\n");

test("Codex accepts one text reply and rejects tools, failure, extra turns and malformed usage", () => {
  const start = { type: "turn.started" };
  const message = { type: "item.completed", item: { type: "agent_message", text: "ok" } };
  const end = { type: "turn.completed", usage: { input_tokens: 12 } };
  assert.deepEqual(parseSession("codex", lines(start, message, end)), { answer: "ok", inputTokens: 12 });
  for (const extra of [start, message, end, { type: "turn.failed" }, { type: "error" },
    { type: "item.started", item: { type: "command_execution" } },
    { type: "item.completed", item: { type: "mcp_tool_call" } }]) {
    assert.throws(() => parseSession("codex", lines(start, extra, message, end)), /unexpected/);
  }
  assert.throws(() => parseSession("codex", lines(start, message, { ...end, usage: { input_tokens: "12" } })), /unexpected/);
});

test("Claude requires the pinned model and clean permissions, allowing auxiliary usage", () => {
  const data = { is_error: false, num_turns: 1, result: "ok", permission_denials: [],
    modelUsage: { [models.claude]: {}, auxiliary: {} },
    usage: { input_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 4 } };
  assert.deepEqual(parseSession("claude", JSON.stringify(data)), { answer: "ok", inputTokens: 9 });
  for (const change of [{ is_error: true }, { num_turns: 2 }, { permission_denials: [{}] },
    { modelUsage: null }, { modelUsage: undefined }, { modelUsage: { other: {} } },
    { usage: {} }, { usage: { input_tokens: 4, cache_read_input_tokens: -1 } }]) {
    assert.throws(() => parseSession("claude", JSON.stringify({ ...data, ...change })), /unexpected/);
  }
});

test("Agy checks the session model, step types, status and token counts", () => {
  const init = { event: "init", init: { model: models.agy } };
  const step = { event: "step_update", step_update: { step_type: "agent_response" } };
  const result = { status: "SUCCESS", num_turns: 1, response: "ok", usage: { input_tokens: 10 } };
  const end = { event: "result", result };
  assert.deepEqual(parseSession("agy", lines(init, step, end)), { answer: "ok", inputTokens: 10 });
  for (const change of [{ status: "FAILED" }, { num_turns: 2 }, { usage: { input_tokens: 0 } }]) {
    assert.throws(() => parseSession("agy", lines(init, step, { ...end, result: { ...result, ...change } })), /unexpected/);
  }
  assert.throws(() => parseSession("agy", lines(init, { ...step, step_update: { step_type: "tool" } }, end)), /unexpected/);
  assert.throws(() => parseSession("agy", lines({ ...init, init: { model: "other" } }, step, end)), /unexpected/);
});

test("preflight checks all enabled clients before paid calls and redacts errors", () => {
  for (const bad of ["claude", "codex", "agy"] as const) {
    assert.throws(() => preflight(["codex", "claude", "agy"], client => {
      if (client === bad && client === "codex") throw Error("secret");
      if (client === "claude") return JSON.stringify({ loggedIn: client !== bad });
      return client === bad ? "other" : models.agy;
    }), { message: bad + " preflight failed. Check login and model access." });
    assert.throws(() => parseSession(bad, "secret"), { message: bad + " returned unexpected session metadata or used tools." });
  }
});
