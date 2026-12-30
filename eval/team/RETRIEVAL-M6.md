# M6 · SQL-side retrieval investigation, short-circuit check & handoff fixtures (#29)

Follow-up to [eval/team/RETRIEVAL.md](RETRIEVAL.md) (#41). Zero `src/` or `dist/` runtime changes are made in this investigation PR; frozen [corpus.ts](corpus.ts) and [corpus-m45.ts](corpus-m45.ts) are unchanged.

## 1. Predeclared gates (committed before running comparisons)

- **Frozen baseline ([corpus.ts](corpus.ts), 68 tasks):** exact `20/20`, literal terms `20/20`, overall `>= 46/60 (76.7%)`, zero forbidden/stale/unknown/absent, `<= 1,500` tokens.
- **M4.5 corpus ([corpus-m45.ts](corpus-m45.ts), 33 tasks):** non-regression `>= 25/27`, zero forbidden/stale/unknown/absent, `privateGrowthInvariant === true`.
- **Fresh M6 held-out corpus ([corpus-m6.ts](corpus-m6.ts), 46 tasks — 40 positive + 6 absent):**
  - Overall positive recall gain `>= +10 pp` over `C0` **and** `morphological_paraphrase` recall `>= 80%`.
  - Zero forbidden, stale, unknown, or absent hits; `<= 1,500` estimated tokens.
- **10,000-topic latency (separate gates):**
  - `exact` (`runbook/234`) p95 `<= 0.1 ms`
  - `rare` (`service234`) p95 `<= 0.2 ms`
  - `common` (`deployment`) p95 `<= 4.5 ms`
  - `multi-term` (`deployment service234`) p95 `<= 2.0 ms`
  - FTS index bytes `<= 1.5× C0`; zero SQLite writes on reads.

## 2. Candidates evaluated (all SQL-side — zero JS materialization of 10k rows)

- **C0:** Current baseline (`unicode61`, `OR`, SQL `instr`).
- **S1:** `porter unicode61`, `OR`, SQL `instr`.
- **S2:** `porter unicode61`, SQL `AND`-fill-to-`limit` with `OR` fallback, SQL `instr`.
- **S3:** `porter unicode61`, SQL `AND`-if-any (`OR` fallback only when `AND` returns 0 rows); single-term queries skip redundant `instr` and order directly by `(scope priority, topic)`.
- **S4:** `porter unicode61`, `OR`, global FTS5 `bm25(team_search)` (included to probe cross-scope IDF leakage).

Reproduce with `node eval/team/retrieval-m6-bench.ts`. Run `node --test test/team-retrieval-m6.test.ts` for negative safety controls, `C0` runtime parity, `privateGrowthInvariant`, and M6 handoff fixture validation.

## 3. Results (Node `v26.5.1`, macOS, in-memory SQLite)

- **`negativeControls`:** `passed`
- **`runtimeParity` (`C0` vs live `team()` on `corpus-m6.ts`):** `passed` (`46/46`, `mismatches: []`, `actualMaxTokens: 184`, `simMaxTokens: 156`)
- **`privateGrowthInvariant` (+500 overlapping `private/bob` rows):** `true` for `C0`, `S1`, `S2`, `S3`, and `S4` *(note: `corpus-m6.ts` queries are mostly single-hit per topic so `S4` did not flip ordering here; global `bm25` still carries cross-scope IDF coupling risk in multi-hit corpora and is not recommended)*.

| Candidate | Baseline (`corpus.ts`) | Base paraphrase | M4.5 (`corpus-m45.ts`) | M6 (`corpus-m6.ts`) | Gain vs C0 | M6 morph (`16`) | M6 semantic (`4`) | FTS bytes | Gate failures |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **C0** | 46/60 (`76.7%`) | 6/20 | 25/27 (`92.6%`) | 24/40 (`60.0%`) | `0.0 pp` | 4/16 (`25.0%`) | 0/4 | 1,085,440 | `absent_hits`, `multi_term_p95` |
| **S1** | **50/60** (`83.3%`) | **10/20** | **26/27** (`96.3%`) | **36/40** (`90.0%`) | **`+30.0 pp`** | **16/16 (`100.0%`)** | 0/4 | 1,085,440 | `absent_hits`, `multi_term_p95` |
| **S2** | **50/60** (`83.3%`) | **10/20** | **26/27** (`96.3%`) | **36/40** (`90.0%`) | **`+30.0 pp`** | **16/16 (`100.0%`)** | 0/4 | 1,085,440 | `absent_hits`, `multi_term_p95` |
| **S3** | **50/60** (`83.3%`) | **10/20** | **26/27** (`96.3%`) | **36/40** (`90.0%`) | **`+30.0 pp`** | **16/16 (`100.0%`)** | 0/4 | 1,085,440 | `absent_hits` |
| **S4** | **50/60** (`83.3%`) | **10/20** | **26/27** (`96.3%`) | **36/40** (`90.0%`) | **`+30.0 pp`** | **16/16 (`100.0%`)** | 0/4 | 1,085,440 | `absent_hits`, `common_p95`, `multi_term_p95` |

### 10,000-topic latency (p50 / p95 ms — `common` and `multi-term` reported separately)

| Candidate | Exact (`runbook/234`) | Rare (`service234`) | Common (`deployment`) | Multi-term (`deployment service234`) |
| --- | ---: | ---: | ---: | ---: |
| **C0** | 0.002 / 0.003 | 0.035 / 0.040 | 4.207 / 4.299 | 6.897 / 7.117 |
| **S1** | 0.002 / 0.002 | 0.037 / 0.039 | 4.215 / 4.291 | 6.963 / 7.105 |
| **S2** | 0.002 / 0.002 | 0.035 / 0.040 | 4.213 / 4.331 | 7.205 / 7.342 |
| **S3** | 0.002 / 0.002 | 0.033 / 0.037 | **1.450 / 1.504** | **0.047 / 0.066** |
| **S4** | 0.002 / 0.002 | 0.036 / 0.040 | 5.289 / 5.410 | 5.442 / 5.539 |

### Honest note on `absent_hits` (kept unretuned)

Every candidate (`C0`–`S4`) returned false partial matches on **2 of 6** `absent` tasks in `corpus-m6.ts`:
- `m6ab-west` (`"eu-west-1"`) tokenized to `["eu", "west", "1"]` and OR-matched `m6/rev/region@2` (`eu-north-1`).
- `m6ab-api-only` (`"Fridays after noon"`) tokenized to `["fridays", "after", "noon"]` and OR-matched `m6/rev/timeout@2` (`after eight seconds`).

This exposes a real limitation of `OR` fallback on multi-term absent queries (including under `S3`'s `AND`-if-any fallback): when zero rows match all terms, falling back to `OR` can surface unrelated records sharing a common token (`"eu"`, `"1"`, `"after"`). We leave `corpus-m6.ts` and the predeclared gate unretuned so the trade-off stays visible.

## 4. Exact-topic short-circuit analysis

| Case | Exact-only IDs | With lexical fill IDs | Extra noise hits |
| --- | --- | --- | ---: |
| `competing_api_first` (`m6/cache/ttl`) | `["api/m6/cache/ttl@1", "team/m6/cache/ttl@1"]` | `["api/m6/cache/ttl@1", "team/m6/cache/ttl@1"]` | `0` |
| `single_scope_exact` (`m6/mon-alerts`) | `["m6/mon-alerts@1"]` | `["m6/mon-alerts@1"]` | `0` |

`exactCandidates()` already queries **all** permitted scopes in caller priority order before returning, so competing scope overrides (e.g. `["project/api", "team"]`) are already preserved. Dropping the short-circuit to fill remaining slots with lexical matches adds no benefit on exact topic lookups and risks injecting lower-relevance noise. **Recommendation:** keep exact-topic short-circuit as-is.

## 5. M6 two-provider evaluation fixtures (#22)

Added [eval/team/fixtures/m6-handoff-cases.json](fixtures/m6-handoff-cases.json) and verified all cases against live `team()` in `test/team-retrieval-m6.test.ts`:
- **4 concrete value-reversal contradictions** (`analytics/db`: PostgreSQL→ClickHouse, `ci/package`: Yarn→pnpm, `cache/ttl`: seven days→one hour, `rpc/timeout`: thirty seconds→eight seconds), confirming active values appear and superseded strings never leak.
- **2 multi-scope topic-override suites** (`team` vs `project/api` on `cache/ttl` and `deploy/window`) across both caller orders and `limit: 1` / `limit: 2`.

## 6. Conclusions & recommendations

1. **Follow-up runtime PR for `S3` (`porter unicode61` + SQL `AND`-if-any + single-term fast path):**
   - `S3` delivered **`+30.0 pp`** on `corpus-m6.ts` (`60.0% → 90.0%`, morphological `25.0% → 100.0%`), **`+6.7 pp`** on frozen `corpus.ts` (`76.7% → 83.3%`), **`+3.7 pp`** on `corpus-m45.ts` (`92.6% → 96.3%`), **0** FTS index growth, **2.9× faster** common-term p95 (`4.299 → 1.504 ms`), and **108× faster** multi-term p95 (`7.117 → 0.066 ms`).
   - It clears every recall, latency, index-size, and read-write gate **except** the two partial-OR `absent_hits` shared with `C0`. Recommend lead sign-off on a separate small runtime PR adopting `S3` (and deciding whether multi-term fallback should require `AND` only or stopword filtering for absent queries).
2. **Semantic retrieval stays deferred to #22:**
   - All lexical candidates scored **`0/4`** on `semantic_paraphrase` (zero shared stems), confirming stemming does not solve synonym-only retrieval. Evaluate real two-provider handoffs with `m6-handoff-cases.json` in `#22` before considering embeddings.
3. **Exact-topic short-circuit:** Keep multi-scope exact-only behavior unchanged.
