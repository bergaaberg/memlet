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
  expectedReason?: string;
};

type Fixture = {
  version: number;
  workspace: string;
  legacyTopicRefs: { scope: string; ref: string }[];
  registry: RegistryFixtureEntry[];
  invalidEntries: (RegistryFixtureEntry & { case: string; expectedReason: string })[];
  scenarios: Record<string, unknown>[];
};

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPO_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const SOURCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const CREDENTIAL_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk|pk|rk)[-_](?:live|test|ant|proj)?[-_]?[A-Za-z0-9]{12,}/,
  /\b(?:ghp|gho|ghs|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{12,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:password|passord|passwd|pwd|secret|token|api[_-]?key)\s*[:=]/i,
  /:\/\/[^/\s]+:[^/\s]+@/,
];

function isValidAlias(value: string): boolean {
  try {
    label(value);
    return true;
  } catch {
    return false;
  }
}

function hasCredentialPattern(value: string): boolean {
  return CREDENTIAL_PATTERNS.some((re) => re.test(value));
}

function isValidRepoPath(value: string): boolean {
  if (!value || value.length > 1024) return false;
  if (value.startsWith("/") || value.includes("\\") || value.includes("\0") || value.includes("://")) return false;
  const parts = value.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return false;
  return true;
}

class EvidenceRegistryModel {
  readonly workspace: string;
  readonly entries = new Map<string, RegistryFixtureEntry>();
  readonly legacyRefs = new Set<string>();
  readonly topics = new Map<string, { scope: string; topic: string; ref: string; summary: string }>();

  constructor(workspace: string, legacyRefs: { scope: string; ref: string }[]) {
    this.workspace = workspace;
    for (const item of legacyRefs) {
      this.legacyRefs.add(this.key(item.scope, item.ref));
    }
  }

  private key(scope: string, alias: string): string {
    return `${this.workspace}\0${scope}\0${alias}`;
  }

  validate(entry: RegistryFixtureEntry): string | null {
    if (!isValidAlias(entry.alias)) return "invalid_alias";
    if (!isValidAlias(entry.scope)) return "invalid_scope";
    if (!REPO_RE.test(entry.repoId) || looksSecret(entry.repoId) || hasCredentialPattern(entry.repoId)) {
      return "invalid_repo_id";
    }
    if (this.entries.has(this.key(entry.scope, entry.alias))) return "alias_immutable";
    if (this.legacyRefs.has(this.key(entry.scope, entry.alias))) return "legacy_alias_reserved";

    if (entry.sourceType === "issue" || entry.sourceType === "pr") {
      if (!entry.sourceId) return "missing_source_id";
      if (hasCredentialPattern(entry.sourceId) || looksSecret(entry.sourceId)) return "credential_in_source_id";
      if (!SOURCE_ID_RE.test(entry.sourceId)) return "invalid_source_id";
      if (entry.path !== null) return "non_null_path";
      if (entry.sourceRev !== null && !SHA_RE.test(entry.sourceRev)) return "invalid_source_rev";
    } else if (entry.sourceType === "file") {
      if (entry.sourceId !== null) return "file_source_id_must_be_null";
      if (!entry.path || !isValidRepoPath(entry.path)) return "invalid_path";
      if (hasCredentialPattern(entry.path)) return "credential_in_path";
      if (!entry.sourceRev || !SHA_RE.test(entry.sourceRev)) return "invalid_source_rev";
    } else {
      return "invalid_source_type";
    }

    if (entry.priorAlias) {
      if (!isValidAlias(entry.priorAlias) || entry.priorAlias === entry.alias) return "invalid_prior_alias";
      const prior = this.entries.get(this.key(entry.scope, entry.priorAlias));
      if (!prior) return "prior_alias_missing";
      if (prior.repoId !== entry.repoId) return "prior_alias_repo_mismatch";
      if (prior.sourceType !== entry.sourceType) return "prior_alias_type_mismatch";
    }
    return null;
  }

  register(entry: RegistryFixtureEntry): { ok: true } | { ok: false; reason: string } {
    const reason = this.validate(entry);
    if (reason) return { ok: false, reason };
    this.entries.set(this.key(entry.scope, entry.alias), { ...entry });
    return { ok: true };
  }

  matchEvent(event: { sourceType: string; repoId: string; sourceId: string }): string[] {
    const matched: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.sourceType === event.sourceType && entry.repoId === event.repoId && entry.sourceId === event.sourceId) {
        matched.push(entry.alias);
      }
    }
    return matched;
  }

  readTopic(scope: string, topic: string, canReadTopic: boolean, canReadEvidence: boolean) {
    if (!canReadTopic) return null;
    const row = this.topics.get(`${scope}\0${topic}`);
    if (!row) return null;
    return {
      scope: row.scope,
      topic: row.topic,
      summary: row.summary,
      source: canReadEvidence ? { scope: row.scope, ref: row.ref } : null,
    };
  }

  renderPrompt(scope: string, topic: string): string {
    const row = this.topics.get(`${scope}\0${topic}`);
    if (!row) return "";
    // Prompts include only sanitized topic payload — never raw registry metadata or evidence refs.
    return JSON.stringify({ scope: row.scope, topic: row.topic, summary: row.summary });
  }
}

