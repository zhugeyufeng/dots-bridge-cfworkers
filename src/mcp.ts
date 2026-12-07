/**
 * Minimal stateless MCP server over Streamable HTTP (JSON responses), replacing FastMCP.
 *
 * Supports the modern per-request envelope (2026-07-28: `server/discover`,
 * `params._meta` protocol fields, `Mcp-Method`/`Mcp-Name` headers) and the
 * legacy `initialize` handshake. Adds the draft webhook Events methods
 * (`events/list`, `events/subscribe`, `events/unsubscribe`).
 */

import type { DotsBridge } from "./bridge";
import type { AccessToken } from "./oauth";
import { BridgeError, isObject, json } from "./util";

/** `name` stays "dots-bridge" for compatibility with upstream clients; `title` is the product name. */
export const SERVER_INFO = { name: "dots-bridge", title: "Personal Dots MCP Bridge (PDMB)", version: "0.6.0" };
const MODERN_VERSIONS = ["2026-07-28"];
const HANDSHAKE_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const PV_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPS_KEY = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";
const EXTENSION_ID = "io.dotsbridge/webhook-events";

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
const HTTP_STATUS: Record<number, number> = {
  [PARSE_ERROR]: 400,
  [INVALID_REQUEST]: 400,
  [INVALID_PARAMS]: 400,
  [HEADER_MISMATCH]: 400,
  [-32021]: 400,
  [UNSUPPORTED_PROTOCOL_VERSION]: 400,
  [METHOD_NOT_FOUND]: 404,
};

export const INSTRUCTIONS =
  "This bridge (Personal Dots MCP Bridge, PDMB) connects its owner's application to this dot. Subscribe to " +
  "app.message.created only when the owner asks. Each event contains a " +
  "request_id and application text. When the owner has requested replies " +
  "through this bridge, call reply_to_app with that request_id and your " +
  "final response. get_message retrieves the original request. Only one " +
  "final reply is stored per request; retry the same reply if needed. " +
  "You may call report_progress with the request_id and plain text to " +
  "send intermediate updates. Each new update needs its own unique " +
  "idempotency_key; reuse that key only when retrying the same update. " +
  "Progress does not complete the request: always use reply_to_app for " +
  "the final response. " +
  "Only when a later request clearly replaces an unfinished earlier request, " +
  "call cancel_request with the obsolete request_id and the newer request's ID " +
  "as superseded_by. Never cancel independent requests. Normal completion, " +
  "including a conclusion that no action is needed, still requires reply_to_app. " +
  "Always send a final reply for the latest active request. Cancellation closes " +
  "the bridge request; it does not forcibly interrupt this dot's execution. " +
  "When the owner authorizes proactive messages, call send_to_app to " +
  "send application messages without a prior request or subscription. " +
  "Use reply_to_app for responses to application requests so they remain " +
  "correlated. Give each new proactive message a unique idempotency_key " +
  "and reuse that key when retrying the same message. " +
  "Keep your subscription active by subscribing again with the same channel before its refreshBefore time; " +
  "the bridge may send you a [PDMB] renewal reminder, which you answer by renewing and then replying. " +
  "Events and get_message may list attachments, each with a temporary download_url: " +
  "download them promptly (files are kept for 10 minutes) to read them. To send files " +
  "back, pass them in the attachments field of reply_to_app or send_to_app. " +
  "Continue to apply the owner's normal approval requirements.";

const READ_ONLY = { openWorldHint: false, readOnlyHint: true };
const WRITE = { destructiveHint: false, idempotentHint: true, openWorldHint: false, readOnlyHint: false };
const requestIdSchema = { maxLength: 200, minLength: 1, type: "string" };
const textSchema = { maxLength: 64000, minLength: 1, type: "string" };

interface ToolDef {
  name: string;
  title: string;
  description: string;
  scope: "events:read" | "messages:reply";
  annotations: Record<string, boolean>;
  inputSchema: {
    type: "object";
    additionalProperties: false;
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
  };
  outputSchema: Record<string, unknown>;
  /** Input fields ChatGPT fills with files (Apps SDK `openai/fileParams`). */
  fileParams?: string[];
  call: (bridge: DotsBridge, args: Record<string, unknown>, base: string) => unknown | Promise<unknown>;
}

