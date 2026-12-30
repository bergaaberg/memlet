# ADR · Deletion ledger and recovery (`M4.5 G`, #44)

**Status:** Proposed for lead sign-off (gates M5 #21 and M6 #23 behind checkpoint #37).  
**Depends on:** [ADR-evidence-identity.md](ADR-evidence-identity.md) (#42) and [ADR-lifecycle-events.md](ADR-lifecycle-events.md) (#43).  
**Related:** #3, #21, #23, #32, #37, #43.

## Decision

Record every privileged purge in an **independently retained, opaque deletion ledger** using opaque workspace and record-generation IDs, a contiguous monotonic sequence per workspace, a durable committed frontier with restore-in-progress exclusion, hashed identifiers, and deletion time.

- **Zero sensitive or plaintext identity content in tombstones:** Never store summaries, topic names, evidence aliases/locators, paths, credentials, emails, or plaintext actor names in the ledger. Use SHA-256 hex digests (`scope_hash`, `actor_hash`, `confirmation_hash`) alongside opaque UUID/slug identifiers.
- **Generations prevent accidental deletion of recreated topics:** Every newly created topic incarnation receives an opaque `generation_id` (UUIDv4, carried across all its revisions and pending proposals). Purging deletes a specific `generation_id`. If an engineer later recreates the same `(scope, topic)`, it receives a **brand-new `generation_id`**, so replaying the old tombstone removes `gen-1` without touching `gen-2`.

## Additive schema sketch & backfill for populated databases (M5 migration)

Populated databases already contain rows in `team_topics` without `generation_id`. Migrate additively without rewriting existing tables:

1. `ALTER TABLE team_topics ADD COLUMN generation_id TEXT;`
2. Inside the same migration transaction, backfill one UUIDv4 `generation_id` per existing `(scope, topic)` across all its revisions and pending rows (`WHERE generation_id IS NULL`), and record the mapping durably in backup/migration metadata if older snapshots may ever be restored.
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

> **Pre-generation-ID snapshots fail closed on restore:** Restoring a snapshot that predates stable `generation_id`s **MUST fail closed (`missing_generation_id_mapping`)** unless an explicit durable mapping from the original migration is supplied. Repeating a random UUID backfill during restore would mint unrelated IDs and miss existing deletion tombstones.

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
  fence_epoch INTEGER NOT NULL,    -- restore_fence_epoch observed when enqueuing
  delivered_at INTEGER             -- NULL until acknowledged by independent ledger
);

-- Independent ledger store (separate backup/retention domain):
CREATE TABLE IF NOT EXISTS team_deletion_frontier (
  workspace_id TEXT PRIMARY KEY,
  oldest_retained_seq INTEGER NOT NULL,
  committed_frontier_seq INTEGER NOT NULL,
  restore_fence_epoch INTEGER NOT NULL DEFAULT 0,
  restore_in_progress INTEGER NOT NULL DEFAULT 0 CHECK(restore_in_progress IN (0, 1)),
  active_restore_id TEXT           -- non-NULL while restore exclusion is held
);
```

## Atomicity, scope-wide enumeration & #50/#51 reference cleanup

`team_evidence_registry` (merged #50) has **no `generation_id` column** — aliases may be shared across multiple generations and carry a composite `FOREIGN KEY (workspace, scope, prior_alias) REFERENCES team_evidence_registry(workspace, scope, alias)`. Cleanup must therefore derive surviving aliases across all live references instead of assuming single-generation ownership.

A privileged purge (`admin` right + explicit target + confirmation) runs:

1. **Dry run** (optional): returns affected row counts (`current`, `superseded`, `pending`, `rejected`, `lifecycleOutcomes`, `unreferencedAliases`, `unreferencedWatermarks`) without writing.
2. **Local atomic transaction (`atomic(db, true, ...)`):**
   - For a **topic purge**, target that topic's single `generation_id`.
   - For a **scope-wide purge**, enumerate **all existing `generation_id`s** in the target scope (covering `current`, `superseded`, `pending`, and `rejected` rows) and emit **one opaque tombstone per enumerated `generation_id`** with `target_kind = 'scope'`, shared `confirmation_hash`, and contiguous `ledger_seq`. Never emit a wildcard scope tombstone that could delete topics recreated later.
   - For each purged `generation_id`:
     - Delete all rows in `team_topics` matching `(scope, generation_id)` — FTS triggers remove searchable rows atomically.
     - Delete matching rows in `team_lifecycle_outcomes` and `team_topic_watermarks` by `(workspace, generation_id)` (#43), then prune any parent `team_lifecycle_events` row with zero surviving outcome rows.
     - Insert the opaque tombstone row into `team_purge_outbox` (`delivered_at = NULL`, recording the current `restore_fence_epoch`).
   - **Derive surviving evidence aliases (recursive closure):**
     ```sql
     WITH RECURSIVE live_aliases(workspace, scope, alias) AS (
       SELECT :workspace, scope, source_ref FROM team_topics
       UNION
       SELECT workspace, scope, effective_evidence_alias FROM team_topic_watermarks
         WHERE effective_evidence_alias IS NOT NULL
       UNION
       SELECT workspace, scope, fresh_evidence_alias FROM team_lifecycle_outcomes
         WHERE fresh_evidence_alias IS NOT NULL
       UNION
       SELECT r.workspace, r.scope, r.prior_alias
         FROM team_evidence_registry r
         JOIN live_aliases l
           ON r.workspace = l.workspace AND r.scope = l.scope AND r.alias = l.alias
         WHERE r.prior_alias IS NOT NULL
     )
     ```
   - Delete `team_evidence_watermarks` rows whose `(workspace, scope, alias)` is not in `live_aliases`.
   - Delete unreferenced `team_evidence_registry` rows **leaf-first** (rows not in `live_aliases` and not referenced as a `prior_alias` by any remaining row, repeating until convergence) so `PRAGMA foreign_keys = ON` is always satisfied. Shared aliases and ancestors of surviving rename chains stay intact.
3. **Outbox relay with restore exclusion & lost/reordered acknowledgment safety:**
   - Relays deliver pending entries in **ascending `ledger_seq` order** per workspace using idempotent upsert keyed by `(workspace_id, ledger_seq)` / `(workspace_id, generation_id)`.
   - Replays of an already-committed entry (`ledger_seq <= committed_frontier_seq`) acknowledge idempotently if identical or fail closed with `ledger_conflict` if mismatched — **even during an active restore**.
   - New uncommitted allocations (`ledger_seq > committed_frontier_seq`):
     - Reject with `stale_restore_epoch` if `entry.fence_epoch < frontier.restore_fence_epoch` (stale outbox retry from before a restore fence).
     - Block/reject with `restore_in_progress` if `frontier.restore_in_progress = 1` (even if the purge carries the bumped epoch — prevents committing `F + 1` between frontier capture and cutover).
   - When idle and epoch matches, the ledger advances `committed_frontier_seq` **strictly contiguously** (`seq === committed_frontier_seq + 1`), holding/retrying out-of-order deliveries without leaving holes.
   - Set `delivered_at` once durably acknowledged. Do not report purge `"complete"` until acknowledged.

## Snapshot watermarks, durable restore exclusion & fail-closed restore

Every backup snapshot records `snapshotId`, `workspaceId`, and `watermarkLedgerSeq = W` (highest `ledger_seq` guaranteed included in the snapshot).

When restoring a snapshot:

1. **Acquire durable restore exclusion:** In a single transaction on `team_deletion_frontier`:
   - Require `restore_in_progress = 0` (fail if another restore is active).
   - Set `restore_in_progress = 1`, `active_restore_id = restoreId`, and increment `restore_fence_epoch`.
   - Read `F = committed_frontier_seq` and `O = oldest_retained_seq`.
   - While `restore_in_progress = 1`, **no new purge** (even carrying the new epoch) may commit `F + 1`.
2. **Validate snapshot generation metadata:** If the snapshot predates stable `generation_id`s and no durable migration mapping exists, abort (releasing `active_restore_id` while keeping staging offline) with `missing_generation_id_mapping`.
3. **Verify lower bound & frontier:** Fail closed with `incomplete_deletion_ledger` if the ledger is unavailable, `O > W + 1`, or `F < W`.
4. **Prove contiguous coverage through `F`:** Fetch all entries for `workspaceId` with `W < ledger_seq <= F`.
   - Deduplicate identical entries; reject conflicting payloads sharing the same `ledger_seq` with `ledger_conflict`.
   - Verify the deduplicated sequence set equals `[W + 1, W + 2, ..., F]` exactly:
     - Missing intermediate sequence → `ledger_sequence_gap`.
     - Missing tail sequence → `ledger_missing_tail`.
5. **Load snapshot into isolated staging DB** (`PRAGMA foreign_keys = ON`, traffic paused).
6. **Replay every tombstone** in ascending `ledger_seq` order: delete matching `generation_id` rows from `team_topics`, `team_lifecycle_outcomes`, `team_topic_watermarks`, prune orphaned `team_lifecycle_events`, delete orphaned `team_evidence_watermarks`, and delete unreferenced `team_evidence_registry` rows leaf-first via the `live_aliases` recursive closure. Topics recreated later have distinct `generation_id`s and survive.
7. **Reconcile populated `team_purge_outbox` rows before cutover (preserving old-writer fence):**
   - **Already-committed rows with lost ack (`ledger_seq <= F`, `delivered_at IS NULL`):** look up `ledger_seq` in `team_deletion_ledger`. If an identical payload exists, mark `delivered_at` locally (no duplicate allocation). If the payload differs, fail closed with `ledger_conflict` (catches diverged/deposed writers).
   - **Genuinely uncommitted rows (`ledger_seq > F`, `delivered_at IS NULL`):** verify contiguous alignment (`first uncommitted seq === F + 1`, no internal gaps; otherwise fail closed with `outbox_sequence_gap`), re-stamp `fence_epoch = E` (active restore epoch), and commit them in ascending order through the restore-authorized ledger commit (`active_restore_id = restoreId AND restore_in_progress = 1 AND fence_epoch = E`). This advances `committed_frontier_seq` contiguously from `F` → `F'`, marks `delivered_at` locally, preserves every deletion with zero skipped sequences, and updates the cutover target frontier to `F'`.
   - **Prevent local `AUTOINCREMENT` reuse:** Advance `sqlite_sequence` for `team_purge_outbox` to `max(local_max_seq, F')` **before** accepting writes (without inserting dummy tombstones), so the next post-cutover purge allocates `F' + 1` and commits cleanly without `out_of_order_seq`.
8. **Run `rebuildTeamIndex(db)`** from surviving `status='current' AND availability='active'` rows.
9. **Verify zero surviving rows** match any replayed `generation_id` in `search`, `history`, `pending`, `export`, `team_topic_watermarks`, and `team_lifecycle_outcomes`, and confirm all surviving `live_aliases` still resolve in `team_evidence_registry`.
10. **Atomic cutover recheck & release:** Inside one transaction on `team_deletion_frontier`, require `active_restore_id = restoreId AND committed_frontier_seq = F'` before setting `restore_in_progress = 0, active_restore_id = NULL` and opening traffic.
    - If `committed_frontier_seq > F'` (belt-and-suspenders guard against any optimistic implementation), refuse cutover with `frontier_advanced_before_cutover`, replay `(F', F'']`, re-advance `sqlite_sequence`, re-verify, and repeat.
    - **Aborted restore recovery (resuming the original live queue without weakening the old-writer fence):** If staging restore aborts after bumping `restore_fence_epoch` to `E`, call `abortRestore(restoreId)` to clear `restore_in_progress = 0, active_restore_id = NULL` while keeping `restore_fence_epoch = E` monotonically bumped. Stale outbox retries carrying `fence_epoch < E` still fail with `stale_restore_epoch`. The surviving active primary then reconciles its own undelivered outbox queue: rows `<= F` must match the ledger (marking lost acks delivered) or fail closed with `ledger_conflict`; contiguous uncommitted rows starting at `F + 1` are re-stamped to `fence_epoch = E` inside one local transaction and relayed in ascending order, after which subsequent purges allocate `F' + 1` and commit cleanly.

### Ledger retention rule

Retain deletion ledger entries at least as long as the **oldest recoverable backup** plus a safety buffer (e.g., backup retention + 30 days). Once all backups older than `watermarkLedgerSeq` expire, older tombstones may be pruned.

## Logical removal vs. physical / external limits

- **Logical removal (immediate):** Purged generations vanish from `get`, `orient`, `search`, `history`, `listPending`, `pending`, `export`, and live indexes. They cannot be restored from live history.
- **SQLite file maintenance (not guaranteed physical erasure):** Deleting rows leaves bytes in freelist pages and FTS5 shadow segments. Running `INSERT INTO team_search(team_search) VALUES('optimize')`, `PRAGMA secure_delete = ON`, and `VACUUM` overwrites/compacts pages inside the SQLite database file, **but does not guarantee physical disk erasure** on copy-on-write filesystems, SSD wear-leveling blocks, WAL/journal remnants, OS caches, or historical backups.
- **Backups:** Historical snapshots retain pre-purge bytes until backup expiry; restore replays the verified contiguous deletion ledger before serving so purged data is never resurrected.
- **External source systems:** Purging Memlet never deletes external PRs, issues, or git commits in GitHub/source control.

Fixtures: [deletion-recovery.json](../../eval/team/fixtures/deletion-recovery.json) · SQLite contract model & tests: [team-deletion-spec.test.ts](../../test/team-deletion-spec.test.ts).
