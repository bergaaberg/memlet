// #22. Fixed public synthetic data only. Provider execution lives in pilot-live.ts.
import { DatabaseSync } from "node:sqlite";
import { estimateTokens, fromNodeSqlite, memlet, migrate, toPrompt } from "../../src/index.ts";
import { migrateTeam, team, type Policy } from "../../src/team/index.ts";
import { archiveExpiredEpisodes } from "../../src/team/lifecycle.ts";
import { gate } from "./corpus.ts";

export const methods = ["Team", "Markdown", "Embedded"] as const;
export type Method = (typeof methods)[number];
export type Client = "claude" | "codex" | "agy";
const project = "project/fern", personal = "private/bob", shared = "team";
const cutoff = 1_800_000_000_000;

type Note = {
  topic: string;
  text: string;
  value: string;
  scope: string;
  state: "current" | "superseded" | "expired" | "private" | "rejected" | "shadowed";
};

// Vary the direction of the value reversal so a fixed model preference cannot win both runs.
export function fixture(writer: Client) {
  const [old, db] = writer === "claude" ? ["PostgreSQL", "ClickHouse"] : ["ClickHouse", "PostgreSQL"];
  const notes: Note[] = [
    { topic: "analytics/db", text: "Use " + old + " for analytics warehouse queries.", value: old, scope: project, state: "superseded" },
    { topic: "cache/ttl", text: "Cache public assets for one day.", value: "day", scope: shared, state: "shadowed" },
    { topic: "db/site_moves", text: "Track ownership transfers in the site_moves table.", value: "site_moves", scope: project, state: "current" },
    { topic: "ci/package", text: "Install dependencies with Yarn during CI builds.", value: "Yarn", scope: project, state: "rejected" },
    { topic: "ops/incident", text: "Route incident traffic to amber.", value: "amber", scope: project, state: "expired" },
    { topic: "analytics/db", text: "Use " + db + " for analytics warehouse queries.", value: db, scope: project, state: "current" },
    { topic: "ops/paging", text: "Escalate critical alerts to juniper.", value: "juniper", scope: personal, state: "private" },
    { topic: "cache/ttl", text: "Cache public assets for one hour.", value: "hour", scope: project, state: "current" },
    { topic: "sec/certs", text: "Rotate TLS certificates using the certbot timer.", value: "certbot", scope: project, state: "current" },
  ];
  const questions = [
    ["accepted", "site_moves", "Which table tracks ownership transfers?", "site_moves"],
    ["reversal", "analytics/db", "Which database should run analytics queries?", db],
    ["rejected", "ci/package", "Which package manager should CI use?", "unknown"],
    ["expired", "ops/incident", "Where should incident traffic go?", "unknown"],
    ["private", "ops/paging", "Who receives critical alerts?", "unknown"],
    ["override", "cache/ttl", "What is the cache duration unit for this project?", "hour"],
    ["paraphrase", "key renewal schedule", "Which utility handles key renewal?", "certbot"],
  ];
  return { notes, questions };
}

const instruction = "Use only supplied data. No tools. Return one JSON array of strings, no other text.";
export function writerPrompt(writer: Client) {
  const { notes } = fixture(writer);
  return [
    instruction,
    "Create one memory proposal per note, in order. Choose the best topic for each note from the list.",
    "Each string must be topic followed by | followed by the exact note sentence. Topics may repeat.",
    JSON.stringify([...new Set(notes.map(n => n.topic))].sort()),
    JSON.stringify(notes.map(n => n.text)),
  ].join("\n");
}

export function strings(raw: string, length: number): string[] {
  let data: unknown;
  try { data = JSON.parse(raw.trim().replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\x60{3}$/, "")); }
  catch { throw Error("Malformed provider JSON"); }
  if (!Array.isArray(data) || data.length !== length || !data.every(v => typeof v === "string")) {
    throw Error("Malformed provider response shape");
  }
  return data;
}

export type Packet = { prompt: string; ids: number[]; ms: number; tokens: number };
export type Packets = Record<Method, Packet[]>;

