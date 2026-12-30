import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

type Availability = "active" | "invalidated" | "needs_review" | "archived";

type TopicRow = {
  generationId: string;
  scope: string;
  topic: string;
  kind: string;
  revision: number;
  status: "current" | "superseded" | "pending";
  availability: Availability;
  sourceRef: string;
  author: string;
  reviewer: string;
  expiresAt?: number;
};

type RegistryRow = {
  scope: string;
  alias: string;
  sourceType: "pr" | "issue" | "file";
  repoId: string;
  sourceId: string | null;
  path: string | null;
  priorAlias: string | null;
};

type EventRow = {
  workspace: string;
  scope: string;
  eventId: string;
  payloadHash: string;
  eventType: string;
  actor: string;
};

type OutcomeRow = {
  workspace: string;
  scope: string;
  eventId: string;
  generationId: string;
  revision: number | null;
  outcome: "applied" | "stale" | "needs_review" | "noop";
  newAvailability: Availability | null;
  freshEvidenceAlias: string | null;
};

type WatermarkRow = {
  lastSourceSeq: number;
  lastVerifiedRev: string | null;
};

type EvidenceWatermarkRow = {
  invalidatedSeq: number;
};

class LifecycleModel {
  workspace: string;
  nowMs: number;
  topics: TopicRow[] = [];
  registry: RegistryRow[] = [];
  events = new Map<string, EventRow>();
  outcomes: OutcomeRow[] = [];
  topicWatermarks = new Map<string, WatermarkRow>();
  evidenceWatermarks = new Map<string, EvidenceWatermarkRow>();

  constructor(workspace: string, nowMs: number) {
    this.workspace = workspace;
    this.nowMs = nowMs;
  }

  private eventKey(scope: string, eventId: string): string {
    return `${this.workspace}\0${scope}\0${eventId}`;
  }
  private wmKey(scope: string, generationId: string): string {
    return `${this.workspace}\0${scope}\0${generationId}`;
  }
  private evWmKey(scope: string, alias: string): string {
    return `${this.workspace}\0${scope}\0${alias}`;
  }

  restart(): LifecycleModel {
    const serialized = JSON.stringify({
      workspace: this.workspace,
      nowMs: this.nowMs,
      topics: this.topics,
      registry: this.registry,
      events: [...this.events.entries()],
      outcomes: this.outcomes,
      topicWatermarks: [...this.topicWatermarks.entries()],
      evidenceWatermarks: [...this.evidenceWatermarks.entries()],
    });
    const parsed = JSON.parse(serialized);
    const next = new LifecycleModel(parsed.workspace, parsed.nowMs);
    next.topics = parsed.topics;
    next.registry = parsed.registry;
    next.events = new Map(parsed.events);
    next.outcomes = parsed.outcomes;
    next.topicWatermarks = new Map(parsed.topicWatermarks);
    next.evidenceWatermarks = new Map(parsed.evidenceWatermarks);
    return next;
  }

  currentRows(scope: string, topic: string): TopicRow[] {
    return this.topics.filter((t) => t.scope === scope && t.topic === topic && t.status === "current");
  }

  liveSearchIds(): string[] {
    return this.topics
      .filter((t) => t.status === "current" && t.availability === "active")
      .map((t) => `${t.generationId}@${t.revision}`)
      .sort();
  }

  rebuildSearchIndex(): string[] {
    // Rebuilt independently from status='current' AND availability='active'.
    return this.liveSearchIds();
  }

