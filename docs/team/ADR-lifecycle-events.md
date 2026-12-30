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
   - Validates that `freshEvidenceAlias` exists in `team_evidence_registry` for `(workspace, scope)` — rejects unregistered aliases with `TeamError("invalid")`.
   - Automation-only principals (`automate` without `approve`) are denied with `TeamError("missing")`.
   - Human reviewers (`read` + `approve`, without `automate`) succeed.
   - Records `fresh_evidence_alias`, reviewer `actor`, `generation_id`, and `expected_revision` in the append-only lifecycle outcome table, and persists **`effective_evidence_alias = freshEvidenceAlias`** and **`effective_evidence_revision = expectedRevision`** (plus updated `last_source_seq` / `last_verified_rev` when supplied) in `team_topic_watermarks` **without rewriting** historical `team_topics.source_ref`, `author`, or `reviewer`.
   - Subsequent automated events match against `(watermark.effective_evidence_revision === topic.revision && watermark.effective_evidence_alias) ? watermark.effective_evidence_alias : topic.source_ref`.
   - When `review(approve)` promotes a new revision `R + 1` citing `pending.source_ref`, it atomically replaces the watermark's `effective_evidence_alias = pending.source_ref`, `effective_evidence_revision = R + 1`, and resets `last_source_seq = pending.observedSourceSeq ?? 0` and `last_verified_rev = NULL` so the previous revision's verified alias never overrides or drives revision `R + 1`.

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

-- Persisted ordering watermarks and active verified alias per generation & revision (survives restarts; deleted on #52 purge).
CREATE TABLE IF NOT EXISTS team_topic_watermarks (
  workspace TEXT NOT NULL,
  scope TEXT NOT NULL,
  generation_id TEXT NOT NULL,
  effective_evidence_alias TEXT,    -- latest human-verified alias for effective_evidence_revision
  effective_evidence_revision INTEGER, -- revision to which effective_evidence_alias applies; replaced on new approval
  last_source_seq INTEGER NOT NULL DEFAULT 0,
  last_verified_rev TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace, scope, generation_id)
);

-- Kind- and ordering-scoped binding watermarks (covers base=0 pending proposals without blocking unaffected kinds).
CREATE TABLE IF NOT EXISTS team_evidence_watermarks (
  workspace TEXT NOT NULL,
  scope TEXT NOT NULL,
  alias TEXT NOT NULL,
  affected_kind TEXT NOT NULL CHECK(affected_kind IN ('working', 'procedure')),
  last_event_type TEXT NOT NULL,    -- advanced together with last_source_seq only when event_seq > last_source_seq
  last_source_seq INTEGER NOT NULL DEFAULT 0,
  retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN (0, 1)), -- sticky once file_deleted or file_renamed arrives
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace, scope, alias, affected_kind)
);
```

### Multi-scope & multi-topic delivery

- A single external source event (e.g., `gh:1001` PR `#17`) affecting two scopes (`project/fern` and `project/pine`) is delivered **separately per scope** using each scope's own same-scope alias (#42) and its own `(workspace, scope, event_id)` ledger row.
- Within one scope, a single event affecting multiple topics writes one row per affected `generation_id` in `team_lifecycle_outcomes` (never a single scalar `target_id`).
- **Event ID reuse guard:** Replaying `(workspace, scope, event_id)` with the **same `payload_hash`** returns the recorded prior outcomes with status `duplicate` (including after restart). Replaying `(workspace, scope, event_id)` with a **different `payload_hash`** fails closed with `TeamError("conflict")` — it never returns an unrelated prior outcome.
- **Coordination with #52 deletion recovery:** Purging `generation_id` removes its rows from `team_lifecycle_outcomes` and `team_topic_watermarks` using `(workspace, generation_id)`, prunes any parent `team_lifecycle_events` row with zero surviving outcome rows, and deletes orphaned `team_evidence_watermarks` rows whose `(workspace, scope, alias)` is no longer in the surviving alias closure.

### Transaction flow (`applyLifecycleEvent`)

Every call executes inside one synchronous write transaction (`atomic(db, true, ...)`):
1. Verify `allows(principal, scope, "automate") === true` (fail closed with `TeamError("missing")`).
2. Check `(workspace, scope, event_id)` in `team_lifecycle_events`:
   - If present and `payload_hash` matches, return recorded outcomes as `duplicate`.
   - If present and `payload_hash` differs, throw `TeamError("conflict")`.
