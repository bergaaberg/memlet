import type { Context, Key, Packet, Search } from "./contract.ts";
import { type TeamDatabase } from "./storage.ts";
export declare function retrieve(db: TeamDatabase, input: Context | Search, pins: readonly Key[], read: (scope: string) => boolean, search: boolean): Packet;
