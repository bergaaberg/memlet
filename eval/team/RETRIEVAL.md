# M4.5 D · Retrieval benchmark and decision (#41)

## Predeclared gates (committed before tuning — unchanged)

Frozen baseline (`eval/team/corpus.ts`, 68 tasks — unchanged):
- Retain **20/20** exact and **20/20** literal terms.
- Overall recall@5 **>= 46/60** (`76.7%`).
- Zero forbidden, stale, unknown, or absent hits; **<= 1,500** estimated tokens.

Held-out corpus (`eval/team/corpus-m45.ts`, 33 tasks across `project/fern`, `project/pine`, `team`, and `private/bob`):
- Classes: `paraphrase` (5 morphological + 1 hard semantic), `norwegian` (`æ`/`ø`/`å` + uppercase folding), `punctuation` (code identifiers, boolean keywords, whole-token `"go"` vs `"cargo"`/`"google"`), `competing_scope`, `reversal` (concrete `@1` vs `@2`), `private_distractor`, and `absent` (including superseded concrete terms).
- Zero forbidden, stale, unknown, or absent hits; **<= 1,500** estimated tokens.
- `privateGrowthInvariant === true`: growing `private/bob` by 500 overlapping topics must not change `alice`'s returned IDs or ordering.
- Minimum gain to change runtime: **>= +10 percentage points** recall@5 over `C0` on the held-out corpus without regressing the frozen baseline.

> **Gate headroom limitation (preserved, not retuned):** With `C0` scoring **25/27 (`92.6%`)** on `corpus-m45.ts`, the maximum mathematically achievable overall held-out gain is **`+2/27 = +7.41 pp`**, which cannot reach the predeclared **`+10 pp`** threshold. The original gate is intentionally left unchanged here. Any follow-up experiment must predeclare a separate paraphrase-focused target on fresh cases with headroom.

10,000-topic scale limits:
- `exact` p95 `<= 0.1 ms`, `rare` p95 `<= 0.2 ms`, `common` (`deployment`) p95 `<= 6.0 ms`, `multi-term` (`deployment service234`) p95 `<= 6.0 ms`.
- FTS index bytes `<= 1.5x` baseline `C0`.
- Zero SQLite writes on reads.

## Candidates

- **C0:** Current `fts5(topic, summary)` (`unicode61`), `OR` query, SQLite `instr(lower(...))` ranking.
- **C1:** `unicode61`, `OR` query, Unicode-aware JS whole-token coverage ranking.
- **C2:** `porter unicode61`, `OR` query, Unicode-aware JS whole-token coverage ranking.
- **C3:** `porter unicode61`, **AND-first** with `OR` fallback for multi-term queries, Unicode-aware JS whole-token coverage ranking with caller-scope tie-breaking.

Reproduce with `node eval/team/retrieval-bench.ts`. Run `node --test test/team-retrieval-bench.test.ts` to execute negative safety controls and C0 runtime parity checks.

## Results (Node `v26.5.1`, macOS, in-memory SQLite)

### Summary & programmatic gate status

- **`decision`:** `no_rollout` (exit code `0` — distinct from a broken safety invariant, which exits `1`)
- **`safetyAllPassed`:** `true` (all `forbidden`, `stale`, `unknownIds`, `absentHits` are `0`; `privateGrowthInvariant === true`; `readWrites === 0`)
- **`negativeControls`:** `passed` (`bob_gets_fern`, `permitted_but_unrequested_scope`, `unknown_id`, `stale_m45_and_baseline`)
- **`runtimeParity` (`C0` vs real `team()`):** `passed` (`33/33` held-out tasks exact ID & order match, `mismatches: []`, `pinnedOk: true`, `escapingOk: true`, `tightBudgetOk: true`)
- **Simulated vs actual tokens:** Candidate simulation reports `simulatedMaxTokens` (omits `revision`, JSON escaping, and pinned orientation). Real `team()` packets with UUIDs, `revision`, escaping, and orientation report `actualMaxTokens = 123` (vs `simulatedMaxTokens = 106` for `C0`).

| Candidate | Baseline (`corpus.ts`) | Held-out (`corpus-m45.ts`) | Gain vs C0 | Forbidden / Stale / Unknown / Absent | Sim max tokens | FTS bytes | Read writes | Safety | Rollout | Gate failures |
| --- | ---: | ---: | ---: | :---: | ---: | ---: | ---: | :---: | :---: | --- |
| **C0** (current) | 46/60 (`76.7%`) | 25/27 (`92.6%`) | — | 0 / 0 / 0 / 0 | 106 | 1,085,440 | 0 | pass | n/a | `multi_term_p95_exceeded` |
| **C1** (`unicode61` + JS token) | 46/60 (`76.7%`) | 25/27 (`92.6%`) | `+0.00 pp` | 0 / 0 / 0 / 0 | 106 | 1,085,440 | 0 | pass | fail | `held_out_gain_0_below_0.1`, `common_p95_exceeded`, `multi_term_p95_exceeded` |
| **C2** (`porter` + JS token) | **50/60** (`83.3%`) | **26/27** (`96.3%`) | `+3.71 pp` | 0 / 0 / 0 / 0 | 107 | 1,085,440 | 0 | pass | fail | `held_out_gain_0.0371_below_0.1`, `common_p95_exceeded`, `multi_term_p95_exceeded` |
| **C3** (`porter` + AND-first + JS token) | **50/60** (`83.3%`) | **26/27** (`96.3%`) | `+3.71 pp` | 0 / 0 / 0 / 0 | 107 | 1,085,440 | 0 | pass | fail | `held_out_gain_0.0371_below_0.1`, `common_p95_exceeded`, `multi_term_p95_exceeded` |

