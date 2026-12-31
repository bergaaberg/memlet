/**
 * What belongs in shared memory. Decisions, facts and procedures never expire, so a
 * one-off filed as one of them crowds every later read. Agents and reviewers are told the
 * rule below; oneOff() is the part that doesn't depend on them listening. It only knows
 * the plain markers of a one-off, so judging the rest stays with the reviewer.
 */
import type { TopicKind } from "./contract.ts";
export declare const DURABLE_RULE: string;
export declare const ONE_OFF_HINT = "Decisions, facts and procedures must outlive the task. Name the topic after a part of the system, put the ticket, pull request or commit in source only, drop words like today or for now, and state the lasting rule. If there is no lasting rule, propose nothing.";
/** Whether a lasting kind is used for something tied to one ticket, change or moment. */
export declare function oneOff({ kind, topic, summary }: {
    kind: TopicKind;
    topic: string;
    summary: string;
}): boolean;
export declare const EXPIRY_HINT = "An episode needs expires, a future date written YYYY-MM-DD; no other kind takes one. If it should be kept for good, it is a decision, fact or procedure.";
/**
 * A YYYY-MM-DD date as the start of that day in UTC, or null if it isn't a real, future one.
 * A date rather than a duration, so a retry sends the same value.
 */
export declare function parseExpires(value: string, now: number): number | null;
