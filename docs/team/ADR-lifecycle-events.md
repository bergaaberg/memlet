# ADR · Trusted lifecycle events and ordering (`M4.5 F`, #43)

**Status:** Proposed for lead sign-off (gates M5 #18, #19, #20 behind checkpoint #37).  
**Depends on:** [ADR-evidence-identity.md](ADR-evidence-identity.md) (#42).  
**Related:** #3, #18, #19, #20, #32, #37, #44.

## Decision

Split automated lifecycle ingestion and human re-verification into **separate host operations with distinct authority**:

1. **`applyLifecycleEvent(principal, event)`** (automated ingestion):
   - Requires explicit `automate` grant on `event.scope`. Ordinary `read`, `propose`, and `approve` rights fail closed with `TeamError("missing")`.
   - Handles `issue_closed`, `pr_merged`, `reopened`, `file_changed`, `file_deleted`, `file_renamed`, and `episode_expired`.
   - Never exposed over MCP or the agent CLI.
2. **`reverifyTopic(principal, input)`** (human re-verification):
   - Requires `read` + `approve` on `input.scope` **AND** `policy.evidence(principal, { scope: input.scope, ref: input.freshEvidenceAlias }) === true`.
   - Automation-only principals (`automate` without `approve`) are denied with `TeamError("missing")`.
   - Human reviewers (`read` + `approve`, without `automate`) succeed.
   - Records `fresh_evidence_alias`, reviewer `actor`, `generation_id`, and `expected_revision` in the append-only lifecycle outcome + watermark tables **without rewriting** historical `team_topics.source_ref`, `author`, or `reviewer`.

## Event envelope, idempotent ledger & persisted watermarks (M5 additive schema sketch)

```ts
type AutomatedEventType =
  | "issue_closed"
  | "pr_merged"
  | "reopened"
  | "file_changed"
  | "file_deleted"
  | "file_renamed"
  | "episode_expired";

type OrderingEvidence =
  | { mode: "source_seq"; sequence: number }           // trusted monotonic counter from source
  | { mode: "git_ancestry"; rev: string; supersedesRev: string; verifiedAncestor: true }
  | { mode: "ambiguous"; rev: string };                // incomparable DAG / missing sequence
```

Envelope fields: `eventId`, `payloadHash` (SHA-256 of canonical event payload), `workspace`, `scope`, `eventType`, `sourceBinding` (`sourceType`, `repoId`, `sourceId?`, `path?`, `newPath?`, `newAlias?`), `ordering`, `observedAt` (epoch ms), `expectedRevision?`, and `reason` (short sanitized label — no raw webhook payloads or secrets).

```sql
-- Per-scope delivery ledger; payload_hash detects eventId reuse with mismatched payloads.
CREATE TABLE IF NOT EXISTS team_lifecycle_events (
  workspace TEXT NOT NULL,
  scope TEXT NOT NULL,
  event_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (workspace, scope, event_id)
);

-- Per-generation outcome ledger; coordinates directly with #52 generation-based purge.
CREATE TABLE IF NOT EXISTS team_lifecycle_outcomes (
  workspace TEXT NOT NULL,
  scope TEXT NOT NULL,
  event_id TEXT NOT NULL,
  generation_id TEXT NOT NULL,
  revision INTEGER,
  outcome TEXT NOT NULL,            -- 'applied' | 'stale' | 'needs_review' | 'noop'
  new_availability TEXT,            -- NULL when unchanged
  fresh_evidence_alias TEXT,        -- populated only by human reverifyTopic()
  PRIMARY KEY (workspace, scope, event_id, generation_id),
  FOREIGN KEY (workspace, scope, event_id) REFERENCES team_lifecycle_events(workspace, scope, event_id)
);
CREATE INDEX IF NOT EXISTS team_lifecycle_outcomes_gen ON team_lifecycle_outcomes(workspace, generation_id);

-- Persisted ordering watermarks per generation (survives restarts; deleted on #52 purge).
CREATE TABLE IF NOT EXISTS team_topic_watermarks (
  workspace TEXT NOT NULL,
  scope TEXT NOT NULL,
  generation_id TEXT NOT NULL,
  last_source_seq INTEGER NOT NULL DEFAULT 0,
  last_verified_rev TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace, scope, generation_id)
);

-- Binding-level invalidation watermarks (covers pending base=0 proposals with no current row yet).
CREATE TABLE IF NOT EXISTS team_evidence_watermarks (
  workspace TEXT NOT NULL,
  scope TEXT NOT NULL,
  alias TEXT NOT NULL,
  invalidated_seq INTEGER NOT NULL DEFAULT 0,
  invalidated_at INTEGER,
  PRIMARY KEY (workspace, scope, alias)
);
```

### Multi-scope & multi-topic delivery

- A single external source event (e.g., `gh:1001` PR `#17`) affecting two scopes (`project/fern` and `project/pine`) is delivered **separately per scope** using each scope's own same-scope alias (#42) and its own `(workspace, scope, event_id)` ledger row.
- Within one scope, a single event affecting multiple topics writes one row per affected `generation_id` in `team_lifecycle_outcomes` (never a single scalar `target_id`).
- **Event ID reuse guard:** Replaying `(workspace, scope, event_id)` with the **same `payload_hash`** returns the recorded prior outcomes with status `duplicate` (including after restart). Replaying `(workspace, scope, event_id)` with a **different `payload_hash`** fails closed with `TeamError("conflict")` — it never returns an unrelated prior outcome.
- **Coordination with #52 deletion recovery:** Purging `generation_id` removes its rows from `team_lifecycle_outcomes` and `team_topic_watermarks` using `(workspace, generation_id)`, then prunes any parent `team_lifecycle_events` row that has zero remaining outcome rows.

### Transaction flow (`applyLifecycleEvent`)

Every call executes inside one synchronous write transaction (`atomic(db, true, ...)`):
1. Verify `allows(principal, scope, "automate") === true` (fail closed with `TeamError("missing")`).
2. Check `(workspace, scope, event_id)` in `team_lifecycle_events`:
   - If present and `payload_hash` matches, return recorded outcomes as `duplicate`.
   - If present and `payload_hash` differs, throw `TeamError("conflict")`.
3. Resolve matching registry aliases exclusively through `team_evidence_registry` (#42) — orphaned legacy aliases are never matched.
4. For invalidation/change events, update `team_evidence_watermarks` for every matched alias (even if no current topic row exists yet).
5. Apply transitions to matching current topics using persisted `team_topic_watermarks`, update `team_topics.availability` (never modifying `status='current'` or `revision`), insert `team_lifecycle_events` + per-generation `team_lifecycle_outcomes` + updated watermarks, and commit. FTS triggers withdraw non-`active` rows automatically; `rebuildTeamIndex(db)` produces identical visibility.

### Freshness guard & stale pending proposals

Because availability changes leave `revision` unchanged, today's `base === current.revision` check alone is insufficient. `review(approve)` adds an explicit freshness guard inside its write transaction:
- Reject with `TeamError("conflict")` if `base > 0` and the current topic's `availability !== "active"` (the reviewer must re-verify or propose against fresh evidence).
- Reject with `TeamError("conflict")` if the proposal's bound evidence alias has an invalidation watermark in `team_evidence_watermarks` (covering **both `base > 0` and `base === 0`** where no current row exists yet).

Both transaction orders are atomic and yield a single current revision matching `rebuildTeamIndex(db)`:
- **Invalidation first → approval second** (`base = 1` or `base = 0`): `review(approve)` sees non-`active` current availability or the binding invalidation watermark and fails with `TeamError("conflict")`. The pending proposal remains `pending` (never silently activated or deleted).
- **Approval first → invalidation second** (`base = 1` or `base = 0`): `review(approve)` creates the current row (`rev = base + 1`, `active`); the subsequent invalidation immediately moves that current row to `invalidated` and withdraws it from search/FTS.

## Transition table

| Operation / Event | Target kinds | Precondition / ordering check | New `availability` | Notes |
| --- | --- | --- | --- | --- |
| `issue_closed` / `pr_merged` | `working` only | Matching `(repoId, sourceId)`; `decision`/`fact`/`procedure` stay `active`. Updates `team_evidence_watermarks`. | `invalidated` | Concurrent approval race covered for `base > 0` and `base === 0`. |
| `reopened` | `working` (currently `invalidated`) | Matching `(repoId, sourceId)`; `sequence > last_source_seq` (persisted). | `needs_review` | Requires human `reverifyTopic()` before returning to `active`. |
| `file_changed` / `file_deleted` | `procedure` | Matching `(repoId, path)`. Older `source_seq` or verified ancestor recorded `stale` and ignored. `ambiguous` flags `needs_review`. | `needs_review` | Never compares commit SHAs lexically. |
| `file_renamed` | `procedure` | Matching `(repoId, oldPath)`; mints new alias linking `prior_alias` (#42). | `needs_review` | Historical revision and old registry alias remain immutable. |
| `episode_expired` | `episode` with `expiresAt` | Injected clock: `expiresAt <= now()`. `expiresAt > now()` retained. Decisions never expire by age. | `archived` | Bounded resumable batches; withdrawn from reads/FTS. |
| `reverifyTopic` (human op) | `needs_review` or `invalidated` | `read` + `approve` + `policy.evidence` on `freshEvidenceAlias` + matching `expectedRevision`. **Automation-only denied.** | `active` | Appends fresh alias/reviewer/generation/revision outcome; historical provenance immutable. |
| Duplicate `(workspace, scope, eventId)` | Any | Same `payload_hash` → `duplicate` (unchanged). Different `payload_hash` → `conflict`. | Unchanged | Enforced durably across restarts. |

## Ordering rule (no lexical SHA comparison)

- Git commit SHAs are a DAG — **never** compare SHA strings with `<` / `>`.
- Accept automatic suppression as `stale` only with:
  - a trusted monotonic `source_seq` where `eventSeq <= last_source_seq` (persisted in `team_topic_watermarks`), **or**
  - verified git ancestry (`mode: "git_ancestry"`, `verifiedAncestor: true`) proving the event's commit is an ancestor of the topic's verified commit.
- If ordering evidence is missing or incomparable (`mode: "ambiguous"`), transition to `needs_review` — never silently keep stale instructions `active` and never silently drop the event.

Fixtures: [lifecycle-events.json](../../eval/team/fixtures/lifecycle-events.json) · Contract model & tests: [team-lifecycle-spec.test.ts](../../test/team-lifecycle-spec.test.ts).