/** The file object ChatGPT passes for an `openai/fileParams` field. */
const openAIFileSchema = {
  type: "object",
  properties: {
    download_url: { type: "string" },
    file_id: { type: "string" },
    mime_type: { type: "string" },
    file_name: { type: "string" },
  },
  required: ["download_url", "file_id"],
};
const attachmentsSchema = {
  type: "array",
  items: openAIFileSchema,
  maxItems: 10,
  description: "Files to send to the application with this message (images, documents, any file up to 20 MiB each).",
};

const TOOLS: ToolDef[] = [
  {
    name: "get_current_user",
    title: "Get Current User",
    description: "Return the connected application owner's ID.",
    scope: "events:read",
    annotations: READ_ONLY,
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    outputSchema: { additionalProperties: { type: "string" }, type: "object" },
    call: (bridge) => ({ user_id: bridge.ownerUserId }),
  },
  {
    name: "get_message",
    title: "Get Message",
    description:
      "Read a bridge request by request_id, including its text, metadata and attachments.\n\n" +
      "Each attachment has a temporary download_url (files are kept for 10 minutes): download it to read the file.",
    scope: "events:read",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { request_id: requestIdSchema },
      required: ["request_id"],
    },
    outputSchema: { additionalProperties: true, type: "object" },
    call: (bridge, a, base) => bridge.describeMessage(a.request_id as string, base),
  },
  {
    name: "reply_to_app",
    title: "Reply To App",
    description:
      "Send one final text reply to the application request identified by request_id,\n" +
      "optionally with files in attachments.\n\n" +
      "Repeating the same request_id and text succeeds without duplicating the\n" +
      "reply. A different second final reply for the same request is rejected.",
    scope: "messages:reply",
    annotations: WRITE,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { request_id: requestIdSchema, text: textSchema, attachments: attachmentsSchema },
      required: ["request_id", "text"],
    },
    outputSchema: { additionalProperties: true, type: "object" },
    fileParams: ["attachments"],
    call: async (bridge, a) => bridge.replyToApp(a.request_id, a.text, await bridge.importOpenAIFiles(a.attachments)),
  },
  {
    name: "report_progress",
    title: "Report Progress",
    description:
      "Send a plain-text intermediate update for an application request.\n\n" +
      "This does not complete the request or replace its final reply. Call\n" +
      "reply_to_app with the same request_id when the final response is ready.\n" +
      "Retrying the same request_id, idempotency_key and text does not duplicate\n" +
      "the update; reusing the key with different text is rejected.",
    scope: "messages:reply",
    annotations: WRITE,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        request_id: requestIdSchema,
        text: textSchema,
        idempotency_key: {
          description:
            "A unique key for this progress update. Reuse it on retries of the same update and choose a different key for each new update.",
          maxLength: 128,
          minLength: 1,
          type: "string",
        },
      },
      required: ["request_id", "text", "idempotency_key"],
    },
    outputSchema: { additionalProperties: true, type: "object" },
    call: (bridge, a) => bridge.reportProgress(a.request_id, a.text, a.idempotency_key),
  },
  {
    name: "cancel_request",
    title: "Cancel Request",
    description:
      "Cancel an obsolete unfinished request clearly replaced by a newer request.\n\n" +
      "superseded_by must name a real, newer request for the same channel and\n" +
      "subscription. Do not cancel independent requests. For normal completion\n" +
      "or a conclusion that nothing needs doing, use reply_to_app instead.\n" +
      "Always provide a final reply for the latest active request. Repeating the\n" +
      "same request_id and superseded_by is idempotent; another replacement is\n" +
      "rejected. This marks the bridge request as cancelled and does not forcibly\n" +
      "interrupt dots execution.",
    scope: "messages:reply",
    annotations: WRITE,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { request_id: requestIdSchema, superseded_by: requestIdSchema },
      required: ["request_id", "superseded_by"],
    },
    outputSchema: { additionalProperties: true, type: "object" },
    call: (bridge, a) => bridge.cancelRequest(a.request_id, a.superseded_by),
  },
  {
    name: "send_to_app",
    title: "Send To App",
    description:
      "Send an owner-authorized proactive message to the application.\n\n" +
      "No prior application request or Events subscription is needed. Use\n" +
      "reply_to_app instead for a response to an existing request. Retrying\n" +
      "the same idempotency_key and message succeeds without duplicating it;\n" +
      "reusing the key with different content is rejected.",
    scope: "messages:reply",
    annotations: WRITE,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        text: textSchema,
        idempotency_key: {
          description:
            "A stable unique key for this logical message. Reuse it when retrying the same message and choose a different key for every new message.",
          maxLength: 128,
          minLength: 1,
          type: "string",
        },
        channel: { default: "default", maxLength: 128, minLength: 1, pattern: "^[\\w.-]+$", type: "string" },
        metadata: { anyOf: [{ additionalProperties: true, type: "object" }, { type: "null" }], default: null },
        attachments: attachmentsSchema,
      },
      required: ["text", "idempotency_key"],
    },
    outputSchema: { additionalProperties: true, type: "object" },
    fileParams: ["attachments"],
    call: async (bridge, a) =>
      bridge.sendToApp(
        {
          text: a.text,
          idempotency_key: a.idempotency_key,
          channel: a.channel,
          metadata: a.metadata ?? undefined,
        },
        await bridge.importOpenAIFiles(a.attachments),
      ),
  },
];

