import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { looksSecret } from "../src/check.ts";
import { label } from "../src/team/validation.ts";

type RegistryFixtureEntry = {
  alias: string;
  scope: string;
  sourceType: "issue" | "pr" | "file";
  repoId: string;
  sourceId: string | null;
  path: string | null;
  sourceRev: string | null;
  priorAlias?: string | null;
  expectValid: boolean;
};

type Fixture = {
  version: number;
  workspace: string;
  registry: RegistryFixtureEntry[];
  invalidEntries: (RegistryFixtureEntry & { case: string })[];
  scenarios: Record<string, unknown>[];
};

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPO_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const SOURCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

function isValidAlias(value: string): boolean {
  try {
    label(value);
    return true;
  } catch {
    return false;
  }
}

function isValidRepoPath(value: string): boolean {
  if (!value || value.length > 1024) return false;
  if (value.startsWith("/") || value.includes("\\") || value.includes("\0") || value.includes("://")) return false;
  const parts = value.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return false;
  return true;
}

function isValidRegistryEntry(entry: RegistryFixtureEntry): boolean {
  if (!isValidAlias(entry.alias) || !isValidAlias(entry.scope)) return false;
  if (!REPO_RE.test(entry.repoId) || looksSecret(entry.repoId)) return false;
  if (entry.priorAlias && !isValidAlias(entry.priorAlias)) return false;
  if (entry.sourceType === "issue" || entry.sourceType === "pr") {
    if (!entry.sourceId || !SOURCE_ID_RE.test(entry.sourceId) || entry.path !== null) return false;
    if (entry.sourceRev !== null && !SHA_RE.test(entry.sourceRev)) return false;
    return true;
  }
  if (entry.sourceType === "file") {
    if (!entry.path || !isValidRepoPath(entry.path)) return false;
    if (!entry.sourceRev || !SHA_RE.test(entry.sourceRev)) return false;
    return true;
  }
  return false;
}

test("evidence identity ADR fixtures validate against existing label/secret rules", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("../eval/team/fixtures/evidence-identity.json", import.meta.url), "utf8"),
  ) as Fixture;

  assert.equal(fixture.version, 1);
  assert.ok(isValidAlias(fixture.workspace));

  // Valid registry entries pass without weakening looksSecret() or label().
  for (const entry of fixture.registry) {
    assert.equal(isValidRegistryEntry(entry), entry.expectValid, `registry entry ${entry.alias}`);
  }
  // Confirm the long path (>120 chars) and full 40-char SHA are genuinely longer than label()/looksSecret() limits.
  const longPathEntry = fixture.registry.find((e) => e.alias === "file/runbook-v1")!;
  assert.ok(longPathEntry.path!.length > 120);
  assert.equal(looksSecret(longPathEntry.sourceRev!), true);
  assert.equal(isValidAlias(longPathEntry.alias), true);

  // Every invalid entry is rejected by the contract validator.
  for (const entry of fixture.invalidEntries) {
    assert.equal(isValidRegistryEntry(entry), false, `invalid case ${entry.case}`);
  }

  // Two repos sharing PR #17 match only the intended alias.
  const samePrScenario = fixture.scenarios.find((s) => s.case === "same_pr_number_distinct_repos") as {
    event: { sourceType: string; repoId: string; sourceId: string };
    expectedMatchedAliases: string[];
    expectedUnmatchedAliases: string[];
  };
  const matched = fixture.registry
    .filter(
      (e) =>
        e.sourceType === samePrScenario.event.sourceType &&
        e.repoId === samePrScenario.event.repoId &&
        e.sourceId === samePrScenario.event.sourceId,
    )
    .map((e) => e.alias);
  assert.deepEqual(matched, samePrScenario.expectedMatchedAliases);
  for (const excluded of samePrScenario.expectedUnmatchedAliases) {
    assert.ok(!matched.includes(excluded));
  }

  // Rename links priorAlias without altering original entry.
  const renamed = fixture.registry.find((e) => e.alias === "file/runbook-v2-renamed")!;
  assert.equal(renamed.priorAlias, "file/runbook-v1");
  assert.notEqual(renamed.path, longPathEntry.path);
});
