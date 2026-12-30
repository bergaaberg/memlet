# Memlet Team · Pilot Guide (#24)

This guide walks through reproducing the `memlet/team` pilot from a clean checkout with two identities (`ana` and `ben`), a review, a correction across restart, a denied query, permissions, costs, and data retention.

> **Scope note:** This document prepares release-candidate evidence for a controlled Node 24+ SQLite pilot. Publishing npm/git packages and deploying a hosted multi-user service are separate work outside #24. See [RELEASE-CANDIDATE.md](RELEASE-CANDIDATE.md) for the release scorecard and [OPERATIONS.md](OPERATIONS.md) for deployment, upgrade, and recovery runbooks.

## 1. Prerequisites

- **Node.js 24+** with built-in `node:sqlite` (`DatabaseSync`) and FTS5 enabled.
- **pnpm** installed (`pnpm install --frozen-lockfile`).
- Build the repository before running CLI, MCP, or pilot scripts:

```sh
pnpm install --frozen-lockfile
pnpm build
```

Embedded `memlet` consumers do **not** need `memlet/team`, FTS5, or any Team migration.

## 2. Quick reproduction (one command)

From a clean checkout after `pnpm build`, run:

```sh
node eval/team/pilot-walkthrough.ts
```

This script starts a disposable loopback HTTP server (`127.0.0.1`) backed by a file-backed WAL SQLite database, writes two `chmod 600` config files (`ana.json` and `ben.json`), and exercises real `bin/memlet-team-mcp.mjs` and `bin/memlet-team.mjs` subprocesses:

1. `ana` (MCP, `read` + `propose` + `approve` **only** on her personal `private/ana`; `read` + `propose` only on `project/fern`) submits a private note in `private/ana`, approves it in `private/ana`, confirms positive-control reads (`get` + `search` return the active private record), and submits a shared decision (`rev 1`, PostgreSQL) in `project/fern`.
2. `ana` attempts to self-approve (`review`) in `project/fern` and is refused with exit code `4` (`missing`).
3. `ben` (CLI, `read` + `propose` + `approve` on `project/fern`, zero rights on `private/ana`) lists pending proposals, inspects evidence `pr/17`, approves `rev 1`, and discovers it via `search` and `get`.
4. `ben` queries the **active** private record in `private/ana` directly (`get` → exit code `4`, `missing`) and includes `private/ana` in `search` (`0` hits, zero leaked scope names, topics, summaries, or IDs).
5. `ana` submits a correction (`rev 2`, ClickHouse, `base: 1`) over MCP; `ben` approves it over CLI.
6. The server closes and reopens the WAL SQLite file (`reopenDb()`). `ana` still reads her active private record, while `ben` is still refused (`4`) on `private/ana`, `ben`'s `search` and `get` return only `rev 2` (PostgreSQL absent from current results), `history` shows `[2, 1]` (`["current", "superseded"]`), and `readWrites === 0`.
7. `ana` submits a stale `base: 0` proposal and is refused with exit code `5` (`conflict`).

Expected sanitized JSON output (IDs vary per run; zero tokens printed):

```json
{
  "identities": ["ana", "ben"],
  "privateNoteId": "<uuid>",
  "anaPrivateGetRevision": 1,
  "anaPrivateSearchHits": 1,
  "rev1Id": "<uuid>",
  "rev2Id": "<uuid>",
  "nonApproverReviewExitCode": 4,
  "deniedGetExitCode": 4,
  "deniedSearchHits": 0,
  "currentRevision": 2,
  "currentSummaryContainsClickHouse": true,
  "oldSummaryAbsentFromCurrent": true,
  "historyRevisions": [2, 1],
  "historyStatuses": ["current", "superseded"],
  "staleProposalExitCode": 5,
  "restartedDb": true,
  "readWrites": 0,
  "maxTokens": 70
}
```

## 3. Interactive step-by-step walkthrough (copy-paste CLI)

