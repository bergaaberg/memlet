import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

type LifecycleCase = {
  id: string;
  actorRights: string[];
  eventType: string;
  targetKind?: string;
  topicRepoId?: string;
  eventRepoId?: string;
  expiresAt?: number;
  ordering?: { mode: string; priorSeq?: number; eventSeq?: number; rev?: string };
  expectedError?: string;
  expectedOutcome?: string;
  expectedAvailability?: string;
  expectedAvailabilityChange?: string | null;
  targets?: { topic: string; kind: string; expectedAvailability: string }[];
  pendingProposalStaysPending?: boolean;
  expectedOldAliasImmutable?: boolean;
  duplicateEventId?: boolean;
  expectSingleCurrentRevision?: boolean;
  expectRebuildMatchesLive?: boolean;
};

type Fixture = {
  version: number;
  clockNowMs: number;
  cases: LifecycleCase[];
};

test("lifecycle events ADR fixtures enforce authority, ordering, expiry boundary and immutability", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("../eval/team/fixtures/lifecycle-events.json", import.meta.url), "utf8"),
  ) as Fixture;

  assert.equal(fixture.version, 1);
  const ids = fixture.cases.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, "fixture case IDs must be unique");

  for (const c of fixture.cases) {
    // Ordinary read/propose/approve actors must be rejected.
    if (!c.actorRights.includes("automate")) {
      assert.equal(c.expectedError, "missing", `${c.id}: unauthorized actor must fail closed`);
      assert.equal(c.expectedAvailabilityChange, null, c.id);
      continue;
    }

    if (c.eventType === "episode_expired") {
      const shouldArchive = c.targetKind === "episode" && c.expiresAt !== undefined && c.expiresAt <= fixture.clockNowMs;
      assert.equal(c.expectedAvailability, shouldArchive ? "archived" : "active", c.id);
    }

    if (c.ordering?.mode === "source_seq" && c.ordering.priorSeq !== undefined && c.ordering.eventSeq !== undefined) {
      if (c.ordering.eventSeq <= c.ordering.priorSeq) {
        assert.equal(c.expectedOutcome, "stale", c.id);
        assert.equal(c.expectedAvailability, "active", c.id);
      } else if (c.eventType === "reopened") {
        assert.equal(c.expectedAvailability, "needs_review", c.id);
      }
    }

    if (c.ordering?.mode === "ambiguous") {
      assert.equal(c.expectedAvailability, "needs_review", c.id);
      assert.notEqual(c.expectedAvailability, "active", c.id);
    }
  }

  // pr_merged invalidates working state but leaves decision on same PR active.
  const prMerged = fixture.cases.find((c) => c.id === "pr_merged_invalidates_working_only")!;
  assert.equal(prMerged.targets!.find((t) => t.kind === "working")!.expectedAvailability, "invalidated");
  assert.equal(prMerged.targets!.find((t) => t.kind === "decision")!.expectedAvailability, "active");
  assert.equal(prMerged.pendingProposalStaysPending, true);

  // Confirm required coverage cases exist.
  for (const required of [
    "unauthorized_propose_actor",
    "unauthorized_approve_actor",
    "unrelated_repo_noop",
    "late_event_after_newer_verification_ignored",
    "ambiguous_git_revision_flags_needs_review",
    "file_rename_preserves_old_alias",
    "duplicate_event_idempotent",
    "concurrent_approval_race_atomic",
    "episode_expiry_exact_boundary_due",
    "episode_expiry_exact_boundary_future",
    "decision_never_expires_by_age",
  ]) {
    assert.ok(ids.includes(required), `missing required case ${required}`);
  }
});
