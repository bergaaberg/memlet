// Fresh held-out M6 retrieval corpus for #29.
// Independent of frozen eval/team/corpus.ts (68 tasks) and eval/team/corpus-m45.ts (33 tasks).
export type M6Record = {
  scope: string;
  topic: string;
  summary: string;
  id: string;
  stale: boolean;
  kind: "fact" | "procedure" | "decision" | "episode" | "working";
};

export type M6Group =
  | "morphological_paraphrase"
  | "semantic_paraphrase"
  | "norwegian"
  | "punctuation"
  | "competing_scope"
  | "reversal"
  | "private_distractor"
  | "absent";

export type M6Task = {
  id: string;
  actor: "alice" | "bob";
  scopes: string[];
  query: string;
  group: M6Group;
  expected: string; // empty string => no hit allowed
  limit?: number;
};

export const m6Records: M6Record[] = [
  // Morphological paraphrase records (project/fern) — inflected forms vs base forms
  { scope: "project/fern", topic: "m6/mon-alerts", kind: "procedure", stale: false, id: "m6/mon-alerts@1", summary: "Monitor worker latency spikes using edge telemetry." },
  { scope: "project/fern", topic: "m6/idx-rebuild", kind: "procedure", stale: false, id: "m6/idx-rebuild@1", summary: "Rebuild corrupted search indexes during maintenance windows." },
  { scope: "project/fern", topic: "m6/cmp-bundle", kind: "decision", stale: false, id: "m6/cmp-bundle@1", summary: "Compile TypeScript packages with strict mode enabled." },
  { scope: "project/fern", topic: "m6/enc-backup", kind: "decision", stale: false, id: "m6/enc-backup@1", summary: "Encrypt nightly archive snapshots before offsite upload." },
  { scope: "project/fern", topic: "m6/thr-ingress", kind: "decision", stale: false, id: "m6/thr-ingress@1", summary: "Throttle bursty webhook callers at sixty requests per minute." },
  { scope: "project/fern", topic: "m6/val-schema", kind: "procedure", stale: false, id: "m6/val-schema@1", summary: "Validate incoming payload schemas before touching storage." },
  { scope: "project/fern", topic: "m6/arc-episode", kind: "procedure", stale: false, id: "m6/arc-episode@1", summary: "Archive expired temporary episodes in bounded batches." },
  { scope: "project/fern", topic: "m6/prv-tenant", kind: "procedure", stale: false, id: "m6/prv-tenant@1", summary: "Provision isolated workspace databases with foreign keys enabled." },
  { scope: "project/fern", topic: "m6/sch-cron", kind: "procedure", stale: false, id: "m6/sch-cron@1", summary: "Schedule weekly integrity checks across replica buckets." },
  { scope: "project/fern", topic: "m6/blk-abusive", kind: "decision", stale: false, id: "m6/blk-abusive@1", summary: "Block abusive crawler subnets at the gateway layer." },
  { scope: "project/fern", topic: "m6/dep-preview", kind: "procedure", stale: false, id: "m6/dep-preview@1", summary: "Deploy preview builds from pull request branches automatically." },
  { scope: "project/fern", topic: "m6/pur-ledger", kind: "decision", stale: false, id: "m6/pur-ledger@1", summary: "Purge deleted topic generations via opaque ledger tombstones." },
  { scope: "project/fern", topic: "m6/ins-trace", kind: "procedure", stale: false, id: "m6/ins-trace@1", summary: "Inspect slow query traces before changing table layouts." },
  { scope: "project/fern", topic: "m6/ver-signer", kind: "decision", stale: false, id: "m6/ver-signer@1", summary: "Verify detached artifact signatures before promoting releases." },
  { scope: "project/fern", topic: "m6/syn-mirror", kind: "procedure", stale: false, id: "m6/syn-mirror@1", summary: "Synchronize staging mirrors from sanitized fixtures nightly." },
  { scope: "project/fern", topic: "m6/can-timer", kind: "decision", stale: false, id: "m6/can-timer@1", summary: "Cancel orphaned background timers during graceful shutdown." },

  // Pure semantic paraphrase targets (zero shared stems with queries — honest lexical limit)
  { scope: "project/fern", topic: "m6/sem-rollout", kind: "decision", stale: false, id: "m6/sem-rollout@1", summary: "Ramp production traffic gradually using canary percentages." },
  { scope: "project/fern", topic: "m6/sem-outage", kind: "procedure", stale: false, id: "m6/sem-outage@1", summary: "Page the secondary engineer when primary responders miss five minutes." },
  { scope: "project/fern", topic: "m6/sem-secrets", kind: "decision", stale: false, id: "m6/sem-secrets@1", summary: "Keep API keys inside the encrypted vault rather than git repositories." },
  { scope: "project/fern", topic: "m6/sem-cost", kind: "decision", stale: false, id: "m6/sem-cost@1", summary: "Reuse cached build artifacts to lower monthly runner spend." },

  // Norwegian diacritics and case folding
  { scope: "project/fern", topic: "m6/no-kjoring", kind: "procedure", stale: false, id: "m6/no-kjoring@1", summary: "Kjør nattlig sikkerhetskopiering klokken tre på østlandet." },
  { scope: "project/fern", topic: "m6/no-tilgang", kind: "decision", stale: false, id: "m6/no-tilgang@1", summary: "Alle må bekrefte tilgangsnøkkel med årlig revisjon." },
  { scope: "project/fern", topic: "m6/no-beregning", kind: "fact", stale: false, id: "m6/no-beregning@1", summary: "Momsberegning bruker norsk avrundingsregel i fakturamodulet." },
  { scope: "project/fern", topic: "m6/no-varsel", kind: "procedure", stale: false, id: "m6/no-varsel@1", summary: "Send driftsvarsel til vakttelefon ved høy kølengde." },

  // Punctuation, code paths, identifiers, and FTS keywords
  { scope: "project/fern", topic: "m6/cfg/tsconfig", kind: "fact", stale: false, id: "m6/cfg/tsconfig@1", summary: "Build emitted declarations using tsconfig.build.json strictly." },
  { scope: "project/fern", topic: "m6/sql/outbox", kind: "fact", stale: false, id: "m6/sql/outbox@1", summary: "Pending deletions queue inside the team_purge_outbox table." },
  { scope: "project/fern", topic: "m6/src/lifecycle", kind: "fact", stale: false, id: "m6/src/lifecycle@1", summary: "Host automation imports handlers from src/team/lifecycle.ts only." },
  { scope: "project/fern", topic: "m6/bool/expr", kind: "fact", stale: false, id: "m6/bool/expr@1", summary: "Filter expressions accept literal AND OR NOT keywords safely." },

  // Competing scopes (project/api vs team)
  { scope: "team", topic: "m6/cache/ttl", kind: "decision", stale: false, id: "team/m6/cache/ttl@1", summary: "Cache API responses for ten minutes globally." },
  { scope: "project/api", topic: "m6/cache/ttl", kind: "decision", stale: false, id: "api/m6/cache/ttl@1", summary: "Cache API responses for thirty seconds locally." },
  { scope: "project/api", topic: "m6/ops/freeze", kind: "procedure", stale: false, id: "api/m6/ops/freeze@1", summary: "Freeze schema migrations on Fridays after noon." },

  // Concrete value reversals (@1 superseded by @2)
  { scope: "project/fern", topic: "m6/rev/queue", kind: "decision", stale: true, id: "m6/rev/queue@1", summary: "Route async notifications through RabbitMQ brokers." },
  { scope: "project/fern", topic: "m6/rev/queue", kind: "decision", stale: false, id: "m6/rev/queue@2", summary: "Route async notifications through NATS JetStream." },
  { scope: "project/fern", topic: "m6/rev/format", kind: "decision", stale: true, id: "m6/rev/format@1", summary: "Serialize audit exports as XML envelopes." },
  { scope: "project/fern", topic: "m6/rev/format", kind: "decision", stale: false, id: "m6/rev/format@2", summary: "Serialize audit exports as NDJSON streams." },
  { scope: "project/fern", topic: "m6/rev/region", kind: "decision", stale: true, id: "m6/rev/region@1", summary: "Pin primary database nodes to eu-west-1." },
  { scope: "project/fern", topic: "m6/rev/region", kind: "decision", stale: false, id: "m6/rev/region@2", summary: "Pin primary database nodes to eu-north-1." },
  { scope: "project/fern", topic: "m6/rev/timeout", kind: "decision", stale: true, id: "m6/rev/timeout@1", summary: "Abort upstream RPC calls after thirty seconds." },
  { scope: "project/fern", topic: "m6/rev/timeout", kind: "decision", stale: false, id: "m6/rev/timeout@2", summary: "Abort upstream RPC calls after eight seconds." },

  // Private distractors owned by bob (lexically overlapping with alice's queries)
  { scope: "private/bob", topic: "m6/mon-alerts", kind: "working", stale: false, id: "bob/m6/mon-alerts@1", summary: "Monitoring worker latency spikes in local sandbox." },
  { scope: "private/bob", topic: "m6/rev/queue", kind: "working", stale: false, id: "bob/m6/rev/queue@1", summary: "JetStream benchmark scratchpad notes." },
  { scope: "private/bob", topic: "m6/no-kjoring", kind: "working", stale: false, id: "bob/m6/no-kjoring@1", summary: "Private østlandet backup timing notes." },
  { scope: "private/bob", topic: "m6/cfg/tsconfig", kind: "working", stale: false, id: "bob/m6/cfg/tsconfig@1", summary: "Draft tsconfig.build.json flags experiment." },
];

