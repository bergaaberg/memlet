/**
 * What belongs in shared memory. Decisions, facts and procedures never expire, so a
 * one-off filed as one of them crowds every later read. Agents and reviewers are told the
 * rule below; oneOff() is the part that doesn't depend on them listening. It only knows
 * the plain markers of a one-off, so judging the rest stays with the reviewer.
 */
import type { TopicKind } from "./contract.ts";

export const DURABLE_RULE =
  "Propose only what will still shape work on other tasks months from now: how parts of the system fit together, boundaries and ownership, invariants, conventions, and technology choices with their reason. " +
  "Test: would someone on an unrelated task get something wrong without it? " +
  "Leave out one-off choices (a single fix, name, value, wording or style), progress, and what the code or pull request already records. Most tasks propose nothing. " +
  "Search first and revise the existing topic instead of adding a near-copy. State the general rule, not the change that led to it.";

export const ONE_OFF_HINT =
  "Decisions, facts and procedures must outlive the task. Name the topic after a part of the system, put the ticket, pull request or commit in source only, drop words like today or for now, and state the lasting rule. If there is no lasting rule, propose nothing.";

const DURABLE: ReadonlySet<TopicKind> = new Set(["decision", "fact", "procedure"]);

// A topic named after a ticket: pr/17, work/issue-62, fix/#41.
const TICKET_TOPIC = /(?:^|[/._:-])(?:pr|pull|issue|ticket|commit)[/._:#-]*\d+(?![a-z0-9])|#\d+/i;
// Dates are allowed: API and protocol versions look like them.
const ONE_OFF_TEXT: RegExp[] = [
  /\b(?:pr|pull request)\s*\d+\b/i,
  // Not a bare "issue 2": services issue tokens and tickets are kept 30 days.
  /\b(?:in|for|from|by|per|see|to|fix(?:es)?|closes?)\s+(?:issue|ticket)\s+\d+\b/i,
  /(?:^|[\s(])#\d+\b/,
  /\bcommit\s+[0-9a-f]{7,}\b/i,
  /\b(?:today|tomorrow|yesterday|for now)\b/i,
  /\b(?:this|next|last)\s+(?:week|sprint)\b/i,
  /\bthis\s+(?:pr|pull request|branch|commit|ticket)\b/i,
];

/** Whether a lasting kind is used for something tied to one ticket, change or moment. */
export function oneOff({ kind, topic, summary }: { kind: TopicKind; topic: string; summary: string }): boolean {
  return DURABLE.has(kind) && (TICKET_TOPIC.test(topic) || ONE_OFF_TEXT.some((re) => re.test(summary)));
}

export const EXPIRY_HINT =
  "An episode needs expires, a future date written YYYY-MM-DD; no other kind takes one. If it should be kept for good, it is a decision, fact or procedure.";

/**
 * A YYYY-MM-DD date as the start of that day in UTC, or null if it isn't a real, future one.
 * A date rather than a duration, so a retry sends the same value.
 */
export function parseExpires(value: string, now: number): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const at = Date.parse(`${value}T00:00:00.000Z`);
  // Some engines roll 2027-02-30 over to March.
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== value) return null;
  return at > now ? at : null;
}
