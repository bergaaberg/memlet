# ADR · Trusted lifecycle events and ordering (`M4.5 F`, #43)

**Status:** Proposed for lead sign-off (gates M5 #18, #19, #20 behind checkpoint #37).  
**Depends on:** [ADR-evidence-identity.md](ADR-evidence-identity.md) (#42).  
**Related:** #3, #18, #19, #20, #32, #37, #44.

## Decision

Ingest normalized lifecycle events only through a **trusted host operation** bound to a dedicated automation principal holding the explicit `automate` scope grant (additive right reserved for lifecycle handlers). Ordinary `read`, `propose`, and `approve` rights **never** authorize event ingestion. Event ingestion is never exposed over MCP or the agent CLI.

## Event envelope & idempotent ledger (M5 additive schema sketch)

```ts
type LifecycleEventType =
  | "issue_closed"
  | "pr_merged"
  | "reopened"
  | "file_changed"
  | "file_deleted"
  | "file_renamed"
  | "episode_expired"
  | "reverified";

type OrderingEvidence =
  | { mode: "source_seq"; sequence: number }           // trusted monotonic counter from source
  | { mode: "git_ancestry"; rev: string; supersedesRev: string; verifiedAncestor: true }
  | { mode: "ambiguous"; rev: string };                // incomparable DAG / missing sequence
```

Envelope fields: `eventId`, `workspace`, `scope`, `eventType`, `sourceBinding` (`sourceType`, `repoId`, `sourceId?`, `path?`, `newPath?`), `ordering`, `observedAt` (epoch ms), `expectedRevision?` (optimistic concurrency guard when targeting a specific revision), and `reason` (short sanitized label — no raw webhook payloads or secrets).

```sql
CREATE TABLE IF NOT EXISTS team_lifecycle_events (
  workspace TEXT NOT NULL,
  event_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  event_type TEXT NOT NULL,
  target_id TEXT,
  outcome TEXT NOT NULL, -- 'applied' | 'duplicate' | 'stale' | 'needs_review' | 'noop'
  actor TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (workspace, event_id)
);
```

Every transition executes inside one synchronous write transaction (`atomic(db, true, ...)`):
1. Verify `allows(principal, scope, "automate") === true` (fail closed with `TeamError("missing")`).
2. Check `(workspace, event_id)` in `team_lifecycle_events`: if present, return the recorded outcome immediately (idempotent replay).
3. Resolve matching current topics exclusively through `team_evidence_registry` (#42) — orphaned legacy aliases are never matched.
4. Apply the transition, update `team_topics.availability` (never modifying `status='current'` or `revision`), record the audit row in `team_lifecycle_events`, and commit. FTS triggers withdraw non-`active` rows automatically; `rebuildTeamIndex(db)` produces identical visibility.

### Interaction with pending proposals

Pending proposals (`status='pending'`) submitted **before** an invalidation event remain `pending` — they are never silently approved, activated, or deleted. Human review must inspect fresh evidence against the updated state before approving.

## Transition table

| Event | Target kinds | Precondition / ordering check | New `availability` | Notes |
| --- | --- | --- | --- | --- |
| `issue_closed` / `pr_merged` | `working` only | Matching `(repoId, sourceId)`; `decision`/`fact`/`procedure` referencing the same PR stay `active`. | `invalidated` | Concurrent `review(approve)` racing on the same `base` wins or loses atomically; never double-current. |
| `reopened` | `working` (currently `invalidated`) | Matching `(repoId, sourceId)`; newer sequence than invalidation. | `needs_review` | Requires fresh human confirmation before returning to `active`. |
| `file_changed` / `file_deleted` | `procedure` | Matching `(repoId, path)`. Late event (`sequence <= verifiedSeq` or verified older ancestor) is recorded `stale` and ignored. `ambiguous` ordering flags `needs_review`. | `needs_review` | Never orders commit SHAs lexically. |
| `file_renamed` | `procedure` | Matching `(repoId, oldPath)`; mints new alias linking `prior_alias` (#42). | `needs_review` | Leaves historical revision citing old alias immutable. |
| `episode_expired` | `episode` with explicit `expiresAt` | Injected clock: `expiresAt <= now()`. `expiresAt > now()` is retained. Decisions never expire by age or popularity. | `archived` | Runs in bounded resumable batches; archived rows disappear from reads/FTS. |
| `reverified` | `needs_review` or `invalidated` | Authorized **human reviewer** (`approve` right, never automation-only) supplies fresh evidence alias + `expectedRevision`. | `active` | Restores visibility atomically; history records trigger and reviewer. |
| Duplicate `eventId` | Any | Already in `team_lifecycle_events`. | Unchanged | Returns recorded prior outcome (`duplicate`). |

## Ordering rule (no lexical SHA comparison)

- Git commit SHAs are a DAG — **never** compare them lexically (`"a..." < "b..."` is invalid).
- Accept an automatic state change only when either:
  1. `ordering.mode === "source_seq"` with `sequence > lastAppliedSeq`, OR
  2. `ordering.mode === "git_ancestry"` with `verifiedAncestor === true` supplied by the trusted host.
- When ordering is `ambiguous` (concurrent branches, missing sequence, force-push, unverified graph), **never** automatically assert a new `active` value — flag `needs_review` and require human reconciliation.

## Injected clock & expiry boundary (#20)

- Pass `now?: () => number` into the lifecycle/maintenance host options (avoiding hardcoded `Date.now()`).
- Exact boundary: **`expiresAt <= now()` expires; `expiresAt > now()` stays `active`.**
- Only `kind === "episode"` with an explicit non-null `expiresAt` qualifies. `decision`, `procedure`, `fact`, and `working` are never expired by age.

## Restart & rebuild invariant

For every transition, `get`, `orient`, `search`, `history`, and `rebuildTeamIndex(db)` must produce identical visibility before and after closing and reopening the database.

Fixtures: [lifecycle-events.json](../../eval/team/fixtures/lifecycle-events.json) · Validator: [team-lifecycle-spec.test.ts](../../test/team-lifecycle-spec.test.ts).