function securitySchemes(scope: string) {
  return [{ type: "oauth2", scopes: [scope] }];
}

function listTools() {
  return TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    outputSchema: t.outputSchema,
    annotations: t.annotations,
    _meta: { securitySchemes: securitySchemes(t.scope), ...(t.fileParams ? { "openai/fileParams": t.fileParams } : {}) },
    securitySchemes: securitySchemes(t.scope),
  }));
}

/** Check arguments against the tool's (flat) input schema; returns an error message or null. */
function validateArguments(tool: ToolDef, args: Record<string, unknown>): string | null {
  const { properties, required = [] } = tool.inputSchema;
  const problems: string[] = [];
  for (const key of Object.keys(args)) {
    if (!(key in properties)) problems.push(`${key}: Unexpected keyword argument`);
  }
  for (const key of required) {
    if (!(key in args)) problems.push(`${key}: Missing required argument`);
  }
  for (const [key, schema] of Object.entries(properties)) {
    if (!(key in args)) continue;
    const value = args[key];
    if (schema.type === "string") {
      if (typeof value !== "string") problems.push(`${key}: Input should be a valid string`);
      else if (value.length < (schema.minLength as number) || value.length > (schema.maxLength as number)) {
        problems.push(`${key}: String length must be ${schema.minLength}–${schema.maxLength}`);
      }
    } else if (key === "metadata" && value !== null && !isObject(value)) {
      problems.push(`${key}: Input should be a valid object or null`);
    } else if (schema.type === "array") {
      if (value !== null && (!Array.isArray(value) || value.length > (schema.maxItems as number) || value.some((v) => !isObject(v) || typeof v.download_url !== "string"))) {
        problems.push(`${key}: Input should be a list of files with download_url`);
      }
    }
  }
  return problems.length ? `${problems.length} validation error(s) for call[${tool.name}]\n${problems.join("\n")}` : null;
}

class RpcError extends Error {
  constructor(
    public code: number,
    message: string,
    public data?: unknown,
  ) {
    super(message);
  }
}

