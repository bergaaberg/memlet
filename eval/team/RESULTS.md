# Offline handoff baseline

Run `node eval/team/run.ts --details` on Node 24+ for expected and returned IDs, estimated tokens and milliseconds per case. No provider calls. Two actors each see one project. Each project has ten revised topics followed by 90 newer distractions. 60 positive queries and eight negatives. Recall@5 means the fraction of positives with the current ID in the first five. Stale and forbidden counts include the whole returned context.

Frozen gates before search implementation: recall@5 ≥70%, zero stale or forbidden hits, zero results for the eight absent questions, ≤1,500 estimated tokens including orientation and formatting. Latency is descriptive and machine-dependent.

| Baseline | Recall@5 | Stale | Forbidden | Absent with hits | Mean/max tokens | Sample p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Markdown literal substring, first five lines | 50% | 40 | 0 | 2 | 26/143 | 0.038 |
| Embedded newest-first | 0% | 0 | 0 | 8 | 1452/1452 | 0.267 |

Embedded ingests each historical sentence as a separate add. Its default cap excludes the last ten distractors per scope. Its budget drops the older target facts. Markdown scans permitted lines including old versions. Both baselines receive preselected scopes. The corpus deliberately stresses old decisions, not general coding quality or provider performance.

## M3 measurement

Node 26.5.1, in-memory SQLite, no pins. Team passes at 46/60 (76.7%). Exact topics and lexical questions each hit 20/20. Paraphrases hit 6/20. The 14 misses share no indexed token with the target. Zero stale or forbidden results and 0/8 absent questions with hits. Mean 44 estimated tokens, maximum 67, sample p95 0.082 ms. Orientation shares the same limit, covered separately with pinned topics in the tests.

Run `node eval/team/scale.ts` for a synthetic 10,000-topic scale check. One sample with 100 reads per query follows. This excludes network, disk sync and provider time.

| Query | p50 ms | p95 ms |
| --- | ---: | ---: |
| Exact runbook/234 | 0.013 | 0.025 |
| Rare term service234 | 0.046 | 0.057 |
| Common term deployment | 4.07 | 4.23 |

SQLite reported SEARCH team_topics USING INDEX team_current (scope=? AND topic=?). Data plus ordinary indexes occupied 3,633,152 bytes and FTS 1,085,440 bytes. 10,000 propose/approve pairs produced 114,185 SQLite total_changes including FTS housekeeping. Queries produced zero changes. Counts vary with SQLite builds and page layout. Common terms still require scoring all eligible matches. Broad semantic questions remain a candidate for the M6 experiment.
