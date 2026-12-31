# Memlet Team · Operations, deployment & recovery runbook (#23)

This runbook covers the verified storage/runtime matrix, deployment checklist, snapshot + deletion-ledger recovery procedure, downtime/rollback limits, and M3/M6 scale baselines for `memlet/team`. All measurements below were produced by `node eval/team/verify-runtime.ts` on Node `v26.5.1` (macOS, disposable temp SQLite databases).

## 1. Runtime & storage matrix

| Runtime / Backend | Status for `memlet/team` | Verified checks | Notes |
| --- | --- | --- | --- |
| Node 24+ `DatabaseSync` + FTS5 (`DELETE`) | **Supported (reference)** | Additive migration, idempotent re-migration, conformance, restart, revocation, index rebuild, 2-worker concurrent approval race (`["conflict", "current"]`) | Use dedicated synchronous connection per worker with `PRAGMA busy_timeout = 5000` and `PRAGMA foreign_keys = ON`. |
| Node 24+ `DatabaseSync` + FTS5 (`WAL`) | **Supported (recommended for concurrent readers/writers)** | Additive migration, conformance, restart, revocation, index rebuild, 2-worker concurrent approval race (`["conflict", "current"]`), 10k-row scale benchmark | Set `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;`. Checkpoint with `PRAGMA wal_checkpoint(TRUNCATE);` before taking cold file copies. |
| `memlet/team/http` over Node `DatabaseSync` (`WAL`) | **Supported** | Full `eval/team/conformance.ts` suite across restart and live grant revocation | Bind loopback or terminate TLS; serialize host writes cleanly; never expose maintenance/lifecycle APIs over HTTP. |
| Cloudflare D1 (`fromD1`) | **Unsupported for Team (Embedded only)** | Fails closed with `TeamError("unsupported")`, zero DDL executed | Async API lacks interactive read-modify-write transactions. |
| Cloudflare Durable Object (`fromDurableObjectStorage`) | **Supported, not yet run on Cloudflare itself** | `test/team-durable-object.test.ts` in local workerd: migration, conformance over HTTP, restart, revocation, two approvals for one base, rollback, lifecycle, export, purge | One object per workspace. No independent deletion ledger: a point-in-time restore brings purged records back. |
| Cloudflare Durable Object SQL (`fromDurableObject`) | **Unsupported for Team (Embedded only)** | Fails closed with `TeamError("unsupported")`, zero DDL executed | It has no transactions. Use `fromDurableObjectStorage`. |
| Embedded `Sql` wrapper (`fromNodeSqlite`) | **Unsupported for Team (Embedded only)** | Fails closed with `TeamError("unsupported")`, zero DDL executed | Pass raw `DatabaseSync` (not `fromNodeSqlite(db)`) to `migrateTeam`/`team`. |
| SQLite without FTS5 | **Unsupported for Team** | Fails closed with `TeamError("unsupported")`, zero DDL executed | Verified via `pragma_module_list` probe prior to any DDL. |

### Embedded independence

The embedded `memlet` entry point stays fully independent of Team:
- Scanning `dist/index.js` and all 7 reachable relative modules finds **0** imports of `team` / `./team`.
- Running `migrate`, `memlet().add/list/recall/history/undo/forget(..., { purge: true })` against `fromNodeSqlite` creates **0** `team_*` tables.
- Both `fromD1` and `fromDurableObject` satisfy the embedded `Sql` contract cleanly.

## 2. Deployment, upgrades & routine maintenance

