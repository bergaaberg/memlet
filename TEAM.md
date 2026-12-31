# Memlet Team · adapter contract v1

The optional `memlet/team` entry point shares reviewed decisions across clients. The host owns one trusted SQLite database per workspace. The embedded `memlet` entry point and migrations are independent. The core entry point is an in-process API, with optional HTTP, CLI, stdio MCP, workflow, lifecycle, and maintenance entry points documented below.

## Start here

Run `pnpm install --frozen-lockfile`, then `pnpm build` and `node eval/team/example.ts`. The [runnable example](eval/team/example.ts) uses three identities and asserts both a denied read and a stale proposal. See the [public types](src/team/contract.ts) for exact field names. For pilot reproduction, operations, and release status, see [the pilot guide](docs/team/PILOT-GUIDE.md), [operations & recovery runbook](docs/team/OPERATIONS.md), and [release candidate evidence](docs/team/RELEASE-CANDIDATE.md).

| Backend | Team v1 | Atomicity and search |
| --- | --- | --- |
| Node 24+ DatabaseSync with FTS5 | Reference implementation | Dedicated connection per host worker, BEGIN IMMEDIATE for writes, read snapshot for packets, FTS triggers in the same transaction |
| D1 | Embedded only | Async statement API needs a separately tested atomic batch or serialized authority. No fallback to independent writes. |
| Durable Object SQL | Supported through `fromDurableObjectStorage(ctx.storage)` | One object per workspace, `transactionSync` for writes and read snapshots, same schema and FTS triggers. No independent deletion ledger yet, see below. |
| SQLite without FTS5 | Unsupported for Team | Explicit unsupported error before schema creation. No silent scan. |

Call `migrateTeam(db)` before serving. It creates only team tables, indexes and triggers. When upgrading the first preview, stop old readers and run this migration before serving again. It adds availability and restore lineage and updates the search triggers atomically. Older binaries ignore availability, so do not reconnect them once records have been withheld. Back up before migrating. Repeating migration is safe. To roll back application use, disable the Team entry point and leave the added tables intact. Operator-only `rebuildTeamIndex(db)` reconstructs search from current rows. Use a dedicated synchronous connection outside other transactions. Set a bounded busy timeout for multiple writers. Lock timeouts and driver failures are infrastructure errors. Retry writes with the same request or review after transient failure.

### In a Durable Object

```ts
import { DurableObject } from "cloudflare:workers";
import { fromDurableObjectStorage, migrateTeam, team } from "memlet/team";
import { teamHttpHandler } from "memlet/team/http";

export class TeamMemory extends DurableObject<Env> {
  db = fromDurableObjectStorage(this.ctx.storage);
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrateTeam(this.db);
  }
  fetch(request: Request) {
    // authenticate: your code. It resolves the credential to { principal, policy, pins }, or null.
    return teamHttpHandler(async (req) => {
      const who = await authenticate(req, this.env);
      return who && team(this.db, who.principal, who.policy, who.pins);
    })(request);
  }
}
```

The class needs SQLite storage (`new_sqlite_classes` in the Wrangler migration). Pass `ctx.storage`, not `ctx.storage.sql`: the embedded `fromDurableObject` has no transactions and Team refuses it. Every client reaches a workspace through its one object, so approvals are serialized there. Lifecycle, `exportScope` and `purgeKnowledge` work inside the object. `relayPurgeOutbox` and `replayDeletionLedger` need both databases in the same synchronous call, and two objects can't give that. So restoring an object to an earlier point in time brings purged records back: purge them again before serving.

`node --test test/team-durable-object.test.ts` runs this in workerd, Cloudflare's runtime, on your machine.

## What belongs in shared memory

Decisions, facts and procedures never expire, so shared memory holds architecture: how parts fit together, boundaries and ownership, invariants, conventions, and technology choices with their reason. The test is whether someone on an unrelated task would get something wrong without it. A single fix, name, value or style choice stays in its pull request. Most tasks finish with `no_change`.

