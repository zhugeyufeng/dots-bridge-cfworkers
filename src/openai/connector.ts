/**
 * Text-only OpenAI-compatible endpoints (port of upstream connectors/openai.py and
 * _websocket_push.py). Unlike upstream, the connector runs inside the same Durable
 * Object as the bridge, so it calls bridge methods directly instead of over HTTP and
 * wakes on writes instead of polling.
 */

import type { DotsBridge } from "../bridge";
import type { Settings } from "../config";
import type { ReceivedMessage } from "../store";
import { BridgeError, CONSUMER_RE, isObject, json, safeEqual, sha256Hex, uuidHex } from "../util";
import { latestResponseText, ProtocolError, ResponseEventStream } from "./protocol";
import {
  anthropicCountTokens,
  anthropicError,
  anthropicFormat,
  chatFormat,
  checkOptions,
  geminiError,
  geminiFormat,
  geminiModel,
  responsesFormat,
  tokens,
  type Ctx,
  type HttpFormat,
  type StreamEncoder,
  type Turn,
} from "./formats";
import { MAX_MESSAGE, parseToolCalls, toolPrompt, type ToolCall } from "./tools";
import { plan as planTowery, stripGuide } from "./towery";
import { MAX_ATTACHMENTS, type PublicFile } from "../files";
import type { Media } from "./formats";

const MAX_INSTRUCTIONS = 8000;

type Obj = Record<string, unknown>;

/** Model API requests may carry base64 images and files. */
const MAX_REQUEST_BYTES = 30 * 1024 * 1024;

/** Links to the files dots attached, appended to the reply text for formats without file output. */
function linksText(files: PublicFile[]): string {
  if (!files.length) return "";
  return "\n\nAttachments (download links valid for 10 minutes):\n" + files.map((f) => `- [${f.name}](${f.download_url})`).join("\n");
}
const MAX_QUEUED_RESPONSES = 16;
const HEARTBEAT_MS = 15_000;
const RECHECK_MS = 5_000;
const CONSUMER_PREFIX = "openai-ws:";

export class ReplyTimeoutError extends Error {
  constructor(readonly requestId: string) {
    super("Timed out waiting for a reply");
  }
}

export class RequestCancelledError extends Error {
  constructor(
    readonly requestId: string,
    readonly supersededBy: string | null,
  ) {
    super("The request was cancelled");
  }
}

class Aborted extends Error {}

function log(event: string, fields: Obj): void {
  const token = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(v) ? v : v == null ? "-" : "invalid");
  const line = {
    event,
    protocol: fields.protocol,
    request_id: token(fields.request_id),
    code: token(fields.code),
    elapsed: Math.max(0, Math.round((Date.now() - (fields.started as number)) / 10) / 100),
    reply_timeout: fields.reply_timeout,
    ...(fields.error_type ? { error_type: token(fields.error_type) } : {}),
  };
  (event === "request_error" ? console.warn : console.log)(JSON.stringify(line));
}

function parseJson(raw: string): Obj {
  if (new TextEncoder().encode(raw).length > MAX_REQUEST_BYTES) {
    throw new ProtocolError("Request body exceeds 300 KiB.", { status: 413 });
  }
  let result: unknown;
  try {
    result = JSON.parse(raw);
  } catch {
    throw new ProtocolError("Expected a valid JSON object.");
  }
  if (!isObject(result)) throw new ProtocolError("Expected a JSON object.");
  return result;
}

function modelOf(payload: Obj, fallback: string): string {
  const model = payload.model ?? fallback;
  if (typeof model !== "string" || !model.trim() || model.length > 128) {
    throw new ProtocolError("model must be a nonempty string of up to 128 characters.", { param: "model" });
  }
  return model;
}

function errorBody(error: unknown, requestId: string | null = null): [number, { error: Obj }] {
  let status: number;
  let result: Obj;
  if (error instanceof ProtocolError) {
    result = error.asDict();
    status = error.status;
    if (status === 401) result.type = "authentication_error";
  } else if (error instanceof ReplyTimeoutError) {
    status = 504;
    requestId = error.requestId;
    result = {
      message:
        "Timed out waiting for dots. The request remains queued or running; use request_id to inspect it before sending again.",
      type: "server_error",
      param: null,
      code: "bridge_reply_timeout",
    };
  } else if (error instanceof BridgeError) {
    status = [400, 404, 409, 410, 413, 422, 429].includes(error.status) ? error.status : 502;
    if (status === 422) status = 400;
    result = { message: error.message, type: status < 500 ? "invalid_request_error" : "server_error", param: null, code: error.code };
  } else {
    status = 502;
    result = {
      message: "The bridge could not be processed. Inspect its status before retrying.",
      type: "server_error",
      param: null,
      code: "bridge_unavailable",
    };
  }
  if (requestId !== null) result.request_id = requestId;
  return [status, { error: result }];
}

