# Memlet Team · Release Candidate Evidence & Decision (#24)

**Recommendation: GO** for the Node 24+ SQLite `memlet/team` release candidate (controlled team pilot).

- **Epic #3 release criteria:** **4 / 4 PASS**
- **Open release blockers:** **0**
- **Integrated `origin/main` baseline:** `a621f41` (`133/133` tests prior to `#24`, Node `v26.5.1`, macOS)
- **Changes in #24 (PR `#60`, `docs/m6-pilot-guide-rc`):** Documentation, runnable pilot walkthrough, and offline integration tests (`test/team-pilot-guide.test.ts`, bringing total to `136/136`) — zero changes to `src/`, `dist/`, `package.json`, `eval/team/corpus.ts`, `eval/team/corpus-m45.ts`, or `eval/v01.ts`.
- **Decision owner:** `@bergaaberg`
- **Sign-off status:** Recommended **GO** — **pending** explicit lead sign-off on #24.

> **Release boundary:** Publishing packages (`package.json` version bump, git release tag) and deploying a hosted multi-user service remain separate work outside #24.

## 1. Epic #3 Release Criteria Scorecard

| # | Epic #3 criterion | Result | Evidence |
| --- | --- | :---: | --- |
| 1 | Two real agent clients from different providers complete the handoff and correction scenario without sharing conversation history. | **PASS** | [eval/team/PILOT.md](../../eval/team/PILOT.md) (`c634cf1` / `42e7bc5`, PR `#58`, `#22` closed). Codex (`gpt-6.3-astra`), Claude (`claude-opus-5-6`), and Agy (`gemini-4-neon-low`) completed all **6 directed pairs** across **21 fresh sessions** with synthetic notes only. Team scored **`36/42`** with **`0`** stale exposures/answers, **`0`** forbidden exposures/answers, and **`6/6`** clean abstentions on the missing paraphrase (vs Embedded `30/42` and Markdown `24/42`, each repeating the expired route 6 times). **Scope note:** `#22` drives `team()` in-process; installed HTTP, CLI, stdio MCP, and workflow transports are verified separately by [eval/team/audit.sh](../../eval/team/audit.sh), [eval/team/workflow-example.ts](../../eval/team/workflow-example.ts), and [eval/team/pilot-walkthrough.ts](../../eval/team/pilot-walkthrough.ts). |
| 2 | The frozen evaluation meets the M1 targets for useful recall, freshness, token cost and isolation. Report latency, storage and write cost. | **PASS** | [eval/team/RESULTS.md](../../eval/team/RESULTS.md) & fresh `node eval/team/run.ts` at `a621f41`: **`46/60` (`76.7%` ≥ 70%)**, exact `20/20`, literal `20/20`, paraphrase `6/20`, `0` stale, `0` forbidden, `0/8` absent hits, `44` mean / `67` max tokens (`≤ 1,500`), `0` read writes. Scale, storage, write, and latency metrics reported via `node eval/team/verify-runtime.ts` (see §5 below and [OPERATIONS.md](OPERATIONS.md) §5). M6 retrieval follow-up recorded as `decision: no_rollout` in [eval/team/RETRIEVAL-M6.md](../../eval/team/RETRIEVAL-M6.md) (`#29`). |
| 3 | A maintainer can inspect, correct, export, archive and purge knowledge. Revocation, concurrency, stale evidence and restart recovery have regression tests. | **PASS** | Full M2–M5 implementation and regression suites: `test/team.test.ts`, `test/team-http.test.ts`, `test/team-cli.test.ts`, `test/team-mcp.test.ts`, `test/team-workflow.test.ts`, `test/team-lifecycle.test.ts`, `test/team-procedure-lifecycle.test.ts`, `test/team-episode-expiry.test.ts`, `test/team-maintenance.test.ts`, `test/team-runtime-recovery.test.ts`, `test/team-pilot-guide.test.ts`, plus `eval/team/conformance.ts`, `eval/team/race.ts`, and `eval/team/verify-runtime.ts` (all passing `136/136` in `pnpm check`). Covers live revocation, 2-worker concurrent approval race (`["conflict", "current"]`), stale evidence/file changes, bounded resumable episode expiry, scoped export, explicit purge, opaque deletion-ledger replay, legacy pre-migration refusal, failed/aborted restore, and post-cutover `fenceEpoch` restart persistence. |
| 4 | Embedded consumers can upgrade without enabling the service. Publish setup, migration, limits and rollback guidance. | **PASS** | `node eval/team/verify-runtime.ts` scanned `dist/index.js` + `7` reachable modules: **`0`** imports of `team`/`./team`, **`0`** `team_*` tables created by embedded `memlet`, and D1/DO/`fromNodeSqlite`/no-FTS5 backends fail closed for Team with `TeamError("unsupported")` and zero DDL. Setup, migration, limits, recovery, and rollback guidance published in [README.md](../../README.md), [TEAM.md](../../TEAM.md), [PILOT-GUIDE.md](PILOT-GUIDE.md), and [OPERATIONS.md](OPERATIONS.md). |