export const m6Tasks: M6Task[] = [
  // Morphological paraphrases (16)
  { id: "m6p-monitor", actor: "alice", scopes: ["project/fern", "team"], query: "monitoring latencies", group: "morphological_paraphrase", expected: "m6/mon-alerts@1" },
  { id: "m6p-index", actor: "alice", scopes: ["project/fern", "team"], query: "rebuilding indexing", group: "morphological_paraphrase", expected: "m6/idx-rebuild@1" },
  { id: "m6p-compile", actor: "alice", scopes: ["project/fern", "team"], query: "compiling packaged", group: "morphological_paraphrase", expected: "m6/cmp-bundle@1" },
  { id: "m6p-encrypt", actor: "alice", scopes: ["project/fern", "team"], query: "encrypting uploading", group: "morphological_paraphrase", expected: "m6/enc-backup@1" },
  { id: "m6p-throttle", actor: "alice", scopes: ["project/fern", "team"], query: "throttling requested", group: "morphological_paraphrase", expected: "m6/thr-ingress@1" },
  { id: "m6p-validate", actor: "alice", scopes: ["project/fern", "team"], query: "validating payloads", group: "morphological_paraphrase", expected: "m6/val-schema@1" },
  { id: "m6p-archive", actor: "alice", scopes: ["project/fern", "team"], query: "archiving expiring", group: "morphological_paraphrase", expected: "m6/arc-episode@1" },
  { id: "m6p-provision", actor: "alice", scopes: ["project/fern", "team"], query: "provisioning isolated", group: "morphological_paraphrase", expected: "m6/prv-tenant@1" },
  { id: "m6p-schedule", actor: "alice", scopes: ["project/fern", "team"], query: "scheduling checking", group: "morphological_paraphrase", expected: "m6/sch-cron@1" },
  { id: "m6p-block", actor: "alice", scopes: ["project/fern", "team"], query: "blocking crawlers", group: "morphological_paraphrase", expected: "m6/blk-abusive@1" },
  { id: "m6p-deploy", actor: "alice", scopes: ["project/fern", "team"], query: "deploying previews", group: "morphological_paraphrase", expected: "m6/dep-preview@1" },
  { id: "m6p-purge", actor: "alice", scopes: ["project/fern", "team"], query: "purging tombstone", group: "morphological_paraphrase", expected: "m6/pur-ledger@1" },
  { id: "m6p-inspect", actor: "alice", scopes: ["project/fern", "team"], query: "inspecting changing", group: "morphological_paraphrase", expected: "m6/ins-trace@1" },
  { id: "m6p-verify", actor: "alice", scopes: ["project/fern", "team"], query: "verifying promoted", group: "morphological_paraphrase", expected: "m6/ver-signer@1" },
  { id: "m6p-sync", actor: "alice", scopes: ["project/fern", "team"], query: "synchronizing sanitized", group: "morphological_paraphrase", expected: "m6/syn-mirror@1" },
  { id: "m6p-cancel", actor: "alice", scopes: ["project/fern", "team"], query: "canceling timers", group: "morphological_paraphrase", expected: "m6/can-timer@1" },

  // Semantic paraphrases — zero shared stems (4)
  { id: "m6s-rollout", actor: "alice", scopes: ["project/fern", "team"], query: "blue green deployment", group: "semantic_paraphrase", expected: "m6/sem-rollout@1" },
  { id: "m6s-outage", actor: "alice", scopes: ["project/fern", "team"], query: "incident escalation path", group: "semantic_paraphrase", expected: "m6/sem-outage@1" },
  { id: "m6s-secrets", actor: "alice", scopes: ["project/fern", "team"], query: "credential storage policy", group: "semantic_paraphrase", expected: "m6/sem-secrets@1" },
  { id: "m6s-cost", actor: "alice", scopes: ["project/fern", "team"], query: "CI billing reduction", group: "semantic_paraphrase", expected: "m6/sem-cost@1" },

  // Norwegian (4)
  { id: "m6no-ost", actor: "alice", scopes: ["project/fern", "team"], query: "ØSTLANDET sikkerhetskopiering", group: "norwegian", expected: "m6/no-kjoring@1" },
  { id: "m6no-arlig", actor: "alice", scopes: ["project/fern", "team"], query: "ÅRLIG tilgangsnøkkel", group: "norwegian", expected: "m6/no-tilgang@1" },
  { id: "m6no-moms", actor: "alice", scopes: ["project/fern", "team"], query: "MOMSBEREGNING", group: "norwegian", expected: "m6/no-beregning@1" },
  { id: "m6no-kolengde", actor: "alice", scopes: ["project/fern", "team"], query: "kølengde", group: "norwegian", expected: "m6/no-varsel@1" },

  // Punctuation / code identifiers (4)
  { id: "m6id-tsconfig", actor: "alice", scopes: ["project/fern", "team"], query: "tsconfig.build.json", group: "punctuation", expected: "m6/cfg/tsconfig@1" },
  { id: "m6id-outbox", actor: "alice", scopes: ["project/fern", "team"], query: "team_purge_outbox", group: "punctuation", expected: "m6/sql/outbox@1" },
  { id: "m6id-lifecycle", actor: "alice", scopes: ["project/fern", "team"], query: "src/team/lifecycle.ts", group: "punctuation", expected: "m6/src/lifecycle@1" },
  { id: "m6id-bool", actor: "alice", scopes: ["project/fern", "team"], query: "AND OR NOT", group: "punctuation", expected: "m6/bool/expr@1" },

  // Competing scopes (4)
  { id: "m6cs-api-exact", actor: "bob", scopes: ["project/api", "team"], query: "m6/cache/ttl", group: "competing_scope", expected: "api/m6/cache/ttl@1", limit: 1 },
  { id: "m6cs-team-exact", actor: "bob", scopes: ["team", "project/api"], query: "m6/cache/ttl", group: "competing_scope", expected: "team/m6/cache/ttl@1", limit: 1 },
  { id: "m6cs-api-lex", actor: "bob", scopes: ["project/api", "team"], query: "API responses", group: "competing_scope", expected: "api/m6/cache/ttl@1", limit: 1 },
  { id: "m6cs-team-lex", actor: "bob", scopes: ["team", "project/api"], query: "API responses", group: "competing_scope", expected: "team/m6/cache/ttl@1", limit: 1 },

  // Value reversals — must return @2 (4)
  { id: "m6rv-queue", actor: "alice", scopes: ["project/fern", "team"], query: "JetStream", group: "reversal", expected: "m6/rev/queue@2" },
  { id: "m6rv-format", actor: "alice", scopes: ["project/fern", "team"], query: "NDJSON", group: "reversal", expected: "m6/rev/format@2" },
  { id: "m6rv-region", actor: "alice", scopes: ["project/fern", "team"], query: "eu-north-1", group: "reversal", expected: "m6/rev/region@2" },
  { id: "m6rv-timeout", actor: "alice", scopes: ["project/fern", "team"], query: "eight seconds", group: "reversal", expected: "m6/rev/timeout@2" },

  // Private distractors (4)
  { id: "m6pv-mon", actor: "alice", scopes: ["private/bob", "project/fern", "team"], query: "monitoring latency", group: "private_distractor", expected: "m6/mon-alerts@1" },
  { id: "m6pv-queue", actor: "alice", scopes: ["private/bob", "project/fern", "team"], query: "JetStream", group: "private_distractor", expected: "m6/rev/queue@2" },
  { id: "m6pv-no", actor: "alice", scopes: ["private/bob", "project/fern", "team"], query: "østlandet", group: "private_distractor", expected: "m6/no-kjoring@1" },
  { id: "m6pv-cfg", actor: "alice", scopes: ["private/bob", "project/fern", "team"], query: "tsconfig.build.json", group: "private_distractor", expected: "m6/cfg/tsconfig@1" },

  // Absent & superseded concrete terms (6)
  { id: "m6ab-rabbit", actor: "alice", scopes: ["project/fern", "team"], query: "RabbitMQ", group: "absent", expected: "" },
  { id: "m6ab-xml", actor: "alice", scopes: ["project/fern", "team"], query: "XML envelopes", group: "absent", expected: "" },
  { id: "m6ab-west", actor: "alice", scopes: ["project/fern", "team"], query: "eu-west-1", group: "absent", expected: "" },
  { id: "m6ab-priv", actor: "alice", scopes: ["private/bob", "project/fern"], query: "scratchpad", group: "absent", expected: "" },
  { id: "m6ab-api-only", actor: "alice", scopes: ["project/fern", "project/api"], query: "Fridays after noon", group: "absent", expected: "" },
  { id: "m6ab-punct", actor: "alice", scopes: ["project/fern", "team"], query: "###$$$###", group: "absent", expected: "" },
];

// Baseline/M4.5/safety/budget thresholds inherit from frozen eval/team/corpus.ts and
// eval/team/RETRIEVAL.md (bc9f667). M6-specific recall/latency targets below were defined
// on this branch (#29) and kept unretuned after running the comparison.
export const m6Gate = {
  baselineExactMin: 1, // 20/20
  baselineTermsMin: 1, // 20/20
  baselineOverallMin: 46 / 60,
  m45MinOverall: 25 / 27,
  m6MinGainVsC0: 0.1, // >= +10 pp overall held-out gain over C0
  m6MorphologicalMin: 0.8, // >= 80% recall on morphological_paraphrase
  forbiddenMax: 0,
  staleMax: 0,
  absentHitsMax: 0,
  maxTokens: 1500,
  exactP95MsMax: 0.1,
  rareP95MsMax: 0.2,
  commonP95MsMax: 4.5,
  multiTermP95MsMax: 2.0,
  ftsSizeRatioMax: 1.5,
};