3. Resolve matching registry aliases exclusively through `team_evidence_registry` (#42) — orphaned legacy aliases are never matched.
4. For `file_renamed`, mint the new registry alias linking `prior_alias = oldAlias` **even when zero current topic rows exist yet**.
5. Record kind-scoped `team_evidence_watermarks` for every matched alias **even when zero current topic rows exist yet**:
   - `pr_merged` / `issue_closed` → `affected_kind = 'working'`
   - `file_changed` / `file_deleted` / `file_renamed` → `affected_kind = 'procedure'`
   - **Ordered update rule:** Only advance `(last_event_type, last_source_seq)` **together** when `event_seq > last_source_seq` (a late event never overwrites a newer `last_event_type`). Set `retired = retired OR (event_type IN ('file_deleted', 'file_renamed'))` so retirement is **sticky** for that immutable alias.
6. Resolve each current topic's active binding as `effectiveAlias = (wm.effective_evidence_revision === topic.revision && wm.effective_evidence_alias) ? wm.effective_evidence_alias : topic.source_ref`.
7. Apply transitions using persisted `team_topic_watermarks`, update `team_topics.availability` (never modifying `status='current'` or `revision`), insert `team_lifecycle_events` + per-generation `team_lifecycle_outcomes` + updated watermarks, and commit. FTS triggers withdraw non-`active` rows automatically; `rebuildTeamIndex(db)` produces identical visibility.

### Freshness guard & stale pending proposals

Because availability changes leave `revision` unchanged, today's `base === current.revision` check alone is insufficient. `review(approve)` adds a **kind- and ordering-scoped** freshness guard inside its write transaction:
- Reject with `TeamError("conflict")` if `base > 0` and the current topic's `availability !== "active"`.
- Look up `team_evidence_watermarks` for `(workspace, scope, proposal.sourceRef, proposal.kind)`:
  - **Unaffected kinds are never blocked:** e.g., a `decision` or `fact` proposal citing a merged PR has no `'working'` watermark match and approves cleanly.
  - **Retired bindings (`wm.retired === 1`, set stickily by `file_renamed` or `file_deleted`):** reject with `TeamError("conflict")` regardless of `base`, later non-retirement events, or `observedSourceSeq` (including `base === 0` with no current row yet). Reviewer must propose or re-verify against fresh evidence (e.g., the newly minted alias).
  - **Ordering check (`pr_merged`, `issue_closed`, `file_changed`):** reject with `TeamError("conflict")` if `wm.last_source_seq > proposal.observedSourceSeq`. Proposals observed at `>= wm.last_source_seq` reflect the newer state and may be approved.
- **On successful approval of revision `R + 1`:** atomically replace `team_topic_watermarks` for the generation with `effective_evidence_alias = proposal.sourceRef`, `effective_evidence_revision = R + 1`, `last_source_seq = proposal.observedSourceSeq ?? 0`, and `last_verified_rev = NULL` so the new binding exclusively governs revision `R + 1`.

Both transaction orders are atomic and yield at most one current revision matching `rebuildTeamIndex(db)`:
- **Invalidation/rename first → approval second** (`base = 1` or `base = 0`): `review(approve)` sees non-`active` current availability or the matching kind/ordering/retired watermark and fails with `TeamError("conflict")`. The pending proposal remains `pending`.
- **Approval first → invalidation second** (`base = 1` or `base = 0`): `review(approve)` creates the current row (`rev = base + 1`, `active`); the subsequent invalidation immediately moves that current row to `invalidated` and withdraws it from search/FTS.

## Transition table

| Operation / Event | Target kinds | Precondition / ordering check | New `availability` | Notes |
| --- | --- | --- | --- | --- |
| `issue_closed` / `pr_merged` | `working` only | Matching `(repoId, sourceId)`; records `team_evidence_watermarks` for `affected_kind = 'working'` only. `decision`/`fact`/`procedure` stay `active` and remain approvable. | `invalidated` | Concurrent approval race covered for `base > 0` and `base === 0`. |
| `reopened` | `working` (currently `invalidated`) | Matching `(repoId, sourceId)`; `sequence > last_source_seq` (persisted). | `needs_review` | Requires human `reverifyTopic()` before returning to `active`. |
| `file_changed` / `file_deleted` | `procedure` | Matching `(repoId, path)`; records `team_evidence_watermarks` for `affected_kind = 'procedure'`. Older `source_seq` or verified ancestor recorded `stale` and ignored. `ambiguous` flags `needs_review`. | `needs_review` | Never compares commit SHAs lexically. |
| `file_renamed` | `procedure` | Matching `(repoId, oldPath)`; mints new alias linking `prior_alias` and records `file_renamed` watermark on old alias even with zero current rows. | `needs_review` | Historical revision and old registry alias remain immutable; blocks stale `base = 0` pending procedures citing old alias. |
| `episode_expired` | `episode` with `expiresAt` | Injected clock: `expiresAt <= now()`. `expiresAt > now()` retained. Decisions never expire by age. | `archived` | Bounded resumable batches; withdrawn from reads/FTS. |
| `reverifyTopic` (human op) | `needs_review` or `invalidated` | `read` + `approve` + `policy.evidence` on registered `freshEvidenceAlias` + matching `expectedRevision`. **Automation-only denied.** Unregistered alias rejected (`invalid`). | `active` | Persists `effective_evidence_alias` on watermark (used by subsequent events across restarts); historical provenance immutable. |
| Duplicate `(workspace, scope, eventId)` | Any | Same `payload_hash` → `duplicate` (unchanged). Different `payload_hash` → `conflict`. | Unchanged | Enforced durably across restarts. |

## Ordering rule (no lexical SHA comparison)

- Git commit SHAs are a DAG — **never** compare SHA strings with `<` / `>`.
- Accept automatic suppression as `stale` only with:
  - a trusted monotonic `source_seq` where `eventSeq <= last_source_seq` (persisted in `team_topic_watermarks`), **or**
  - verified git ancestry (`mode: "git_ancestry"`, `verifiedAncestor: true`) proving the event's commit is an ancestor of the topic's verified commit.
- If ordering evidence is missing or incomparable (`mode: "ambiguous"`), transition to `needs_review` — never silently keep stale instructions `active` and never silently drop the event.

Fixtures: [lifecycle-events.json](../../eval/team/fixtures/lifecycle-events.json) · Contract model & tests: [team-lifecycle-spec.test.ts](../../test/team-lifecycle-spec.test.ts).
