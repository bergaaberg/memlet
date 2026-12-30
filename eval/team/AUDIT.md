# Memlet Team · M4 audit

**Decision — hold M5 implementation for [the M4.5 checkpoint](M4.5.md).** The installed package supports a reviewed handoff between independent clients on Node SQLite. Before splitting lifecycle work across contributors, resolve the audit findings and agree on how events identify a source, how they are authorized and ordered, and how deletions survive restore. The pilot still needs evidence from real agents.

Audited [ed2f375](https://github.com/bergaaberg/memlet/commit/ed2f3752b0663aa7a03890b3adf7a47f5e635e25) after PRs #25, #33, #34, #35 and #36 merged. Node 26.5.1 on macOS. [Epic #3](https://github.com/bergaaberg/memlet/issues/3) has 14 of 21 delivery stories closed. Investigations #26–32 are separate.

## Findings for the next delivery

1. **Pinned context can hide the exact decision.** In [search.ts](../../src/team/search.ts), pins consume the shared budget before results. With 12 long pins, the installed client saw both matching decisions. Adding a shorter 13th pin filled 1,481 of 1,500 estimated tokens and both exact results disappeared. No omission signal distinguished that response from a miss. The frozen benchmark has no pins. For #29/#31, reserve room for the best authorized exact hit when it fits by itself. Test the 12→13 transition, tiny budgets and deduplication. Keep the total budget fixed.
2. **A connection reset after a successful write needs a recovery path.** The audit lets the real HTTP handler commit, consumes its response and then simulates a fetch rejection with ECONNRESET. [workflow.ts](../../src/team/workflow.ts) reports unexpected_error with retryable false. The same authenticated client replayed the identical input and found exactly one pending proposal. The service preserves idempotency. The standard HTTP client needs an explicit mapping for known transient transport errors or documented reconciliation with the same key. Preserve cancellation and the conservative default for unknown failures. Add a test using the actual HTTP client, alongside the explicit transient-error fixture.
3. **Scope precedence remains a product decision.** The reader saw the team rule (one day) and project rule (one hour) for the same topic. With limit 1 and team first, only the team rule was returned. Scope names currently imply no precedence. For #29/#22, document caller ordering, test both orders and decide whether a scoped override must be explicit. Never infer access from the hierarchy.
4. **Paraphrase recall remains weak.** Exact and literal cases each scored 20/20, paraphrases 6/20. Retain the current 68-task baseline. Add independent cases for Norwegian identifiers, actual decision reversals, multiple matching scopes and pin pressure before choosing a tokenizer or semantic search.

The first three observations are diagnostics in [package-audit.ts](package-audit.ts). The script reports them without requiring problematic behavior to persist. Convert each chosen policy into a regression assertion when implementing the fix.

## Evidence by milestone

| Scope | Evidence | Remaining boundary |
| --- | --- | --- |
| M1 #4–6 | Optional package exports, additive schema, stable baseline and embedded compatibility tests | Node SQLite with FTS5 is the only verified Team backend |
| M2 #7–10 | Role checks, revocation, atomic race and rollback tests, reviewed restores and evidence redaction | Policy callbacks and credential issuance remain host responsibilities |
| M3 #11–13 | 46/60 positives at five, zero stale or forbidden hits, 0/8 negatives with hits, 67 maximum estimated tokens | Synthetic corpus, one permitted scope per actor |
| M4 #14–17 | Installed MCP proposed and replayed, installed CLI discovered and approved, HTTP read the correction after reopening SQLite and rebuilding FTS. Private scope stayed hidden. Reader evidence was redacted and revocation took effect. | Local test credentials and protocol clients. No live model or remote service |
| M5 #18–21 | Availability filtering is in place. Current reads exclude flagged rows. | Source events, expiry, export, purge and recovery remain open |
| M6 #22–24 | Local baseline and operator examples available | Cross-provider trials, runtime recovery and release decision remain open |

The repository gate passed 74/74 tests. The #36 walkthrough reported 11 service requests and 244 estimated **retrieval prompt** tokens. This excludes tool envelopes, generated text and model billing. At 10,000 topics, sample p95 was 0.033 ms for exact lookup, 0.055 ms for a rare term and 4.40 ms for a common term. FTS used 1,085,440 bytes. Reads caused zero SQLite changes. These are in-memory measurements, not service latency targets.

## M5 entry decisions

| Owner | Decision needed before implementation | Exit test |
| --- | --- | --- |
| Lead, #26/#30 | Map short same-scope evidence aliases to typed repository, source ID, path and revision metadata. Keep raw source metadata out of model prompts. | Two repositories share a PR number. Only the referenced topic changes. A long path and full commit ID round-trip without relaxing general secret checks. |
| Lead, #32 | Define trusted event authority, stable event IDs and ordering evidence. Define how pending proposals interact with invalidation. | A proposal-only actor cannot invalidate a decision. Replay, rename and late or incomparable revisions cannot silently replace newer verification. |
| #18–20 contributors | Implement transitions independently after the above contracts. Use an injected clock and bounded batches for expiry. | Exercise get, pins, lexical lookup, history, rebuild and restart for each transition, including concurrent edits. |
| Lead, #21/#23 | Agree on opaque deletion identifiers, snapshot watermark, retention and replay before accepting purge work. | Restore a pre-purge snapshot, replay subsequent deletions, rebuild indexes and prove deleted material stays absent without affecting another scope. Document backup and disk limits. |

## Reproduce

From the repository root with dependencies installed and loopback permitted, run the following on a clean checkout. Record the commit and Node version alongside results.

```sh
pnpm check
sh eval/team/audit.sh
```

The script runs the frozen evaluation, the scale test, an offline npm pack/install into a disposable consumer, and the workflow example. It uses synthetic data, a temporary database and localhost. It needs no live provider credentials and modifies no agent settings. Use `node eval/team/run.ts --details` to inspect individual misses. Compare observed outputs with this report before signing off a later revision.
