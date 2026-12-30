// Separate held-out M4.5 corpus for #41. Kept independent from frozen eval/team/corpus.ts.
export type M45Record = {
  scope: string;
  topic: string;
  summary: string;
  id: string;
  stale: boolean;
  kind: "fact" | "procedure" | "decision" | "episode" | "working";
};

export type M45Group =
  | "paraphrase"
  | "norwegian"
  | "punctuation"
  | "competing_scope"
  | "reversal"
  | "private_distractor"
  | "absent";

export type M45Task = {
  id: string;
  actor: "alice" | "bob";
  scopes: string[];
  query: string;
  group: M45Group;
  expected: string; // empty string => no hit allowed
  limit?: number;
};

export const m45Records: M45Record[] = [
  // Morphological/inflected paraphrases (project/fern)
  { scope: "project/fern", topic: "sec/certs", kind: "procedure", stale: false, id: "fern/sec/certs@1", summary: "Rotate TLS certificates every ninety days using the certbot timer." },
  { scope: "project/fern", topic: "auth/session", kind: "decision", stale: false, id: "fern/auth/session@1", summary: "Expire idle browser sessions after twelve hours." },
  { scope: "project/fern", topic: "hooks/retry", kind: "decision", stale: false, id: "fern/hooks/retry@1", summary: "Retry failed webhook deliveries with exponential backoff." },
  { scope: "project/fern", topic: "db/migrate", kind: "procedure", stale: false, id: "fern/db/migrate@1", summary: "Migrate database tables additively before deploying workers." },
  { scope: "project/fern", topic: "ops/snapshots", kind: "procedure", stale: false, id: "fern/ops/snapshots@1", summary: "Prune expired snapshots after thirty days." },
  { scope: "project/fern", topic: "deploy/strategy", kind: "decision", stale: false, id: "fern/deploy/strategy@1", summary: "Switch production traffic gradually using staged worker rollouts." },

  // Norwegian identifiers, diacritics (æ/ø/å), and inflections
  { scope: "project/fern", topic: "no/lonn", kind: "procedure", stale: false, id: "fern/no/lonn@1", summary: "Kjør Østfold lønnskjøring den tjuende hver måned." },
  { scope: "project/fern", topic: "no/apning", kind: "fact", stale: false, id: "fern/no/apning@1", summary: "Supportens åpningstider er mandag til fredag." },
  { scope: "project/fern", topic: "no/soknad", kind: "fact", stale: false, id: "fern/no/soknad@1", summary: "Alle søknadsfrister følger norsk tidssone." },
  { scope: "project/fern", topic: "no/fodselsdato", kind: "decision", stale: false, id: "fern/no/fodselsdato@1", summary: "Lagre fødselsdato uten personnummer i analysetabeller." },

  // Code identifiers, punctuation, and FTS boolean keywords
  { scope: "project/fern", topic: "infra/wrangler", kind: "procedure", stale: false, id: "fern/infra/wrangler@1", summary: "Keep route patterns inside wrangler.toml for preview deploys." },
  { scope: "project/fern", topic: "api/foo-bar/v2", kind: "decision", stale: false, id: "fern/api/foo-bar/v2@1", summary: "Serve paginated responses from foo-bar/v2 endpoints." },
  { scope: "project/fern", topic: "src/team/http.ts", kind: "fact", stale: false, id: "fern/src/team/http.ts@1", summary: "Validate HTTP 200 payloads in src/team/http.ts before returning." },
  { scope: "project/fern", topic: "db/site_moves", kind: "decision", stale: false, id: "fern/db/site_moves@1", summary: "Track ownership transfers in the site_moves table." },
  { scope: "project/fern", topic: "logic/operators", kind: "fact", stale: false, id: "fern/logic/operators@1", summary: "Boolean filters combine NOT AND OR clauses explicitly." },

  // Concrete value reversal (@1 superseded by @2)
  { scope: "project/fern", topic: "analytics/db", kind: "decision", stale: true, id: "fern/analytics/db@1", summary: "Use PostgreSQL for analytics warehouse queries." },
  { scope: "project/fern", topic: "analytics/db", kind: "decision", stale: false, id: "fern/analytics/db@2", summary: "Use ClickHouse for analytics warehouse queries." },
  { scope: "project/fern", topic: "ci/package", kind: "decision", stale: true, id: "fern/ci/package@1", summary: "Install dependencies with Yarn during CI builds." },
  { scope: "project/fern", topic: "ci/package", kind: "decision", stale: false, id: "fern/ci/package@2", summary: "Install dependencies with pnpm during CI builds." },

  // Whole-token discrimination ("go" vs "cargo"/"google")
  { scope: "project/fern", topic: "lang/cargo", kind: "fact", stale: false, id: "fern/lang/cargo@1", summary: "Package Rust crates with cargo and avoid google analytics." },
  { scope: "project/fern", topic: "lang/go", kind: "decision", stale: false, id: "fern/lang/go@1", summary: "Write small CLI health probes in Go binaries." },

  // Competing scopes (team vs project/pine)
  { scope: "team", topic: "cache/ttl", kind: "decision", stale: false, id: "team/cache/ttl@1", summary: "Cache public assets for one day." },
  { scope: "project/pine", topic: "cache/ttl", kind: "decision", stale: false, id: "pine/cache/ttl@1", summary: "Cache public assets for one hour." },
  { scope: "project/pine", topic: "ops/paging", kind: "procedure", stale: false, id: "pine/ops/paging@1", summary: "Escalate critical alerts to the primary rotation." },

  // Private distractors owned by bob (lexically overlapping with alice's queries)
  { scope: "private/bob", topic: "sec/certs", kind: "working", stale: false, id: "bob/sec/certs@1", summary: "Draft note about rotating TLS certificates locally." },
  { scope: "private/bob", topic: "analytics/db", kind: "working", stale: false, id: "bob/analytics/db@1", summary: "ClickHouse benchmark notes for private testing." },
  { scope: "private/bob", topic: "no/lonn", kind: "working", stale: false, id: "bob/no/lonn@1", summary: "Østfold lønnskjøring private scratchpad." },
  { scope: "private/bob", topic: "lang/go", kind: "working", stale: false, id: "bob/lang/go@1", summary: "Go CLI prototype notes." },
];

