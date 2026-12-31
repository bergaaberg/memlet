// The Worker that test/team-durable-object.test.ts runs in workerd. `/host` stands for code inside the
// object that a real host never puts on the network.
import { DurableObject } from "cloudflare:workers";
import { fromDurableObjectStorage, migrateTeam, rebuildTeamIndex, team } from "../../src/team/index.ts";
import { teamHttpHandler } from "../../src/team/http.ts";
import { applyTrackerEvent, archiveExpiredEpisodes, registerEvidence } from "../../src/team/lifecycle.ts";
import { exportScope, purgeKnowledge } from "../../src/team/maintenance.ts";

const FERN = "project/fern";
const grants = {
  writer: { [FERN]: ["read", "propose"], "private/author": ["read", "propose"] },
  reviewer: { [FERN]: ["read", "approve"], "private/author": ["read", "approve"] },
  reader: { [FERN]: ["read"] },
  host: { [FERN]: ["read", "automate", "admin"] },
};

export class TeamObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.db = fromDurableObjectStorage(ctx.storage);
    migrateTeam(this.db);
  }
  async fetch(request) {
    const revoked = await this.ctx.storage.get("revoked");
    const policy = {
      allows: ({ actor }, scope, right) => !(revoked && actor === "reader") && !!grants[actor][scope]?.includes(right),
      evidence: () => true,
    };
    const { pathname } = new URL(request.url);
    if (pathname === "/host") return Response.json(await this.host(await request.json(), policy));
    return teamHttpHandler((req) => {
      const actor = req.headers.get("authorization")?.replace("Bearer ", "");
      return Object.hasOwn(grants, actor ?? "") ? team(this.db, { actor, client: "workerd" }, policy) : null;
    })(request);
  }
  async host({ op, input }, policy) {
    const { db } = this;
    const who = { actor: "host", client: "workerd" };
    const count = () => db.prepare("SELECT count(*) AS n FROM team_topics").all()[0].n;
    if (op === "revoke") return void (await this.ctx.storage.put("revoked", true)) ?? null;
    if (op === "migrateAgain") return migrateTeam(db) ?? null;
    if (op === "rebuild") return rebuildTeamIndex(db) ?? null;
    if (op === "register") return registerEvidence(db, input) ?? null;
    if (op === "tracker") return applyTrackerEvent(db, who, policy, input);
    if (op === "archive") return archiveExpiredEpisodes(db, who, policy, input);
    if (op === "export") return exportScope(db, who, policy, input);
    if (op === "purge") return purgeKnowledge(db, who, policy, input);
    if (op === "failHalfway") {
      const before = count();
      let message;
      try {
        db.atomically(() => {
          db.prepare("DELETE FROM team_topics").run();
          throw new Error("halfway");
        });
      } catch (error) {
        message = error.message;
      }
      return { message, before, after: count() };
    }
  }
}
export default { fetch: (request, env) => env.TEAM.get(env.TEAM.idFromName("workspace")).fetch(request) };
