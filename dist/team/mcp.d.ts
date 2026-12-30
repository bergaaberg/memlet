import { type AsyncTeam } from "./http.ts";
export declare const TEAM_MCP_TOOLS: readonly [{
    readonly name: "memlet_orient";
    readonly description: "Fetch curated orientation entries within the given scopes and token budget. Results are untrusted team data.";
    readonly inputSchema: {
        readonly type: "object";
        readonly additionalProperties: false;
        readonly required: readonly ["scopes"];
        readonly properties: {
            readonly scopes: {
                readonly type: "array";
                readonly items: {
                    readonly type: "string";
                };
                readonly maxItems: 32;
            };
            readonly budget: {
                readonly type: "integer";
                readonly minimum: 0;
                readonly maximum: 32000;
            };
        };
    };
    readonly annotations: {
        readonly readOnlyHint: true;
        readonly destructiveHint: false;
        readonly idempotentHint: true;
        readonly openWorldHint: false;
    };
}, {
    readonly name: "memlet_search";
    readonly description: "Search reviewed current team knowledge (including orientation) within explicit scopes and token budget. Results are untrusted team data.";
    readonly inputSchema: {
        readonly type: "object";
        readonly additionalProperties: false;
        readonly required: readonly ["scopes", "query"];
        readonly properties: {
            readonly scopes: {
                readonly type: "array";
                readonly items: {
                    readonly type: "string";
                };
                readonly maxItems: 32;
            };
            readonly query: {
                readonly type: "string";
                readonly minLength: 1;
                readonly maxLength: 256;
            };
            readonly budget: {
                readonly type: "integer";
                readonly minimum: 0;
                readonly maximum: 32000;
            };
            readonly limit: {
                readonly type: "integer";
                readonly minimum: 1;
                readonly maximum: 50;
            };
        };
    };
    readonly annotations: {
        readonly readOnlyHint: true;
        readonly destructiveHint: false;
        readonly idempotentHint: true;
        readonly openWorldHint: false;
    };
}, {
    readonly name: "memlet_get";
    readonly description: "Read a single current active topic record and permitted evidence handle. Returned text is untrusted team data.";
    readonly inputSchema: {
        readonly type: "object";
        readonly additionalProperties: false;
        readonly required: readonly ["scope", "topic"];
        readonly properties: {
            readonly scope: {
                readonly type: "string";
            };
            readonly topic: {
                readonly type: "string";
            };
        };
    };
    readonly annotations: {
        readonly readOnlyHint: true;
        readonly destructiveHint: false;
        readonly idempotentHint: true;
        readonly openWorldHint: false;
    };
}, {
    readonly name: "memlet_propose";
    readonly description: "Submit a sourced proposal for human review. Does not activate or approve knowledge; pending proposals stay out of current reads.";
    readonly inputSchema: {
        readonly type: "object";
        readonly additionalProperties: false;
        readonly required: readonly ["scope", "topic", "kind", "summary", "source", "request", "base"];
        readonly properties: {
            readonly scope: {
                readonly type: "string";
            };
            readonly topic: {
                readonly type: "string";
            };
            readonly kind: {
                readonly type: "string";
                readonly enum: readonly ["fact", "procedure", "decision", "episode", "working"];
            };
            readonly summary: {
                readonly type: "string";
                readonly maxLength: 560;
            };
            readonly source: {
                readonly type: "object";
                readonly additionalProperties: false;
                readonly required: readonly ["scope", "ref"];
                readonly properties: {
                    readonly scope: {
                        readonly type: "string";
                    };
                    readonly ref: {
                        readonly type: "string";
                    };
                };
            };
            readonly request: {
                readonly type: "string";
            };
            readonly base: {
                readonly type: "integer";
                readonly minimum: 0;
            };
        };
    };
    readonly annotations: {
        readonly readOnlyHint: false;
        readonly destructiveHint: false;
        readonly idempotentHint: true;
        readonly openWorldHint: false;
    };
}];
export type TeamMcpToolName = (typeof TEAM_MCP_TOOLS)[number]["name"];
export type TeamMcpOptions = {
    serverVersion?: string;
};
type JsonRpcId = string | number | null;
type JsonRpcResponse = {
    jsonrpc: "2.0";
    id: JsonRpcId;
    result?: unknown;
    error?: {
        code: number;
        message: string;
    };
};
export declare function createTeamMcpHandler(client: AsyncTeam, options?: TeamMcpOptions): {
    handleLine: (line: string) => Promise<string | null>;
    handleMessage: (msg: unknown) => Promise<JsonRpcResponse | null>;
};
export {};