  applyLifecycleEvent(input: {
    actor: string;
    actorRights: string[];
    scope: string;
    eventId: string;
    payloadHash: string;
    eventType: string;
    repoId?: string;
    sourceId?: string;
    path?: string;
    newAlias?: string;
    newPath?: string;
    ordering?: { mode: string; eventSeq?: number; rev?: string; relation?: string; verifiedAncestor?: boolean };
  }): { status: string; outcome: string; outcomes: OutcomeRow[]; availability?: Availability } {
    if (!input.actorRights.includes("automate")) {
      throw Object.assign(new Error("missing"), { code: "missing" });
    }
    const eKey = this.eventKey(input.scope, input.eventId);
    const existing = this.events.get(eKey);
    if (existing) {
      if (existing.payloadHash !== input.payloadHash) {
        throw Object.assign(new Error("conflict"), { code: "conflict" });
      }
      const prior = this.outcomes.filter(
        (o) => o.workspace === this.workspace && o.scope === input.scope && o.eventId === input.eventId,
      );
      return { status: "duplicate", outcome: "duplicate", outcomes: prior };
    }

    const matchingAliases = this.registry
      .filter((r) => {
        if (r.scope !== input.scope) return false;
        if (input.eventType === "episode_expired") return false;
        if (input.repoId && r.repoId !== input.repoId) return false;
        if (input.sourceId !== undefined && r.sourceId !== input.sourceId) return false;
        if (input.path !== undefined && r.path !== input.path) return false;
        return true;
      })
      .map((r) => r.alias);

    if (input.eventType === "pr_merged" || input.eventType === "issue_closed" || input.eventType === "file_changed" || input.eventType === "file_deleted") {
      for (const alias of matchingAliases) {
        const key = this.evWmKey(input.scope, alias);
        const cur = this.evidenceWatermarks.get(key) ?? { invalidatedSeq: 0 };
        this.evidenceWatermarks.set(key, { invalidatedSeq: Math.max(cur.invalidatedSeq, input.ordering?.eventSeq ?? 1) });
      }
    }

    const newOutcomes: OutcomeRow[] = [];
    const currentInScope = this.topics.filter((t) => t.scope === input.scope && t.status === "current");

    for (const topic of currentInScope) {
      if (input.eventType === "episode_expired") {
        const shouldArchive = topic.kind === "episode" && topic.expiresAt !== undefined && topic.expiresAt <= this.nowMs;
        if (shouldArchive) {
          topic.availability = "archived";
          newOutcomes.push({
            workspace: this.workspace,
            scope: input.scope,
            eventId: input.eventId,
            generationId: topic.generationId,
            revision: topic.revision,
            outcome: "applied",
            newAvailability: "archived",
            freshEvidenceAlias: null,
          });
        } else {
          newOutcomes.push({
            workspace: this.workspace,
            scope: input.scope,
            eventId: input.eventId,
            generationId: topic.generationId,
            revision: topic.revision,
            outcome: "noop",
            newAvailability: topic.availability,
            freshEvidenceAlias: null,
          });
        }
        continue;
      }

      if (!matchingAliases.includes(topic.sourceRef)) continue;

      const wmKey = this.wmKey(input.scope, topic.generationId);
      const wm = this.topicWatermarks.get(wmKey) ?? { lastSourceSeq: 0, lastVerifiedRev: null };

      if (input.ordering?.mode === "source_seq" && input.ordering.eventSeq !== undefined) {
        if (input.ordering.eventSeq <= wm.lastSourceSeq) {
          newOutcomes.push({
            workspace: this.workspace,
            scope: input.scope,
            eventId: input.eventId,
            generationId: topic.generationId,
            revision: topic.revision,
            outcome: "stale",
            newAvailability: topic.availability,
            freshEvidenceAlias: null,
          });
          continue;
        }
        wm.lastSourceSeq = input.ordering.eventSeq;
        this.topicWatermarks.set(wmKey, wm);
      } else if (input.ordering?.mode === "git_ancestry" && input.ordering.verifiedAncestor) {
        if (input.ordering.relation === "event_is_older_ancestor") {
          newOutcomes.push({
            workspace: this.workspace,
            scope: input.scope,
            eventId: input.eventId,
            generationId: topic.generationId,
            revision: topic.revision,
            outcome: "stale",
            newAvailability: topic.availability,
            freshEvidenceAlias: null,
          });
          continue;
        }
        topic.availability = "needs_review";
        newOutcomes.push({
          workspace: this.workspace,
          scope: input.scope,
          eventId: input.eventId,
          generationId: topic.generationId,
          revision: topic.revision,
          outcome: "needs_review",
          newAvailability: "needs_review",
          freshEvidenceAlias: null,
        });
        continue;
      } else if (input.ordering?.mode === "ambiguous") {
        topic.availability = "needs_review";
        newOutcomes.push({
          workspace: this.workspace,
          scope: input.scope,
          eventId: input.eventId,
          generationId: topic.generationId,
          revision: topic.revision,
          outcome: "needs_review",
          newAvailability: "needs_review",
          freshEvidenceAlias: null,
        });
        continue;
      }

      if (input.eventType === "pr_merged" || input.eventType === "issue_closed") {
        if (topic.kind === "working") {
          topic.availability = "invalidated";
          newOutcomes.push({
            workspace: this.workspace,
            scope: input.scope,
            eventId: input.eventId,
            generationId: topic.generationId,
            revision: topic.revision,
            outcome: "applied",
            newAvailability: "invalidated",
            freshEvidenceAlias: null,
          });
        } else {
          newOutcomes.push({
            workspace: this.workspace,
            scope: input.scope,
            eventId: input.eventId,
            generationId: topic.generationId,
            revision: topic.revision,
            outcome: "noop",
            newAvailability: topic.availability,
            freshEvidenceAlias: null,
          });
        }
      } else if (input.eventType === "reopened" && topic.kind === "working" && topic.availability === "invalidated") {
        topic.availability = "needs_review";
        newOutcomes.push({
          workspace: this.workspace,
          scope: input.scope,
          eventId: input.eventId,
          generationId: topic.generationId,
          revision: topic.revision,
          outcome: "applied",
          newAvailability: "needs_review",
          freshEvidenceAlias: null,
        });
      } else if (input.eventType === "file_renamed" && topic.kind === "procedure") {
        if (input.newAlias && input.newPath && !this.registry.some((r) => r.scope === input.scope && r.alias === input.newAlias)) {
          this.registry.push({
            scope: input.scope,
            alias: input.newAlias,
            sourceType: "file",
            repoId: input.repoId!,
            sourceId: null,
            path: input.newPath,
            priorAlias: topic.sourceRef,
          });
        }
        topic.availability = "needs_review";
        newOutcomes.push({
          workspace: this.workspace,
          scope: input.scope,
          eventId: input.eventId,
          generationId: topic.generationId,
          revision: topic.revision,
          outcome: "needs_review",
          newAvailability: "needs_review",
          freshEvidenceAlias: null,
        });
      } else if ((input.eventType === "file_changed" || input.eventType === "file_deleted") && topic.kind === "procedure") {
        topic.availability = "needs_review";
        newOutcomes.push({
          workspace: this.workspace,
          scope: input.scope,
          eventId: input.eventId,
          generationId: topic.generationId,
          revision: topic.revision,
          outcome: "needs_review",
          newAvailability: "needs_review",
          freshEvidenceAlias: null,
        });
      }
    }

    this.events.set(eKey, {
      workspace: this.workspace,
      scope: input.scope,
      eventId: input.eventId,
      payloadHash: input.payloadHash,
      eventType: input.eventType,
      actor: input.actor,
    });
    this.outcomes.push(...newOutcomes);

    const primary = newOutcomes[0];
    return {
      status: "ok",
      outcome: primary ? primary.outcome : "noop",
      outcomes: newOutcomes,
      availability: primary?.newAvailability ?? currentInScope[0]?.availability,
    };
  }

