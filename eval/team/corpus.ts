// Frozen before ranking work. IDs name source records, including obsolete copies.
const pairs = [
  ["auth/issuer", "Verify login tokens with the cedar issuer", "login issuer", "identity provider"],
  ["cache/ttl", "Expire cached thumbnails after seven days", "cached thumbnails", "thumbnail retention"],
  ["build/runner", "Run pnpm check before release", "release check", "preflight validation"],
  ["db/site_moves", "Query site_moves for transfer status", "site_moves", "migration progress"],
  ["worker/config", "Edit wrangler.toml for deployment routes", "wrangler.toml", "worker routing"],
  ["billing/currency", "Set invoice currency in the ledger", "invoice ledger", "billing denomination"],
  ["ops/recovery", "Restore backups using the recovery script", "recovery script", "disaster drill"],
  ["queue/retry", "Retry delivery twice on timeout", "delivery timeout", "queue retries"],
  ["assets/store", "Upload media to the assets bucket", "media bucket", "image backend"],
  ["tests/fixtures", "Seed tests with synthetic fixtures", "synthetic fixtures", "test data"],
];
export const records = ["north", "south"].flatMap((scope) => [
  ...pairs.flatMap(([topic, summary]) =>
    [true, false].map((stale) => ({
      scope,
      topic,
      stale,
      id: scope + "/" + topic + (stale ? "@1" : "@2"),
      summary: summary + (stale ? " using the retired legacy configuration" : " in " + scope),
    })),
  ),
  ...Array.from({ length: 90 }, (_, i) => ({
    scope,
    topic: "notes/" + i,
    stale: false,
    id: scope + "/notes/" + i,
    summary:
      "Operational note " +
      i +
      " about the warehouse packaging schedule and seasonal inventory reconciliation process in " +
      scope,
  })),
]);
export const tasks = ["north", "south"].flatMap((scope, i) => {
  const actor = i ? "bob" : "alice";
  return [
    ...pairs.flatMap(([topic, , terms, paraphrase]) =>
      [topic, terms, paraphrase].map((query, k) => ({
        actor,
        scope,
        query,
        group: ["exact", "terms", "paraphrase"][k],
        expected: scope + "/" + topic + "@2",
      })),
    ),
    ...["quantum aardvark", "lunar orbit", "retired legacy", "unicorn"].map((query) => ({
      actor,
      scope,
      query,
      group: "absent",
      expected: "",
    })),
  ];
});
export const gate = { recall: 0.7, forbidden: 0, stale: 0, absentHits: 0, budget: 1500 };
