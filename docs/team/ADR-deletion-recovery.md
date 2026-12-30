# ADR · Deletion ledger and recovery (`M4.5 G`, #44)

**Status:** Proposed for lead sign-off (gates M5 #21 and M6 #23 behind checkpoint #37).  
**Depends on:** [ADR-evidence-identity.md](ADR-evidence-identity.md) (#42).  
**Related:** #3, #21, #23, #32, #37, #43.

## Decision

Record every privileged purge in an **independently retained, opaque deletion ledger** using workspace and record-generation IDs, a monotonic sequence, and deletion time.

- **Zero sensitive content in tombstones:** Never store summaries, topic names, evidence aliases/locators, paths, or credentials in the ledger.
- **Generations prevent accidental deletion of recreated topics:** Every newly created topic incarnation receives an opaque `generationId` (UUIDv4, carried across all its revisions and pending proposals). Purging deletes a specific `generationId`. If an engineer later recreates the same `(scope, topic)`, it receives a **brand-new `generationId`**, so replaying the old tombstone removes `gen-1` without touching `gen-2`.

## Additive schema sketch (M5 migration)

- Add `generation_id TEXT NOT NULL` (backfilled once per existing `(scope, topic)` during migration) to `team_topics`.
- Maintain a durable local outbox inside the main DB (`team_purge_outbox`) plus the **independently retained** deletion ledger store (`team_deletion_ledger` on separate backup/retention lifecycle):

```sql
CREATE TABLE IF NOT EXISTS team_purge_outbox (
  ledger_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  generation_id TEXT NOT NULL UNIQUE,
  scope_hash TEXT NOT NULL,        -- SHA-256 hex of (workspace_id + ':' + scope)
  target_kind TEXT NOT NULL CHECK(target_kind IN ('topic_generation', 'scope')),
  purged_at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  confirmation_hash TEXT NOT NULL, -- SHA-256 hex of explicit confirmation token/target
  delivered_at INTEGER             -- NULL until acknowledged by independent ledger
);
```

## Atomicity & durable outbox protocol

A privileged purge (`admin` right + explicit target + confirmation) runs:

1. **Dry run** (optional): returns affected row counts (`current`, `superseded`, `pending`, `rejected`, `evidenceBindings`) without writing.
2. **Local atomic transaction (`atomic(db, true, ...)`):**
   - Delete all rows in `team_topics` matching `(scope, generation_id)` — covering `pending`, `rejected`, `current`, and `superseded` revisions. FTS triggers remove searchable rows atomically.
   - Delete unreferenced `team_evidence_registry` bindings whose alias belongs to the purged generation and is not cited by any surviving revision (#42).
   - Delete associated rows in `team_lifecycle_events` referencing the purged generation (#43).
   - Insert the opaque tombstone row into `team_purge_outbox` (`delivered_at = NULL`).
3. **Outbox relay to independent deletion ledger:**
   - Idempotent upsert keyed by `(workspace_id, generation_id)` — duplicate deliveries and crash retries are safe.
   - Set `delivered_at` once the independent ledger durably acknowledges `ledger_seq`.
   - Operational alert / fail-closed gate: purge is not reported `"complete"` until the ledger acknowledges persistence.

## Snapshot watermarks & fail-closed restore

Every backup snapshot records:
- `snapshotId`
- `workspaceId`
- `watermarkLedgerSeq` (highest `ledger_seq` guaranteed included in the snapshot)

When restoring a snapshot:

1. **Refuse to serve (fail closed)** if the independent deletion ledger is unavailable, truncated, or its oldest retained sequence exceeds `watermarkLedgerSeq + 1` (incomplete coverage).
2. Load the snapshot into an isolated staging DB (traffic remains paused).
3. Fetch all ledger records with `workspace_id = snapshot.workspaceId AND ledger_seq > snapshot.watermarkLedgerSeq` in ascending `ledger_seq` order.
4. For each tombstone, delete all rows matching `generation_id` across `team_topics`, unreferenced `team_evidence_registry` bindings, and `team_lifecycle_events`. Any topic recreated later has a distinct `generation_id` and is **preserved**. Unrelated scopes are **preserved**.
5. Run `rebuildTeamIndex(db)` from surviving `status='current' AND availability='active'` rows.
6. Verify zero surviving rows match any replayed `generation_id` in `search`, `history`, or `export`.
7. Open reads/writes only after step 6 passes.

### Ledger retention rule

Retain deletion ledger entries at least as long as the **oldest recoverable backup** plus a safety buffer (e.g., backup retention + 30 days). Once all backups older than `watermarkLedgerSeq` expire, older tombstones may be pruned.

## Logical removal vs. physical / external limits

- **Logical removal (immediate):** Purged generations vanish from `get`, `orient`, `search`, `history`, `listPending`, `pending`, `export`, and live indexes. They cannot be restored from live history.
- **Residual SQLite pages:** Deleting rows leaves bytes in freelist pages and FTS5 shadow segments until `INSERT INTO team_search(team_search) VALUES('optimize')`, `PRAGMA secure_delete = ON`, and `VACUUM` run (documented in #23 runbook).
- **Backups:** Historical snapshots contain pre-purge bytes until backup expiry; restore replays the deletion ledger before serving so purged data is never resurrected.
- **External source systems:** Purging Memlet never deletes external PRs, issues, or git commits in GitHub/source control.

Fixtures: [deletion-recovery.json](../../eval/team/fixtures/deletion-recovery.json) · Validator: [team-deletion-spec.test.ts](../../test/team-deletion-spec.test.ts).