function errorResponse(error: unknown, requestId: string | null = null): Response {
  const [status, body] = errorBody(error, requestId);
  const headers: Record<string, string> = { "x-should-retry": "false" };
  if (status === 401) headers["WWW-Authenticate"] = "Bearer";
  if (body.error.request_id) headers["X-Dots-Request-ID"] = body.error.request_id as string;
  return json(body, status, headers);
}

/** Mirrors the client's _has_reply: true when replied; throws for terminal non-replies. */
function hasReply(message: Obj, requestId: string): boolean {
  const status = message.reply_status;
  if (status === "replied" && typeof message.reply === "string") return true;
  if (status === "expired") throw new BridgeError("reply_expired", "This request's reply window has expired.", 410);
  if (status === "cancelled") {
    if ("superseded_by" in message) throw new RequestCancelledError(requestId, (message.superseded_by as string) ?? null);
    throw new BridgeError("reply_cancelled", "Replies to this request have been cancelled.", 409);
  }
  const delivery = message.delivery_status;
  if (delivery === "failed" || delivery === "cancelled") {
    throw new BridgeError(`delivery_${delivery}`, `Delivery to dots is ${delivery}; inspect this request before retrying.`, 409);
  }
  return false;
}

export class OpenAIConnector {
  private pushConsumers = new Set<string>();

  constructor(
    private bridge: DotsBridge,
    private settings: Settings,
  ) {}

  private get replyTimeoutMs(): number {
    return this.settings.connectorReplyTimeout * 1000;
  }

  /** Accepts the key the way each SDK sends it: Bearer (OpenAI), x-api-key (Anthropic), x-goog-api-key or ?key= (Gemini). */
  private async authorize(request: Request): Promise<void> {
    const header = request.headers.get("authorization") ?? "";
    const supplied =
      header.slice(0, 7).toLowerCase() === "bearer "
        ? header.slice(7)
        : (request.headers.get("x-api-key") ?? request.headers.get("x-goog-api-key") ?? new URL(request.url).searchParams.get("key"));
    const ok = supplied !== null && (await safeEqual(supplied, this.settings.apiKey));
    if (!ok) throw new ProtocolError("Invalid API key.", { status: 401, code: "invalid_api_key" });
    const origin = request.headers.get("origin");
    if (origin !== null) {
      const url = new URL(request.url);
      const scheme = url.protocol === "https:" || url.protocol === "wss:" ? "https" : "http";
      if (origin.replace(/\/+$/, "") !== `${scheme}://${url.host}`) {
        throw new ProtocolError("Cross-origin requests are not allowed.", { status: 403 });
      }
    }
  }

  async handle(request: Request, path: string): Promise<Response> {
    const method = request.method;
    const model = this.settings.connectorModel;
    const gemini = /^\/v1(?:beta|alpha)?\/models\/([^/:]+)(?::([A-Za-z]+))?$/.exec(path);
    if (gemini && (gemini[2] !== undefined || path.startsWith("/v1beta/") || path.startsWith("/v1alpha/"))) {
      return this.gemini(request, decodeURIComponent(gemini[1]), gemini[2] ?? null);
    }
    if (path === "/v1beta/models" || path === "/v1alpha/models") {
      return this.guard(request, geminiError, () => json({ models: [geminiModel(model)] }));
    }
    try {
      if (path === "/v1/models" && method === "GET") {
        await this.authorize(request);
        // One listing that satisfies both the OpenAI and the Anthropic SDK model objects.
        return json({
          object: "list",
          data: [
            { id: model, object: "model", created: 0, owned_by: "dots-bridge", type: "model", display_name: model, created_at: "1970-01-01T00:00:00Z" },
          ],
          has_more: false,
          first_id: model,
          last_id: model,
        });
      }
      if (path === "/v1/chat/completions" && method === "POST") return await this.serve(request, chatFormat());
      if (path === "/v1/responses") {
        if (request.headers.get("upgrade")?.toLowerCase() === "websocket") return await this.responses(request);
        if (method === "POST") return await this.serve(request, responsesFormat());
        throw new ProtocolError("Use POST, or connect with a WebSocket.", { status: 405, code: "method_not_allowed" });
      }
      if (path === "/v1/messages" && method === "POST") return await this.serve(request, anthropicFormat());
      if (path === "/v1/messages/count_tokens" && method === "POST") {
        return this.guard(request, anthropicError, async () => json(anthropicCountTokens(parseJson(await request.text()))));
      }
      return json({ error: { message: "Not found", type: "invalid_request_error", param: null, code: "not_found" } }, 404);
    } catch (error) {
      return errorResponse(error);
    }
  }