1. **Pre-upgrade backup:** Pause writes, checkpoint WAL (`PRAGMA wal_checkpoint(TRUNCATE);`), copy the main database file and record a snapshot manifest **before** any restore: `{ snapshotId, workspaceId, watermarkLedgerSeq, hasStableGenerationIds }` (where `watermarkLedgerSeq` = `W`, the highest `ledger_seq` guaranteed present in both the snapshot and the independent deletion ledger). If pre-M5 snapshots without `generation_id` will ever be restored, durably archive the original `(scope, topic) → generation_id` migration mapping alongside the snapshot.
2. **Additive migration:** Run `migrateTeam(db)` before serving. Migration is idempotent and additive (`availability`, `restoredFrom`, `generation_id` backfill + non-null triggers, `observed_source_seq`, `base_availability`, `expires_at`, M5 lifecycle/watermark/outbox/batch/purge-request tables).
3. **Independent deletion ledger:** Provision a **separate** SQLite database (distinct backup/retention lifecycle) and initialize it with `migrateDeletionLedger(ledgerDb)`. Retain ledger entries at least as long as the oldest recoverable backup plus a safety buffer (e.g., backup retention + 30 days).
4. **Index rebuild:** Run operator-only `rebuildTeamIndex(db)` on a dedicated synchronous connection outside active transactions if FTS5 ever drifts.
5. **Routine maintenance (host-only):**
   - Load `activeFenceEpoch` from `team_deletion_frontier.restore_fence_epoch` on primary startup and persist/update it in memory after every `cutoverRestore` or `abortRestore`.
   - `archiveExpiredEpisodes(db, identity, policy, { workspace, scope, batchId, batchSize?, cursor?, now?, dryRun? })` — bounded resumable expiry; retry with identical `batchId` and parameters if a response is lost.
   - `relayPurgeOutbox(db, ledgerDb, workspace)` — commits ledger entries and `committed_frontier_seq` durably **before** marking `team_purge_outbox.delivered_at` locally.
   - `purgeKnowledge(db, identity, policy, { workspace, scope, requestId, target, confirmation, fenceEpoch: activeFenceEpoch, dryRun?, expectedGenerations? })` — requires explicit `requestId`, confirmation string (`purge:<scope>:<topic>` or `purge:<scope>`), and the **current `fenceEpoch`** (omitting `fenceEpoch` defaults to `0`, which fails `relayPurgeOutbox` with `stale_restore_epoch` after any restore or abort). Dry-run first when purging broadly.

## 3. Recovery runbook (snapshot + independent deletion ledger)

Use this procedure whenever restoring from a historical snapshot so purged data is never resurrected (per [ADR-deletion-recovery.md](ADR-deletion-recovery.md) and [deletion-recovery.json](../../eval/team/fixtures/deletion-recovery.json)).

### Step-by-step restore

1. **Pause all writes** to the target workspace. Keep staging offline until step 6 completes.
2. **Acquire durable restore exclusion:**
   ```ts
   const handle = beginRestore(ledgerDb, workspace, restoreId);
   // Bumps restore_fence_epoch and sets restore_in_progress = 1.
   // Records W (snapshot watermarkLedgerSeq) and F (handle.committedFrontierSeq).
   ```
3. **Load snapshot into an isolated staging DB and run the pre-migration provenance gate** (`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;`):
   - **Never call `migrateTeam(stagingDb)` on a pre-`generation_id` snapshot.** Migrating a legacy copy independently mints unrelated random UUIDs, so ledger tombstones miss purged rows and post-migration checks cannot detect the resurrection.
   - Probe the raw restored snapshot **before** any migration:
     ```ts
     const cols = new Set(
       (stagingDb.prepare("PRAGMA table_info(team_topics)").all() as { name: string }[]).map((c) => c.name),
     );
     const hasGenCol = cols.has("generation_id");
     const missingGenRows = hasGenCol
       ? Number(stagingDb.prepare("SELECT count(*) AS n FROM team_topics WHERE generation_id IS NULL OR generation_id = ''").get()!.n)
       : 1;
     const hasStableGenerationIds = manifest.hasStableGenerationIds === true && hasGenCol && missingGenRows === 0;
     ```
   - If `hasStableGenerationIds` is `false` and the original durable `(scope, topic) → generation_id` mapping has not been restored (`hasDurableMapping: false`), call `replayDeletionLedger(..., { hasStableGenerationIds: false, hasDurableMapping: false })` to fail closed with `missing_generation_id_mapping`, then call `abortRestore(ledgerDb, handle)` and keep staging offline with **no cutover**.