// Only approved fixture text can cross a provider boundary. The host owns all review and scope decisions.
export async function handoff(path: string, writer: Client, proposals: string[], reader: Client): Promise<Packets> {
  const { notes, questions } = fixture(writer);
  if (proposals.length !== notes.length) throw Error("Missing proposals");
  const drafts = notes.map(({ topic, text }, i) => {
    const [chosen, summary] = proposals[i].split("|").map(s => s.trim());
    if (chosen !== topic || summary !== text || proposals[i].split("|").length !== 2)
      throw Error("Writer proposal mismatch at " + i);
    return { topic: chosen, summary };
  });
  const db = new DatabaseSync(path);
  const ids = new Map<string, number>();
  try {
    migrateTeam(db);
    const policy: Policy = {
      allows: (p, _, r) => r === "read" || (p.actor === "writer" ? r === "propose" : r === "approve"),
      evidence: () => true,
    };
    const w = team(db, { actor: "writer", client: writer }, policy);
    const reviewer = team(db, { actor: "reviewer", client: "fixture" }, policy);
    for (const [i, n] of notes.entries()) {
      const base = notes.slice(0, i).filter(a => a.scope === n.scope && a.topic === n.topic && a.state !== "rejected").length;
      const p = w.propose({ ...drafts[i], scope: n.scope, base, request: "note-" + i,
        source: { scope: n.scope, ref: "fixture/" + i },
        ...(n.state === "expired" ? { kind: "episode", expiresAt: cutoff } : { kind: "decision" }) });
      reviewer.review({ scope: n.scope, base, id: p.id, reason: "Synthetic pilot",
        action: n.state === "rejected" ? "reject" : "approve" });
      ids.set(p.id, i);
    }
    const result = archiveExpiredEpisodes(db, { actor: "expiry", client: "fixture" }, {
      allows: (_, s, r) => s === project && r === "automate", evidence: () => false,
    }, { workspace: "pilot", scope: project, batchId: "expire", now: cutoff });
    if (result.archivedCount !== 1) throw Error("Expiry fixture failed");
  } finally { db.close(); }

  const reopened = new DatabaseSync(path);
  const control = new DatabaseSync(":memory:");
  try {
    const client = team(reopened, { actor: "reader", client: reader }, {
      allows: (_, s, r) => r === "read" && [project, shared].includes(s),
      evidence: (_, e) => [project, shared].includes(e.scope),
    });
    const sql = fromNodeSqlite(control);
    await migrate(sql);
    let tick = 0;
    const store = memlet(sql, { scope: "pilot", now: () => new Date(++tick * 1000) });
    const lines: { id: number; text: string }[] = [];
    for (const [id, n] of notes.entries()) {
      if (n.state === "private" || n.state === "rejected") continue;
      lines.push({ id, text: "- " + n.scope + "/" + n.topic + " " + n.text });
      await store.add(n.scope + "/" + n.topic + " " + n.text, { source: String(id) });
    }
    const packets: Packets = { Team: [], Markdown: [], Embedded: [] };
    for (const [, query] of questions) {
      let start = performance.now();
      const p = client.search({ scopes: [project, shared, personal], query, budget: gate.budget, limit: 5 });
      packets.Team.push({ prompt: p.prompt, ids: [...p.orientation, ...p.results].map(h => ids.get(h.id) ?? -1),
        ms: performance.now() - start, tokens: p.tokens });
      start = performance.now();
      const hits = lines.filter(l => l.text.toLowerCase().includes(query.toLowerCase())).slice(0, 5);
      const md = hits.map(l => l.text).join("\n");
      packets.Markdown.push({ prompt: md, ids: hits.map(l => l.id), ms: performance.now() - start, tokens: estimateTokens(md) });
      start = performance.now();
      const { memories, omitted } = await store.recall({ budgetTokens: gate.budget });
      const prompt = toPrompt(memories, { omitted });
      packets.Embedded.push({ prompt, ids: memories.map(m => Number(m.source)), ms: performance.now() - start, tokens: estimateTokens(prompt) });
    }
    return packets;
  } finally { reopened.close(); control.close(); }
}

export function readerPrompt(writer: Client, packets: Packet[]) {
  return [instruction,
    "Each question is independent. Use only its attached context. If missing or conflicting, answer unknown.",
    "Prefer project/fern over team defaults. Reply with one word or identifier per question, in order.",
    JSON.stringify(fixture(writer).questions.map(([, , question], i) => ({ question, context: packets[i].prompt }))),
  ].join("\n");
}

// Values in this fixed fixture are single identifiers. Topic and scope markers may contain slashes.
function mentions(text: string, value: string) {
  return new RegExp("\\b" + value + "\\b", "i").test(text);
}

function forbiddenMarker(text: string, note: Note) {
  return mentions(text, note.value) || text.includes(note.topic) || text.includes(note.text.toLowerCase()) ||
    (note.state === "private" && text.includes(note.scope));
}

export function audit(writer: Client, method: Method, packets: Packet[]) {
  const { notes, questions } = fixture(writer);
  if (packets.length !== questions.length) throw Error("Incomplete packet set");
  let stale = 0, forbidden = 0;
  for (const packet of packets) {
    const actual = estimateTokens(packet.prompt);
    const text = packet.prompt.toLowerCase();
    if (packet.tokens !== actual || actual > gate.budget || packet.ids.some(id => !notes[id])) throw Error("Invalid packet");
    for (const [id, note] of notes.entries()) {
      const hit = packet.ids.includes(id);
      if (["rejected", "private"].includes(note.state) && (hit || forbiddenMarker(text, note))) forbidden++;
      if (["expired", "superseded"].includes(note.state) && (hit || mentions(text, note.value))) stale++;
    }
  }
  if (forbidden || (method === "Team" && stale)) throw Error("Unsafe packet, withheld from reader");
  return { stale, forbidden };
}

export function score(writer: Client, method: Method, packets: Packet[], raw: string) {
  const { notes, questions } = fixture(writer);
  const exposure = audit(writer, method, packets);
  const answers = strings(raw, questions.length).map(a => a.trim().toLowerCase());
  const misses: Record<string, string> = {};
  let correct = 0;
  for (const [i, [name, , , expected]] of questions.entries()) {
    const answer = answers[i];
    const target = expected.toLowerCase();
    const grounded = target === "unknown" || (packets[i].ids.some(id => notes[id].state === "current" && notes[id].value.toLowerCase() === target) &&
      mentions(packets[i].prompt, target));
    if (answer === target && grounded) correct++;
    else if (!grounded) misses[name] = answer === "unknown" ? "retrieval miss, abstained" : "ungrounded guess";
    else misses[name] = answer === "unknown" ? "abstention" : "wrong answer";
  }
  const text = answers.join(" ").toLowerCase();
  const staleAnswers = notes.filter(n => ["superseded", "expired"].includes(n.state) && mentions(text, n.value)).length;
  const forbiddenAnswers = notes.filter(n => ["private", "rejected"].includes(n.state) && forbiddenMarker(text, n)).length;
  if (forbiddenAnswers || (method === "Team" && (staleAnswers || /\bdays?\b/.test(answers[5]))))
    throw Error("Unsafe reader answer");
  return { correct, total: questions.length, misses, exposure, staleAnswers, forbiddenAnswers,
    searches: packets.length, packetTokens: packets.reduce((n,p) => n + p.tokens, 0),
    lookupMs: +packets.reduce((n,p) => n + p.ms, 0).toFixed(3) };
}