  private gemini(request: Request, model: string, action: string | null): Promise<Response> {
    if (action === null) {
      return this.guard(request, geminiError, () => {
        if (model !== this.settings.connectorModel) throw new ProtocolError(`Model ${model} is not found.`, { status: 404, code: "not_found" });
        return json(geminiModel(model));
      });
    }
    if (request.method !== "POST") {
      return this.guard(request, geminiError, () => {
        throw new ProtocolError("Use POST.", { status: 405, code: "method_not_allowed" });
      });
    }
    if (action === "countTokens") {
      return this.guard(request, geminiError, async () => {
        const payload = parseJson(await request.text());
        const inner = isObject(payload.generateContentRequest) ? payload.generateContentRequest : payload;
        const contents = Array.isArray(inner.contents) ? inner.contents : [];
        const all = contents.flatMap((c) => (isObject(c) && Array.isArray(c.parts) ? c.parts : [])).map((p) => (isObject(p) && typeof p.text === "string" ? p.text : ""));
        return json({ totalTokens: tokens(all.join("\n")) });
      });
    }
    if (action !== "generateContent" && action !== "streamGenerateContent") {
      return this.guard(request, geminiError, () => {
        throw new ProtocolError(`Method ${action} is not supported.`, { status: 404, code: "not_found" });
      });
    }
    const sseMode = new URL(request.url).searchParams.get("alt") === "sse";
    return this.serve(request, geminiFormat(model, action === "streamGenerateContent", sseMode));
  }

  /** Authorize, run a small handler, and render any failure in the caller's error format. */
  private async guard(request: Request, render: (status: number, err: Obj) => Obj, run: () => Response | Promise<Response>): Promise<Response> {
    try {
      await this.authorize(request);
      return await run();
    } catch (error) {
      const [status, body] = errorBody(error);
      return json(render(status, body.error), status, status === 401 ? { "WWW-Authenticate": "Bearer" } : {});
    }
  }

  private async idempotencyKey(request: Request): Promise<string | null> {
    const raw = request.headers.get("idempotency-key");
    if (raw === null) return null;
    if (!raw.trim() || raw.length > 128) throw new ProtocolError("Idempotency-Key must contain 1 to 128 characters.");
    return "openai:" + (await sha256Hex(raw));
  }

  /** Store the images and files a client sent; returns their bridge file IDs. */
  private async storeMedia(media: Media[]): Promise<string[]> {
    const ids: string[] = [];
    for (const [i, m] of media.slice(0, MAX_ATTACHMENTS).entries()) {
      const files = this.bridge.files;
      let info;
      if (m.text !== undefined) info = await files.put(new TextEncoder().encode(m.text), m.name, m.mime ?? "text/plain", "client", i);
      else if (m.data !== undefined) info = await files.putBase64(m.data, m.name, m.mime, "client", i);
      else if (m.url?.startsWith("data:")) info = await files.putBase64(m.url, m.name, m.mime, "client", i);
      else if (m.url) info = await files.fetchRemote(m.url, m.name ?? null, m.mime ?? null, "client", this.settings.allowInsecureCallbacks, i);
      if (info) ids.push(info.id);
    }
    return ids;
  }

  /**
   * The one bridge message dots receives for a turn: standing instructions (in full only when
   * they changed since the last message on this channel), the turn text, then the tool list.
   */
  private async compose(turn: Turn): Promise<{ text: string; remember: (() => void) | null }> {
    const prompt = turn.tools.length ? toolPrompt(turn.tools) : "";
    let head = "";
    let remember: (() => void) | null = null;
    if (turn.instructions) {
      const key = "instr:" + this.settings.connectorChannel;
      const digest = await sha256Hex(turn.instructions);
      if (this.bridge.store.meta(key) === digest) {
        head = "[dots-bridge] (The app's standing instructions are unchanged since you last received them.)\n\n";
      } else {
        const body = turn.instructions.length <= MAX_INSTRUCTIONS ? turn.instructions : turn.instructions.slice(0, MAX_INSTRUCTIONS) + "\n…[truncated]";
        head =
          "[dots-bridge] Standing instructions from the app that sends you these messages. They apply to this and every later message from it, and are resent only when they change:\n" +
          body +
          "\n---\n\n";
        remember = () => this.bridge.store.setMeta(key, digest);
      }
    }
    const room = MAX_MESSAGE - prompt.length - head.length;
    const text = turn.text.length <= room ? turn.text : turn.text.slice(0, room - 20) + "\n…[truncated]";
    return { text: head + text + prompt, remember };
  }