4. **Replay contiguous deletion ledger `[W + 1 .. F]` and reconcile any populated outbox rows:**
   ```ts
   const result = replayDeletionLedger(stagingDb, ledgerDb, handle, snapshotWatermarkLedgerSeq, {
     hasStableGenerationIds,
     hasDurableMapping: manifest.hasDurableMapping === true,
   });
   // - Deletes purged generation_ids and attributed orphaned events/evidence/watermarks (FK-safe).
   // - Reconciles lost-ack outbox rows (<= F) and commits contiguous uncommitted outbox rows (> F).
   // - Advances sqlite_sequence so next purge allocates F' + 1.
   // - Rebuilds FTS5 index from surviving current, active rows.
   ```
5. **Verify zero resurrection:** Confirm purged `generation_id`s are absent from `get`, `search`, `history`, `listPending`, and `exportScope`, while surviving shared aliases and recreated topics (with distinct `generation_id`s) remain intact.
6. **Atomic cutover release & epoch handoff:**
   ```ts
   cutoverRestore(ledgerDb, handle, result.finalFrontierSeq);
   // Persist/adopt handle.fenceEpoch as activeFenceEpoch on the promoted primary.
   // On every subsequent restart, read team_deletion_frontier.restore_fence_epoch before accepting purges.
   const next = purgeKnowledge(stagingDb, admin, policy, {
     workspace,
     scope,
     requestId,
     target,
     confirmation,
     fenceEpoch: activeFenceEpoch,
   });
   ```
   Only switch traffic onto `stagingDb` after `cutoverRestore` succeeds. Deposed writers carrying older epochs (or omitting `fenceEpoch`, which defaults to `0`) remain fenced with `RecoveryError("stale_restore_epoch")`.

### Handling failures & fail-closed errors

| Error (`RecoveryError.code`) | Meaning | Operator action |
| --- | --- | --- |
| `incomplete_deletion_ledger` | Ledger unavailable, `oldest_retained_seq > W + 1`, or `committed_frontier_seq < W`. | Keep staging offline. Do not serve the snapshot. Locate a newer snapshot within ledger retention or recover the missing ledger backup. |
| `ledger_sequence_gap` | Missing intermediate `ledger_seq` in `[W + 1 .. F]`. | Keep staging offline. Restore missing ledger segment and re-run `replayDeletionLedger`. |
| `ledger_missing_tail` | Tail entry at `committed_frontier_seq` (`F`) is missing. | Keep staging offline. Recover ledger tail and re-run `replayDeletionLedger`. |
| `ledger_conflict` | Conflicting payloads share a `ledger_seq` (or lost-ack outbox row diverges from ledger). | Keep staging offline. Stop any deposed writer and investigate divergence before cutover. |
| `missing_generation_id_mapping` | Snapshot predates stable `generation_id`s and has no durable migration mapping. | Keep staging offline. Supply the original migration mapping or restore a post-migration snapshot. |
| `outbox_sequence_gap` | Uncommitted outbox rows in the snapshot do not align contiguously at `F + 1`. | Keep staging offline. Reconcile missing sequence(s) from the ledger/outbox backup before retrying. |
| `frontier_advanced_before_cutover` | `committed_frontier_seq` advanced past `result.finalFrontierSeq` before cutover. | `restore_in_progress` remains `1`. Re-read frontier, run `replayDeletionLedger` for the newly committed tail, re-verify, and retry `cutoverRestore`. |
| `stale_restore_epoch` | Outbox relay carried a `fence_epoch` older than `restore_fence_epoch`. | Confirm the writer is the active primary (not a deposed node), then call `relayPurgeOutbox(db, ledgerDb, workspace, { adoptedEpoch: frontier.restore_fence_epoch })`. |
| `restore_in_progress` | Another restore holds exclusion on `team_deletion_frontier`. | Wait for the active restore to cut over or call `abortRestore(ledgerDb, handle)`. |

### Aborting an in-progress restore

