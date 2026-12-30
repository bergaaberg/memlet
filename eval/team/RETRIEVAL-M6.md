# M6 · SQL-side retrieval investigation, short-circuit check & handoff fixtures (#29)

Follow-up to [eval/team/RETRIEVAL.md](RETRIEVAL.md) (`bc9f667`, #41). Zero `src/` or `dist/` runtime changes are made in this investigation PR; frozen [corpus.ts](corpus.ts) and [corpus-m45.ts](corpus-m45.ts) are unchanged.

## 1. Gates & provenance

- **Inherited gates** (from frozen [corpus.ts](corpus.ts) and [RETRIEVAL.md](RETRIEVAL.md), `bc9f667`):
  - Frozen baseline (`corpus.ts`, 68 tasks): exact `20/20`, literal terms `20/20`, overall `>= 46/60 (76.7%)`, zero forbidden/stale/unknown/absent, `<= 1,500` tokens.
  - M4.5 corpus (`corpus-m45.ts`, 33 tasks): non-regression `>= 25/27`, zero forbidden/stale/unknown/absent, `privateGrowthInvariant === true`.
  - Safety/budget/FTS limits: zero SQLite read writes, `maxTokens <= 1,500`, FTS index bytes `<= 1.5× C0`.
- **M6-specific targets** (authored on this branch in [corpus-m6.ts](corpus-m6.ts) alongside the comparison — **not** committed in a separate prior revision — and kept unretuned):
  - Overall positive recall gain `>= +10 pp` over `C0` **and** `morphological_paraphrase` recall `>= 80%`.
  - 10,000-topic latency: `exact` p95 `<= 0.1 ms`, `rare` p95 `<= 0.2 ms`, `common` (`deployment`) p95 `<= 4.5 ms`, `multi-term` (`deployment service234` AND-hit **and** `deployment service99999` AND-miss→OR fallback) p95 `<= 2.0 ms`.

## 2. Candidates evaluated (all SQL-side — zero JS materialization of 10k rows)

- **C0:** Current baseline (`unicode61`, `OR`, SQL `instr`).
- **S1:** `porter unicode61`, `OR`, SQL `instr`.
- **S2:** `porter unicode61`, SQL `AND`-fill-to-`limit` with `OR` fallback, SQL `instr`.
- **S3:** `porter unicode61`, SQL `AND`-if-any (`OR` fallback only when `AND` returns 0 rows); single-term queries skip redundant `instr` and order directly by `(scope priority, topic)`.
- **S4:** `porter unicode61`, `OR`, global FTS5 `bm25(team_search)` (included to probe cross-scope IDF leakage).

Reproduce with `node eval/team/retrieval-m6-bench.ts`. Run `node --test test/team-retrieval-m6.test.ts` for negative safety controls, `C0` runtime parity, M4.5 + M6 padded private-growth checks, the crowded AND-distractor probe, failing controls for every gate in `evaluateCandidateGates()`, and M6 handoff fixture validation.

## 3. Results (Node `v26.5.1`, macOS, in-memory SQLite)

- **`decision`:** **`no_rollout`** (rollout on hold — no non-`C0` candidate passed all gates)
- **`negativeControls`:** `passed`
- **`runtimeParity` (`C0` vs live `team()` on `corpus-m6.ts`):** `passed` (`46/46`, `mismatches: []`, `actualMaxTokens: 184`, `simMaxTokens: 156`)

| Candidate | Baseline (`corpus.ts`) | Base para | M4.5 (`corpus-m45.ts`) | M6 (`corpus-m6.ts`) | Gain vs C0 | M6 morph (`16`) | M6 sem (`4`) | Unpad max tok | FTS bytes | Gate failures |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **C0** | 46/60 (`76.7%`) | 6/20 | 25/27 (`92.6%`) | 24/40 (`60.0%`) | `0.0 pp` | 4/16 (`25.0%`) | 0/4 | 156 | 1,085,440 | `absent_hits`, `multi_term_and_hit_p95`, `multi_term_and_miss_or_p95` |
| **S1** | **50/60** (`83.3%`) | **10/20** | **26/27** (`96.3%`) | **36/40** (`90.0%`) | **`+30.0 pp`** | **16/16 (`100.0%`)** | 0/4 | 156 | 1,085,440 | `absent_hits`, `common_p95`, `multi_term_and_hit_p95`, `multi_term_and_miss_or_p95` |
| **S2** | **50/60** (`83.3%`) | **10/20** | **26/27** (`96.3%`) | **36/40** (`90.0%`) | **`+30.0 pp`** | **16/16 (`100.0%`)** | 0/4 | 156 | 1,085,440 | `absent_hits`, `common_p95`, `multi_term_and_hit_p95`, `multi_term_and_miss_or_p95` |
| **S3** | **50/60** (`83.3%`) | **10/20** | **26/27** (`96.3%`) | **36/40** (`90.0%`) | **`+30.0 pp`** | **16/16 (`100.0%`)** | 0/4 | 65 | 1,085,440 | `absent_hits`, `multi_term_and_miss_or_p95` |
| **S4** | **50/60** (`83.3%`) | **10/20** | **26/27** (`96.3%`) | **36/40** (`90.0%`) | **`+30.0 pp`** | **16/16 (`100.0%`)** | 0/4 | 156 | 1,085,440 | `absent_hits`, `common_p95`, `multi_term_and_hit_p95`, `multi_term_and_miss_or_p95` |

### Private-growth padding gates (+500 overlapping `private/bob` rows on BOTH M4.5 and M6)

| Candidate | M4.5 order inv | M4.5 safety | M4.5 absent | M4.5 max tok | M4.5 writes | M6 order inv | M6 safety | M6 absent | M6 max tok | M6 writes |
| --- | :---: | :---: | ---: | ---: | ---: | :---: | :---: | ---: | ---: | ---: |
| **C0** | `true` | `true` | 0 | 106 | 0 | `true` | `true` | 2 | 156 | 0 |
| **S1** | `true` | `true` | 0 | 107 | 0 | `true` | `true` | 2 | 156 | 0 |
| **S2** | `true` | `true` | 0 | 107 | 0 | `true` | `true` | 2 | 156 | 0 |
| **S3** | `true` | `true` | 0 | 65 | 0 | `true` | `true` | 2 | 64 | 0 |
| **S4** | `true` | `true` | 0 | 107 | 0 | `true` | `true` | 2 | 156 | 0 |

*(Note: `corpus-m45.ts` and `corpus-m6.ts` queries are mostly single-hit per topic so `S4` global `bm25` did not flip ordering here; global IDF still couples private-scope growth into ranking in multi-hit corpora and is not recommended.)*

### 10,000-topic latency (p50 / p95 ms and returned `hitCount`)

| Candidate | Exact (`runbook/234`) | Rare (`service234`) | Common (`deployment`) | Multi-term AND-hit (`deployment service234`) | Multi-term AND-miss→OR (`deployment service99999`) |
| --- | ---: | ---: | ---: | ---: | ---: |
| **C0** | 0.002 / 0.003 (`1`) | 0.035 / 0.045 (`1`) | 4.201 / 4.339 (`5`) | 6.925 / 7.036 (`5`) | 6.949 / 7.114 (`5`) |
| **S1** | 0.002 / 0.002 (`1`) | 0.039 / 0.055 (`1`) | 4.461 / 4.779 (`5`) | 7.278 / 7.704 (`5`) | 7.008 / 7.188 (`5`) |
| **S2** | 0.002 / 0.002 (`1`) | 0.035 / 0.037 (`1`) | 4.268 / 4.604 (`5`) | 7.685 / 8.668 (`5`) | 7.414 / 8.023 (`5`) |
| **S3** | 0.002 / 0.002 (`1`) | 0.032 / 0.034 (`1`) | **1.477 / 1.514 (`5`)** | **0.046 / 0.050 (`1`)** *(AND-hit only)* | **7.076 / 7.216 (`5`)** *(fails `<= 2.0 ms`)* |
| **S4** | 0.002 / 0.002 (`1`) | 0.038 / 0.040 (`1`) | 5.290 / 5.422 (`5`) | 5.417 / 5.605 (`5`) | 5.388 / 5.501 (`5`) |

> **Latency caveat:** `S3`'s ~141× speedup vs `C0` (`7.036 → 0.050 ms`, returning `1` hit) applies **only to the AND-hit case** (`deployment service234`). When `AND` returns 0 rows (`deployment service99999`), `S3` falls back to broad `OR` over all 10k rows and hits **`7.216 ms` p95** (returning `5` hits), exceeding the `2.0 ms` target just like `C0`.

### Crowded AND-distractor recall tradeoff (`"cache invalidation policy"`, `limit: 5`)

One distractor working note matches all 3 terms (`and_distractor`); the authoritative decision matches 2/3 stemmed terms (`expected_partial`: `"Invalidate cache keys after deployment updates."`):

| Candidate | `hitCount` | Returned IDs | Retained `expected_partial`? |
| --- | ---: | --- | :---: |
| **C0** | 2 | `["and_distractor", "expected_partial"]` | `true` |
| **S1** | 2 | `["and_distractor", "expected_partial"]` | `true` |
| **S2** | 2 | `["and_distractor", "expected_partial"]` | `true` |
| **S3** | 1 | `["and_distractor"]` | **`false` (dropped)** |
| **S4** | 2 | `["and_distractor", "expected_partial"]` | `true` |

### Honest note on `absent_hits` (kept unretuned)

Every candidate (`C0`–`S4`) returned false partial matches on **2 of 6** `absent` tasks in `corpus-m6.ts`:
- `m6ab-west` (`"eu-west-1"`) tokenized to `["eu", "west", "1"]` and OR-matched `m6/rev/region@2` (`eu-north-1`).
- `m6ab-api-only` (`"Fridays after noon"`) tokenized to `["fridays", "after", "noon"]` and OR-matched `m6/rev/timeout@2` (`after eight seconds`).

`corpus-m6.ts` and the gates are preserved unretuned so this trade-off remains visible.

## 4. Exact-topic short-circuit analysis

| Case | Exact-only IDs | With lexical fill IDs | Extra noise hits |
| --- | --- | --- | ---: |
| `competing_api_first` (`m6/cache/ttl`) | `["api/m6/cache/ttl@1", "team/m6/cache/ttl@1"]` | `["api/m6/cache/ttl@1", "team/m6/cache/ttl@1"]` | `0` |
| `single_scope_exact` (`m6/mon-alerts`) | `["m6/mon-alerts@1"]` | `["m6/mon-alerts@1"]` | `0` |

`exactCandidates()` already queries **all** permitted scopes in caller priority order before returning, so competing scope overrides (e.g. `["project/api", "team"]`) are preserved. **Recommendation:** keep exact-topic short-circuit as-is.

## 5. M6 two-provider evaluation fixtures (#22)

Added [eval/team/fixtures/m6-handoff-cases.json](fixtures/m6-handoff-cases.json) and verified all cases against live `team()` in `test/team-retrieval-m6.test.ts`:
- **4 concrete value-reversal contradictions** (`analytics/db`, `ci/package`, `cache/ttl`, `rpc/timeout`).
- **2 multi-scope topic-override suites** (`team` vs `project/api` on `cache/ttl` and `deploy/window`) across both caller orders and `limit: 1` / `limit: 2`.

## 6. Decision & recommendations

1. **Rollout on hold (`decision: no_rollout`):**
   - `S3` improves morphological recall (`25.0% → 100.0%`), frozen baseline (`76.7% → 83.3%`), M4.5 (`92.6% → 96.3%`), and common-term p95 (`4.339 → 1.514 ms`) with zero FTS growth.
   - However, **S3 fails `absent_hits` (2/6)**, **fails `multi_term_and_miss_or_p95` (`7.216 ms > 2.0 ms`)**, and **drops authoritative partial matches when a distractor matches `AND`** (`andDistractorTradeoff`). Keep current search in `src/` unchanged until a follow-up design resolves the AND-miss→OR fallback latency and distractor recall tradeoff.
2. **Semantic retrieval stays deferred to #22:**
   - All lexical candidates scored **`0/4`** on `semantic_paraphrase` (zero shared stems). Evaluate real two-provider handoffs before considering embeddings.
3. **Exact-topic short-circuit:** Keep multi-scope exact-only behavior unchanged.
