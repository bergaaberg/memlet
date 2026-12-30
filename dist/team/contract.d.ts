export declare const kinds: readonly ["fact", "procedure", "decision", "episode", "working"];
export type TopicKind = (typeof kinds)[number];
export type Right = "read" | "propose" | "approve" | "admin" | "automate";
export type Principal = {
    actor: string;
    client: string;
};
export type Evidence = {
    scope: string;
    ref: string;
};
export type Policy = {
    allows: (principal: Principal, scope: string, right: Right) => boolean;
    evidence: (principal: Principal, source: Evidence) => boolean;
};
export type Key = {
    scope: string;
    topic: string;
};
export type Draft = Key & {
    request: string;
    base: number;
    kind: TopicKind;
    summary: string;
    source: Evidence;
    observedSourceSeq?: number;
    expiresAt?: number;
};
export type Restore = Key & {
    request: string;
    base: number;
    revision: number;
};
export type Review = {
    scope: string;
    id: string;
    base: number;
    action: "approve" | "reject";
    reason: string;
};
export type RecordView = Key & {
    id: string;
    kind: TopicKind;
    summary: string;
    base: number;
    revision: number | null;
    restoredFrom: number | null;
    availability: "active" | "needs_review" | "invalidated" | "archived";
    source: Evidence | null;
    author: string;
    client: string;
    created: number;
    reviewer: string | null;
    reason: string | null;
    reviewed: number | null;
    status: "pending" | "rejected" | "current" | "superseded";
    expiresAt?: number;
};
export type Context = {
    scopes: string[];
    budget?: number;
};
export type Search = Context & {
    query: string;
    limit?: number;
};
export type Hit = Key & {
    id: string;
    revision: number;
    summary: string;
    kind: TopicKind;
};
export type Packet = {
    orientation: Hit[];
    results: Hit[];
    prompt: string;
    tokens: number;
};
export interface Team {
    propose(input: Draft): RecordView;
    listPending(input: {
        scope: string;
        before?: string;
        limit?: number;
    }): RecordView[];
    pending(input: {
        scope: string;
        id: string;
    }): RecordView;
    review(input: Review): RecordView;
    get(input: Key): RecordView;
    history(input: Key & {
        before?: number;
        limit?: number;
    }): RecordView[];
    restore(input: Restore): RecordView;
    orient(input: Context): Packet;
    search(input: Search): Packet;
}
export declare class TeamError extends Error {
    code: "invalid" | "missing" | "conflict" | "full" | "unsupported";
    constructor(code: TeamError["code"]);
}
