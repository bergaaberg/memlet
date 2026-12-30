# ADR · Evidence identity registry (`M4.5 E`, #42)

**Status:** Proposed for lead sign-off (gates M5 #18, #19, #21 behind checkpoint #37).  
**Related:** #3, #26, #30, #37, #43, #44.

## Decision

Keep public `Evidence` references as short, same-scope opaque aliases (`{ scope, ref }`). Resolve each alias inside a trusted server-side registry (`team_evidence_registry`) to typed repository and source identifiers.

- **Immutable binding:** Once minted for a `(workspace, scope, alias)`, the registry entry never changes in place. A new file revision or rename mints a **new** alias so historical revisions always cite the exact evidence that existed when they were approved.
- **No cross-scope alias sharing:** Two scopes citing the same underlying PR or file each mint their own same-scope alias. `source.scope === scope` stays strictly enforced.
- **No weakening of secret checks:** `label()` (`src/team/validation.ts`) and `looksSecret()` (`src/check.ts`) remain unchanged. Long repository-relative paths and full 40/64-char git commit SHAs live inside the typed registry columns rather than `source.ref`.
- **Immutable repository identity:** `repo_id` MUST prefer an immutable provider-assigned repository ID (e.g., `gh:1001`, `gl:42891`) over a mutable `owner/name` slug alone, so repository renames or transfers cannot hijack or disconnect bindings.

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
  prior_alias TEXT,      -- optional rename link to an earlier same-workspace, same-scope alias
  created INTEGER NOT NULL,
  PRIMARY KEY (workspace, scope, alias),
  FOREIGN KEY (workspace, scope, prior_alias) REFERENCES team_evidence_registry(workspace, scope, alias),
  CHECK(
    (source_type IN ('issue', 'pr') AND source_id IS NOT NULL AND path IS NULL) OR
    (source_type = 'file' AND source_id IS NULL AND path IS NOT NULL AND source_rev IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS team_evidence_source ON team_evidence_registry(workspace, source_type, repo_id, source_id);
CREATE INDEX IF NOT EXISTS team_evidence_path ON team_evidence_registry(workspace, source_type, repo_id, path);
```

In addition to the composite `FOREIGN KEY`, the registration operation enforces that a `prior_alias` link stays within the **same `workspace`, same `scope`, same `repo_id`, and same `source_type`**, and is never self-referential (`prior_alias !== alias`).

### Legacy short-reference migration & anti-hijack rule

Existing rows in `team_topics` that carry short `ref` values (e.g., `pr/17`, `doc`) without a matching registry entry remain **valid opaque locators**:
- Reads (`get`, `history`) continue returning `{ scope, ref }` subject to `policy.evidence`.
- Automated M5 lifecycle events (#18, #19) **never** match unregistered (orphaned) aliases — only typed registry bindings can trigger automatic invalidation or review flags.
- **Anti-hijack rule:** Minting a new registry entry `(workspace, scope, alias)` MUST **reject** any `alias` that already exists as an unregistered legacy `source_ref` in `team_topics` for that scope (across `current`, `superseded`, `pending`, and `rejected` rows), unless performed by an explicit, audited backfill migration. Newly minted aliases use unique/dedicated names so legacy aliases can never silently bind to unrelated evidence later.

## Validation rules

| Field | Rule |
| --- | --- |
| `alias` (`source.ref`) | Passes existing `label()` (`^[a-zA-Z0-9][a-zA-Z0-9._:/#-]{0,119}$`, `!looksSecret()`). Must not rebind an existing registry alias or hijack an unregistered legacy `source_ref`. |
| `workspace` / `scope` | Passes existing `label()`. |
| `repo_id` | Prefer immutable provider repository ID (e.g., `gh:1001`, `gl:42891`) over mutable `owner/name` alone. Matches `^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$`, `!looksSecret()`, no embedded credentials (`user:pass@`), no credential patterns. |
| `source_id` | Required for `issue`/`pr`; **must be `NULL` for `file`**. Non-empty ASCII alphanumeric/dash/underscore up to 64 chars, `!looksSecret()`, and no credential patterns. |
| `path` | Required for `file`; **must be `NULL` for `issue`/`pr`**. Normalized repo-relative POSIX path, length `1..1024`, no leading `/`, no `\`, no NUL, no `.` or `..` path segments, no URL scheme (`://`), no embedded credentials, and no credential patterns (e.g., `password=`, `secret=`, `token=`, `api_key=`, provider keys). Legitimate long paths (`>120` chars) remain allowed. |
| `source_rev` | Required for `file`; full lowercase hex git SHA (`^[0-9a-f]{40}$` or `^[0-9a-f]{64}$`). Validated by hex-SHA regex directly (never weakening `looksSecret()`). |
| `prior_alias` | Optional; must pass `label()`, differ from `alias`, exist in the actual same-`(workspace, scope)` registry, and match the same `repo_id` and `source_type`. |

Reject embedded credentials and provider-key patterns (`password=`, `passwd=`, `pwd=`, `secret=`, `token=`, `api_key=`, `sk_live_`, `ghp_`, `github_pat_`, `xox...`, `AKIA...`, `-----BEGIN ... PRIVATE KEY-----`, `://user:pass@`) in `alias`, `repo_id`, `source_id`, and `path` before persistence, without weakening `looksSecret()` or rejecting valid long paths or full hex SHAs.

## Authorization & redaction matrix

| Operation | Host check | Reader output |
| --- | --- | --- |
| `propose` | `read` + `propose` on `scope`; `alias` must exist in `team_evidence_registry` (or be explicitly allowed legacy opaque ref) and `policy.evidence(principal, { scope, ref: alias }) === true`. | Returns `{ scope, ref: alias }` only. Raw registry fields withheld from prompts and logs. |
| `review(approve)` | `read` + `approve` on `scope`; re-verifies `policy.evidence`. | Returns `{ scope, ref: alias }` only. |
| `get` / `history` / `pending` / `listPending` | `read` (plus `approve` for queue ops); re-verifies `policy.evidence` on every read. | Permitted: `{ scope, ref: alias }`. Denied: `source: null` (never leaks `repo_id`, `path`, `source_id`, or `source_rev`). |
| `orient` / `search` | `read` on each requested scope. | `Hit` / `Packet.prompt` omit raw registry metadata and evidence locators completely. |
| `export` (#21) | `admin` on `scope`. | Includes registry metadata only inside explicitly authorized backup/audit export; omitted from redacted exports. |

Fixtures: [evidence-identity.json](../../eval/team/fixtures/evidence-identity.json) · Validator & contract model: [team-evidence-spec.test.ts](../../test/team-evidence-spec.test.ts).