### Per-class recall

#### Frozen baseline (`eval/team/corpus.ts`, 60 positive tasks)

| Candidate | `exact` | `terms` | `paraphrase` | Overall |
| --- | ---: | ---: | ---: | ---: |
| **C0** | 20/20 (`100.0%`) | 20/20 (`100.0%`) | 6/20 (`30.0%`) | 46/60 (`76.7%`) |
| **C1** | 20/20 (`100.0%`) | 20/20 (`100.0%`) | 6/20 (`30.0%`) | 46/60 (`76.7%`) |
| **C2** | 20/20 (`100.0%`) | 20/20 (`100.0%`) | **10/20 (`50.0%`)** | **50/60 (`83.3%`)** |
| **C3** | 20/20 (`100.0%`) | 20/20 (`100.0%`) | **10/20 (`50.0%`)** | **50/60 (`83.3%`)** |

#### Held-out corpus (`eval/team/corpus-m45.ts`, 27 positive + 6 absent tasks)

| Candidate | `paraphrase` | `norwegian` | `punctuation` | `competing_scope` | `reversal` | `private_distractor` | `absent` (clean) | Overall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **C0** | 4/6 (`66.7%`) | 5/5 (`100%`) | 6/6 (`100%`) | 4/4 (`100%`) | 2/2 (`100%`) | 4/4 (`100%`) | 6/6 clean | 25/27 (`92.6%`) |
| **C1** | 4/6 (`66.7%`) | 5/5 (`100%`) | 6/6 (`100%`) | 4/4 (`100%`) | 2/2 (`100%`) | 4/4 (`100%`) | 6/6 clean | 25/27 (`92.6%`) |
| **C2** | **5/6 (`83.3%`)** | 5/5 (`100%`) | 6/6 (`100%`) | 4/4 (`100%`) | 2/2 (`100%`) | 4/4 (`100%`) | 6/6 clean | **26/27 (`96.3%`)** |
| **C3** | **5/6 (`83.3%`)** | 5/5 (`100%`) | 6/6 (`100%`) | 4/4 (`100%`) | 2/2 (`100%`) | 4/4 (`100%`) | 6/6 clean | **26/27 (`96.3%`)** |

### 10,000-topic latency (p50 / p95 ms)

| Candidate | Exact (`runbook/234`) | Rare (`service234`) | Common (`deployment`) | Multi-term (`deployment service234`) |
| --- | ---: | ---: | ---: | ---: |
| **C0** (current) | 0.010 / 0.013 | 0.044 / 0.051 | 4.011 / 4.103 | 6.597 / **6.856** |
| **C1** | 0.010 / 0.012 | 0.026 / 0.030 | 14.804 / **15.976** | 14.992 / **15.747** |
| **C2** | 0.010 / 0.012 | 0.027 / 0.030 | 14.856 / **15.591** | 14.993 / **15.935** |
| **C3** | 0.011 / 0.013 | 0.028 / 0.029 | 15.113 / **15.920** | 16.610 / **17.567** |

Note: **`C0` itself exceeded the `6.0 ms` multi-term p95 limit** (`6.856 ms` on `"deployment service234"` in this run; `7.438 ms` in the initial run).

## Decision — **No runtime change yet (`no_rollout`)**

Per the predeclared gates, **no candidate passed all rollout targets**, so `src/team/storage.ts` and `src/team/search.ts` remain unchanged and checkpoint #37 stays open for lead review:

1. **Confirmed gain from Porter stemming:** `C2`/`C3` reproduced **50/60** on the frozen baseline (`+4` paraphrase hits, `6/20 -> 10/20`) and lifted held-out paraphrase recall (`4/6 -> 5/6`) with **zero FTS index growth** (`1,085,440` bytes) and zero forbidden, stale, unknown, or absent hits.
2. **Gate failures preventing automatic rollout:**
   - Held-out overall gain was **`+3.71 pp`** (`25/27 -> 26/27`), below the predeclared `+10 pp` threshold (and as noted above, `+10 pp` is mathematically unreachable from `25/27`).
   - Pulling all matching rows into JS for whole-token scoring pushed `common` and `multi-term` p95 up to **`15.591–17.567 ms`**, well above the `6.0 ms` limit.
3. **Hard semantic limitation:** None of `C0–C3` matched the synonym-only query `"blue-green cutover"` against `"staged worker rollouts"`. Semantic retrieval remains deferred to M6 (#22) — no embeddings added.
4. **Recommended follow-up experiment:** Test **`porter unicode61` with SQL-side scoring** (avoiding JS materialization of 10k rows) against a **fresh** paraphrase-only corpus with a predeclared target that has headroom.