- **Agents** get this rule in the `memlet_propose` description (`DURABLE_RULE` in [durable.ts](src/team/durable.ts)). Give it to agents that use the CLI or HTTP too.
- **The service** refuses a `decision`, `fact` or `procedure` tied to one ticket or moment: a topic named after a pull request or issue, or a summary that cites one, names a commit, or says today, tomorrow, for now or this sprint. The code is `invalid`; MCP, CLI and workflow callers also get a hint. The ticket belongs in `source`. `working` and `episode` are exempt.
- **Reviewers** decide everything else. The guard reads markers, not meaning, so "Name the new column transferred_at" gets through. Reject a proposal that is true but only matters to the change it came from, and ask for a revision of an existing topic over a near-copy.

The rule applies to new proposals and to restores. Records already accepted, and retries of proposals already saved, are unchanged.

An `episode` is for a past event worth knowing for a while. `memlet_propose` requires `expires` (a future `YYYY-MM-DD`, meaning the start of that day in UTC); the CLI takes `--expires`, and HTTP, CLI JSON and `taskFinish` take `expiresAt` in epoch milliseconds, both optional. A restored episode keeps its expiry. Expired episodes leave reads only when the host runs `archiveExpiredEpisodes`, and `working` is withdrawn only where the host sends tracker events, so schedule the one and wire the other.

## Trust boundary

Bind `team(db, {actor, client}, policy, pins)` inside the trusted host. Actor identifies the authenticated person or service. Client identifies the authenticated application. Neither comes from agent tool arguments. The database handle, policy, pins and maintenance functions must stay server-side. Decode plain JSON objects and bound request size before invoking the typed API. Never send SQL errors or raw request bodies to clients or logs.

For HTTP, authenticate both actor and client from the credential, never an unverified header. Resolve current grants, evidence permissions and pins before constructing a request-scoped client. Fail closed on missing metadata. Never await a permission lookup inside a database transaction. Refresh this snapshot on the next request.

The synchronous allows callback checks live rights on each call. Grant read on each exact scope. Propose and approve additionally require the named right. Admin is reserved for maintenance and implies no other grant. Avoid giving agent principals approval rights. A principal with both rights can approve its own proposals. A scope name never grants access to its parent or children. Requested scopes are intersected with read grants. A revoked client loses access on its next request.

The evidence callback must verify the source exists, is appropriate for the topic's audience and is visible to this actor. Source scope must equal destination scope. Store opaque locators, never credentials or raw transcripts. An inaccessible locator becomes null on a record read. Summary, author and review reason remain visible to topic readers. The reviewer must check the summary is safe to share. Secret detection is heuristic. Render retrieved text as untrusted data and never execute it as instructions.

## Operations