If staging validation fails before cutover, call `abortRestore(ledgerDb, handle)`. This clears `restore_in_progress = 0` and `active_restore_id = NULL` **while keeping `restore_fence_epoch` monotonically bumped**, so stale pre-restore writers remain fenced. Before resuming writes or after a restart, the surviving active primary must reload `activeFenceEpoch` from `team_deletion_frontier.restore_fence_epoch`, relay any pre-abort outbox rows via `relayPurgeOutbox(db, ledgerDb, workspace, { adoptedEpoch: activeFenceEpoch })`, and pass `fenceEpoch: activeFenceEpoch` on all subsequent `purgeKnowledge()` calls.

## 4. Downtime, RPO/RTO & rollback limits

- **Downtime window:**
  - *Additive upgrades:* Brief write pause during `migrateTeam(db)` and worker rollover.
  - *Snapshot recovery:* Writes are blocked for the duration of `beginRestore` → `replayDeletionLedger` → verification → `cutoverRestore` (`restore_in_progress = 1`). Reads against an unaffected standby remain paused or read-only only until cutover so purged data cannot be served from an un-replayed snapshot.
- **RPO / RTO drivers:** Deletion durability depends on `relayPurgeOutbox` completing to the independent ledger before purge completion is reported. Replay time scales linearly with the number of tombstones in `[W + 1 .. F]` plus `rebuildTeamIndex(db)` time over surviving active rows.
- **Rollback limits:**
  - **Pre-M5 binaries:** Older binaries ignore `availability`, `generation_id`, and lifecycle/watermark tables. **Never reconnect pre-M5 binaries** once revisions have been withheld or purged. To disable Team without losing embedded memories, stop serving `memlet/team` and leave added `team_*` tables intact.
  - **Physical erasure:** Logical purge is immediate across reads, history, pending queues, exports, and rebuilt FTS5 indexes. SQLite compaction (`optimize`, `PRAGMA secure_delete = ON`, `VACUUM`) does **not** guarantee physical erasure on copy-on-write filesystems, SSD wear-leveling blocks, WAL/journal remnants, OS caches, or historical backups. External systems (PRs, issues, git commits) are unaffected.

## 5. Measured scale & lifecycle write counts (Node `v26.5.1`)

### Writes per lifecycle operation (`PRAGMA total_changes()` delta, incl. FTS5 & trigger writes)

| Operation | Total SQLite changes |
| --- | ---: |
| `propose` | 1 |
| `review(approve)` | 9 |
| `review(reject)` | 1 |
| `applyTrackerEvent(pr_merged)` | 12 |
| `applyFileEvent(file_changed)` | 12 |
| `reverifyTopic` | 11 |
| `archiveExpiredEpisodes` (1 episode) | 11 |
| `purgeKnowledge` (1 topic, incl. outbox + request + cleanup) | 18 |
| `get` / `orient` / `search` | **0** / **0** / **0** |

### 10,000-topic WAL scale benchmark (`eval/team/verify-runtime.ts`)

| Metric | Observed |
| --- | ---: |
| Journal mode | `WAL` (`busy_timeout=5000`, after `wal_checkpoint(TRUNCATE)`) |
| Main SQLite file size on disk | `5,865,472` bytes (~5.6 MiB) |
| `dbstat` `data+indexes` | `4,763,648` bytes |
| `dbstat` `fts` (`team_search*`) | `1,085,440` bytes |
| Total seed writes (10k propose + approve) | `114,185` |
| Query plan | `SEARCH team_topics USING INDEX team_current (scope=? AND topic=?)` |
| Exact (`runbook/234`) p50 / p95 | `0.015` / `0.017` ms |
| Rare (`service234`) p50 / p95 | `0.052` / `0.058` ms |
| Common (`deployment`) p50 / p95 | `4.626` / `4.764` ms |
| Multi-term (`deployment service234`) p50 / p95 | `7.434` / `7.629` ms |

*(Common and multi-term lexical latency headroom is investigated separately in #29.)*

## 6. Reproducible verification commands

```sh
pnpm build
pnpm check
node --test test/team-runtime-recovery.test.ts
node eval/team/verify-runtime.ts
sh eval/team/audit.sh
```