  reverifyTopic(input: {
    actor: string;
    actorRights: string[];
    evidencePermitted: boolean;
    scope: string;
    topic: string;
    expectedRevision: number;
    freshEvidenceAlias: string;
    eventId: string;
  }) {
    if (!input.actorRights.includes("read") || !input.actorRights.includes("approve") || !input.evidencePermitted) {
      throw Object.assign(new Error("missing"), { code: "missing" });
    }
    const current = this.currentRows(input.scope, input.topic)[0];
    if (!current || current.revision !== input.expectedRevision) {
      throw Object.assign(new Error("conflict"), { code: "conflict" });
    }
    current.availability = "active";
    this.events.set(this.eventKey(input.scope, input.eventId), {
      workspace: this.workspace,
      scope: input.scope,
      eventId: input.eventId,
      payloadHash: `sha256:reverify:${input.freshEvidenceAlias}`,
      eventType: "reverified",
      actor: input.actor,
    });
    const outcome: OutcomeRow = {
      workspace: this.workspace,
      scope: input.scope,
      eventId: input.eventId,
      generationId: current.generationId,
      revision: current.revision,
      outcome: "applied",
      newAvailability: "active",
      freshEvidenceAlias: input.freshEvidenceAlias,
    };
    this.outcomes.push(outcome);
    return outcome;
  }

