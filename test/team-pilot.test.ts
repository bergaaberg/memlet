import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { audit, fixture, handoff, readerPrompt, score, strings, writerPrompt } from "../eval/team/pilot.ts";

for (const writer of ["claude", "codex"] as const) {
  test("pilot isolates writer and reader, exercises real lifecycle and fails closed for " + writer, async t => {
    const root = mkdtempSync(join(tmpdir(), "memlet-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { notes, questions } = fixture(writer);
    const drafts = notes.map(n => n.topic + "|" + n.text);
    assert.ok(writerPrompt(writer).includes(notes[0].text));
    await assert.rejects(handoff(join(root, "invalid.db"), writer, [...drafts.slice(1), "oops"]), /mismatch/);
    const packets = await handoff(join(root, "pilot.db"), writer, drafts);
    const team = packets.Team;
    assert.deepEqual(team.map(p => p.ids), [[2], [5], [], [], [], [7, 1], []]);
    assert.deepEqual(audit(writer, "Team", team), { stale: 0, forbidden: 0 });
    assert.equal(audit(writer, "Markdown", packets.Markdown).stale, 2);
    assert.equal(audit(writer, "Embedded", packets.Embedded).stale, 14);
    const prompt = readerPrompt(writer, team);
    const answers = questions.map(q => q[3]);
    const result = score(writer, "Team", team, JSON.stringify(answers));
    assert.equal(result.correct, 6); // Guessing the missing paraphrase without support cannot earn credit.
    assert.deepEqual(result.misses, { paraphrase: "retrieval" });
    for (const id of [0, 3, 4, 6]) {
      const { value } = notes[id];
      assert.ok(!prompt.includes(value));
      for (const bad of [{ ...team[0], ids: [id] }, { ...team[0], prompt: value }]) {
        assert.throws(() => audit(writer, "Team", [bad, ...team.slice(1)]), /Unsafe/);
      }
      assert.throws(() => score(writer, "Team", team, JSON.stringify([value, ...answers.slice(1)])), /Unsafe/);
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
