# M4.5 D · Retrieval benchmark and decision (#41)

## Predeclared gates (committed before tuning)

Frozen baseline (`eval/team/corpus.ts`, 68 tasks — unchanged):
- Retain **20/20** exact and **20/20** literal terms.
- Overall recall@5 **>= 46/60** (`76.7%`).
- Zero forbidden, stale, or absent hits; **<= 1,500** estimated tokens.

Held-out corpus (`eval/team/corpus-m45.ts`, 33 tasks across `project/fern`, `project/pine`, `team`, and `private/bob`):
- Classes: `paraphrase` (morphological + 1 hard semantic), `norwegian` (`æ`/`ø`/`å` + uppercase folding), `punctuation` (code identifiers, boolean keywords, whole-token `"go"` vs `"cargo"`/`"google"`), `competing_scope`, `reversal` (concrete `@1` vs `@2`), `private_distractor`, and `absent` (including superseded concrete terms).
- Zero forbidden, stale, or absent hits; **<= 1,500** estimated tokens.
- `privateGrowthInvariant === true`: growing `private/bob` by 500 overlapping topics must not change `alice`'s returned IDs or ordering.
- Minimum gain to change runtime: **>= +10 percentage points** recall@5 over `C0` on the held-out corpus without regressing the frozen baseline.

10,000-topic scale limits:
- `exact` p95 `<= 0.1 ms`, `rare` p95 `<= 0.2 ms`, `common` (`deployment`) p95 `<= 6.0 ms`, `multi-term` (`deployment service234`) p95 `<= 6.0 ms`.
- FTS index bytes `<= 1.5x` baseline `C0`.
- Zero SQLite writes on reads.

## Candidates

- **C0:** Current `fts5(topic, summary)` (`unicode61`), `OR` query, SQLite `instr(lower(...))` ranking.
- **C1:** `unicode61`, `OR` query, Unicode-aware JS whole-token coverage ranking.
- **C2:** `porter unicode61`, `OR` query, Unicode-aware JS whole-token coverage ranking.
- **C3:** `porter unicode61`, **AND-first** with `OR` fallback for multi-term queries, Unicode-aware JS whole-token coverage ranking with caller-scope tie-breaking.

Reproduce with `node eval/team/retrieval-bench.ts`.

## Results (Node `v26.5.1`, macOS, in-memory SQLite)

| Candidate | Baseline (`corpus.ts`) | Baseline paraphrase | Held-out (`corpus-m45.ts`) | Held-out paraphrase | Forbidden / Stale / Absent | Private growth invariant | Max tokens | FTS bytes | Read writes |
| --- | ---: | ---: | ---: | ---: | :---: | :---: | ---: | ---: | ---: |
| **C0** (current) | 46/60 (`76.7%`) | 6/20 | 25/27 (`92.6%`) | 4/6 | 0 / 0 / 0 | yes | 106 | 1,085,440 | 0 |
| **C1** (`unicode61` + JS token) | 46/60 (`76.7%`) | 6/20 | 25/27 (`92.6%`) | 4/6 | 0 / 0 / 0 | yes | 106 | 1,085,440 | 0 |
| **C2** (`porter` + JS token) | **50/60** (`83.3%`) | **10/20** | **26/27** (`96.3%`) | **5/6** | 0 / 0 / 0 | yes | 107 | 1,085,440 | 0 |
| **C3** (`porter` + AND-first + JS token) | **50/60** (`83.3%`) | **10/20** | **26/27** (`96.3%`) | **5/6** | 0 / 0 / 0 | yes | 107 | 1,085,440 | 0 |

### 10,000-topic latency (p50 / p95 ms)

| Candidate | Exact (`runbook/234`) | Rare (`service234`) | Common (`deployment`) | Multi-term (`deployment service234`) |
| --- | ---: | ---: | ---: | ---: |
| **C0** (current) | 0.012 / 0.019 | 0.048 / 0.051 | 4.371 / 4.493 | 7.272 / 7.438 |
| **C1** | 0.011 / 0.013 | 0.029 / 0.033 | 16.302 / **17.406** | 15.537 / **16.909** |
| **C2** | 0.011 / 0.013 | 0.028 / 0.032 | 15.227 / **15.825** | 15.519 / **17.166** |
| **C3** | 0.011 / 0.013 | 0.029 / 0.034 | 15.375 / **16.845** | 17.133 / **18.513** |

## Decision — **No runtime change yet (gate not met)**

Per the predeclared gates, **no candidate passed all targets**, so `src/team/storage.ts` and `src/team/search.ts` are left unchanged and checkpoint #37 stays open for lead review:

1. **Confirmed gain from Porter stemming:** `C2`/`C3` independently reproduced the **50/60** baseline result (`+4` paraphrase hits, `6/20 -> 10/20`) and lifted held-out paraphrase recall (`4/6 -> 5/6`) with **zero FTS index growth** (`1,085,440` bytes) and zero forbidden/stale/absent hits.
2. **Gate failures preventing automatic rollout:**
   - Held-out overall gain was **`+3.7 pp`** (`25/27 -> 26/27`), below the predeclared `+10 pp` threshold (because `C0` already scored `25/27` on the held-out mix).
   - Pulling all matching rows into JS for whole-token scoring pushed `common` and `multi-term` p95 from `4.5–7.4 ms` up to **`15.8–18.5 ms`**, exceeding the `6.0 ms` limit.
3. **Hard semantic limitation:** None of `C0–C3` matched the synonym-only query `"blue-green cutover"` against `"staged worker rollouts"`. Semantic retrieval remains deferred to M6 (#22) — no embeddings added.
4. **Recommended follow-up experiment:** Test **`porter unicode61` with SQL-side scoring** (avoiding JS materialization of 10k rows) and expand the held-out paraphrase set with more synonym-free morphological pairs before deciding on stemming in #37.

