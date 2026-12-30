# ADR · Deletion ledger and recovery (`M4.5 G`, #44)

**Status:** Proposed for lead sign-off (gates M5 #21 and M6 #23 behind checkpoint #37).  
**Depends on:** [ADR-evidence-identity.md](ADR-evidence-identity.md) (#42) and [ADR-lifecycle-events.md](ADR-lifecycle-events.md) (#43).  
**Related:** #3, #21, #23, #32, #37, #43.

## Decision

Record every privileged purge in an **independently retained, opaque deletion ledger** using opaque workspace and record-generation IDs, a contiguous monotonic sequence per workspace, a durable committed frontier, hashed identifiers, and deletion time.

- **Zero sensitive or plaintext identity content in tombstones:** Never store summaries, topic names, evidence aliases/locators, paths, credentials, emails, or plaintext actor names in the ledger. Use SHA-256 hex digests (`scope_hash`, `actor_hash`, `confirmation_hash`) alongside opaque UUID/slug identifiers.
- **Generations prevent accidental deletion of recreated topics:** Every newly created topic incarnation receives an opaque `generation_id` (UUIDv4, carried across all its revisions and pending proposals). Purging deletes a specific `generation_id`. If an engineer later recreates the same `(scope, topic)`, it receives a **brand-new `generation_id`**, so replaying the old tombstone removes `gen-1` without touching `gen-2`.

## Additive schema sketch & backfill for populated databases (M5 migration)

Populated databases already contain rows in `team_topics` without `generation_id`. Migrate additively without rewriting existing tables:

1. `ALTER TABLE team_topics ADD COLUMN generation_id TEXT;`
2. Inside the same migration transaction, backfill one UUIDv4 `generation_id` per existing `(scope, topic)` across all its revisions and pending rows (`WHERE generation_id IS NULL`).
3. Create `CREATE INDEX IF NOT EXISTS team_topics_generation ON team_topics(generation_id);`.
4. Enforce non-null `generation_id` on all subsequent writes via application validation plus additive SQLite triggers:
   ```sql
   CREATE TRIGGER IF NOT EXISTS team_topics_require_gen_insert
   BEFORE INSERT ON team_topics WHEN new.generation_id IS NULL OR new.generation_id = ''
   BEGIN SELECT RAISE(ABORT, 'generation_id required'); END;

   CREATE TRIGGER IF NOT EXISTS team_topics_require_gen_update
   BEFORE UPDATE OF generation_id ON team_topics WHEN new.generation_id IS NULL OR new.generation_id = ''
   BEGIN SELECT RAISE(ABORT, 'generation_id required'); END;
   ```

Local purge outbox inside the main DB (`team_purge_outbox`), plus the independently retained ledger (`team_deletion_ledger`) and per-workspace frontier (`team_deletion_frontier`) on a separate retention/backup lifecycle:

```sql
CREATE TABLE IF NOT EXISTS team_purge_outbox (
  ledger_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL,
  generation_id TEXT NOT NULL UNIQUE,
  scope_hash TEXT NOT NULL,        -- SHA-256 hex of (workspace_id + ':' + scope)
  target_kind TEXT NOT NULL CHECK(target_kind IN ('topic_generation', 'scope')),
  purged_at INTEGER NOT NULL,
  actor_hash TEXT NOT NULL,        -- SHA-256 hex of (workspace_id + ':' + actor)
  confirmation_hash TEXT NOT NULL, -- SHA-256 hex of explicit confirmation token/target
  delivered_at INTEGER             -- NULL until acknowledged by independent ledger
);

-- Independent ledger store (separate backup/retention domain):
CREATE TABLE IF NOT EXISTS team_deletion_frontier (
  workspace_id TEXT PRIMARY KEY,
  oldest_retained_seq INTEGER NOT NULL,
  committed_frontier_seq INTEGER NOT NULL,
  restore_fence_epoch INTEGER NOT NULL DEFAULT 0
);
```

## Atomicity, scope-wide enumeration & durable outbox protocol

A privileged purge (`admin` right + explicit target + confirmation) runs:

1. **Dry run** (optional): returns affected row counts (`current`, `superseded`, `pending`, `rejected`, `evidenceBindings`, `lifecycleOutcomes`) without writing.
2. **Local atomic transaction (`atomic(db, true, ...)`):**
   - For a **topic purge**, target that topic's single `generation_id`.
   - For a **scope-wide purge**, enumerate **all existing `generation_id`s** in the target scope (covering `current`, `superseded`, `pending`, and `rejected` rows) and emit **one opaque tombstone per enumerated `generation_id`** with `target_kind = 'scope'`, shared `confirmation_hash`, and contiguous `ledger_seq`. Never emit a wildcard scope tombstone that could delete topics recreated later.
   - For each purged `generation_id`:
     - Delete all rows in `team_topics` matching `(scope, generation_id)` — FTS triggers remove searchable rows atomically.
     - Delete unreferenced `team_evidence_registry` bindings whose alias belongs to the purged generation and is not cited by any surviving revision (#42).
     - Delete matching rows in `team_lifecycle_outcomes` and `team_topic_watermarks` by `(workspace, generation_id)` (#43), then prune any parent `team_lifecycle_events` row with zero surviving outcome rows.
     - Insert the opaque tombstone row into `team_purge_outbox` (`delivered_at = NULL`, carrying the current `restore_fence_epoch`).
3. **Outbox relay with lost / reordered acknowledgment safety:**
   - Relays deliver pending entries in **ascending `ledger_seq` order** per workspace using idempotent upsert keyed by `(workspace_id, ledger_seq)` / `(workspace_id, generation_id)`.
   - The independent ledger rejects conflicting payloads for an already-committed `ledger_seq` (`ledger_conflict`), acknowledges identical duplicates idempotently, and advances `committed_frontier_seq` **strictly contiguously** (`seq === committed_frontier_seq + 1`). Out-of-order deliveries are held/retried without leaving holes in the committed frontier.
   - Lost acknowledgments simply trigger a safe replay of the same entry.
   - Set `delivered_at` once the independent ledger durably acknowledges `ledger_seq`. Do not report purge `"complete"` until acknowledged.

## Snapshot watermarks, contiguous coverage proof & fail-closed restore

Every backup snapshot records `snapshotId`, `workspaceId`, and `watermarkLedgerSeq = W` (highest `ledger_seq` guaranteed included in the snapshot).

When restoring a snapshot:

1. **Fence concurrent purges:** Atomically increment `restore_fence_epoch` on the independent ledger and read `F = committed_frontier_seq` and `O = oldest_retained_seq`. Any concurrent purge carrying an older fence epoch is rejected/retried after restore finishes; every purge committed before the fence has `ledger_seq <= F`.
2. **Verify lower bound & frontier:** Fail closed with `incomplete_deletion_ledger` if the ledger is unavailable, `O > W + 1`, or `F < W`.
3. **Prove contiguous coverage through `F`:** Fetch all entries for `workspaceId` with `W < ledger_seq <= F`.
   - Deduplicate identical `(ledger_seq, generation_id, scope_hash, target_kind, purged_at, actor_hash, confirmation_hash)` duplicates.
   - Reject conflicting payloads sharing the same `ledger_seq` with `ledger_conflict`.
   - Verify the deduplicated sequence set equals `[W + 1, W + 2, ..., F]` exactly:
     - Any missing intermediate sequence fails closed with `ledger_sequence_gap` (e.g., `W=10, F=13`, entries `[11, 13]` missing `12`).
     - Any missing tail sequence fails closed with `ledger_missing_tail` (e.g., `W=10, F=13`, entries `[11, 12]` missing `13`).
4. **Load snapshot into isolated staging DB** (traffic paused).
5. **Replay every tombstone** in ascending `ledger_seq` order: delete matching `generation_id` rows from `team_topics`, `team_lifecycle_outcomes`, `team_topic_watermarks`, orphaned `team_lifecycle_events`, and unreferenced `team_evidence_registry` bindings. Topics recreated later have distinct `generation_id`s and survive.
6. **Prevent local `AUTOINCREMENT` reuse:** Advance `sqlite_sequence` for `team_purge_outbox` to `max(local_seq, F)` **before** accepting writes, so the next purge allocates `F + 1` and never reuses a committed `ledger_seq` from an older snapshot.
7. **Run `rebuildTeamIndex(db)`** from surviving `status='current' AND availability='active'` rows.
8. **Verify zero surviving rows** match any replayed `generation_id` in `search`, `history`, `pending`, `export`, `team_evidence_registry`, and `team_lifecycle_outcomes`.
9. **Open reads/writes** only after step 8 passes.

### Ledger retention rule

Retain deletion ledger entries at least as long as the **oldest recoverable backup** plus a safety buffer (e.g., backup retention + 30 days). Once all backups older than `watermarkLedgerSeq` expire, older tombstones may be pruned.

## Logical removal vs. physical / external limits

- **Logical removal (immediate):** Purged generations vanish from `get`, `orient`, `search`, `history`, `listPending`, `pending`, `export`, and live indexes. They cannot be restored from live history.
- **SQLite file maintenance (not guaranteed physical erasure):** Deleting rows leaves bytes in freelist pages and FTS5 shadow segments. Running `INSERT INTO team_search(team_search) VALUES('optimize')`, `PRAGMA secure_delete = ON`, and `VACUUM` overwrites/compacts pages inside the SQLite database file, **but does not guarantee physical disk erasure** on copy-on-write filesystems, SSD wear-leveling blocks, WAL/journal remnants, OS caches, or historical backups.
- **Backups:** Historical snapshots retain pre-purge bytes until backup expiry; restore replays the verified contiguous deletion ledger before serving so purged data is never resurrected.
- **External source systems:** Purging Memlet never deletes external PRs, issues, or git commits in GitHub/source control.

Fixtures: [deletion-recovery.json](../../eval/team/fixtures/deletion-recovery.json) · SQLite contract model & tests: [team-deletion-spec.test.ts](../../test/team-deletion-spec.test.ts).