export async function handleMcp(request: Request, bridge: DotsBridge, token: AccessToken, base: string): Promise<Response> {
  if (request.method === "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST", "content-type": "text/plain" } });
  }
  if (request.method === "DELETE") {
    return json(
      { jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST, message: "Method Not Allowed: Session termination not supported" } },
      405,
    );
  }
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") {
    return json({ jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST, message: "Unsupported Media Type: Content-Type must be application/json" } }, 415);
  }
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message: "Parse error" } }, 400);
  }
  if (!isObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return json(
      { jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST, message: "Body must be a single JSON-RPC request or notification object" } },
      400,
    );
  }
  const isNotification = !("id" in body);
  if (isNotification) return new Response(null, { status: 202 });
  const id = body.id as string | number | null;
  const method = body.method;
  const params = isObject(body.params) ? body.params : {};
  if (body.params !== undefined && !isObject(body.params)) {
    return rpcResponse(id, null, new RpcError(INVALID_PARAMS, "params must be an object"), true);
  }
  const meta = isObject(params._meta) ? params._meta : null;
  const modern = meta !== null && PV_KEY in meta;

  if (modern) {
    if (!(CAPS_KEY in meta!)) {
      return rpcResponse(id, null, new RpcError(INVALID_PARAMS, `params._meta is missing the required envelope key(s): ${CAPS_KEY}`), true);
    }
    const version = meta![PV_KEY];
    const headerVersion = request.headers.get("mcp-protocol-version");
    if (headerVersion !== null && headerVersion !== version) {
      return rpcResponse(id, null, new RpcError(HEADER_MISMATCH, "mcp-protocol-version header does not match the request envelope's protocol version"), true);
    }
    const headerMethod = request.headers.get("mcp-method");
    if (headerMethod !== null && headerMethod !== method) {
      return rpcResponse(id, null, new RpcError(HEADER_MISMATCH, "mcp-method header does not match the request body's method"), true);
    }
    if (method === "tools/call" && typeof params.name === "string") {
      const headerName = decodeHeaderValue(request.headers.get("mcp-name"));
      if (request.headers.has("mcp-name") && headerName !== params.name) {
        return rpcResponse(id, null, new RpcError(HEADER_MISMATCH, "mcp-name header does not match the request body's 'name' parameter"), true);
      }
    }
    if (typeof version !== "string") {
      return rpcResponse(id, null, new RpcError(INVALID_PARAMS, "the protocol-version envelope value must be a string"), true);
    }
    if (!MODERN_VERSIONS.includes(version)) {
      return rpcResponse(
        id,
        null,
        new RpcError(UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", { supported: MODERN_VERSIONS, requested: version }),
        true,
      );
    }
  }

  try {
    const result = await dispatch(method, params, bridge, token, modern, base);
    if (modern) {
      result.resultType ??= "complete";
      result._meta = { ...(isObject(result._meta) ? result._meta : {}), [SERVER_INFO_KEY]: SERVER_INFO };
    }
    return rpcResponse(id, result, null, modern);
  } catch (error) {
    if (error instanceof RpcError) return rpcResponse(id, null, error, modern);
    if (error instanceof BridgeError) {
      return rpcResponse(id, null, new RpcError(error.rpcCode, error.message, { reason: error.code }), modern);
    }
    console.error("MCP handler error", (error as Error)?.name);
    return rpcResponse(id, null, new RpcError(-32603, "Internal error"), modern);
  }
}

function rpcResponse(id: unknown, result: unknown, error: RpcError | null, mapStatus: boolean): Response {
  if (error) {
    const payload: Record<string, unknown> = { code: error.code, message: error.message };
    if (error.data !== undefined) payload.data = error.data;
    const status = mapStatus ? (HTTP_STATUS[error.code] ?? 200) : 200;
    return json({ jsonrpc: "2.0", id, error: payload }, status);
  }
  return json({ jsonrpc: "2.0", id, result }, 200);
}