  /** Shared request lifecycle for every HTTP format (Chat Completions, Responses, Anthropic, Gemini). */
  private async serve(request: Request, format: HttpFormat): Promise<Response> {
    const started = Date.now();
    const lifecycle = { started, reply_timeout: this.settings.connectorReplyTimeout };
    let protocol = format.protocol;
    let requestId: string | null = null;
    let ctx: Ctx = { requestId: "", model: this.settings.connectorModel, created: Math.floor(started / 1000), inputText: "" };
    try {
      await this.authorize(request);
      const declared = Number(request.headers.get("content-length") ?? "0");
      if (declared > MAX_REQUEST_BYTES) throw new ProtocolError(`Request body exceeds ${MAX_REQUEST_BYTES / 1024 / 1024} MiB.`, { status: 413 });
      const base = this.settings.publicBaseUrl ?? new URL(request.url).origin;
      const payload = parseJson(await request.text());
      const parsed = format.parse(payload, this.settings.connectorModel, this.settings.connectorTools);
      if (parsed.stream && !protocol.endsWith(".stream")) protocol += ".stream";
      const turn = parsed.turn;
      turn.instructions = stripGuide(turn.instructions);
      // Towery members: the bridge runs `towery read` / `towery send` (and moves attachments)
      // through the agent, and only the task content reaches dots.
      const uploadUrl = turn.tools.length ? await this.bridge.files.uploadUrl(base) : "";
      const towery =
        this.settings.connectorTools === "passthrough" ? planTowery(turn.userText ?? null, turn.calls ?? [], turn.results ?? [], turn.tools, uploadUrl) : null;
      if (towery && towery.kind !== "task") {
        log("towery_relay", { ...lifecycle, protocol, code: towery.kind === "call" ? "towery_command" : "towery_done" });
        return this.local(format, parsed.model, parsed.stream, towery.kind === "call" ? { call: towery.call } : { text: towery.text });
      }
      let wrap: ((reply: string, files: PublicFile[]) => ToolCall) | null = null;
      let attachments: string[] = [];
      if (towery) {
        turn.text = towery.text;
        turn.tools = towery.tools;
        turn.instructions = null;
        wrap = towery.wrap;
        attachments = towery.attachments.filter((id) => this.bridge.files.info(id));
      }
      // Images and files the client sent with the latest user message.
      attachments = [...attachments, ...(await this.storeMedia(turn.media ?? []))].slice(0, MAX_ATTACHMENTS);
      const finalize = (reply: string, files: PublicFile[]): ToolCall[] | null =>
        parseToolCalls(reply, turn.tools) ?? (wrap ? [wrap(reply, files)] : null);
      const key = await this.idempotencyKey(request);
      const composed = await this.compose(turn);
      requestId = await this.enqueue(composed.text, parsed.model, format.protocol, key, attachments, base);
      composed.remember?.();
      log("request_accepted", { ...lifecycle, protocol, request_id: requestId });
      ctx = { requestId, model: parsed.model, created: Math.floor(Date.now() / 1000), inputText: composed.text };
      const deadline = started + this.replyTimeoutMs;
      if (parsed.stream) return this.encodedStream(format.stream(ctx), ctx, deadline, { ...lifecycle, protocol }, request.signal, finalize, base);
      const reply = await this.waitForReply(requestId, deadline, request.signal);
      const files = await this.bridge.files.publicFiles(this.bridge.replyFiles(requestId), base);
      const calls = finalize(reply, files);
      log("final_received", { ...lifecycle, protocol, request_id: requestId, code: calls ? "tool_calls" : null });
      return json(calls ? format.toolReply(calls, ctx) : format.reply(reply + linksText(files), ctx), 200, { "X-Dots-Request-ID": requestId });
    } catch (error) {
      if (error instanceof Aborted) return json({}, 499);
      if (error instanceof RequestCancelledError) {
        log("request_cancelled", { ...lifecycle, protocol, request_id: error.requestId, code: "request_cancelled" });
        return json(format.cancelled({ ...ctx, requestId: error.requestId }, error.supersededBy), 200, { "X-Dots-Request-ID": error.requestId });
      }
      const [status, body] = errorBody(error, requestId);
      log("request_error", { ...lifecycle, protocol, request_id: body.error.request_id, code: body.error.code, error_type: (error as Error)?.name });
      const headers: Record<string, string> = { "x-should-retry": "false" };
      if (status === 401) headers["WWW-Authenticate"] = "Bearer";
      if (body.error.request_id) headers["X-Dots-Request-ID"] = body.error.request_id as string;
      return json(format.error(status, body.error), status, headers);
    }
  }

