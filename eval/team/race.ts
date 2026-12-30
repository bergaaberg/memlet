import { workerData, parentPort } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { team, TeamError } from "../../src/team/index.ts";

const { path, actor, review, barrier } = workerData;
const db = new DatabaseSync(path);
db.exec("PRAGMA busy_timeout=5000");
const writer = team(db, { actor, client: "race" }, { allows: () => true, evidence: () => true });
Atomics.add(barrier, 0, 1);
Atomics.notify(barrier, 0);
Atomics.wait(barrier, 0, 1, 5000);
try {
  parentPort!.postMessage(writer.review(review).status);
} catch (error) {
  if (!(error instanceof TeamError)) throw error;
  parentPort!.postMessage(error.code);
} finally {
  db.close();
}