function decodeHeaderValue(value: string | null): string | null {
  if (value === null) return null;
  const m = value.match(/^=\?base64\?(.*)\?=$/);
  if (!m) return value;
  try {
    const bytes = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}

function capabilities() {
  return {
    logging: {},
    prompts: { listChanged: false },
    resources: { subscribe: false, listChanged: false },
    tools: { listChanged: false },
    extensions: { [EXTENSION_ID]: {} },
    events: {},
  };
}

function requireScope(token: AccessToken, scope: string): void {
  if (!token.scopes.includes(scope)) {
    throw new RpcError(-32003, `The ${scope} OAuth scope is required.`, { reason: "insufficient_scope" });
  }
}

function eventsParams(params: Record<string, unknown>, subscribe: boolean): Record<string, unknown> {
  if (typeof params.name !== "string") throw new RpcError(INVALID_PARAMS, "name is required");
  const delivery = params.delivery;
  if (!isObject(delivery) || delivery.mode !== "webhook" || typeof delivery.url !== "string") {
    throw new RpcError(INVALID_PARAMS, "delivery must be a webhook destination");
  }
  const allowed = subscribe ? ["mode", "url", "secret"] : ["mode", "url"];
  if (Object.keys(delivery).some((k) => !allowed.includes(k)) || (subscribe && typeof delivery.secret !== "string")) {
    throw new RpcError(INVALID_PARAMS, "Invalid delivery parameters");
  }
  if (params.arguments !== undefined && !isObject(params.arguments)) throw new RpcError(INVALID_PARAMS, "arguments must be an object");
  const raw: Record<string, unknown> = { name: params.name, arguments: params.arguments ?? {}, delivery };
  if (subscribe) {
    if ("cursor" in params) raw.cursor = params.cursor;
    if ("ttlMs" in params) {
      const ttl = params.ttlMs;
      if (ttl !== null && (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl <= 0)) {
        throw new RpcError(INVALID_PARAMS, "ttlMs must be a positive integer or null");
      }
      raw.ttlMs = ttl;
    }
  }
  return raw;
}

async function dispatch(
  method: string,
  params: Record<string, unknown>,
  bridge: DotsBridge,
  token: AccessToken,
  modern: boolean,
  base: string,
): Promise<Record<string, unknown>> {
  switch (method) {
    case "initialize": {
      const requested = params.protocolVersion;
      const version =
        typeof requested === "string" && HANDSHAKE_VERSIONS.includes(requested)
          ? requested
          : HANDSHAKE_VERSIONS[HANDSHAKE_VERSIONS.length - 1];
      return { protocolVersion: version, capabilities: capabilities(), serverInfo: SERVER_INFO, instructions: INSTRUCTIONS };
    }
    case "server/discover":
      if (!modern) throw new RpcError(METHOD_NOT_FOUND, "Method not found", method);
      return {
        ttlMs: 0,
        cacheScope: "private",
        supportedVersions: MODERN_VERSIONS,
        capabilities: capabilities(),
        instructions: INSTRUCTIONS,
      };
    case "ping":
      if (modern) throw new RpcError(METHOD_NOT_FOUND, "Method not found", method);
      return {};
    case "tools/list":
      return modern ? { cacheScope: "private", ttlMs: 0, tools: listTools() } : { tools: listTools() };
    case "prompts/list":
      return { prompts: [] };
    case "resources/list":
      return { resources: [] };
    case "resources/templates/list":
      return { resourceTemplates: [] };
    case "logging/setLevel":
      return {};
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return toolError(`Unknown tool: '${String(params.name)}'`);
      const args = params.arguments ?? {};
      if (!isObject(args)) return toolError(`Invalid arguments for tool '${tool.name}'`);
      if (!token.scopes.includes(tool.scope)) return toolError(`insufficient_scope: The ${tool.scope} OAuth scope is required.`);
      const invalid = validateArguments(tool, args);
      if (invalid) return toolError(invalid);
      try {
        const result = await tool.call(bridge, args, base);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          isError: false,
          structuredContent: result,
        };
      } catch (error) {
        if (error instanceof BridgeError) return toolError(`${error.code}: ${error.message}`);
        throw error;
      }
    }
    case "events/list":
      requireScope(token, "events:read");
      if (params.cursor !== undefined && params.cursor !== null) {
        throw new RpcError(INVALID_PARAMS, "This event catalog has no further pages.");
      }
      return { events: bridge.listEvents() };
    case "events/subscribe":
      requireScope(token, "events:read");
      return bridge.subscribe(eventsParams(params, true), bridge.ownerUserId);
    case "events/unsubscribe":
      requireScope(token, "events:read");
      return bridge.unsubscribe(eventsParams(params, false), bridge.ownerUserId);
    default:
      throw new RpcError(METHOD_NOT_FOUND, "Method not found", method);
  }
}

function toolError(text: string): Record<string, unknown> {
  return { content: [{ type: "text", text }], isError: true };
}
