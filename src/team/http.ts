import { kinds, TeamError, type Team } from "./contract.ts";

export const TEAM_HTTP_OPERATIONS = [
  "propose",
  "listPending",
  "pending",
  "review",
  "get",
  "history",
  "restore",
  "orient",
  "search",
] as const;

export type TeamOperation = (typeof TEAM_HTTP_OPERATIONS)[number];

export type AsyncTeam = {
  [K in keyof Team]: (input: Parameters<Team[K]>[0]) => Promise<ReturnType<Team[K]>>;
};

export type TeamAuthenticator = (request: Request) => Team | null | undefined | Promise<Team | null | undefined>;

export type TeamHttpLogEvent = {
  method: string;
  operation: TeamOperation | null;
  status: number;
  code: string | null;
  durationMs: number;
};

export type TeamHttpOptions = {
  basePath?: string;
  maxBodyBytes?: number;
  onRequest?: (event: TeamHttpLogEvent) => void;
};

export type TeamHttpHeaders = Headers | Record<string, string> | readonly (readonly [string, string])[];

export type TeamHttpClientOptions = {
  baseUrl: string;
  basePath?: string;
  headers?: TeamHttpHeaders | (() => TeamHttpHeaders | Promise<TeamHttpHeaders>);
  fetch?: typeof fetch;
};

export class TeamHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  constructor(status: number, code: string, retryable = false) {
    super(code);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

const TRANSIENT_TRANSPORT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "ENOTFOUND",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
]);

function isAbortError(error: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") ||
    (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError")
  );
}

function isTransientTransportError(error: unknown): boolean {
  if (isAbortError(error)) return false;
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === "object" && current !== null; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && TRANSIENT_TRANSPORT_CODES.has(code)) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const ERROR_STATUS: Record<TeamError["code"], number> = {
  invalid: 400,
  missing: 404,
  conflict: 409,
  full: 429,
  unsupported: 501,
};

const TEAM_ERROR_CODES = new Set<string>(Object.keys(ERROR_STATUS));
const TOPIC_KINDS = new Set<string>(kinds);
const RECORD_STATUSES = new Set<string>(["pending", "rejected", "current", "superseded"]);
const AVAILABILITY_STATES = new Set<string>(["active", "needs_review", "invalidated", "archived"]);
const OPERATIONS = new Set<string>(TEAM_HTTP_OPERATIONS);
const DEFAULT_BASE_PATH = "/v1";
const DEFAULT_MAX_BODY_BYTES = 16_384;

export function teamErrorStatus(code: TeamError["code"]): number {
  return ERROR_STATUS[code];
}

function normalizeBasePath(value: string | undefined): string {
  const raw = value ?? DEFAULT_BASE_PATH;
  const trimmed = raw.endsWith("/") && raw.length > 1 ? raw.slice(0, -1) : raw;
  if (!trimmed.startsWith("/") || trimmed.includes("?") || trimmed.includes("#")) {
    throw new TeamError("invalid");
  }
  return trimmed === "/" ? "" : trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed);
  return Object.keys(obj).every((key) => allowedSet.has(key));
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || isString(value);
}

function isOptionalSafeInt(value: unknown): boolean {
  return value === undefined || isSafeInt(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString);
}

function isValidPayload(operation: TeamOperation, body: unknown): boolean {
  if (!isPlainObject(body)) return false;
  switch (operation) {
    case "propose":
      return (
        hasOnlyKeys(body, ["scope", "topic", "request", "base", "kind", "summary", "source", "expiresAt"]) &&
        isString(body.scope) &&
        isString(body.topic) &&
        isString(body.request) &&
        isSafeInt(body.base) &&
        isString(body.kind) &&
        isString(body.summary) &&
        isPlainObject(body.source) &&
        hasOnlyKeys(body.source, ["scope", "ref"]) &&
        isString(body.source.scope) &&
        isString(body.source.ref) &&
        isOptionalSafeInt(body.expiresAt)
      );
    case "listPending":
      return (
        hasOnlyKeys(body, ["scope", "before", "limit"]) &&
        isString(body.scope) &&
        isOptionalString(body.before) &&
        isOptionalSafeInt(body.limit)
      );
    case "pending":
      return hasOnlyKeys(body, ["scope", "id"]) && isString(body.scope) && isString(body.id);
    case "review":
      return (
        hasOnlyKeys(body, ["scope", "id", "base", "action", "reason"]) &&
        isString(body.scope) &&
        isString(body.id) &&
        isSafeInt(body.base) &&
        isString(body.action) &&
        isString(body.reason)
      );
    case "get":
      return hasOnlyKeys(body, ["scope", "topic"]) && isString(body.scope) && isString(body.topic);
    case "history":
      return (
        hasOnlyKeys(body, ["scope", "topic", "before", "limit"]) &&
        isString(body.scope) &&
        isString(body.topic) &&
        isOptionalSafeInt(body.before) &&
        isOptionalSafeInt(body.limit)
      );
    case "restore":
      return (
        hasOnlyKeys(body, ["scope", "topic", "request", "base", "revision"]) &&
        isString(body.scope) &&
        isString(body.topic) &&
        isString(body.request) &&
        isSafeInt(body.base) &&
        isSafeInt(body.revision)
      );
    case "orient":
      return hasOnlyKeys(body, ["scopes", "budget"]) && isStringArray(body.scopes) && isOptionalSafeInt(body.budget);
    case "search":
      return (
        hasOnlyKeys(body, ["scopes", "query", "budget", "limit"]) &&
        isStringArray(body.scopes) &&
        isString(body.query) &&
        isOptionalSafeInt(body.budget) &&
        isOptionalSafeInt(body.limit)
      );
  }
}