## 2. Open Blockers & Issue Triage

**Open release blockers: None (`0`).**

All 6 remaining open issues and the 8 closed M5/M6/investigation issues on `bergaaberg/memlet` are accounted for below:

| Issue | Category | Status / Disposition |
| --- | --- | --- |
| `#18` | M5 · Tracker events | **Closed** — delivered on `main` (PR `#53`, `869a346`). |
| `#19` | M5 · Procedure events & `reverifyTopic` | **Closed** — delivered on `main` (PR `#54`, `a99da18`). |
| `#20` | M5 · Bounded episode expiry | **Closed** — delivered on `main` (PR `#55`, `cc04220`). |
| `#21` | M5 · Export, purge & deletion ledger | **Closed** — delivered on `main` (PR `#56`, `5b0f56e`). |
| `#23` | M6 · Runtime matrix & recovery runbook | **Closed** — delivered on `main` (PR `#57`, `e41c34a`). |
| `#29` | M6 · SQL-side retrieval investigation | **Closed** — delivered on `main` (PR `#59`, `a621f41`, `decision: no_rollout`). Follow-up retrieval work separated (§6). |
| `#26` | Investigation · Status CHECK & evidence limits | **Closed** — resolved in M4.5/M5 (`availability`, `team_evidence_registry`, `expires_at`, deletion ledger). |
| `#32` | Investigation · M5 automation, clock, ordering, purge | **Closed** — resolved in M4.5/M5 (`atomic()` rollback guard, injected `now`, `automate` right, revision ordering, opaque tombstones & physical erasure docs). |
| `#27` | Investigation · Pending queue, async policy, pins | **Open** (non-blocking) — core gaps resolved (`listPending`, per-request async HTTP auth, transient recovery). Dynamic DB-backed `pins` deferred as optional enhancement (§6). |
| `#28` | Investigation · Durable Objects adapter | **Open** (non-blocking) — deferred to separate post-RC Cloudflare Durable Objects track (§6). |
| `#30` | Investigation · `looksSecret()` & pending cap | **Open** (non-blocking) — core gaps resolved (UUID `requestKey`, 100 pending cap, credential-bound `actor`+`client`, evidence registry). 32+ char unbroken `snake_case`/`kebab-case` heuristic documented as known limitation (§4). |
| `#31` | Investigation · Search scoring, XML escaping, conformance | **Open** (non-blocking) — core gaps resolved (`\u003c`/`\u003e` escaping, expanded conformance, pin reservation `#39`, scope precedence `#38`, exact short-circuit verified `#29`). ASCII-only `lower()` / substring `instr()` and minimal `Hit` shape documented as known limitations (§4). |
| `#24` | M6 · Pilot guide & release decision | **Open** — this PR (`#60`). |
| `#3` | Parent Epic | **Open** — closes upon lead sign-off after `#24`. |

## 3. Linked Documentation & Evidence

- **Guides & Contracts:** [PILOT-GUIDE.md](PILOT-GUIDE.md) · [OPERATIONS.md](OPERATIONS.md) · [TEAM.md](../../TEAM.md) · [README.md](../../README.md)
- **M4.5 ADRs:** [ADR-evidence-identity.md](ADR-evidence-identity.md) · [ADR-lifecycle-events.md](ADR-lifecycle-events.md) · [ADR-deletion-recovery.md](ADR-deletion-recovery.md)
- **Evaluations & Audits:** [eval/team/PILOT.md](../../eval/team/PILOT.md) · [eval/team/RESULTS.md](../../eval/team/RESULTS.md) · [eval/team/AUDIT.md](../../eval/team/AUDIT.md) · [eval/team/M4.5.md](../../eval/team/M4.5.md) · [eval/team/RETRIEVAL.md](../../eval/team/RETRIEVAL.md) · [eval/team/RETRIEVAL-M6.md](../../eval/team/RETRIEVAL-M6.md)
- **Runnable checks:** `eval/team/pilot-walkthrough.ts` · `eval/team/verify-runtime.ts` · `eval/team/audit.sh` · `eval/team/workflow-example.ts`

### Runtime & storage matrix summary

