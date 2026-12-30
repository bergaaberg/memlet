import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

type SnapshotRecord = {
  generationId: string;
  scope: string;
  topic: string;
  status: string;
  summary: string;
};

type Tombstone = {
  ledgerSeq: number;
  workspaceId: string;
  generationId: string;
  scopeHash: string;
  targetKind: "topic_generation" | "scope";
  purgedAt: number;
  actor: string;
  confirmationHash: string;
};

type Fixture = {
  version: number;
  workspaceId: string;
  forbiddenTombstoneSubstrings: string[];
  snapshot: { snapshotId: string; watermarkLedgerSeq: number; records: SnapshotRecord[] };
  ledger: { oldestRetainedSeq: number; entries: Tombstone[] };
  expectedAfterRestore: {
    replayedLedgerSeqs: number[];
    survivingGenerationIds: string[];
    excludedGenerationIds: string[];
    excludedFromSearchHistoryExport: boolean;
  };
  incompleteLedgerCase: {
    snapshotWatermarkLedgerSeq: number;
    ledgerOldestRetainedSeq: number;
    expectedServeAllowed: boolean;
    expectedError: string;
  };
};

const HEX_64 = /^[0-9a-f]{64}$/;
const ALLOWED_TOMBSTONE_KEYS = [
  "actor",
  "confirmationHash",
  "generationId",
  "ledgerSeq",
  "purgedAt",
  "scopeHash",
  "targetKind",
  "workspaceId",
];

test("deletion recovery ADR fixtures keep tombstones opaque and enforce fail-closed replay", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("../eval/team/fixtures/deletion-recovery.json", import.meta.url), "utf8"),
  ) as Fixture;

  assert.equal(fixture.version, 1);

  // Every tombstone must contain only opaque keys and zero plaintext/topic/evidence/credential substrings.
  for (const entry of fixture.ledger.entries) {
    assert.deepEqual(Object.keys(entry).sort(), ALLOWED_TOMBSTONE_KEYS);
    assert.match(entry.scopeHash, HEX_64);
    assert.match(entry.confirmationHash, HEX_64);
    const serialized = JSON.stringify(entry);
    for (const forbidden of fixture.forbiddenTombstoneSubstrings) {
      assert.ok(!serialized.includes(forbidden), `tombstone leaked forbidden substring: ${forbidden}`);
    }
  }

  // Simulate restore coverage check + generation-based replay.
  assert.ok(fixture.ledger.oldestRetainedSeq <= fixture.snapshot.watermarkLedgerSeq + 1);
  const toReplay = fixture.ledger.entries
    .filter((e) => e.workspaceId === fixture.workspaceId && e.ledgerSeq > fixture.snapshot.watermarkLedgerSeq)
    .sort((a, b) => a.ledgerSeq - b.ledgerSeq);
  assert.deepEqual(
    toReplay.map((e) => e.ledgerSeq),
    fixture.expectedAfterRestore.replayedLedgerSeqs,
  );
  const purgedGenerations = new Set(toReplay.map((e) => e.generationId));
  const surviving = fixture.snapshot.records.filter((r) => !purgedGenerations.has(r.generationId));
  assert.deepEqual(
    [...new Set(surviving.map((r) => r.generationId))].sort(),
    [...fixture.expectedAfterRestore.survivingGenerationIds].sort(),
  );
  for (const excluded of fixture.expectedAfterRestore.excludedGenerationIds) {
    assert.ok(!surviving.some((r) => r.generationId === excluded));
  }

  // Incomplete ledger coverage must refuse to serve (fail closed).
  const incomplete = fixture.incompleteLedgerCase;
  const covered = incomplete.ledgerOldestRetainedSeq <= incomplete.snapshotWatermarkLedgerSeq + 1;
  assert.equal(covered, incomplete.expectedServeAllowed);
  assert.equal(incomplete.expectedServeAllowed, false);
});