function isTopicKind(value: unknown): boolean {
  return isString(value) && TOPIC_KINDS.has(value);
}

function isEvidence(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, ["scope", "ref"]) &&
    isString(value.scope) &&
    isString(value.ref)
  );
}

function isHit(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, ["scope", "topic", "id", "revision", "summary", "kind"]) &&
    isString(value.scope) &&
    isString(value.topic) &&
    isString(value.id) &&
    isSafeInt(value.revision) &&
    isString(value.summary) &&
    isTopicKind(value.kind)
  );
}

function isPacket(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, ["orientation", "results", "prompt", "tokens"]) &&
    Array.isArray(value.orientation) &&
    value.orientation.every(isHit) &&
    Array.isArray(value.results) &&
    value.results.every(isHit) &&
    isString(value.prompt) &&
    isSafeInt(value.tokens)
  );
}

function isRecordView(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, [
      "scope",
      "topic",
      "id",
      "kind",
      "summary",
      "base",
      "revision",
      "restoredFrom",
      "availability",
      "source",
      "author",
      "client",
      "created",
      "reviewer",
      "reason",
      "reviewed",
      "status",
      "expiresAt",
    ]) &&
    isString(value.scope) &&
    isString(value.topic) &&
    isString(value.id) &&
    isTopicKind(value.kind) &&
    isString(value.summary) &&
    isSafeInt(value.base) &&
    (value.revision === null || isSafeInt(value.revision)) &&
    (value.restoredFrom === null || isSafeInt(value.restoredFrom)) &&
    isString(value.availability) &&
    AVAILABILITY_STATES.has(value.availability) &&
    (value.source === null || isEvidence(value.source)) &&
    isString(value.author) &&
    isString(value.client) &&
    isSafeInt(value.created) &&
    (value.reviewer === null || isString(value.reviewer)) &&
    (value.reason === null || isString(value.reason)) &&
    (value.reviewed === null || isSafeInt(value.reviewed)) &&
    isString(value.status) &&
    RECORD_STATUSES.has(value.status) &&
    (value.expiresAt === undefined || (isSafeInt(value.expiresAt) && (value.expiresAt as number) > 0))
  );
}

function isValidResponse(operation: TeamOperation, data: unknown): boolean {
  switch (operation) {
    case "orient":
    case "search":
      return isPacket(data);
    case "listPending":
    case "history":
      return Array.isArray(data) && data.every(isRecordView);
    case "propose":
    case "pending":
    case "review":
    case "get":
    case "restore":
      return isRecordView(data);
  }
}

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  return new Response(JSON.stringify(body), { status, headers });
}

function resolveOperation(pathname: string, basePath: string): TeamOperation | null {
  const prefix = `${basePath}/`;
  if (!pathname.startsWith(prefix)) return null;
  const candidate = pathname.slice(prefix.length);
  return OPERATIONS.has(candidate) ? (candidate as TeamOperation) : null;
}

function isJsonContentType(value: string | null): boolean {
  if (!value) return false;
  const mediaType = value.split(";", 1)[0]!.trim().toLowerCase();
  return mediaType === "application/json";
}

type BodyReadResult = { ok: true; data: unknown } | { ok: false; status: number; code: string };

async function readBoundedJson(request: Request, maxBodyBytes: number): Promise<BodyReadResult> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const trimmed = contentLength.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false, status: 400, code: "invalid" };
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared) || declared > maxBodyBytes) {
      return { ok: false, status: 413, code: "payload_too_large" };
    }
  }
  if (!request.body) {
    return { ok: false, status: 400, code: "invalid" };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBodyBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413, code: "payload_too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, code: "invalid" };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, code: "invalid" };
  }
}