test("evidence identity ADR contract model enforces independent refusals, registry integrity, orphan isolation, and redaction", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("../eval/team/fixtures/evidence-identity.json", import.meta.url), "utf8"),
  ) as Fixture;

  assert.equal(fixture.version, 1);
  assert.ok(isValidAlias(fixture.workspace));

  const model = new EvidenceRegistryModel(fixture.workspace, fixture.legacyTopicRefs);

  // Register valid entries in order; confirm immutable long paths and full SHAs work without weakening looksSecret().
  for (const entry of fixture.registry) {
    const result = model.register(entry);
    assert.deepEqual(result, { ok: true }, `expected valid registry entry ${entry.alias}`);
  }
  const longPathEntry = model.entries.get(`${fixture.workspace}\0project/fern\0file/runbook-v1`)!;
  assert.ok(longPathEntry.path!.length > 120);
  assert.equal(looksSecret(longPathEntry.sourceRev!), true);
  assert.equal(hasCredentialPattern(longPathEntry.path!), false);
  assert.equal(isValidAlias(longPathEntry.alias), true);

  // Exercise each independent refusal reason.
  for (const entry of fixture.invalidEntries) {
    const result = model.register(entry);
    assert.equal(result.ok, false, `invalid case ${entry.case} must be rejected`);
    if (!result.ok) {
      assert.equal(result.reason, entry.expectedReason, `invalid case ${entry.case} refusal reason`);
    }
  }

  // Scenario 1: two repos sharing PR #17 match only the intended alias.
  const samePrScenario = fixture.scenarios.find((s) => s.case === "same_pr_number_distinct_repos") as {
    event: { sourceType: string; repoId: string; sourceId: string };
    expectedMatchedAliases: string[];
    expectedUnmatchedAliases: string[];
  };
  const matched = model.matchEvent(samePrScenario.event);
  assert.deepEqual(matched, samePrScenario.expectedMatchedAliases);
  for (const excluded of samePrScenario.expectedUnmatchedAliases) {
    assert.ok(!matched.includes(excluded));
  }

  // Scenario 2: rename links priorAlias without altering the original registry entry.
  const renameScenario = fixture.scenarios.find((s) => s.case === "renamed_file_preserves_old_alias_immutably") as {
    oldAlias: string;
    newAlias: string;
    expectOldPathUnchanged: boolean;
    expectNewPriorAlias: string;
  };
  const oldEntry = model.entries.get(`${fixture.workspace}\0project/fern\0${renameScenario.oldAlias}`)!;
  const newEntry = model.entries.get(`${fixture.workspace}\0project/fern\0${renameScenario.newAlias}`)!;
  assert.equal(newEntry.priorAlias, renameScenario.expectNewPriorAlias);
  assert.equal(oldEntry.path !== newEntry.path, renameScenario.expectOldPathUnchanged);

  // Scenario 3: orphaned legacy alias stays readable when authorized, but is never matched by automation.
  const orphanScenario = fixture.scenarios.find((s) => s.case === "orphaned_legacy_alias_ignored_by_automation") as {
    scope: string;
    legacyTopicAlias: string;
    event: { sourceType: string; repoId: string; sourceId: string };
    expectReadableIfAuthorized: boolean;
    expectMatchedByAutomation: boolean;
  };
  model.topics.set(`${orphanScenario.scope}\0legacy/topic`, {
    scope: orphanScenario.scope,
    topic: "legacy/topic",
    ref: orphanScenario.legacyTopicAlias,
    summary: "Legacy note citing short PR ref.",
  });
  const legacyRead = model.readTopic(orphanScenario.scope, "legacy/topic", true, true);
  assert.equal(legacyRead !== null && legacyRead.source?.ref === orphanScenario.legacyTopicAlias, orphanScenario.expectReadableIfAuthorized);
  const autoMatches = model.matchEvent(orphanScenario.event);
  assert.equal(autoMatches.includes(orphanScenario.legacyTopicAlias), orphanScenario.expectMatchedByAutomation);
  assert.equal(autoMatches.includes(orphanScenario.legacyTopicAlias), false);

  // Scenario 4: redacted read returns source: null and prompt omits all raw registry metadata.
  const redactScenario = fixture.scenarios.find((s) => s.case === "redacted_read_hides_registry_fields") as {
    scope: string;
    topic: string;
    alias: string;
    readerHasTopicRead: boolean;
    readerHasEvidenceRead: boolean;
    expectedRecordSource: null | { scope: string; ref: string };
    expectedPromptContainsRegistryFields: boolean;
  };
  model.topics.set(`${redactScenario.scope}\0${redactScenario.topic}`, {
    scope: redactScenario.scope,
    topic: redactScenario.topic,
    ref: redactScenario.alias,
    summary: "Rotate certificates every ninety days.",
  });
  const redacted = model.readTopic(
    redactScenario.scope,
    redactScenario.topic,
    redactScenario.readerHasTopicRead,
    redactScenario.readerHasEvidenceRead,
  );
  assert.ok(redacted);
  assert.equal(redacted.source, redactScenario.expectedRecordSource);
  assert.equal(redacted.source, null);

  const prompt = model.renderPrompt(redactScenario.scope, redactScenario.topic);
  const containsRegistryFields =
    prompt.includes(longPathEntry.repoId) ||
    prompt.includes(longPathEntry.path!) ||
    prompt.includes(longPathEntry.sourceRev!) ||
    prompt.includes(redactScenario.alias);
  assert.equal(containsRegistryFields, redactScenario.expectedPromptContainsRegistryFields);
  assert.equal(containsRegistryFields, false);
});