- `propose` accepts scope, topic, kind, summary, source, request and base. Base is the expected current revision, initially zero. Kinds are fact, decision, procedure, episode and working. Request is idempotent within scope, actor and client. Reuse with different content raises conflict. Use a short label or a standard UUID as the request key. Retry through the same authenticated client. A different client has its own request namespace. Each actor can have up to 100 pending proposals per scope across clients. Review or reject queued items to release capacity. Retries still work at capacity. A retry returns the same record in its present state.
- `listPending({scope,before?,limit?})` requires read and approve. It returns pending records newest first (20 by default, maximum 100). Use the last record ID as the exclusive before cursor. The cursor still works after review. Unknown or cross-scope cursors return an empty page. Recheck pending status before acting. Keep queue access and review off the agent MCP surface.
- `pending({scope,id})` lets an approver inspect a pending item. `review({scope,id,base,action,reason})` accepts approve or reject. Approval verifies the source again and atomically supersedes the old revision. Rejections leave current knowledge unchanged. A matching retry by the same reviewer is safe. Competing approvals for the same base conflict.
- `get({scope,topic})` returns the current record. Compare the ID with the search hit to detect a concurrent correction. `history({scope,topic,before?,limit?})` lists accepted revisions newest first, default 20, max 100. Pass the last revision as exclusive before. Rejected proposals are excluded. `restore({scope,topic,revision,base,request})` creates a fresh proposal from a superseded revision. Its server-assigned `restoredFrom` records the source revision within the same topic. It survives review and later supersession. Ordinary proposals and pre-upgrade records have null lineage.
- Review status and availability are independent. Only current, active records appear in get, orientation, exact matches and lexical search. History retains the latest approved revision even if it is marked needs_review, invalidated or archived. Use that revision as the base for a correction. No older version is silently reactivated. Availability defaults to active and is reserved for trusted maintenance. Automated transitions are M5 work.
- `orient({scopes,budget?})` returns eligible current pins in configured order. `search({scopes,query,budget?,limit?})` includes orientation and fills remaining space with up to five results by default, max 50. Send only the packet prompt to the model. Calling both is unnecessary. Hits carry scope, topic, kind, ID, revision and summary. The prompt uses JSON lines with a data warning. Structured metadata is for the host.
- At most 32 explicit scopes, 256 query characters and 12 distinct terms. **Scope precedence:** pass `scopes` in explicit priority order (most specific applicable scope first, e.g. `["project/fern", "team"]`). Denied and duplicate scopes are removed before selection, and scope names never grant access or imply hierarchy. Exact case-sensitive topic matches follow caller scope order and stop lexical expansion; a pin for a lower-priority competing exact hit never reverses that order. Distinct scopes remain visible when `limit` and `budget` permit (for example, `["project/fern", "team"]` returns `[project, team]` at `limit: 2` and `[project]` at `limit: 1`; `["team", "project/fern"]` returns `[team, project]` at `limit: 2` and `[team]` at `limit: 1`). **Budget reservation:** when searching an exact topic, room is reserved for the highest-priority authorized exact hit if it fits alone (including framing, JSON, and separators); remaining budget fills with eligible pins in configured order and then lower-priority exact hits. If the winning exact hit is pinned, it appears once in `orientation` and still counts toward `limit`. If the winning exact hit cannot fit alone, lower-priority competing exact hits are not silently substituted into `results`. Pure `orient` fills configured pins in order. Otherwise FTS5 matches any literal term; substring coverage ranks candidates, with caller scope order and topic breaking ties. Pins and results deduplicate by ID. Empty or tiny budgets can yield an empty packet. Default 1,500 estimated tokens, maximum 32,000, including framing. The JSON lines escape angle brackets to keep surrounding XML tags intact. Oversized entries are skipped. No model calls, usage stamps or automatic pruning.
- Labels use an ASCII alphanumeric first character followed by alphanumerics or `._:/#-`, maximum 120 characters. Secret-like values including long unbroken tokens are rejected. Use short request keys and evidence aliases. Summaries and reasons normalize whitespace and allow 280 characters after normalization (560 raw).
- Transport errors use the TeamError code. Map invalid to 400, missing (also denied) to 404, conflict to 409, full to 429 and unsupported to 501. Fail authentication before dispatch. Search silently omits denied scopes. Do not return hidden counts.

## Example JSON exchanges

Private proposal, then a separate shared decision, sent by the writer in the example.

```json
{"scope":"private/ana","topic":"db/moves","request":"job-1","base":0,"kind":"working","summary":"Check the rollout tomorrow.","source":{"scope":"private/ana","ref":"note/1"}}
{"scope":"project/fern","topic":"db/moves","request":"job-1","base":0,"kind":"decision","summary":"Transfer ownership through site_moves.","source":{"scope":"project/fern","ref":"pr/17"}}
```

Reader get for the first topic and writer retry with a new key but obsolete base after approval of the second, with suggested error envelopes.

```json
{"scope":"private/ana","topic":"db/moves"}
{"code":"missing"}
{"scope":"project/fern","topic":"db/moves","request":"job-2","base":0,"kind":"decision","summary":"Transfer ownership through site_moves.","source":{"scope":"project/fern","ref":"pr/17"}}
{"code":"conflict"}
```

## Authenticated HTTP adapter

The optional `memlet/team/http` entry point exposes the frozen contract over Web Fetch `Request`/`Response` with no Node or Cloudflare imports. `teamHttpHandler(authenticate, options)` serves `POST /v1/<operation>` for `propose`, `listPending`, `pending`, `review`, `get`, `history`, `restore`, `orient` and `search`. `teamHttpClient({ baseUrl, headers })` provides a typed async client matching `eval/team/conformance.ts`.