export function teamHttpHandler(
  authenticate: TeamAuthenticator,
  options: TeamHttpOptions = {},
): (request: Request) => Promise<Response> {
  const basePath = normalizeBasePath(options.basePath);
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 64 || maxBodyBytes > 1_048_576) {
    throw new TeamError("invalid");
  }
  const onRequest = options.onRequest;

  return async (request: Request): Promise<Response> => {
    const started = performance.now();
    const method = request.method;
    let operation: TeamOperation | null = null;
    const finish = (status: number, code: string | null, body: unknown, extraHeaders?: Record<string, string>) => {
      if (onRequest) {
        try {
          onRequest({ method, operation, status, code, durationMs: performance.now() - started });
        } catch {
          // Never let logging failures alter HTTP responses or leak internals.
        }
      }
      return jsonResponse(status, body, extraHeaders);
    };

    try {
      const url = new URL(request.url);
      operation = resolveOperation(url.pathname, basePath);
    } catch {
      return finish(400, "invalid", { code: "invalid" });
    }

    let client: Team | null | undefined;
    try {
      client = await authenticate(request);
    } catch (error) {
      if (error instanceof TeamError) {
        return finish(teamErrorStatus(error.code), error.code, { code: error.code });
      }
      return finish(500, "internal", { code: "internal" });
    }
    if (!client) {
      return finish(401, "unauthorized", { code: "unauthorized" });
    }

    if (operation === null) {
      return finish(404, "missing", { code: "missing" });
    }
    if (method !== "POST") {
      return finish(405, "method_not_allowed", { code: "method_not_allowed" }, { allow: "POST" });
    }
    if (!isJsonContentType(request.headers.get("content-type"))) {
      return finish(415, "unsupported_media_type", { code: "unsupported_media_type" });
    }

    const parsed = await readBoundedJson(request, maxBodyBytes);
    if (!parsed.ok) {
      return finish(parsed.status, parsed.code, { code: parsed.code });
    }
    if (!isValidPayload(operation, parsed.data)) {
      return finish(400, "invalid", { code: "invalid" });
    }

    try {
      const result = client[operation](parsed.data as never);
      return finish(200, null, result);
    } catch (error) {
      if (error instanceof TeamError) {
        return finish(teamErrorStatus(error.code), error.code, { code: error.code });
      }
      return finish(500, "internal", { code: "internal" });
    }
  };
}

export function teamHttpClient(options: TeamHttpClientOptions): AsyncTeam {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const basePath = normalizeBasePath(options.basePath);
  const doFetch = options.fetch ?? fetch;

  async function call<K extends TeamOperation>(operation: K, input: Parameters<Team[K]>[0]): Promise<ReturnType<Team[K]>> {
    const resolved = typeof options.headers === "function" ? await options.headers() : options.headers;
    const headers = new Headers();
    if (resolved instanceof Headers) {
      resolved.forEach((value, key) => headers.set(key, value));
    } else if (Array.isArray(resolved)) {
      for (const [key, value] of resolved) headers.append(key, value);
    } else if (resolved) {
      for (const [key, value] of Object.entries(resolved)) headers.set(key, value);
    }
    headers.set("content-type", "application/json");
    headers.set("accept", "application/json");
    let response: Response;
    try {
      response = await doFetch(`${baseUrl}${basePath}/${operation}`, {
        method: "POST",
        headers,
        body: JSON.stringify(input),
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (isTransientTransportError(error)) {
        throw new TeamHttpError(0, "transport_error", true);
      }
      throw error;
    }
    if (response.ok) {
      let payload: unknown;
      try {
        payload = await response.json();
      } catch (error) {
        if (isAbortError(error)) throw error;
        if (isTransientTransportError(error)) {
          throw new TeamHttpError(0, "transport_error", true);
        }
        throw new TeamHttpError(response.status, "invalid_response", false);
      }
      if (!isValidResponse(operation, payload)) {
        throw new TeamHttpError(response.status, "invalid_response", false);
      }
      return payload as ReturnType<Team[K]>;
    }
    let code = "internal";
    try {
      const payload = (await response.json()) as unknown;
      if (isPlainObject(payload) && typeof payload.code === "string") {
        code = payload.code;
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      // Keep generic fallback code when error body is not JSON.
    }
    if (TEAM_ERROR_CODES.has(code)) {
      throw new TeamError(code as TeamError["code"]);
    }
    const retryable = response.status >= 500 || response.status === 429 || response.status === 408;
    throw new TeamHttpError(response.status, code, retryable);
  }

  return {
    propose: (input) => call("propose", input),
    listPending: (input) => call("listPending", input),
    pending: (input) => call("pending", input),
    review: (input) => call("review", input),
    get: (input) => call("get", input),
    history: (input) => call("history", input),
    restore: (input) => call("restore", input),
    orient: (input) => call("orient", input),
    search: (input) => call("search", input),
  };
}