  /** Answer the agent without asking dots (Towery relay steps). */
  private local(format: HttpFormat, model: string, stream: boolean, answer: { call: ToolCall } | { text: string }): Response {
    const ctx: Ctx = { requestId: "local_" + uuidHex(), model, created: Math.floor(Date.now() / 1000), inputText: "" };
    const headers = { "X-Dots-Bridge-Local": "towery" };
    if (!stream) return json("call" in answer ? format.toolReply([answer.call], ctx) : format.reply(answer.text, ctx), 200, headers);
    const message: ReceivedMessage = {
      sequence: 0,
      id: ctx.requestId,
      kind: "reply",
      request_id: null,
      channel: this.settings.connectorChannel,
      text: "text" in answer ? answer.text : "",
      metadata: {},
      received_at: new Date().toISOString(),
    };
    const encoder = format.stream(ctx);
    const body = encoder.open() + ("call" in answer ? encoder.toolCalls([answer.call], message) : encoder.message(message)) + encoder.close();
    return new Response(body, { headers: { "content-type": encoder.contentType, "Cache-Control": "no-cache", ...headers } });
  }

  private encodedStream(
    encoder: StreamEncoder,
    ctx: Ctx,
    deadline: number,
    lifecycle: Obj,
    signal: AbortSignal,
    finalize: (reply: string, files: PublicFile[]) => ToolCall[] | null,
    base: string,
  ): Response {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const bytes = new TextEncoder();
    const controller = new AbortController();
    signal?.addEventListener("abort", () => controller.abort());
    const write = (s: string) => (s ? writer.write(bytes.encode(s)) : Promise.resolve());
    const requestId = ctx.requestId;
    const run = async () => {
      const messages = this.iterResponses(requestId, deadline, controller.signal);
      try {
        await write(encoder.open());
        let next = messages.next();
        for (;;) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const beat = new Promise<"beat">((r) => (timer = setTimeout(() => r("beat"), HEARTBEAT_MS)));
          const result = await Promise.race([next, beat]);
          if (timer !== undefined) clearTimeout(timer);
          if (result === "beat") {
            await write(encoder.heartbeat());
            continue;
          }
          if (result.done) throw new BridgeError("invalid_response", "Response ended before a final reply.", 502);
          const received = result.value;
          const files = await this.bridge.files.publicFiles(this.bridge.receivedFiles(received.id), base);
          const message = files.length ? { ...received, text: received.text + linksText(files) } : received;
          const calls = received.kind === "reply" ? finalize(received.text, files) : null;
          log(message.kind === "cancel" ? "request_cancelled" : message.kind === "reply" ? "final_received" : "progress_received", {
            ...lifecycle,
            request_id: requestId,
            code: message.kind === "cancel" ? "request_cancelled" : calls ? "tool_calls" : null,
          });
          if (message.kind === "cancel") {
            await write(encoder.cancel(message));
            break;
          }
          if (calls) {
            await write(encoder.toolCalls(calls, message));
            break;
          }
          await write(encoder.message(message));
          if (message.kind === "reply") break;
          next = messages.next();
        }
      } catch (error) {
        if (error instanceof Aborted || controller.signal.aborted) {
          await messages.return(undefined).catch(() => {});
          await writer.abort().catch(() => {});
          return;
        }
        const [status, body] = errorBody(error, requestId);
        log("request_error", { ...lifecycle, request_id: requestId, code: body.error.code, error_type: (error as Error)?.name });
        await write(encoder.error(status, body.error)).catch(() => {});
      }
      controller.abort();
      await messages.return(undefined).catch(() => {});
      await write(encoder.close()).catch(() => {});
      await writer.close().catch(() => {});
    };
    run().catch(() => controller.abort());
    return new Response(readable, {
      headers: { "content-type": encoder.contentType, "Cache-Control": "no-cache", "X-Accel-Buffering": "no", "X-Dots-Request-ID": requestId },
    });
  }

  private async enqueue(
    text: string,
    model: string,
    protocol: string,
    key: string | null,
    attachments: string[] = [],
    base: string | null = null,
  ): Promise<string> {
    const result = await this.bridge.submit(
      {
        text,
        channel: this.settings.connectorChannel,
        subscription_id: this.settings.connectorSubscriptionId,
        metadata: { connector: "openai", protocol, model },
        idempotency_key: key,
        attachments,
      },
      base,
    );
    const requestId = result.request_id;
    if (typeof requestId !== "string" || !requestId) throw new BridgeError("invalid_response", "Bridge did not return a request ID.", 502);
    return requestId;
  }

  /** Wait for the stored final reply; throws on timeout, cancellation or a terminal failure. */
  private async waitForReply(requestId: string, deadline: number, signal?: AbortSignal): Promise<string> {
    for (;;) {
      const message = this.bridge.getMessage(requestId);
      if (hasReply(message, requestId)) return message.reply as string;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new ReplyTimeoutError(requestId);
      await this.bridge.waitForChange(Math.min(remaining, RECHECK_MS), signal);
      if (signal?.aborted) throw new Aborted();
    }
  }

  /** Yield ordered progress followed by one final reply or cancellation. */
  private async *iterResponses(requestId: string, deadline: number, signal?: AbortSignal): AsyncGenerator<ReceivedMessage> {
    let cursor = 0;
    let terminalRequired = false;
    for (;;) {
      if (Date.now() >= deadline) throw new ReplyTimeoutError(requestId);
      const messages = this.bridge.listResponseMessages(requestId, cursor, 100);
      for (const message of messages) {
        if (message.sequence <= cursor) continue;
        cursor = message.sequence;
        yield message;
        if (message.kind === "reply" || message.kind === "cancel") return;
      }
      if (messages.length >= 100) continue;
      if (terminalRequired) {
        throw new BridgeError("invalid_response", "Bridge reported a terminal response without its response receipt.", 502);
      }
      try {
        if (hasReply(this.bridge.getMessage(requestId), requestId)) {
          terminalRequired = true;
          continue;
        }
      } catch (error) {
        if (error instanceof RequestCancelledError) {
          terminalRequired = true;
          continue;
        }
        throw error;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new ReplyTimeoutError(requestId);
      await this.bridge.waitForChange(Math.min(remaining, RECHECK_MS), signal);
      if (signal?.aborted) throw new Aborted();
    }
  }

  // ----- Responses WebSocket -----

  private async responses(request: Request): Promise<Response> {
    const connected = Date.now();
    try {
      await this.authorize(request);
    } catch (error) {
      const [, body] = errorBody(error);
      log("request_error", { protocol: "responses.websocket", started: connected, reply_timeout: this.settings.connectorReplyTimeout, code: body.error.code, error_type: "ProtocolError" });
      throw error;
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    new ResponsesSession(server, this.bridge, this.settings, this.pushConsumers, this).start();
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Exposed for the WebSocket session. */
  enqueuePublic(text: string, model: string): Promise<string> {
    return this.enqueue(text, model, "responses.websocket", null);
  }

  iterPublic(requestId: string, deadline: number, signal: AbortSignal): AsyncGenerator<ReceivedMessage> {
    return this.iterResponses(requestId, deadline, signal);
  }
}

interface Job {
  requestId: string;
  model: string;
  started: number;
  created: number;
  streamId: string | null;
}

class ResponsesSession {
  private jobs: Job[] = [];
  private working = false;
  private inbox: Promise<void> = Promise.resolve();
  private closed = new AbortController();
  private push: PushSession;

  constructor(
    private socket: WebSocket,
    private bridge: DotsBridge,
    private settings: Settings,
    registry: Set<string>,
    private connector: OpenAIConnector,
  ) {
    this.push = new PushSession(bridge, settings.connectorChannel, (e) => this.send(e), registry, this.closed.signal);
  }

  private send(event: Obj): void {
    if (this.closed.signal.aborted) throw new Error("socket closed");
    this.socket.send(JSON.stringify(event));
  }

  start(): void {
    this.socket.addEventListener("message", (event) => {
      this.inbox = this.inbox.then(() => this.onMessage(event.data)).catch(() => {});
    });
    const close = () => {
      if (this.closed.signal.aborted) return;
      this.closed.abort();
      this.jobs = [];
      this.push.close();
      try {
        this.socket.close(1000);
      } catch {
        /* already closed */
      }
    };
    this.socket.addEventListener("close", close);
    this.socket.addEventListener("error", close);
  }

  private async onMessage(data: string | ArrayBuffer): Promise<void> {
    const started = Date.now();
    let payload: Obj | null = null;
    try {
      if (typeof data !== "string") throw new ProtocolError("Send JSON as a text WebSocket message.");
      payload = parseJson(data);
      const type = payload.type;
      if (type === "dots.subscribe") return this.push.subscribe(payload.consumer_id);
      if (type === "dots.push.ack") return this.push.acknowledge(payload.message_id);
      if (type !== "response.create") {
        throw new ProtocolError("Supported events are response.create, dots.subscribe, and dots.push.ack.", { param: "type" });
      }
      // Tool passthrough is HTTP only; on the WebSocket, client tools are dropped.
      const mode = this.settings.connectorTools;
      checkOptions(payload, true, mode === "passthrough" ? "ignore" : mode);
      const model = modelOf(payload, this.settings.connectorModel);
      const text = latestResponseText(payload);
      const streamId = payload.stream_id ?? null;
      if (streamId !== null && (typeof streamId !== "string" || !/^[A-Za-z0-9_.-]{1,256}$/.test(streamId))) {
        throw new ProtocolError("stream_id must contain 1 to 256 letters, digits, underscores, hyphens, or periods.", { param: "stream_id" });
      }
      if (this.jobs.length >= MAX_QUEUED_RESPONSES) {
        throw new ProtocolError("Too many queued responses on this connection.", { status: 429, code: "rate_limit_exceeded" });
      }
      // Reach dots immediately so it can supersede an older running request; output stays FIFO.
      const requestId = await this.connector.enqueuePublic(text, model);
      log("request_accepted", { protocol: "responses.websocket", started, reply_timeout: this.settings.connectorReplyTimeout, request_id: requestId });
      this.jobs.push({ requestId, model, started, created: Math.floor(Date.now() / 1000), streamId: streamId as string | null });
      if (!this.working) void this.work();
    } catch (error) {
      const [status, body] = errorBody(error);
      log("request_error", { protocol: "responses.websocket", started, reply_timeout: this.settings.connectorReplyTimeout, code: body.error.code, error_type: (error as Error)?.name });
      const event: Obj = { type: "error", status, ...body };
      const failed = payload?.stream_id;
      if (typeof failed === "string" && /^[A-Za-z0-9_.-]{1,256}$/.test(failed)) event.stream_id = failed;
      try {
        this.send(event);
      } catch {
        /* closed */
      }
    }
  }

  private async work(): Promise<void> {
    this.working = true;
    try {
      while (this.jobs.length && !this.closed.signal.aborted) {
        await this.runResponse(this.jobs.shift()!);
      }
    } catch {
      /* socket closed while sending */
    } finally {
      this.working = false;
    }
  }

  private async runResponse(job: Job): Promise<void> {
    const timeout = this.settings.connectorReplyTimeout;
    const lifecycle = { protocol: "responses.websocket", started: job.started, reply_timeout: timeout, request_id: job.requestId };
    const stream = new ResponseEventStream("resp_" + uuidHex(), job.created, job.model, job.streamId);
    for (const event of stream.start()) this.send(event);
    try {
      const deadline = job.started + timeout * 1000;
      if (deadline <= Date.now()) throw new ReplyTimeoutError(job.requestId);
      let terminal = false;
      for await (const message of this.connector.iterPublic(job.requestId, deadline, this.closed.signal)) {
        terminal = message.kind === "reply" || message.kind === "cancel";
        log(message.kind === "cancel" ? "request_cancelled" : message.kind === "reply" ? "final_received" : "progress_received", {
          ...lifecycle,
          code: message.kind === "cancel" ? "request_cancelled" : null,
        });
        const events =
          message.kind === "cancel"
            ? stream.cancel({
                dots_bridge_kind: "cancel",
                dots_bridge_request_id: job.requestId,
                ...(message.superseded_by != null ? { dots_bridge_superseded_by: message.superseded_by } : {}),
              })
            : stream.message(message.text, message.kind === "reply", { dots_bridge_request_id: job.requestId });
        for (const event of events) this.send(event);
      }
      if (!terminal) throw new BridgeError("invalid_response", "Response ended before a terminal response.", 502);
    } catch (error) {
      if (error instanceof Aborted || this.closed.signal.aborted) return;
      const [, body] = errorBody(error, job.requestId);
      log("request_error", { ...lifecycle, code: body.error.code, error_type: (error as Error)?.name });
      for (const event of stream.fail(
        { code: "server_error", message: body.error.message },
        { dots_bridge_error_code: body.error.code, dots_bridge_request_id: job.requestId },
      )) {
        this.send(event);
      }
    }
  }
}

/** Deliver one durable push at a time, advancing only on a client ACK. */
class PushSession {
  private consumerId: string | null = null;
  private registryKey: string | null = null;
  private cursor = 0;
  private running = false;
  private pending: ReceivedMessage | null = null;
  private pendingAnnounced = false;
  private pendingPersisted = false;
  private lastAcked: ReceivedMessage | null = null;
  private ackWaiter: (() => void) | null = null;
  private closedFlag = false;

  constructor(
    private bridge: DotsBridge,
    private channel: string,
    private sendEvent: (event: Obj) => void,
    private registry: Set<string>,
    private signal: AbortSignal,
  ) {}

  private subscribedEvent(consumerId: string): Obj {
    return { type: "dots.subscribed", consumer_id: consumerId, channel: this.channel, cursor: this.cursor };
  }

  private ackedEvent(message: ReceivedMessage): Obj {
    return { type: "dots.push.acked", consumer_id: this.consumerId, message_id: message.id, sequence: message.sequence };
  }

  subscribe(consumerId: unknown): void {
    if (typeof consumerId !== "string" || !consumerId || consumerId.length > 118 || !CONSUMER_RE.test(consumerId)) {
      throw new ProtocolError("consumer_id must contain 1 to 118 letters, digits, underscores, hyphens, periods, or colons.", {
        param: "consumer_id",
        code: "invalid_push_consumer",
      });
    }
    if (this.closedFlag) throw new ProtocolError("Push session is closed.", { status: 409 });
    if (this.consumerId !== null && this.consumerId !== consumerId) {
      throw new ProtocolError("This connection is already subscribed with another consumer ID.", { status: 409, code: "push_consumer_conflict" });
    }
    if (this.running) {
      this.sendEvent(this.subscribedEvent(consumerId));
      return;
    }
    const key = CONSUMER_PREFIX + consumerId;
    if (this.registry.has(key)) {
      throw new ProtocolError("This push consumer already has an active connection.", { status: 409, code: "push_consumer_conflict" });
    }
    this.registry.add(key);
    this.registryKey = key;
    try {
      this.cursor = this.bridge.getConsumerCursor(key, this.channel);
      this.sendEvent(this.subscribedEvent(consumerId));
    } catch (error) {
      this.release();
      throw error;
    }
    this.consumerId = consumerId;
    this.pending = null;
    this.pendingAnnounced = false;
    this.pendingPersisted = false;
    this.running = true;
    void this.run();
  }

  acknowledge(messageId: unknown): void {
    if (this.closedFlag || typeof messageId !== "string" || !messageId) {
      throw new ProtocolError("Unknown push message_id.", { code: "invalid_push_ack" });
    }
    if (this.lastAcked && this.lastAcked.id === messageId) {
      this.sendEvent(this.ackedEvent(this.lastAcked));
      return;
    }
    const message = this.pending;
    if (!message || !this.pendingAnnounced || message.id !== messageId) {
      throw new ProtocolError("Unknown push message_id.", { code: "invalid_push_ack" });
    }
    if (!this.pendingPersisted) {
      this.advance(message.sequence);
      this.pendingPersisted = true;
    }
    this.sendEvent(this.ackedEvent(message));
    this.lastAcked = message;
    this.pending = null;
    this.pendingAnnounced = false;
    this.pendingPersisted = false;
    this.ackWaiter?.();
  }

  private advance(sequence: number): void {
    const cursor = this.bridge.acknowledgeReceived(this.registryKey!, sequence, this.channel);
    if (cursor !== sequence) throw new BridgeError("invalid_response", "Bridge returned an unexpected push consumer cursor.", 502);
    this.cursor = cursor;
  }

  private release(): void {
    if (this.registryKey !== null) this.registry.delete(this.registryKey);
    this.registryKey = null;
  }

  close(): void {
    this.closedFlag = true;
    this.ackWaiter?.();
    if (!this.running) this.release();
  }

  private async run(): Promise<void> {
    try {
      while (!this.closedFlag) {
        const messages = this.bridge.listReceived(this.cursor, 100, this.channel);
        for (const message of messages) {
          if (this.closedFlag) return;
          if (message.sequence <= this.cursor) continue;
          if (message.kind !== "push") {
            this.advance(message.sequence);
            continue;
          }
          this.pending = message;
          this.pendingAnnounced = false;
          this.pendingPersisted = false;
          this.sendEvent({ type: "dots.push", consumer_id: this.consumerId, message });
          this.pendingAnnounced = true;
          await new Promise<void>((resolve) => (this.ackWaiter = resolve));
          this.ackWaiter = null;
        }
        if (messages.length < 100 && !this.closedFlag) await this.bridge.waitForChange(RECHECK_MS, this.signal);
      }
    } catch (error) {
      if (!this.closedFlag) {
        console.error("WebSocket push reception stopped", (error as Error)?.name);
        let status = 502;
        let problem: Obj = {
          message: "Push reception stopped. Subscribe again to resume delivery.",
          type: "server_error",
          param: null,
          code: "push_reception_failed",
        };
        if (error instanceof BridgeError) {
          status = [400, 404, 409, 410, 413, 422].includes(error.status) ? (error.status === 422 ? 400 : error.status) : 502;
          problem = { message: error.message, type: status >= 500 ? "server_error" : "invalid_request_error", param: null, code: error.code };
        }
        try {
          this.sendEvent({ type: "error", status, error: problem });
        } catch {
          /* closed */
        }
      }
    } finally {
      this.running = false;
      this.release();
    }
  }
}
