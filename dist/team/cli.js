import { TeamError } from "./contract.js";
import { EXPIRY_HINT, ONE_OFF_HINT, oneOff, parseExpires } from "./durable.js";
import { teamHttpClient, TeamHttpError } from "./http.js";
export const CLI_EXIT_CODES = {
    ok: 0,
    error: 1,
    invalid: 2,
    unauthorized: 3,
    missing: 4,
    conflict: 5,
    full: 6,
    unsupported: 7,
};
class CliError extends Error {
    code;
    exitCode;
    constructor(code, exitCode, message) {
        super(message);
        this.code = code;
        this.exitCode = exitCode;
    }
}
const HELP_TEXT = {
    usage: "memlet-team <command> --scope <scope> [options]",
    commands: [
        "orient --scope <s1> [--scope <s2>...] [--budget <n>]",
        "search --scope <s1> [--scope <s2>...] --query <q> [--budget <n>] [--limit <n>]",
        "get --scope <s> --topic <t>",
        "propose --scope <s> [--stdin | --topic <t> --kind <k> --summary <text> --source-ref <ref> --request <req> --base <n> [--expires <YYYY-MM-DD>]]",
        "list-pending --scope <s> [--before <id>] [--limit <n>]",
        "pending --scope <s> --id <id>",
        "review --scope <s> [--stdin | --id <id> --base <n> --action <approve|reject> --reason <text>]",
        "history --scope <s> --topic <t> [--before <n>] [--limit <n>]",
        "restore --scope <s> --topic <t> --revision <n> --base <n> --request <req>",
    ],
    globals: ["--url <url>", "--base-path <path>", "--config <path>", "--help"],
    env: ["MEMLET_TEAM_URL", "MEMLET_TEAM_TOKEN", "MEMLET_TEAM_CONFIG"],
    exitCodes: CLI_EXIT_CODES,
};
const GLOBAL_VALUE_FLAGS = new Set(["url", "base-path", "config"]);
const MULTI_FLAGS = new Set(["scope"]);
const BOOL_FLAGS = new Set(["stdin", "help"]);
const ALLOWED_FLAGS_BY_COMMAND = {
    orient: new Set(["scope", "budget"]),
    search: new Set(["scope", "query", "budget", "limit"]),
    get: new Set(["scope", "topic"]),
    propose: new Set(["scope", "stdin", "topic", "kind", "summary", "source-ref", "request", "base", "expires"]),
    "list-pending": new Set(["scope", "before", "limit"]),
    pending: new Set(["scope", "id"]),
    review: new Set(["scope", "stdin", "id", "base", "action", "reason"]),
    history: new Set(["scope", "topic", "before", "limit"]),
    restore: new Set(["scope", "topic", "revision", "base", "request"]),
};
function isPlainObject(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}
function hasOnlyKeys(obj, allowed) {
    const allowedSet = new Set(allowed);
    return Object.keys(obj).every((k) => allowedSet.has(k));
}
function parseArgs(argv) {
    let command = null;
    let help = false;
    const globals = new Map();
    const flags = new Map();
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (token === "-h" || token === "--help") {
            help = true;
            continue;
        }
        if (token === "--token" || token.startsWith("--token=")) {
            throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Pass credentials via protected config file or MEMLET_TEAM_TOKEN, not CLI flags.");
        }
        if (token.startsWith("--")) {
            const eq = token.indexOf("=");
            const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
            const inlineValue = eq === -1 ? undefined : token.slice(eq + 1);
            if (!name) {
                throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Empty flag name.");
            }
            if (BOOL_FLAGS.has(name)) {
                if (inlineValue !== undefined) {
                    throw new CliError("invalid", CLI_EXIT_CODES.invalid, `Flag --${name} takes no value.`);
                }
                flags.set(name, ["true"]);
                continue;
            }
            let value = inlineValue;
            if (value === undefined) {
                const next = argv[++i];
                if (next === undefined) {
                    throw new CliError("invalid", CLI_EXIT_CODES.invalid, `Flag --${name} requires a value.`);
                }
                value = next;
            }
            if (GLOBAL_VALUE_FLAGS.has(name)) {
                globals.set(name, value);
            }
            else {
                const list = flags.get(name) ?? [];
                if (!MULTI_FLAGS.has(name) && list.length > 0) {
                    throw new CliError("invalid", CLI_EXIT_CODES.invalid, `Flag --${name} may only be specified once.`);
                }
                list.push(value);
                flags.set(name, list);
            }
            continue;
        }
        if (token.startsWith("-")) {
            throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Unknown flag.");
        }
        if (command !== null) {
            throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Unexpected positional argument.");
        }
        command = token;
    }
    return { command, help, globals, flags };
}
function requireOne(flags, name) {
    const list = flags.get(name);
    if (!list || list.length === 0) {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, `Missing required flag --${name}.`);
    }
    if (list.length > 1) {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, `Flag --${name} may only be specified once.`);
    }
    return list[0];
}
function optionalOne(flags, name) {
    const list = flags.get(name);
    if (!list || list.length === 0)
        return undefined;
    return list[0];
}
function requireScopes(flags) {
    const scopes = flags.get("scope");
    if (!scopes || scopes.length === 0) {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "At least one --scope flag is required.");
    }
    return scopes;
}
function parseIntString(raw, flagName) {
    if (!/^-?\d+$/.test(raw)) {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, `Flag --${flagName} must be an integer.`);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, `Flag --${flagName} is out of range.`);
    }
    return value;
}
function optionalInt(flags, name) {
    const raw = optionalOne(flags, name);
    return raw === undefined ? undefined : parseIntString(raw, name);
}
function requireInt(flags, name) {
    return parseIntString(requireOne(flags, name), name);
}
async function readJsonFromStdin(io) {
    if (!io.readStdin) {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Standard input is unavailable.");
    }
    const raw = await io.readStdin();
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Standard input must be valid JSON.");
    }
    if (!isPlainObject(parsed)) {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Standard input must be a JSON object.");
    }
    return parsed;
}
function parseOrigin(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    }
    catch {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Invalid service URL.");
    }
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin === "null") {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Invalid service URL.");
    }
    return parsed.origin;
}
async function resolveConnection(globals, io) {
    const env = io.env ?? {};
    const explicitUrl = globals.get("url") ?? env.MEMLET_TEAM_URL;
    const explicitToken = env.MEMLET_TEAM_TOKEN;
    const explicitBasePath = globals.get("base-path");
    const configPath = globals.get("config") ?? env.MEMLET_TEAM_CONFIG;
    let fileConfig = null;
    if ((!explicitUrl || !explicitToken || configPath) && io.readConfig) {
        try {
            fileConfig = await io.readConfig(configPath);
        }
        catch (error) {
            if (error && typeof error === "object" && error.code === "insecure_config") {
                throw new CliError("insecure_config", CLI_EXIT_CODES.invalid, "Config file must not be group- or world-readable (chmod 600).");
            }
            throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Failed to read config file.");
        }
    }
    // Bind config-file credentials to their configured URL origin.
    if (!explicitToken && fileConfig?.token && explicitUrl) {
        if (!fileConfig.url) {
            throw new CliError("origin_mismatch", CLI_EXIT_CODES.unauthorized, "Refusing to send configured credentials without a configured URL origin; provide MEMLET_TEAM_TOKEN or a matching config.");
        }
        const configOrigin = parseOrigin(fileConfig.url);
        const overrideOrigin = parseOrigin(explicitUrl);
        if (overrideOrigin !== configOrigin) {
            throw new CliError("origin_mismatch", CLI_EXIT_CODES.unauthorized, "Refusing to send configured credentials to a different origin; provide MEMLET_TEAM_TOKEN or a matching config.");
        }
    }
    const url = explicitUrl ?? fileConfig?.url;
    const token = explicitToken ?? fileConfig?.token;
    const basePath = explicitBasePath ?? fileConfig?.basePath;
    if (!url || !token) {
        throw new CliError("unauthorized", CLI_EXIT_CODES.unauthorized, "Missing service URL or credentials.");
    }
    parseOrigin(url);
    return { url, token, basePath };
}
function mapError(error) {
    if (error instanceof CliError) {
        return { code: error.code, exitCode: error.exitCode, message: error.message };
    }
    if (error instanceof TeamError) {
        const code = error.code;
        return { code, exitCode: CLI_EXIT_CODES[code], message: `Request failed with code: ${code}.` };
    }
    if (error instanceof TeamHttpError) {
        if (error.status === 401 || error.code === "unauthorized") {
            return { code: "unauthorized", exitCode: CLI_EXIT_CODES.unauthorized, message: "Authentication failed." };
        }
        if (error.status === 413) {
            return { code: error.code, exitCode: CLI_EXIT_CODES.invalid, message: "Request payload too large." };
        }
        if (error.status === 415) {
            return { code: error.code, exitCode: CLI_EXIT_CODES.invalid, message: "Unsupported media type." };
        }
        return { code: error.code, exitCode: CLI_EXIT_CODES.error, message: `HTTP error (${error.status}).` };
    }
    return { code: "error", exitCode: CLI_EXIT_CODES.error, message: "Request failed." };
}
function parseProposeStdin(scope, body) {
    if (!hasOnlyKeys(body, ["scope", "topic", "kind", "summary", "source", "sourceRef", "request", "base", "expiresAt"])) {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Unexpected field in proposal JSON.");
    }
    if (body.scope !== undefined && body.scope !== scope) {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Proposal JSON scope does not match --scope.");
    }
    if (typeof body.topic !== "string" || typeof body.kind !== "string" || typeof body.summary !== "string") {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Proposal JSON requires topic, kind, and summary strings.");
    }
    if (typeof body.request !== "string" || typeof body.base !== "number" || !Number.isSafeInteger(body.base)) {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Proposal JSON requires request string and integer base.");
    }
    if (body.expiresAt !== undefined && !Number.isSafeInteger(body.expiresAt)) {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Proposal JSON expiresAt must be epoch milliseconds.");
    }
    let sourceRef;
    if (body.source !== undefined && body.sourceRef !== undefined) {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Specify source or sourceRef, not both.");
    }
    else if (body.source !== undefined) {
        if (!isPlainObject(body.source) || !hasOnlyKeys(body.source, ["scope", "ref"])) {
            throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Invalid source object in proposal JSON.");
        }
        if (body.source.scope !== undefined && body.source.scope !== scope) {
            throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Proposal source scope does not match --scope.");
        }
        if (typeof body.source.ref !== "string") {
            throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Proposal source.ref must be a string.");
        }
        sourceRef = body.source.ref;
    }
    else if (typeof body.sourceRef === "string") {
        sourceRef = body.sourceRef;
    }
    else {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Proposal JSON requires source.ref or sourceRef.");
    }
    return {
        scope,
        topic: body.topic,
        kind: body.kind,
        summary: body.summary,
        source: { scope, ref: sourceRef },
        request: body.request,
        base: body.base,
        ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}),
    };
}
function expiryFlag(flags) {
    const raw = optionalOne(flags, "expires");
    if (raw === undefined)
        return {};
    const expiresAt = parseExpires(raw, Date.now());
    if (expiresAt === null || optionalOne(flags, "kind") !== "episode") {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, EXPIRY_HINT);
    }
    return { expiresAt };
}
function parseReviewStdin(scope, body) {
    if (!hasOnlyKeys(body, ["scope", "id", "base", "action", "reason"])) {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Unexpected field in review JSON.");
    }
    if (body.scope !== undefined && body.scope !== scope) {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Review JSON scope does not match --scope.");
    }
    if (typeof body.id !== "string" ||
        typeof body.base !== "number" ||
        !Number.isSafeInteger(body.base) ||
        typeof body.action !== "string" ||
        typeof body.reason !== "string") {
        throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Review JSON requires id, base, action, and reason.");
    }
    return {
        scope,
        id: body.id,
        base: body.base,
        action: body.action,
        reason: body.reason,
    };
}
export async function runTeamCli(io) {
    try {
        const parsed = parseArgs(io.argv);
        if (parsed.help) {
            io.stdout(JSON.stringify(HELP_TEXT));
            return CLI_EXIT_CODES.ok;
        }
        if (!parsed.command) {
            throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Missing command. Use --help for usage.");
        }
        const allowedFlags = ALLOWED_FLAGS_BY_COMMAND[parsed.command];
        if (!allowedFlags) {
            throw new CliError("invalid", CLI_EXIT_CODES.invalid, "Unknown command. Use --help for usage.");
        }
        for (const key of parsed.flags.keys()) {
            if (!allowedFlags.has(key)) {
                throw new CliError("invalid", CLI_EXIT_CODES.invalid, `Unknown flag --${key} for ${parsed.command}.`);
            }
        }
        const conn = await resolveConnection(parsed.globals, io);
        const client = teamHttpClient({
            baseUrl: conn.url,
            basePath: conn.basePath,
            headers: { authorization: `Bearer ${conn.token}` },
            fetch: io.fetch,
        });
        const { flags } = parsed;
        let result;
        switch (parsed.command) {
            case "orient":
                result = await client.orient({
                    scopes: requireScopes(flags),
                    budget: optionalInt(flags, "budget"),
                });
                break;
            case "search":
                result = await client.search({
                    scopes: requireScopes(flags),
                    query: requireOne(flags, "query"),
                    budget: optionalInt(flags, "budget"),
                    limit: optionalInt(flags, "limit"),
                });
                break;
            case "get":
                result = await client.get({
                    scope: requireOne(flags, "scope"),
                    topic: requireOne(flags, "topic"),
                });
                break;
            case "propose": {
                const scope = requireOne(flags, "scope");
                const useStdin = flags.has("stdin") || (!flags.has("topic") && !flags.has("summary") && Boolean(io.readStdin));
                const input = useStdin
                    ? parseProposeStdin(scope, await readJsonFromStdin(io))
                    : {
                        scope,
                        topic: requireOne(flags, "topic"),
                        kind: requireOne(flags, "kind"),
                        summary: requireOne(flags, "summary"),
                        source: { scope, ref: requireOne(flags, "source-ref") },
                        request: requireOne(flags, "request"),
                        base: requireInt(flags, "base"),
                        ...expiryFlag(flags),
                    };
                try {
                    result = await client.propose(input);
                }
                catch (error) {
                    if (error instanceof TeamError && error.code === "invalid" && oneOff(input)) {
                        throw new CliError("invalid", CLI_EXIT_CODES.invalid, ONE_OFF_HINT);
                    }
                    throw error;
                }
                break;
            }
            case "list-pending":
                result = await client.listPending({
                    scope: requireOne(flags, "scope"),
                    before: optionalOne(flags, "before"),
                    limit: optionalInt(flags, "limit"),
                });
                break;
            case "pending":
                result = await client.pending({
                    scope: requireOne(flags, "scope"),
                    id: requireOne(flags, "id"),
                });
                break;
            case "review": {
                const scope = requireOne(flags, "scope");
                const input = flags.has("stdin")
                    ? parseReviewStdin(scope, await readJsonFromStdin(io))
                    : {
                        scope,
                        id: requireOne(flags, "id"),
                        base: requireInt(flags, "base"),
                        action: requireOne(flags, "action"),
                        reason: requireOne(flags, "reason"),
                    };
                result = await client.review(input);
                break;
            }
            case "history":
                result = await client.history({
                    scope: requireOne(flags, "scope"),
                    topic: requireOne(flags, "topic"),
                    before: optionalInt(flags, "before"),
                    limit: optionalInt(flags, "limit"),
                });
                break;
            case "restore":
                result = await client.restore({
                    scope: requireOne(flags, "scope"),
                    topic: requireOne(flags, "topic"),
                    revision: requireInt(flags, "revision"),
                    base: requireInt(flags, "base"),
                    request: requireOne(flags, "request"),
                });
                break;
        }
        io.stdout(JSON.stringify(result));
        return CLI_EXIT_CODES.ok;
    }
    catch (error) {
        const { code, exitCode, message } = mapError(error);
        io.stderr(JSON.stringify({ code, message }));
        return exitCode;
    }
}
