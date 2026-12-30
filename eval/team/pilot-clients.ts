import type { Client } from "./pilot.ts";

export const models = { codex: "gpt-6.3-astra", claude: "claude-opus-5-6", agy: "gemini-4-neon-low" };

export function preflight(clients: Client[], run: (client: Client, args: string[]) => string) {
  for (const client of clients) {
    try {
      if (client === "codex") run(client, ["login", "status"]); // exits nonzero when signed out
      if (client === "claude" && JSON.parse(run(client, ["auth", "status", "--json"])).loggedIn !== true)
        throw Error();
      if (client === "agy" && !run(client, ["models"]).split("\n").some(line => line.split(/\s/)[0] === models.agy))
        throw Error();
    } catch {
      throw Error(client + " preflight failed. Check login and model access.");
    }
  }
}

function tokens(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw Error();
  return value;
}

export function parseSession(client: Client, raw: string) {
  try {
    let answer: unknown, inputTokens: number;
    if (client === "claude") {
      const r = JSON.parse(raw);
      if (r.is_error !== false || r.num_turns !== 1 || !Array.isArray(r.permission_denials) ||
          r.permission_denials.length || !r.modelUsage || !Object.hasOwn(r.modelUsage, models.claude)) throw Error();
      // Auxiliary models may also appear. Count the whole session's usage once.
      const u = r.usage;
      inputTokens = tokens(u.input_tokens) + tokens(u.cache_read_input_tokens ?? 0) + tokens(u.cache_creation_input_tokens ?? 0);
      answer = r.result;
    } else {
      const events = raw.trim().split("\n").map(line => JSON.parse(line));
      if (client === "codex") {
        if (events.some(e => e.type === "error" || e.type === "turn.failed" ||
            (e.type.startsWith("item.") && !["agent_message", "reasoning"].includes(e.item.type)))) throw Error();
        const replies = events.filter(e => e.type === "item.completed" && e.item.type === "agent_message");
        const turns = events.filter(e => e.type === "turn.completed");
        if (replies.length !== 1 || turns.length !== 1 || events.filter(e => e.type === "turn.started").length !== 1)
          throw Error();
        answer = replies[0].item.text;
        inputTokens = tokens(turns[0].usage.input_tokens);
      } else {
        if (events[0].init.model !== models.agy || events.at(-1).event !== "result" ||
            events.slice(1, -1).some(e => e.event !== "step_update" ||
              !["user_input", "agent_response"].includes(e.step_update.step_type))) throw Error();
        const r = events.at(-1).result;
        if (r.status !== "SUCCESS" || r.num_turns !== 1) throw Error();
        answer = r.response;
        inputTokens = tokens(r.usage.input_tokens);
      }
    }
    if (!Number.isSafeInteger(inputTokens) || inputTokens <= 0 || typeof answer !== "string" || !answer.trim()) throw Error();
    return { answer, inputTokens };
  } catch {
    throw Error(client + " returned unexpected session metadata or used tools.");
  }
}