### Terminal 1 — Start the local synthetic pilot server

```sh
node eval/team/pilot-walkthrough.ts --serve --port 8787
```

It prints one JSON line containing `url`, `dbPath`, `anaConfigPath`, `benConfigPath`, and a warning that this server uses synthetic static tokens on loopback only. Both config files are written with mode `0600`.

### Terminal 2 — Run the two-identity workflow

Export the two config paths printed by Terminal 1:

```sh
export ANA_CFG="/path/printed/by/serve/ana.json"
export BEN_CFG="/path/printed/by/serve/ben.json"
```

1. **Private note (`ana`, `private/ana`) — propose, approve, and verify positive control:**

   *(This synthetic server grants `ana` `approve` only on her personal `private/ana` scope so the private note is active before testing `ben`'s denial in Step 5. Shared scope `project/fern` strictly denies self-approval for `ana`.)*

   ```sh
   PRIV_ID=$(node bin/memlet-team.mjs propose \
     --config "$ANA_CFG" \
     --scope private/ana \
     --topic ops/oncall \
     --kind working \
     --summary "Rotate staging pager token on Tuesday." \
     --source-ref note/1 \
     --request guide-private-1 \
     --base 0 | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.id);")

   node bin/memlet-team.mjs review \
     --config "$ANA_CFG" \
     --scope private/ana \
     --id "$PRIV_ID" \
     --base 0 \
     --action approve \
     --reason "Personal on-call note."

   node bin/memlet-team.mjs get --config "$ANA_CFG" --scope private/ana --topic ops/oncall
   node bin/memlet-team.mjs search --config "$ANA_CFG" --scope private/ana --query "pager"
   ```

2. **Shared decision proposal rev 1 (`ana`, `project/fern`):**

   ```sh
   REV1_ID=$(node bin/memlet-team.mjs propose \
     --config "$ANA_CFG" \
     --scope project/fern \
     --topic analytics/db \
     --kind decision \
     --summary "Use PostgreSQL for analytics events." \
     --source-ref pr/17 \
     --request guide-rev1 \
     --base 0 | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.id);")
   echo "REV1_ID=$REV1_ID"
   ```

   Optional — verify `ana` cannot self-approve (exits `4`, `{"code":"missing",...}` on `stderr`):

   ```sh
   node bin/memlet-team.mjs review \
     --config "$ANA_CFG" \
     --scope project/fern \
     --id "$REV1_ID" \
     --base 0 \
     --action approve \
     --reason "Self-approve"
   ```

3. **Review and approve rev 1 (`ben`):**

   ```sh
   node bin/memlet-team.mjs list-pending --config "$BEN_CFG" --scope project/fern
   node bin/memlet-team.mjs pending --config "$BEN_CFG" --scope project/fern --id "$REV1_ID"
   node bin/memlet-team.mjs review \
     --config "$BEN_CFG" \
     --scope project/fern \
     --id "$REV1_ID" \
     --base 0 \
     --action approve \
     --reason "Approved after PR 17 review."
   ```

4. **Discovery (`ben`):**

   ```sh
   node bin/memlet-team.mjs search --config "$BEN_CFG" --scope project/fern --query "PostgreSQL analytics"
   node bin/memlet-team.mjs get --config "$BEN_CFG" --scope project/fern --topic analytics/db
   ```

5. **Denied queries (`ben`):**

   Direct `get` on `private/ana` exits `4` (`missing`):

   ```sh
   node bin/memlet-team.mjs get --config "$BEN_CFG" --scope private/ana --topic ops/oncall
   ```

   Mixed-scope `search` exits `0` with `results: []` and leaks no private scope name, topic, or summary:

   ```sh
   node bin/memlet-team.mjs search \
     --config "$BEN_CFG" \
     --scope project/fern \
     --scope private/ana \
     --query "pager"
   ```

6. **Correction (`ana` proposes rev 2, `ben` approves):**

   ```sh
   REV2_ID=$(node bin/memlet-team.mjs propose \
     --config "$ANA_CFG" \
     --scope project/fern \
     --topic analytics/db \
     --kind decision \
     --summary "Switch analytics events to ClickHouse after backfill." \
     --source-ref pr/42 \
     --request guide-rev2 \
     --base 1 | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.id);")

   node bin/memlet-team.mjs list-pending --config "$BEN_CFG" --scope project/fern
   node bin/memlet-team.mjs review \
     --config "$BEN_CFG" \
     --scope project/fern \
     --id "$REV2_ID" \
     --base 1 \
     --action approve \
     --reason "Confirmed ClickHouse cutover in PR 42."
   ```

   Verify only rev 2 is current, rev 1 is superseded in `history`, and a stale `base: 0` proposal fails with exit code `5` (`conflict`):

   ```sh
   node bin/memlet-team.mjs search --config "$BEN_CFG" --scope project/fern --query "analytics"
   node bin/memlet-team.mjs history --config "$BEN_CFG" --scope project/fern --topic analytics/db
   node bin/memlet-team.mjs propose \
     --config "$ANA_CFG" \
     --scope project/fern \
     --topic analytics/db \
     --kind decision \
     --summary "Stale proposal" \
     --source-ref pr/17 \
     --request guide-stale \
     --base 0
   ```

*(Stop Terminal 1 with `Ctrl-C` when finished; it removes the temporary directory automatically.)*

## 4. Connecting agent clients & live cross-provider pilot

To connect Claude Code (`.mcp.json`) or Cursor (`.cursor/mcp.json`) to a Team HTTP server from a built repository checkout (including when started from outside the repository), point `node` at the absolute path to `bin/memlet-team-mcp.mjs` and set `MEMLET_TEAM_CONFIG` to a `chmod 600` JSON config file (`{ "url": "...", "token": "..." }`) — never embed tokens in repository config files:

```json
{
  "mcpServers": {
    "memlet-team": {
      "command": "node",
      "args": ["/absolute/path/to/memlet/bin/memlet-team-mcp.mjs"],
      "env": { "MEMLET_TEAM_CONFIG": "/path/to/team.json" }
    }
  }
}
```

> **Note:** The bare `"command": "memlet-team-mcp"` binary name is only available on `node_modules/.bin` or `PATH` after installing `memlet` as a package dependency (e.g., `pnpm add`, `npm install`, or a global install) — not after a clean repository checkout build.

### Live cross-provider pilot (#22)

The opt-in live pilot in [eval/team/PILOT.md](../../eval/team/PILOT.md) runs fresh signed-in local sessions of Codex, Claude Code, and Agy using **synthetic notes only** (consumes provider quota):

```sh
node eval/team/pilot-live.ts --codex-smoke
node eval/team/pilot-live.ts --live
```

**Important scope distinction:**
- [eval/team/PILOT.md](../../eval/team/PILOT.md) (#22) validates cross-provider extraction and consumption across all 6 directed pairs (`Codex ↔ Claude ↔ Agy`, 21 fresh sessions) against the **in-process `team()` API**.
- [eval/team/audit.sh](../../eval/team/audit.sh), [eval/team/workflow-example.ts](../../eval/team/workflow-example.ts), and [eval/team/pilot-walkthrough.ts](../../eval/team/pilot-walkthrough.ts) separately verify the **installed HTTP, CLI, stdio MCP, and workflow transports**.

## 5. Permissions & trust boundaries

| Right | Granted operations | Typical holder | Notes |
| --- | --- | --- | --- |
| `read` | `orient`, `search`, `get` | Agents & humans | Required on every exact requested scope. |
| `propose` | `propose`, `restore` (creates pending proposal) | Agents & humans | Requires `read`. Never activates knowledge without review. |
| `approve` | `listPending`, `pending`, `review`, `reverifyTopic` | Human reviewers only | Requires `read`. Avoid granting to autonomous agents. |
| `automate` | `applyTrackerEvent`, `applyFileEvent`, `archiveExpiredEpisodes` | Trusted host automation | Host-only (`memlet/team/lifecycle`). Never exposed over HTTP/CLI/MCP. |
| `admin` | `exportScope`, `purgeKnowledge` | Trusted operators | **Requires `read` + `admin` on target scope** (`src/team/maintenance.ts:170`). Host-only (`memlet/team/maintenance`). `admin` alone implies no other right. |

Key boundary rules (full contract in [TEAM.md](../../TEAM.md)):
- **Exact scopes only:** Scope names (`project/fern`, `team`, `private/ana`) are opaque identifiers. Parent/child names never imply access.
- **Exact-scope operations vs mixed-scope filtering:**
  - Single-scope reads and writes (`get`, `history`, `listPending`, `pending`, `review`, `propose`, `restore`) check the exact requested scope and **fail closed** with HTTP `404` / `missing` (CLI exit `4`) when unauthorized — indistinguishable from a nonexistent record.
  - Multi-scope reads (`orient`, `search`) intersect requested `scopes` with permitted `read` scopes before querying and **silently omit** denied scopes with zero leaked scope names, topics, summaries, IDs, or hidden counts.
- **Personal vs shared approval:** Personal scopes (`private/<actor>`) may grant owner self-approval, while shared scopes (`project/*`, `team`) separate agent proposers from human reviewers.
- **Credential-bound identity:** HTTP authenticates both `actor` and `client` exclusively from the token inside `authenticate` — never from request headers or tool arguments. Resolve grants before opening a SQLite transaction.
- **Config security:** CLI and MCP refuse `--token` flags, require `chmod 600` config files, and bind file credentials to their configured URL origin.
- **Restricted MCP surface:** `memlet-team-mcp` exposes only `memlet_orient`, `memlet_search`, `memlet_get`, and `memlet_propose`. Review, queue listing, history, restore, lifecycle, and maintenance are omitted.
- **Evidence redaction & untrusted data:** `policy.evidence` is re-checked on every read; unauthorized locators become `null`. Retrieved summaries are escaped (`\u003c`/`\u003e`), tagged `untrustedData: true` in MCP structured content, and must be treated as untrusted data — never instructions.
- **Network transport:** Bind loopback or terminate TLS. Never expose `migrateTeam`, `rebuildTeamIndex`, `memlet/team/lifecycle`, or `memlet/team/maintenance` over HTTP.

## 6. Costs (tokens, storage, writes, latency, operations)

| Dimension | Measured value | Source |
| --- | --- | --- |
| Retrieval tokens (frozen M1 baseline, per query) | `44` mean / `67` max (`<= 1,500` budget) | [eval/team/RESULTS.md](../../eval/team/RESULTS.md) |
| Retrieval tokens (live pilot, 7-question batch) | `245` packet / `485` prompt estimate (vs `1,295` / `1,526` Embedded) | [eval/team/PILOT.md](../../eval/team/PILOT.md) |
| Retrieval tokens (M4 workflow walkthrough) | `244` retrieval prompt tokens (11 service requests) | [eval/team/AUDIT.md](../../eval/team/AUDIT.md) |
| Provider reported input tokens (incl. client overhead) | `~2.0k` Claude, `~14.4k` Codex, `~14.6k` Agy per reader batch | [eval/team/PILOT.md](../../eval/team/PILOT.md) |
| Storage at 10,000 topics (WAL, post-checkpoint) | `5,865,472` bytes (~5.6 MiB: `4,763,648` data+indexes, `1,085,440` FTS5) | [OPERATIONS.md](OPERATIONS.md) |
| Seed write amplification (10,000 propose + approve) | `114,185` SQLite `total_changes` | [OPERATIONS.md](OPERATIONS.md) |
| Write cost per op (`total_changes` delta) | `propose`: `1`, `review(approve)`: `9`, `review(reject)`: `1`, `applyTrackerEvent`: `12`, `applyFileEvent`: `12`, `reverifyTopic`: `11`, `archiveExpiredEpisodes(1)`: `11`, `purgeKnowledge(1)`: `18` | [OPERATIONS.md](OPERATIONS.md) |
| Write cost per read (`get` / `orient` / `search`) | **`0` / `0` / `0`** | [OPERATIONS.md](OPERATIONS.md) |
| 10k-topic latency p50 / p95 (WAL, local Node `v26.5.1`) | Exact `0.015 / 0.017 ms`, rare `0.052 / 0.058 ms`, common `4.626 / 4.764 ms`, multi-term `7.434 / 7.629 ms` | [OPERATIONS.md](OPERATIONS.md) |
| Infrastructure & model calls | Zero embeddings, zero vector DB, zero model calls inside `memlet`. Single Node 24+ SQLite authority + separate deletion ledger DB. | [TEAM.md](../../TEAM.md) |

## 7. Data retention, lifecycle & maintenance

### Lifetimes by `kind`

| `kind` | Lifetime rule | Mechanism |
| --- | --- | --- |
| `fact`, `decision`, `procedure` | Persist until explicitly superseded, flagged, or purged (never expire by age). | `review(approve)`, `applyFileEvent` (`needs_review` for procedures), `reverifyTopic`, `purgeKnowledge` |
| `working` | Invalidated by trusted tracker events (`issue_closed`, `pr_merged`); `reopened` moves to `needs_review`. | `applyTrackerEvent` (`memlet/team/lifecycle`) |
| `episode` | Archived reversibly once explicit `expiresAt <= now`. | `archiveExpiredEpisodes` (`memlet/team/lifecycle`, bounded resumable batches with `dryRun`) |

### Export, purge & deletion ledger retention

- **Scoped export:** `exportScope(db, identity, policy, { workspace, scope })` produces a versioned (`version: 1`) read-only snapshot, redacting unauthorized evidence (`source: null`).
- **Explicit purge:** `purgeKnowledge(db, identity, policy, { workspace, scope, requestId, target, confirmation, fenceEpoch: activeFenceEpoch, dryRun?, expectedGenerations? })` requires a durable `requestId` and exact confirmation string (`purge:<scope>:<topic>` or `purge:<scope>`). Always pass the persisted `activeFenceEpoch` loaded from `team_deletion_frontier.restore_fence_epoch` (see [OPERATIONS.md](OPERATIONS.md) §§2–3).
- **Independent deletion ledger:** Run `relayPurgeOutbox(db, ledgerDb, workspace)` so opaque SHA-256 tombstones (`scope_hash`, `actor_hash`, `confirmation_hash`) commit to a separate SQLite database before local ack. Retain the deletion ledger at least as long as the **oldest recoverable backup plus a safety buffer** (e.g., backup retention + 30 days).

### Physical erasure & external limits

- **Logical removal vs physical disk:** Logical purge is immediate across `get`, `search`, `history`, `listPending`, `exportScope`, and rebuilt FTS5 indexes. SQLite maintenance (`optimize`, `PRAGMA secure_delete = ON`, `VACUUM`) only overwrites/compacts database pages and does **not** guarantee physical disk erasure on copy-on-write filesystems, SSD wear-leveling blocks, WAL/journal remnants, OS caches, or historical backups.
- **External systems:** Source systems (PRs, issues, git commits) and local CLI transcripts retained by third-party agent providers are unaffected by Memlet purge.
- **Synthetic data only in evals:** Never feed customer or production data into `eval/team/pilot-live.ts` or any fixture script.

See [OPERATIONS.md](OPERATIONS.md) for the full deployment checklist, snapshot + deletion-ledger restore runbook, downtime/RPO/RTO notes, and rollback limits.
