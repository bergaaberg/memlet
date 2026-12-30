import { type Key, type Policy, type Principal, type Team } from "./contract.ts";
import { type TeamDatabase } from "./storage.ts";
export declare function team(db: TeamDatabase, identity: Principal, policy: Policy, pins?: readonly Key[]): Team;
