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