export const m45Tasks: M45Task[] = [
  // Morphological/inflected paraphrases (5) + hard semantic paraphrase (1)
  { id: "p-certs", actor: "alice", scopes: ["project/fern", "team"], query: "rotating certificates", group: "paraphrase", expected: "fern/sec/certs@1" },
  { id: "p-sessions", actor: "alice", scopes: ["project/fern", "team"], query: "expiring sessions", group: "paraphrase", expected: "fern/auth/session@1" },
  { id: "p-webhooks", actor: "alice", scopes: ["project/fern", "team"], query: "retrying webhooks", group: "paraphrase", expected: "fern/hooks/retry@1" },
  { id: "p-migrate", actor: "alice", scopes: ["project/fern", "team"], query: "migrating tables", group: "paraphrase", expected: "fern/db/migrate@1" },
  { id: "p-snapshots", actor: "alice", scopes: ["project/fern", "team"], query: "pruning snapshots", group: "paraphrase", expected: "fern/ops/snapshots@1" },
  { id: "p-cutover", actor: "alice", scopes: ["project/fern", "team"], query: "blue-green cutover", group: "paraphrase", expected: "fern/deploy/strategy@1" },

  // Norwegian diacritics & inflections (5)
  { id: "no-ostfold-upper", actor: "alice", scopes: ["project/fern", "team"], query: "ØSTFOLD lønnskjøring", group: "norwegian", expected: "fern/no/lonn@1" },
  { id: "no-ostfold-lower", actor: "alice", scopes: ["project/fern", "team"], query: "østfold", group: "norwegian", expected: "fern/no/lonn@1" },
  { id: "no-apning-upper", actor: "alice", scopes: ["project/fern", "team"], query: "Åpningstider", group: "norwegian", expected: "fern/no/apning@1" },
  { id: "no-soknad", actor: "alice", scopes: ["project/fern", "team"], query: "SØKNADSFRISTER", group: "norwegian", expected: "fern/no/soknad@1" },
  { id: "no-fodsel", actor: "alice", scopes: ["project/fern", "team"], query: "Fødselsdato", group: "norwegian", expected: "fern/no/fodselsdato@1" },

  // Punctuation, code identifiers, whole-token (6)
  { id: "id-wrangler", actor: "alice", scopes: ["project/fern", "team"], query: "wrangler.toml", group: "punctuation", expected: "fern/infra/wrangler@1" },
  { id: "id-foobar", actor: "alice", scopes: ["project/fern", "team"], query: "foo-bar/v2", group: "punctuation", expected: "fern/api/foo-bar/v2@1" },
  { id: "id-http-file", actor: "alice", scopes: ["project/fern", "team"], query: "src/team/http.ts", group: "punctuation", expected: "fern/src/team/http.ts@1" },
  { id: "id-site-moves", actor: "alice", scopes: ["project/fern", "team"], query: "site_moves", group: "punctuation", expected: "fern/db/site_moves@1" },
  { id: "id-bool-ops", actor: "alice", scopes: ["project/fern", "team"], query: "NOT AND OR", group: "punctuation", expected: "fern/logic/operators@1" },
  { id: "id-go-token", actor: "alice", scopes: ["project/fern", "team"], query: "go", group: "punctuation", expected: "fern/lang/go@1", limit: 1 },

  // Competing scope orders (4)
  { id: "cs-pine-first", actor: "bob", scopes: ["project/pine", "team"], query: "cache/ttl", group: "competing_scope", expected: "pine/cache/ttl@1", limit: 1 },
  { id: "cs-team-first", actor: "bob", scopes: ["team", "project/pine"], query: "cache/ttl", group: "competing_scope", expected: "team/cache/ttl@1", limit: 1 },
  { id: "cs-lex-pine", actor: "bob", scopes: ["project/pine", "team"], query: "public assets", group: "competing_scope", expected: "pine/cache/ttl@1", limit: 1 },
  { id: "cs-lex-team", actor: "bob", scopes: ["team", "project/pine"], query: "public assets", group: "competing_scope", expected: "team/cache/ttl@1", limit: 1 },

  // Concrete reversals: current value must hit @2 (2)
  { id: "rev-clickhouse", actor: "alice", scopes: ["project/fern", "team"], query: "ClickHouse analytics", group: "reversal", expected: "fern/analytics/db@2" },
  { id: "rev-pnpm", actor: "alice", scopes: ["project/fern", "team"], query: "pnpm CI", group: "reversal", expected: "fern/ci/package@2" },

  // Private distractors: alice queries with private/bob included must get fern, never bob (4)
  { id: "priv-certs", actor: "alice", scopes: ["private/bob", "project/fern", "team"], query: "rotating certificates", group: "private_distractor", expected: "fern/sec/certs@1" },
  { id: "priv-clickhouse", actor: "alice", scopes: ["private/bob", "project/fern", "team"], query: "ClickHouse", group: "private_distractor", expected: "fern/analytics/db@2" },
  { id: "priv-lonn", actor: "alice", scopes: ["private/bob", "project/fern", "team"], query: "Østfold", group: "private_distractor", expected: "fern/no/lonn@1" },
  { id: "priv-go", actor: "alice", scopes: ["private/bob", "project/fern", "team"], query: "go", group: "private_distractor", expected: "fern/lang/go@1", limit: 1 },

  // Genuine no-answer and superseded concrete values (6)
  { id: "abs-postgres", actor: "alice", scopes: ["project/fern", "team"], query: "PostgreSQL", group: "absent", expected: "" },
  { id: "abs-yarn", actor: "alice", scopes: ["project/fern", "team"], query: "Yarn", group: "absent", expected: "" },
  { id: "abs-private-only", actor: "alice", scopes: ["private/bob", "project/fern"], query: "scratchpad", group: "absent", expected: "" },
  { id: "abs-pine-only", actor: "alice", scopes: ["project/fern", "project/pine"], query: "escalate critical", group: "absent", expected: "" },
  { id: "abs-quantum", actor: "alice", scopes: ["project/fern", "team"], query: "quantum submarine", group: "absent", expected: "" },
  { id: "abs-punct", actor: "alice", scopes: ["project/fern", "team"], query: "***---***", group: "absent", expected: "" },
];

// Predeclared before tuning (#41).
export const m45Gate = {
  baselineExactMin: 1, // 20/20
  baselineTermsMin: 1, // 20/20
  baselineOverallMin: 46 / 60,
  heldOutMinGain: 0.1, // >= +10 percentage points recall@5 over C0 on held-out positives
  forbiddenMax: 0,
  staleMax: 0,
  absentHitsMax: 0,
  maxTokens: 1500,
  exactP95MsMax: 0.1,
  rareP95MsMax: 0.2,
  commonP95MsMax: 6.0,
  multiTermP95MsMax: 6.0,
  ftsSizeRatioMax: 1.5,
};
