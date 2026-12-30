# ADR · Evidence identity registry (`M4.5 E`, #42)

**Status:** Proposed for lead sign-off (gates M5 #18, #19, #21 behind checkpoint #37).  
**Related:** #3, #26, #30, #37, #43, #44.

## Decision

Keep public `Evidence` references as short, same-scope opaque aliases (`{ scope, ref }`). Resolve each alias inside a trusted server-side registry (`team_evidence_registry`) to typed repository and source identifiers.

- **Immutable binding:** Once minted for a `(workspace, scope, alias)`, the registry entry never changes in place. A new file revision or rename mints a **new** alias so historical revisions always cite the exact evidence that existed when they were approved.
- **No cross-scope alias sharing:** Two scopes citing the same underlying PR or file each mint their own same-scope alias. `source.scope === scope` stays strictly enforced.
- **No weakening of secret checks:** `label()` (`src/team/validation.ts`) and `looksSecret()` (`src/check.ts`) remain unchanged. Long repository-relative paths and full 40/64-char git commit SHAs live inside the typed registry columns rather than `source.ref`.

## Additive SQLite schema sketch (M5 migration)

```sql
CREATE TABLE IF NOT EXISTS team_evidence_registry (
  workspace TEXT NOT NULL,
  scope TEXT NOT NULL,
  alias TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK(source_type IN ('issue', 'pr', 'file')),
  repo_id TEXT NOT NULL,
  source_id TEXT,        -- required for 'issue'/'pr'; NULL for 'file'
  path TEXT,             -- required for 'file'; NULL for 'issue'/'pr'
  source_rev TEXT,       -- full 40/64-char commit SHA (required for 'file', optional for 'issue'/'pr')
  prior_alias TEXT,      -- optional rename link to an earlier same-scope alias
  created INTEGER NOT NULL,
  PRIMARY KEY (workspace, scope, alias),
  CHECK(
    (source_type IN ('issue', 'pr') AND source_id IS NOT NULL AND path IS NULL) OR
    (source_type = 'file' AND path IS NOT NULL AND source_rev IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS team_evidence_source ON team_evidence_registry(workspace, source_type, repo_id, source_id);
CREATE INDEX IF NOT EXISTS team_evidence_path ON team_evidence_registry(workspace, source_type, repo_id, path);
```

### Legacy short-reference migration

Existing rows in `team_topics` that carry short `ref` values (e.g., `pr/17`, `doc`) without a matching registry entry remain **valid opaque locators**:
- Reads (`get`, `history`) continue returning `{ scope, ref }` subject to `policy.evidence`.
- Automated M5 lifecycle events (#18, #19) **never** match unregistered (orphaned) aliases — only typed registry bindings can trigger automatic invalidation or review flags.

## Validation rules

| Field | Rule |
| --- | --- |
| `alias` (`source.ref`) | Passes existing `label()` (`^[a-zA-Z0-9][a-zA-Z0-9._:/#-]{0,119}$`, `!looksSecret()`). |
| `workspace` / `scope` | Passes existing `label()`. |
| `repo_id` | Stable provider-neutral identifier (e.g., `gh:123456789` or `repo:org/name`), `^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$`, `!looksSecret()`. Never a URL with embedded credentials (`user:pass@`). |
| `source_id` | Required for `issue`/`pr`; non-empty ASCII alphanumeric/dash/underscore up to 64 chars (e.g., `17`). |
| `path` | Required for `file`; normalized repo-relative POSIX path, length `1..1024`, no leading `/`, no `\`, no NUL, no `.` or `..` path segments, no URL scheme (`://`), no embedded credentials, no secret tokens. |
| `source_rev` | Required for `file`; full lowercase hex git SHA (`^[0-9a-f]{40}$` or `^[0-9a-f]{64}$`). Validated by hex-SHA regex directly (never weakening `looksSecret()`). |
| `prior_alias` | Optional; must pass `label()` and refer to an existing alias in the same `(workspace, scope)`. |

Reject any embedded credentials (`password=`, `sk_live_`, `ghp_`, `://user:pass@`) in every field before persistence.

## Authorization & redaction matrix

| Operation | Host check | Reader output |
| --- | --- | --- |
| `propose` | `read` + `propose` on `scope`; `alias` must exist in `team_evidence_registry` (or be explicitly allowed legacy opaque ref) and `policy.evidence(principal, { scope, ref: alias }) === true`. | Returns `{ scope, ref: alias }` only. Raw registry fields withheld from prompts and logs. |
| `review(approve)` | `read` + `approve` on `scope`; re-verifies `policy.evidence`. | Returns `{ scope, ref: alias }` only. |
| `get` / `history` / `pending` / `listPending` | `read` (plus `approve` for queue ops); re-verifies `policy.evidence` on every read. | Permitted: `{ scope, ref: alias }`. Denied: `source: null` (never leaks `repo_id`, `path`, `source_id`, or `source_rev`). |
| `orient` / `search` | `read` on each requested scope. | `Hit` / `Packet.prompt` omit raw registry metadata and evidence locators completely. |
| `export` (#21) | `admin` on `scope`; excludes inaccessible evidence and credentials. | Includes typed registry fields only for authorized records whose evidence the exporter may read; otherwise `source: null`. |

## Downstream consumption

- **#18 (tracker invalidation):** Queries `team_evidence_path` / `team_evidence_source` by `(workspace, source_type IN ('issue','pr'), repo_id, source_id)` to find matching `working` topics only. Two repositories sharing PR `17` have distinct `repo_id` values so only the intended topic changes.
- **#19 (procedure flagging):** Queries `team_evidence_path` by `(workspace, 'file', repo_id, path)` to find linked `procedure` topics. Renames link `prior_alias` → new alias without rewriting historical revisions.
- **#21 (scoped export & purge):** Exports authorized alias + typed metadata; purges alias bindings scoped to purged record generations when no surviving revision references the alias (see #44).

Fixtures: [evidence-identity.json](../../eval/team/fixtures/evidence-identity.json) · Validator: [team-evidence-spec.test.ts](../../test/team-evidence-spec.test.ts).
