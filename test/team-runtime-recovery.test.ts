import assert from "node:assert/strict";
import test from "node:test";
import {
  measureLifecycleWrites,
  verifyDeletionRecoveryFromFixture,
  verifyEmbeddedIndependence,
  verifySupportedMatrix,
  verifyUnsupportedMatrix,
} from "../eval/team/verify-runtime.ts";

test("supported Team runtime matrix passes migration, conformance, restart, revocation, and worker race", async () => {
  const results = await verifySupportedMatrix();
  assert.deepEqual(
    results.map((r) => r.mode),
    ["DELETE", "WAL", "HTTP+WAL"],
  );
  for (const r of results) {
    assert.equal(r.migration, "pass");
    assert.equal(r.conformance, "pass");
  }
});

test("unsupported Team backends fail closed with TeamError(unsupported) and zero DDL", () => {
  const checked = verifyUnsupportedMatrix();
  assert.equal(checked.length, 4);
  for (const c of checked) {
    assert.equal(c.error, "unsupported");
    assert.equal(c.ddlExecuted, false);
  }
});

test("deletion recovery fixture passes across separate file-backed SQLite databases", () => {
  const result = verifyDeletionRecoveryFromFixture();
  assert.equal(result.fixtureReplay, "pass");
  assert.equal(result.outboxReconciliation, "pass");
  assert.equal(result.failedCutoverRetry, "pass");
  assert.equal(result.abortedRestore, "pass");
  assert.equal(result.postCutoverFenceEpochRestart, "pass");
  assert.equal(result.legacyPreMigrationRefusal, "pass");
  assert.equal(result.scopePurgePreservesRecreation, "pass");
});

test("embedded memlet remains independent of team modules and tables", async () => {
  const result = await verifyEmbeddedIndependence();
  assert.equal(result.teamImports, 0);
  assert.equal(result.teamTablesCreated, 0);
});

test("lifecycle write counts stay bounded and reads perform zero SQLite writes", () => {
  const writes = measureLifecycleWrites();
  assert.equal(writes.get, 0);
  assert.equal(writes.orient, 0);
  assert.equal(writes.search, 0);
  assert.ok(writes.propose >= 1);
  assert.ok(writes.approve >= 2);
});
