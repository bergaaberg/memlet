import assert from "node:assert/strict";
import test from "node:test";
import { runC0RuntimeParity, runNegativeControls } from "../eval/team/retrieval-bench.ts";

test("retrieval benchmark safety auditor rejects forbidden, unrequested, unknown, and stale hits", () => {
  const res = runNegativeControls();
  assert.equal(res.passed, true);
  assert.ok(res.controls.length >= 4);
});

test("retrieval benchmark C0 simulator matches real team() IDs, ordering, escaping, pins, and tight budget", () => {
  const parity = runC0RuntimeParity();
  assert.equal(parity.passed, true, JSON.stringify(parity));
  assert.equal(parity.pinnedOk, true);
  assert.equal(parity.escapingOk, true);
  assert.equal(parity.tightBudgetOk, true);
  assert.deepEqual(parity.mismatches, []);
});