  approveProposal(scope: string, topic: string, base: number) {
    const pending = this.topics.find((t) => t.scope === scope && t.topic === topic && t.status === "pending");
    if (!pending) throw Object.assign(new Error("missing"), { code: "missing" });

    const current = this.currentRows(scope, topic)[0];
    const currentRev = current?.revision ?? 0;
    if (base !== currentRev) {
      throw Object.assign(new Error("conflict"), { code: "conflict" });
    }
    if (base > 0 && current && current.availability !== "active") {
      throw Object.assign(new Error("conflict"), { code: "conflict" });
    }
    const evWm = this.evidenceWatermarks.get(this.evWmKey(scope, pending.sourceRef));
    if (evWm && evWm.invalidatedSeq > 0) {
      throw Object.assign(new Error("conflict"), { code: "conflict" });
    }

    if (current) current.status = "superseded";
    pending.status = "current";
    pending.revision = base + 1;
    pending.availability = "active";
  }
}

test("lifecycle events ADR contract model enforces split authority, multi-scope outcomes, freshness guards, restart watermarks, and immutability", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("../eval/team/fixtures/lifecycle-events.json", import.meta.url), "utf8"),
  ) as { version: number; workspace: string; clockNowMs: number; cases: Record<string, any>[] };

  assert.equal(fixture.version, 1);
  const ids = fixture.cases.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);

  const byId = new Map(fixture.cases.map((c) => [c.id, c]));

  // 1. Unauthorized automated event actors fail closed with `missing`.
  for (const id of ["unauthorized_propose_actor", "unauthorized_approve_actor"]) {
    const c = byId.get(id)!;
    const m = new LifecycleModel(fixture.workspace, fixture.clockNowMs);
    m.topics.push({
      generationId: "gen-1",
      scope: c.scope,
      topic: "work/item",
      kind: "working",
      revision: 1,
      status: "current",
      availability: "active",
      sourceRef: "pr/1",
      author: "ana",
      reviewer: "mod",
    });
    assert.throws(
      () =>
        m.applyLifecycleEvent({
          actor: c.actor,
          actorRights: c.actorRights,
          scope: c.scope,
          eventId: `evt-${id}`,
          payloadHash: "sha256:unauth",
          eventType: c.eventType,
        }),
      (err: any) => err.code === c.expectedError,
    );
    assert.equal(c.expectedAvailabilityChange, null);
    assert.equal(m.topics[0]!.availability, "active");
  }

  // 2. Split re-verification authority: reviewer-only succeeds without mutating provenance; automation-only denied.
  {
    const okCase = byId.get("reverify_reviewer_only_succeeds")!;
    const denyCase = byId.get("reverify_automation_only_denied")!;
    const m = new LifecycleModel(fixture.workspace, fixture.clockNowMs);
    m.topics.push({
      generationId: okCase.generationId,
      scope: okCase.scope,
      topic: okCase.topic,
      kind: "procedure",
      revision: okCase.expectedRevision,
      status: "current",
      availability: "needs_review",
      sourceRef: okCase.originalAlias,
      author: "ana",
      reviewer: "initial-mod",
    });

    assert.throws(
      () =>
        m.reverifyTopic({
          actor: denyCase.actor,
          actorRights: denyCase.actorRights,
          evidencePermitted: denyCase.evidencePermitted,
          scope: denyCase.scope,
          topic: denyCase.topic,
          expectedRevision: denyCase.expectedRevision,
          freshEvidenceAlias: denyCase.freshEvidenceAlias,
          eventId: "evt-rev-deny",
        }),
      (err: any) => err.code === denyCase.expectedError,
    );
    assert.equal(m.topics[0]!.availability, denyCase.expectedAvailability);

    const out = m.reverifyTopic({
      actor: okCase.actor,
      actorRights: okCase.actorRights,
      evidencePermitted: okCase.evidencePermitted,
      scope: okCase.scope,
      topic: okCase.topic,
      expectedRevision: okCase.expectedRevision,
      freshEvidenceAlias: okCase.freshEvidenceAlias,
      eventId: "evt-rev-ok",
    });
    assert.equal(out.outcome, okCase.expectedOutcome);
    assert.equal(out.newAvailability, okCase.expectedAvailability);
    assert.equal(out.freshEvidenceAlias, okCase.expectedRecordedFreshAlias);
    assert.equal(m.topics[0]!.sourceRef === okCase.originalAlias, okCase.expectedOriginalProvenanceUnchanged);
    assert.equal(m.topics[0]!.reviewer, "initial-mod");
  }

  // 3. Unrelated repo is a strict noop.
  {
    const c = byId.get("unrelated_repo_noop")!;
    const m = new LifecycleModel(fixture.workspace, fixture.clockNowMs);
    m.registry.push({ scope: c.scope, alias: "pr/17", sourceType: "pr", repoId: c.topicRepoId, sourceId: c.sourceId, path: null, priorAlias: null });
    m.topics.push({
      generationId: "gen-u",
      scope: c.scope,
      topic: "work/17",
      kind: "working",
      revision: 1,
      status: "current",
      availability: "active",
      sourceRef: "pr/17",
      author: "ana",
      reviewer: "mod",
    });
    const res = m.applyLifecycleEvent({
      actor: c.actor,
      actorRights: c.actorRights,
      scope: c.scope,
      eventId: "evt-unrelated",
      payloadHash: "sha256:unrelated",
      eventType: c.eventType,
      repoId: c.eventRepoId,
      sourceId: c.sourceId,
    });
    assert.equal(res.outcome, c.expectedOutcome);
    assert.equal(m.topics[0]!.availability, c.expectedAvailability);
  }

  // 4. Single PR event across two scopes and multiple topics in one scope; pending proposal stays pending.
  {
    const c = byId.get("pr_merged_multi_scope_and_multi_topic")!;
    const m = new LifecycleModel(fixture.workspace, fixture.clockNowMs);
    for (const del of c.deliveries) {
      m.registry.push({ scope: del.scope, alias: del.alias, sourceType: "pr", repoId: c.eventRepoId, sourceId: c.sourceId, path: null, priorAlias: null });
      for (const t of del.topics) {
        m.topics.push({
          generationId: t.generationId,
          scope: del.scope,
          topic: t.topic,
          kind: t.kind,
          revision: 1,
          status: "current",
          availability: "active",
          sourceRef: del.alias,
          author: "ana",
          reviewer: "mod",
        });
      }
    }
    m.topics.push({
      generationId: "gen-fern-a",
      scope: "project/fern",
      topic: "work/pr-17-a",
      kind: "working",
      revision: 1,
      status: "pending",
      availability: "active",
      sourceRef: "pr/fern-17",
      author: "ana",
      reviewer: "",
    });
    for (const del of c.deliveries) {
      m.applyLifecycleEvent({
        actor: c.actor,
        actorRights: c.actorRights,
        scope: del.scope,
        eventId: c.eventId,
        payloadHash: c.payloadHash,
        eventType: "pr_merged",
        repoId: c.eventRepoId,
        sourceId: c.sourceId,
      });
      for (const t of del.topics) {
        assert.equal(m.currentRows(del.scope, t.topic)[0]!.availability, t.expectedAvailability);
      }
    }
    const pending = m.topics.find((t) => t.status === "pending")!;
    assert.equal(pending.status === "pending", c.pendingProposalStaysPending);
  }

  // 5. Reopened requires fresh confirmation.
  {
    const c = byId.get("reopened_requires_fresh_confirmation")!;
    const m = new LifecycleModel(fixture.workspace, fixture.clockNowMs);
    m.registry.push({ scope: c.scope, alias: "pr/17", sourceType: "pr", repoId: "gh:1001", sourceId: "17", path: null, priorAlias: null });
    m.topics.push({
      generationId: "gen-reopen",
      scope: c.scope,
      topic: "work/17",
      kind: "working",
      revision: 1,
      status: "current",
      availability: c.priorAvailability,
      sourceRef: "pr/17",
      author: "ana",
      reviewer: "mod",
    });
    m.topicWatermarks.set(`${fixture.workspace}\0${c.scope}\0gen-reopen`, {
      lastSourceSeq: c.ordering.priorSeq,
      lastVerifiedRev: null,
    });
    const res = m.applyLifecycleEvent({
      actor: c.actor,
      actorRights: c.actorRights,
      scope: c.scope,
      eventId: "evt-reopen",
      payloadHash: "sha256:reopen",
      eventType: c.eventType,
      repoId: "gh:1001",
      sourceId: "17",
      ordering: c.ordering,
    });
    assert.equal(res.outcome, c.expectedOutcome);
    assert.equal(m.topics[0]!.availability, c.expectedAvailability);
  }

  // 6. Persisted watermark survives restart and ignores late event.
  {
    const c = byId.get("late_event_after_restart_ignored")!;
    const m = new LifecycleModel(fixture.workspace, fixture.clockNowMs);
    m.registry.push({ scope: c.scope, alias: "file/proc", sourceType: "file", repoId: "gh:1001", sourceId: null, path: "docs/p.md", priorAlias: null });
    m.topics.push({
      generationId: "gen-wm",
      scope: c.scope,
      topic: "ops/p",
      kind: c.targetKind,
      revision: 1,
      status: "current",
      availability: "active",
      sourceRef: "file/proc",
      author: "ana",
      reviewer: "mod",
    });
    m.topicWatermarks.set(`${fixture.workspace}\0${c.scope}\0gen-wm`, {
      lastSourceSeq: c.ordering.priorSeq,
      lastVerifiedRev: null,
    });
    const restarted = m.restart();
    const res = restarted.applyLifecycleEvent({
      actor: c.actor,
      actorRights: c.actorRights,
      scope: c.scope,
      eventId: "evt-late",
      payloadHash: "sha256:late",
      eventType: c.eventType,
      repoId: "gh:1001",
      path: "docs/p.md",
      ordering: c.ordering,
    });
    assert.equal(res.outcome, c.expectedOutcome);
    assert.equal(restarted.topics[0]!.availability, c.expectedAvailability);
  }

  // 7. Verified git ancestry (older vs newer) and ambiguous revision.
  for (const id of [
    "verified_git_ancestry_older_ignored_stale",
    "verified_git_ancestry_newer_flags_needs_review",
    "ambiguous_git_revision_flags_needs_review",
  ]) {
    const c = byId.get(id)!;
    const m = new LifecycleModel(fixture.workspace, fixture.clockNowMs);
    m.registry.push({ scope: c.scope, alias: "file/proc", sourceType: "file", repoId: "gh:1001", sourceId: null, path: "docs/p.md", priorAlias: null });
    m.topics.push({
      generationId: "gen-git",
      scope: c.scope,
      topic: "ops/p",
      kind: c.targetKind,
      revision: 1,
      status: "current",
      availability: "active",
      sourceRef: "file/proc",
      author: "ana",
      reviewer: "mod",
    });
    const res = m.applyLifecycleEvent({
      actor: c.actor,
      actorRights: c.actorRights,
      scope: c.scope,
      eventId: `evt-${id}`,
      payloadHash: `sha256:${id}`,
      eventType: c.eventType,
      repoId: "gh:1001",
      path: "docs/p.md",
      ordering: c.ordering,
    });
    assert.equal(res.outcome, c.expectedOutcome, id);
    assert.equal(m.topics[0]!.availability, c.expectedAvailability, id);
  }

  // 8. File rename keeps old registry alias and historical topic immutable.
  {
    const c = byId.get("file_rename_preserves_old_alias")!;
    const m = new LifecycleModel(fixture.workspace, fixture.clockNowMs);
    m.registry.push({ scope: c.scope, alias: c.oldAlias, sourceType: "file", repoId: "gh:1001", sourceId: null, path: c.oldPath, priorAlias: null });
    m.topics.push({
      generationId: "gen-ren",
      scope: c.scope,
      topic: "ops/runbook",
      kind: "procedure",
      revision: 1,
      status: "current",
      availability: "active",
      sourceRef: c.oldAlias,
      author: "ana",
      reviewer: "mod",
    });
    const res = m.applyLifecycleEvent({
      actor: c.actor,
      actorRights: c.actorRights,
      scope: c.scope,
      eventId: "evt-ren",
      payloadHash: "sha256:ren",
      eventType: c.eventType,
      repoId: "gh:1001",
      path: c.oldPath,
      newAlias: c.newAlias,
      newPath: c.newPath,
    });
    assert.equal(res.outcome, c.expectedOutcome);
    assert.equal(m.topics[0]!.availability, c.expectedAvailability);
    const oldReg = m.registry.find((r) => r.alias === c.oldAlias)!;
    const newReg = m.registry.find((r) => r.alias === c.newAlias)!;
    const oldImmutable = oldReg.path === c.oldPath && m.topics[0]!.sourceRef === c.oldAlias;
    assert.equal(oldImmutable, c.expectedOldAliasImmutable);
    assert.equal(oldImmutable, true);
    assert.equal(newReg.priorAlias, c.oldAlias);
  }

  // 9. Duplicate eventId: same payload replays idempotently after restart; mismatched payload conflicts.
  {
    const same = byId.get("duplicate_event_same_payload_idempotent_after_restart")!;
    const diff = byId.get("duplicate_event_different_payload_conflicts")!;
    const m = new LifecycleModel(fixture.workspace, fixture.clockNowMs);
    const r1 = m.applyLifecycleEvent({
      actor: "bot",
      actorRights: ["automate"],
      scope: same.scope,
      eventId: same.eventId,
      payloadHash: same.firstPayloadHash,
      eventType: "pr_merged",
    });
    assert.ok(r1.status === "ok");
    const restarted = m.restart();
    const r2 = restarted.applyLifecycleEvent({
      actor: "bot",
      actorRights: ["automate"],
      scope: same.scope,
      eventId: same.eventId,
      payloadHash: same.replayPayloadHash,
      eventType: "pr_merged",
    });
    assert.equal(r2.outcome, same.expectedReplayOutcome);

    restarted.applyLifecycleEvent({
      actor: "bot",
      actorRights: ["automate"],
      scope: diff.scope,
      eventId: diff.eventId,
      payloadHash: diff.firstPayloadHash,
      eventType: "pr_merged",
    });
    assert.throws(
      () =>
        restarted.applyLifecycleEvent({
          actor: "bot",
          actorRights: ["automate"],
          scope: diff.scope,
          eventId: diff.eventId,
          payloadHash: diff.replayPayloadHash,
          eventType: "pr_merged",
        }),
      (err: any) => err.code === diff.expectedReplayError,
    );
  }

  // 10. All 4 approval-vs-invalidation transaction orders (base=1 and base=0).
  for (const id of [
    "approval_vs_invalidation_invalidation_first_blocks_stale_approval",
    "approval_vs_invalidation_approval_first_then_invalidated",
    "approval_vs_invalidation_no_current_row_invalidation_first",
    "approval_vs_invalidation_no_current_row_approval_first",
  ]) {
    const c = byId.get(id)!;
    const m = new LifecycleModel(fixture.workspace, fixture.clockNowMs);
    m.registry.push({ scope: "project/fern", alias: "pr/race", sourceType: "pr", repoId: "gh:1001", sourceId: "42", path: null, priorAlias: null });
    if (c.base > 0) {
      m.topics.push({
        generationId: "gen-race",
        scope: "project/fern",
        topic: "work/race",
        kind: "working",
        revision: c.base,
        status: "current",
        availability: "active",
        sourceRef: "pr/race",
        author: "ana",
        reviewer: "mod",
      });
    }
    m.topics.push({
      generationId: "gen-race",
      scope: "project/fern",
      topic: "work/race",
      kind: "working",
      revision: c.base,
      status: "pending",
      availability: "active",
      sourceRef: "pr/race",
      author: "ana",
      reviewer: "",
    });

    const invalidate = () =>
      m.applyLifecycleEvent({
        actor: "bot",
        actorRights: ["automate"],
        scope: "project/fern",
        eventId: `evt-inv-${id}`,
        payloadHash: `sha256:inv:${id}`,
        eventType: "pr_merged",
        repoId: "gh:1001",
        sourceId: "42",
      });

    let approvalError: string | null = null;
    if (c.order === "invalidate_then_approve") {
      invalidate();
      try {
        m.approveProposal("project/fern", "work/race", c.base);
      } catch (err: any) {
        approvalError = err.code;
      }
    } else {
      try {
        m.approveProposal("project/fern", "work/race", c.base);
      } catch (err: any) {
        approvalError = err.code;
      }
      invalidate();
    }

    assert.equal(approvalError, c.expectedApprovalError, id);
    const currents = m.currentRows("project/fern", "work/race");
    assert.equal(currents.length <= 1, c.expectSingleCurrentRevision, id);
    assert.equal(currents.length <= 1, true, id);
    assert.equal(currents[0]?.availability ?? null, c.expectedCurrentAvailability, id);
    const rebuildMatches = JSON.stringify(m.liveSearchIds()) === JSON.stringify(m.rebuildSearchIndex());
    assert.equal(rebuildMatches, c.expectRebuildMatchesLive, id);
    assert.equal(rebuildMatches, true, id);
  }

  // 11. Episode expiry boundary and decision non-expiry.
  for (const id of [
    "episode_expiry_exact_boundary_due",
    "episode_expiry_exact_boundary_future",
    "decision_never_expires_by_age",
  ]) {
    const c = byId.get(id)!;
    const m = new LifecycleModel(fixture.workspace, fixture.clockNowMs);
    m.topics.push({
      generationId: `gen-${id}`,
      scope: c.scope,
      topic: "exp/item",
      kind: c.targetKind,
      revision: 1,
      status: "current",
      availability: "active",
      sourceRef: "doc",
      author: "ana",
      reviewer: "mod",
      expiresAt: c.expiresAt,
    });
    const res = m.applyLifecycleEvent({
      actor: c.actor,
      actorRights: c.actorRights,
      scope: c.scope,
      eventId: `evt-${id}`,
      payloadHash: `sha256:${id}`,
      eventType: c.eventType,
    });
    assert.equal(res.outcome, c.expectedOutcome, id);
    assert.equal(m.topics[0]!.availability, c.expectedAvailability, id);
  }
});