| Backend | `memlet/team` | Embedded `memlet` |
| --- | :---: | :---: |
| Node 24+ `DatabaseSync` + FTS5 (`DELETE`) | Supported (reference) | Supported |
| Node 24+ `DatabaseSync` + FTS5 (`WAL`) | Supported (recommended) | Supported |
| `memlet/team/http` over Node `DatabaseSync` (`WAL`) | Supported | — |
| Cloudflare D1 (`fromD1`) | Unsupported (fails closed, 0 DDL) | Supported |
| Cloudflare Durable Object SQL (`fromDurableObject`) | Unsupported (fails closed, 0 DDL) | Supported |
| Embedded wrapper (`fromNodeSqlite`) | Unsupported (fails closed, 0 DDL) | Supported |
| SQLite without FTS5 | Unsupported (fails closed, 0 DDL) | Supported |

See [OPERATIONS.md](OPERATIONS.md) §1 for full verification details.

## 4. Known Limitations

1. **Zero-overlap paraphrase misses:** Current lexical retrieval hits `46/60` (`6/20` paraphrases) on the frozen M1 corpus and `0/4` on M6 `semantic_paraphrase` tasks sharing no indexed stems. All three live readers abstained cleanly rather than hallucinating (`eval/team/PILOT.md`).
2. **Common/multi-term 10k latency & ASCII-only scoring:** At 10,000 topics (WAL), `common` (`deployment`) p95 is `4.872 ms` and `multi_term` (`deployment service234`) p95 is `7.781 ms` (vs exact `0.022 ms`, rare `0.060 ms`). SQLite's built-in `lower()` is ASCII-only and `instr()` matches substrings. M6 candidate `S3` remains `no_rollout` due to `absent_hits` (`2/6`), `multi_term` AND-miss→OR fallback latency (`7.216 ms`), and dropping authoritative partial matches when a distractor matches `AND`.
3. **`looksSecret()` heuristic false positives:** Unbroken 32+ character `snake_case` or `kebab-case` engineering identifiers in labels/summaries can still trigger `TeamError("invalid")` (UUIDs are allowed for `request` keys; structured git SHAs/paths are handled via `team_evidence_registry`).
4. **Single-authority Node SQLite only:** `memlet/team` targets one Node 24+ `DatabaseSync` authority per workspace with FTS5. D1 and Durable Objects remain unsupported for Team.
5. **Pilot transport split (#22 vs transport audit):** The live cross-provider pilot (`eval/team/PILOT.md`) drives `team()` in-process; installed HTTP/CLI/stdio MCP/workflow handoffs are exercised separately by `audit.sh`, `workflow-example.ts`, and `pilot-walkthrough.ts` (without a live model in the MCP loop).
6. **Physical disk erasure & external systems:** Logical purge is immediate across reads, history, queues, exports, and rebuilt FTS5 indexes, but SQLite compaction (`optimize`, `secure_delete`, `VACUUM`) does not guarantee physical disk erasure on CoW filesystems, SSD wear leveling, WAL remnants, OS caches, or historical backups. External source systems (PRs, issues, git commits) and local provider CLI histories are unaffected.
7. **Static per-instance `pins`:** Curated orientation `pins` are passed to `team()` at construction time; changing pins in a long-running HTTP host requires host reconfiguration/restart (`#27`).
8. **Pre-M5 binary & legacy snapshot rollback limits:** Never reconnect pre-M5 binaries once records have been withheld or purged. Pre-`generation_id` snapshots lacking their original durable `(scope, topic) → generation_id` migration mapping fail closed with `missing_generation_id_mapping` during restore ([OPERATIONS.md](OPERATIONS.md) §§3–4).

### Upgrade & rollback summary

- **Upgrade:** Embedded consumers need no action. For Team, pause writes, run `PRAGMA wal_checkpoint(TRUNCATE);`, record snapshot manifest `{ snapshotId, workspaceId, watermarkLedgerSeq, hasStableGenerationIds }`, run additive `migrateTeam(db)`, provision/retain the separate `migrateDeletionLedger(ledgerDb)` (`>= oldest backup + safety buffer`), and reload `activeFenceEpoch` from `team_deletion_frontier.restore_fence_epoch`.
- **Rollback:** Disable Team entry points and leave additive `team_*` tables intact (never reconnect pre-M5 binaries after withholding/purging).
- **Restore:** Follow [OPERATIONS.md](OPERATIONS.md) §3 (`beginRestore` → pre-migration provenance gate → `replayDeletionLedger` → verify zero resurrection → `cutoverRestore` → persist/reload `activeFenceEpoch` and pass `fenceEpoch` on every subsequent `purgeKnowledge()`).

## 5. Repository Gate & Verification Results (Node `v26.5.1`)

- **Integrated `origin/main` baseline (`a621f41`):** Predates `eval/team/pilot-walkthrough.ts` and `test/team-pilot-guide.test.ts` (3 tests); covers M1–M5, M4.5, `#22`, `#23`, and `#29` (`133/133` baseline tests).
- **Tested PR `#60` revision (`docs/m6-pilot-guide-rc`):** Exact PR head commit SHA recorded on PR `#60` (all `src/`, `dist/`, and corpus files identical to `a621f41`).

All commands below exited `0` cleanly on `docs/m6-pilot-guide-rc` (`2026-12-30`, macOS):

| Command | Result | Key observed output |
| --- | :---: | --- |
| `pnpm check` | **PASS** | `tsc --noEmit` clean; **`136 / 136`** tests passing (`0` fail, `0` skipped); `pnpm build` clean; `dist/` diff empty & no untracked files in `dist/`. |
| `sh eval/team/audit.sh` | **PASS** | `run.ts`: Team `46/60` (`76.7%`, `0` exact/terms misses, `14` paraphrase misses, `0` absent/forbidden/stale, `44` mean / `67` max tokens, `0.073 ms` p95). `scale.ts`: `114,185` seed changes, `4,763,648` B data+indexes, `1,085,440` B FTS, exact `0.014/0.028 ms`, rare `0.051/0.058 ms`, common `4.243/4.386 ms`. `package-audit.ts`: `PASS installed MCP replay, CLI review, correction, restart, rebuild, HTTP isolation, redaction and revocation`. `workflow-example.ts`: `totalTokens: 244`, `totalRequests: 11`, `replayDeduplicated: true`, `transientFailureRetried: true`, `rejectedVisibleToClientB: false`. |
| `node eval/team/verify-runtime.ts` | **PASS** | `DELETE`, `WAL`, `HTTP+WAL` all `pass`; races `["conflict", "current"]`; D1/DO/`fromNodeSqlite`/no-FTS5 all fail closed (`unsupported`, `ddlExecuted: false`); `deletionRecovery` all checks `pass` (`fixtureReplay`, `outboxReconciliation`, `failedCutoverRetry`, `abortedRestore`, `postCutoverFenceEpochRestart`, `legacyPreMigrationRefusal`, `scopePurgePreservesRecreation`); `embeddedIndependence`: `7` dist files scanned, `0` team imports, `0` team tables; `lifecycleWrites`: `propose: 1`, `approve: 9`, `reject: 1`, `trackerEvent: 12`, `fileEvent: 12`, `reverify: 11`, `archiveEpisode: 11`, `purgeTopic: 18`, `get/orient/search: 0`; 10k WAL: `5,861,376` B file (`4,759,552` B data+indexes, `1,085,440` B FTS), exact `0.016/0.021 ms`, rare `0.050/0.063 ms`, common `4.625/4.803 ms`, multi-term `7.341/7.536 ms`. |
| `node eval/team/pilot-walkthrough.ts` | **PASS** | `identities: ["ana", "ben"]`, `anaPrivateGetRevision: 1`, `anaPrivateSearchHits: 1`, `nonApproverReviewExitCode: 4`, `deniedGetExitCode: 4`, `deniedSearchHits: 0`, `currentRevision: 2`, `currentSummaryContainsClickHouse: true`, `oldSummaryAbsentFromCurrent: true`, `historyRevisions: [2, 1]`, `historyStatuses: ["current", "superseded"]`, `staleProposalExitCode: 5`, `restartedDb: true`, `readWrites: 0`, `maxTokens: 70`. |

## 6. Optional Follow-up Experiments (Separated from RC)

These items are explicitly **outside** the release candidate and do not block `#24`:

1. **Lexical ranking & common/multi-term latency (`#29`, `#31`):** Resolve AND-miss→OR fallback latency and crowded AND-distractor recall tradeoff (plus Unicode case-folding / whole-token scoring) before rolling out a replacement for current FTS5 search.
2. **Optional semantic / hybrid retrieval (`#22`, `#29`):** Evaluate embeddings only against the zero-overlap paraphrase misses, preserving the same scope, expiry, reversal, negative, and token gates.
3. **Cloudflare Durable Objects storage adapter (`#28`):** Add a synchronous `transactionSync` adapter seam and verify FTS5 capability probes inside DO SQLite.
4. **Live cross-provider end-to-end transport trial:** Optionally run real providers directly through `memlet-team-mcp` and `memlet-team` CLI (complementing the in-process `#22` pilot and offline `pilot-walkthrough.ts`).
5. **Operational ergonomics (`#27`, `#30`, `#31`):** DB-backed dynamic orientation `pins`, refined `looksSecret()` heuristic for 32+ char unbroken engineering identifiers, and optional `Hit.reviewed` freshness metadata.
6. **Package publishing & hosted deployment:** Bump `package.json` version, tag a git release, update downstream pins, and deploy any hosted service separately after lead sign-off.