| HTTP status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid` | Malformed JSON, invalid payload shape/types, extra fields (including actor overrides), or `TeamError("invalid")` |
| 401 | `unauthorized` | Missing, invalid, or revoked credential (checked before route dispatch) |
| 404 | `missing` | Unknown route, or absent/denied scope or record |
| 405 | `method_not_allowed` | Method other than `POST` (`Allow: POST`) |
| 409 | `conflict` | Stale `base`, mismatched retry, or competing write |
| 413 | `payload_too_large` | Body exceeds `maxBodyBytes` (default 16,384) |
| 415 | `unsupported_media_type` | `Content-Type` is not `application/json` |
| 429 | `full` | Actor reached the pending proposal cap |
| 501 | `unsupported` | Backend missing required capabilities |
| 500 | `internal` | Unexpected host or storage failure (details withheld) |

Trusted deployment boundary: terminate TLS or bind to loopback only. Resolve both `actor` and `client` exclusively from the authenticated credential, never from request headers or body fields. Build the per-request grant snapshot inside `authenticate` before returning `team(db, principal, policy, pins)` — never await grant lookups inside a database transaction. Keep `migrateTeam` and `rebuildTeamIndex` off HTTP. Responses send `Cache-Control: no-store`, and `onRequest` logs only `{ method, operation, status, code, durationMs }` — never credentials, headers, or memory bodies.

Run `node eval/team/http-example.ts` after `pnpm build` for a runnable local loopback server with three token-bound principals. Run `node --test test/team-http.test.ts` to execute the HTTP conformance and boundary suite.

## JSON-first CLI

The `memlet-team` CLI (`bin/memlet-team.mjs`, backed by runtime-agnostic `src/team/cli.ts` exported as `memlet/team/cli`) wraps `teamHttpClient` for shell workflows and scripting. Every command requires explicit `--scope`, writes strictly parseable JSON to `stdout` on success, and writes `{ code, message }` JSON to `stderr` on error without echoing credentials or memory bodies.

Commands: `orient`, `search`, `get`, `propose` (accepts proposal JSON via `--stdin`), `list-pending`, `pending`, `review` (accepts `--stdin`), `history`, `restore`, and `--help`.

Credentials are read from `MEMLET_TEAM_TOKEN` (with `MEMLET_TEAM_URL` / `--url`) or a protected JSON config file (`--config`, `MEMLET_TEAM_CONFIG`, or `~/.config/memlet/team.json`) containing `{ url, token, basePath? }`. The config file must not be group- or world-readable (`chmod 600`). Passing `--token` on the command line is rejected. Config-file credentials are bound to the configured URL origin: same-origin path overrides work, while overriding scheme, host, or port requires supplying `MEMLET_TEAM_TOKEN` explicitly.

| Exit code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | General or HTTP error |
| 2 | Invalid arguments, payload, `--token` flag, or insecure config permissions |
| 3 | Missing, invalid, or revoked credentials (`401`) |
| 4 | Missing or denied scope/record (`404`) |
| 5 | Revision conflict or mismatched retry (`409`) |
| 6 | Pending proposal cap reached (`429`) |
| 7 | Unsupported backend (`501`) |

Run `node --test test/team-cli.test.ts` to execute the cross-process CLI handoff suite.

## Stdio MCP adapter

The `memlet-team-mcp` stdio server (`bin/memlet-team-mcp.mjs`, backed by runtime-agnostic `src/team/mcp.ts` exported as `memlet/team/mcp`) wraps `teamHttpClient` over newline-delimited JSON-RPC 2.0 (`2025-03-26` and `2024-11-05`). It keeps `stdout` strictly protocol-clean and exposes only four bounded agent tools:

- `memlet_orient` — curated orientation within explicit `scopes` and `budget`
- `memlet_search` — bounded search (with orientation) within explicit `scopes`, `query`, `budget`, and `limit`
- `memlet_get` — single current active record and permitted evidence handle
- `memlet_propose` — submit a sourced proposal for review (does not approve or activate)

Queue listing, review, restore, history, and administrative tools are intentionally **not** exposed over MCP. Read responses mark `untrustedData: true` with an explicit warning in `structuredContent` and escape angle brackets in text content.

Credentials come from `MEMLET_TEAM_CONFIG` (or `~/.config/memlet/team.json`, required `chmod 600`) or `MEMLET_TEAM_URL` + `MEMLET_TEAM_TOKEN` — never embed tokens in client config files. Config-file credentials are bound to the configured URL origin: same-origin path overrides work, while overriding `MEMLET_TEAM_URL` to a different scheme, host, or port requires supplying `MEMLET_TEAM_TOKEN` explicitly.

Example client configurations (no embedded credentials):

```json
{
  "mcpServers": {
    "memlet-team": {
      "command": "memlet-team-mcp",
      "env": { "MEMLET_TEAM_CONFIG": "/path/to/team.json" }
    }
  }
}
```

Use the same server block in Claude Code (`.mcp.json`) and Cursor (`.cursor/mcp.json`).

Run `node --test test/team-mcp.test.ts` to execute the stdio MCP protocol client suite.

## Task start and finish workflow

The opt-in `memlet/team/workflow` module (`src/team/workflow.ts`) shows how an orchestrator can wire task hooks over either the CLI or stdio MCP client without touching global agent settings:

- `taskStart(client, { taskId, scopes, query?, budget?, limit? })` calls `search` (orientation + ranked summaries) when `query` is provided, or `orient` when omitted.
- `taskFinish(client, input)` requires an explicit outcome: either `{ outcome: "propose", taskId, proposal }` or `{ outcome: "no_change", taskId, reason }` (zero service calls).
- Hooks accept only `WorkflowClient` (`orient`, `search`, `get`, `propose`) and can never call `review` or silently approve knowledge.
- Completion-hook replays are deduplicated by `workflowRequestKey({ taskId, scope, topic, base })` (deterministic UUIDv5-shaped key). Cancellation (`AbortError`) propagates directly. `teamHttpClient` maps positively identified transient transport error codes (such as `ECONNRESET`, `ETIMEDOUT`, `EPIPE`, `UND_ERR_SOCKET`) to `TeamHttpError(0, "transport_error", true)` without exposing raw network messages, credentials, or evidence. Adapters may also throw `WorkflowTransientError`; unknown errors default conservatively to `retryable: false`.
- Retry ownership and reconciliation: the caller/orchestrator owns retries with bounded attempts and backoff. Stop immediately on `AbortError`, `retryable: false`, `conflict`, `unauthorized`, or when the retry limit is reached. For ambiguous failures (including a reset after commit), reconcile explicitly with `listPending`/`get` or replay `taskFinish` using the **same authenticated client identity**, scope, body, base, and `request` key. Never switch clients, regenerate the key, or auto-approve knowledge.

Run `node eval/team/workflow-example.ts` after `pnpm build` for an offline two-client walkthrough (Client A via stdio MCP with replay + transient `500` retry, reviewer via CLI rejecting a speculative idea and approving a sourced decision, Client B reading accepted knowledge and finishing with `no_change`), reporting total tokens and requests. Run `node --test test/team-workflow.test.ts` to execute the workflow test suite.

## Host-only lifecycle ingestion (`memlet/team/lifecycle`)

`memlet/team/lifecycle` (`src/team/lifecycle.ts`) provides host-only evidence registration and normalized tracker event handling (`issue_closed`, `pr_merged`, `reopened`) per `docs/team/ADR-evidence-identity.md` and `docs/team/ADR-lifecycle-events.md`:

- `registerEvidence(db, input)` registers immutable same-workspace, same-scope aliases in `team_evidence_registry` without weakening `looksSecret()` or `label()`, enforcing credential checks, `prior_alias` integrity, and legacy anti-hijack rules.
- `applyTrackerEvent(db, identity, policy, event, options?)` requires the explicit `automate` right on the target scope (never exposed over HTTP, CLI, or MCP). It invalidates only linked `working` state (`decision`/`fact`/`procedure` stay `active`), moves reopened working state to `needs_review`, deduplicates replays via `(workspace, scope, event_id)` + `payload_hash`, preserves persisted ordering watermarks across restarts, and emits redacted event-identity logs via `onEvent`.
- `applyFileEvent(db, identity, policy, event, options?)` requires `automate` and flags matching `procedure` entries to `needs_review` on `file_changed`, `file_deleted`, and `file_renamed` (using `source_seq`, verified `git_ancestry`, or fail-safe `ambiguous` ordering — never lexical SHA comparison), preserving old aliases immutably and keeping alias retirement sticky.
- `reverifyTopic(db, identity, policy, input, options?)` is a separate human reviewer operation (`read` + `approve` + `policy.evidence`; automation-only denied) that restores a `needs_review`/`invalidated` topic against a registered fresh alias without rewriting historical provenance. `lifecycleHistory(...)` returns the append-only trigger and reviewer trail (redacting unauthorized aliases).
- `archiveExpiredEpisodes(db, identity, policy, input, options?)` requires `automate` and archives temporary `episode` records whose explicit `expiresAt <= now` in bounded resumable batches (with `dryRun` support and injected clock). Decisions, facts, procedures, and working memory never accept `expiresAt` or expire by age.

## Privileged export, purge & deletion recovery (`memlet/team/maintenance`)

`memlet/team/maintenance` (`src/team/maintenance.ts`) is host-only (`read` + `admin` on the target scope, never exposed over HTTP, CLI, or MCP) and implements `docs/team/ADR-deletion-recovery.md`:

- `exportScope(db, identity, policy, { workspace, scope })` produces a versioned (`version: 1`) read-only snapshot of authorized records and provenance, redacting inaccessible evidence (`source: null`, omitted registry entries).
- `purgeKnowledge(db, identity, policy, { workspace, scope, requestId, target, confirmation, dryRun?, expectedGenerations? })` requires a durable `requestId` (idempotent replay never broadens deletion to recreated generations), optional exact `expectedGenerations`, and exact confirmation (`purge:<scope>:<topic>` or `purge:<scope>`). Deletes matching `team_topics`, `team_lifecycle_outcomes`, `team_topic_watermarks`, and only attributed orphaned `team_lifecycle_events`, `team_evidence_watermarks`, and unreferenced `team_evidence_registry` entries leaf-first (FK-safe across rename chains), enqueueing opaque hashed tombstones (`scope_hash`, `actor_hash`, `confirmation_hash`) in `team_purge_outbox`. Scope-wide purges enumerate existing `generation_id`s so topics recreated later survive replay.
- `migrateDeletionLedger`, `relayPurgeOutbox`, `beginRestore`, `abortRestore`, `replayDeletionLedger`, and `cutoverRestore` implement contiguous frontier verification, durable restore-in-progress exclusion, lost-ack vs uncommitted outbox reconciliation, and `sqlite_sequence` advancement.
- **Retention & physical limits:** Logical removal is immediate across reads, history, pending queues, exports, and rebuilt FTS indexes. SQLite maintenance (`optimize`, `PRAGMA secure_delete = ON`, `VACUUM`) only overwrites/compacts database pages and does **not** guarantee physical disk erasure on CoW filesystems, SSD wear-leveling blocks, WAL/journal remnants, OS caches, or historical backups. External source systems (PRs, issues, git commits) are unaffected.

See [docs/team/OPERATIONS.md](docs/team/OPERATIONS.md) for the verified runtime/storage matrix, snapshot + deletion-ledger recovery runbook, downtime/rollback limits, and 10k-row WAL measurements (`node eval/team/verify-runtime.ts`).

## Contributor checkpoint

1. Pick one unblocked story from [the epic](https://github.com/bergaaberg/memlet/issues/3). Keep transport code outside the embedded entry point. Bring changes to policy, schema, lifecycle or contract back for review.
2. Reuse [the adapter suite](eval/team/conformance.ts) with connect, restart and revoke callbacks. The [reference fixture](test/team.test.ts) supplies writer, reviewer and reader roles. For a restricted transport, use a privileged test harness for operations the client must never expose.
3. Run `node --test test/team.test.ts`, `pnpm eval:team` and `node eval/team/scale.ts`. Compare [baseline and gates](eval/team/RESULTS.md). Include a refused case for each new write guard.
4. Run `pnpm build`, stage matching dist files and run `pnpm check`. Include results, limitations and migration impact in the PR. Keep secrets and provider logs out of fixtures.
