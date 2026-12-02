/**
 * Wire formats for the HTTP endpoints added in this port: the OpenAI Responses HTTP API,
 * Anthropic Messages and the Gemini API. Each format only parses its request into
 * "latest user text + model + stream?" and renders replies, cancellations and errors;
 * OpenAIConnector.serve() does the bridge work for all of them.
 *
 * As with Chat Completions, only the latest user message is forwarded, and streaming
 * carries whole progress/final messages rather than generated tokens.
 */

import type { ReceivedMessage } from "../store";
import { isObject } from "../util";
import { latestResponseText, ProtocolError, ResponseEventStream, text } from "./protocol";

type Obj = Record<string, unknown>;

export interface Parsed {
  text: string;
  model: string;
  stream: boolean;
}

export interface Ctx {
  requestId: string;
  model: string;
  created: number;
  inputText: string;
}

/** Turns bridge messages into the bytes of one streamed response. */
export interface StreamEncoder {
  contentType: string;
  open(): string;
  heartbeat(): string;
  /** A progress message, or the final reply when m.kind === "reply". */
  message(m: ReceivedMessage): string;
  cancel(m: ReceivedMessage): string;
  error(status: number, err: Obj): string;
  close(): string;
}

export interface HttpFormat {
  protocol: string;
  /** Run the OpenAI option checks (n, tools, response_format, ...) before parse. */
  openaiOptions?: boolean;
  parse(payload: Obj, defaultModel: string, ignoreTools: boolean): Parsed;
  reply(text: string, ctx: Ctx): Obj;
  cancelled(ctx: Ctx, supersededBy: string | null): Obj;
  error(status: number, err: Obj): Obj;
  stream(ctx: Ctx): StreamEncoder;
}

const sse = (event: string | null, data: unknown) => (event ? `event: ${event}\n` : "") + `data: ${JSON.stringify(data)}\n\n`;

/** Rough token estimate so clients that track context size get plausible numbers. */
export const tokens = (s: string) => (s ? Math.ceil(s.length / 4) : 0);

const chunkText = (m: ReceivedMessage) => m.text + (m.kind === "progress" ? "\n\n" : "");

export function checkModel(value: unknown, param = "model"): string {
  if (typeof value !== "string" || !value.trim() || value.length > 128) {
    throw new ProtocolError("model must be a nonempty string of up to 128 characters.", { param });
  }
  return value;
}

function streamFlag(payload: Obj): boolean {
  const stream = payload.stream ?? false;
  if (typeof stream !== "boolean") throw new ProtocolError("stream must be a boolean.", { param: "stream" });
  return stream;
}

const empty = (v: unknown) => v === undefined || v === null || (Array.isArray(v) && v.length === 0);

/** Drop tool definitions when ignoring tools, otherwise reject them like upstream. */
function tools(payload: Obj, keys: string[], ignore: boolean): void {
  for (const key of keys) {
    if (empty(payload[key])) continue;
    if (ignore) delete payload[key];
    else throw new ProtocolError("Client-supplied tools are not supported.", { param: key });
  }
}

// ----- OpenAI Responses (HTTP + SSE) -----

export function responsesFormat(): HttpFormat {
  const meta = (ctx: Ctx) => ({ dots_bridge_request_id: ctx.requestId });
  const events = (ctx: Ctx) => new ResponseEventStream("resp_" + ctx.requestId, ctx.created, ctx.model, null);
  const frames = (list: Obj[]) => list.map((e) => sse(e.type as string, e)).join("");
  return {
    protocol: "responses",
    openaiOptions: true,
    parse(payload, defaultModel) {
      return { model: checkModel(payload.model ?? defaultModel), text: latestResponseText(payload), stream: streamFlag(payload) };
    },
    reply(value, ctx) {
      const done = events(ctx).message(value, true, meta(ctx));
      const response = done[done.length - 1].response as Obj;
      response.usage = usage(ctx.inputText, value);
      return response;
    },
    cancelled(ctx, supersededBy) {
      const done = events(ctx).cancel({ ...meta(ctx), dots_bridge_kind: "cancel", ...(supersededBy ? { dots_bridge_superseded_by: supersededBy } : {}) });
      return done[0].response as Obj;
    },
    error: (_status, err) => ({ error: err }),
    stream(ctx) {
      const es = events(ctx);
      return {
        contentType: "text/event-stream; charset=utf-8",
        open: () => frames(es.start()),
        heartbeat: () => ": keep-alive\n\n",
        message: (m) => frames(es.message(m.text, m.kind === "reply", meta(ctx))),
        cancel: (m) =>
          frames(es.cancel({ ...meta(ctx), dots_bridge_kind: "cancel", ...(m.superseded_by != null ? { dots_bridge_superseded_by: m.superseded_by } : {}) })),
        error: (_status, err) =>
          frames(es.fail({ code: "server_error", message: err.message }, { ...meta(ctx), dots_bridge_error_code: err.code })),
        close: () => "",
      };
    },
  };
}

function usage(input: string, output: string): Obj {
  const i = tokens(input);
  const o = tokens(output);
  return { input_tokens: i, input_tokens_details: { cached_tokens: 0 }, output_tokens: o, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: i + o };
}

// ----- Anthropic Messages -----

function blockText(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const pieces: string[] = [];
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block.type === "text" && typeof block.text === "string") pieces.push(block.text);
    else if (block.type === "tool_result") pieces.push(...blockText(block.content));
  }
  return pieces;
}

export function latestAnthropicText(payload: Obj): string {
  const messages = payload.messages;
  if (!Array.isArray(messages) || !messages.length) throw new ProtocolError("messages must be a non-empty array.", { param: "messages" });
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!isObject(m) || m.role !== "user") continue;
    if (typeof m.content !== "string" && !Array.isArray(m.content)) {
      throw new ProtocolError("content must be a string or a list of content blocks.", { param: `messages[${i}].content` });
    }
    return text(blockText(m.content).join("\n"), `messages[${i}].content`);
  }
  throw new ProtocolError("messages must contain a user message.", { param: "messages" });
}

const ANTHROPIC_ERRORS: Record<number, string> = {
  400: "invalid_request_error",
  401: "authentication_error",
  403: "permission_error",
  404: "not_found_error",
  413: "request_too_large",
  429: "rate_limit_error",
  504: "timeout_error",
};

export function anthropicError(status: number, err: Obj): Obj {
  return {
    type: "error",
    error: { type: ANTHROPIC_ERRORS[status] ?? (status < 500 ? "invalid_request_error" : "api_error"), message: err.message },
    ...(err.request_id ? { request_id: err.request_id } : {}),
  };
}

export function anthropicFormat(): HttpFormat {
  const message = (ctx: Ctx, content: Obj[], stopReason: string | null, output: string): Obj => ({
    id: "msg_" + ctx.requestId,
    type: "message",
    role: "assistant",
    model: ctx.model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: tokens(ctx.inputText), output_tokens: tokens(output) },
  });
  return {
    protocol: "anthropic.messages",
    parse(payload, defaultModel, ignoreTools) {
      tools(payload, ["tools"], ignoreTools);
      const choice = payload.tool_choice;
      if (choice !== undefined && choice !== null) {
        if (ignoreTools) delete payload.tool_choice;
        else if (!isObject(choice) || (choice.type !== "auto" && choice.type !== "none")) {
          throw new ProtocolError("Client-side tool calling is not supported.", { param: "tool_choice" });
        }
      }
      return { model: checkModel(payload.model ?? defaultModel), text: latestAnthropicText(payload), stream: streamFlag(payload) };
    },
    reply: (value, ctx) => message(ctx, [{ type: "text", text: value }], "end_turn", value),
    cancelled(ctx, supersededBy) {
      return { ...message(ctx, [], "end_turn", ""), dots_bridge: { kind: "cancel", request_id: ctx.requestId, superseded_by: supersededBy } };
    },
    error: anthropicError,
    stream(ctx) {
      let output = "";
      const finish = () =>
        sse("content_block_stop", { type: "content_block_stop", index: 0 }) +
        sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: tokens(output) } }) +
        sse("message_stop", { type: "message_stop" });
      return {
        contentType: "text/event-stream; charset=utf-8",
        open: () =>
          sse("message_start", { type: "message_start", message: message(ctx, [], null, "") }) +
          sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
          sse("ping", { type: "ping" }),
        heartbeat: () => sse("ping", { type: "ping" }),
        message(m) {
          const delta = chunkText(m);
          output += delta;
          const frame = sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: delta } });
          return m.kind === "reply" ? frame + finish() : frame;
        },
        cancel: () => finish(),
        error: (status, err) => sse("error", anthropicError(status, err)),
        close: () => "",
      };
    },
  };
}

/** Anthropic /v1/messages/count_tokens: an estimate from the text dots would receive. */
export function anthropicCountTokens(payload: Obj): Obj {
  const pieces: string[] = [];
  if (typeof payload.system === "string") pieces.push(payload.system);
  else pieces.push(...blockText(payload.system));
  if (Array.isArray(payload.messages)) for (const m of payload.messages) if (isObject(m)) pieces.push(...blockText(m.content));
  return { input_tokens: tokens(pieces.join("\n")) };
}

// ----- Gemini API -----

const GRPC_STATUS: Record<number, string> = {
  400: "INVALID_ARGUMENT",
  401: "UNAUTHENTICATED",
  403: "PERMISSION_DENIED",
  404: "NOT_FOUND",
  409: "ABORTED",
  410: "NOT_FOUND",
  413: "INVALID_ARGUMENT",
  429: "RESOURCE_EXHAUSTED",
  499: "CANCELLED",
  504: "DEADLINE_EXCEEDED",
};

export function geminiError(status: number, err: Obj): Obj {
  return {
    error: {
      code: status,
      message: err.message,
      status: GRPC_STATUS[status] ?? (status < 500 ? "INVALID_ARGUMENT" : "UNAVAILABLE"),
      ...(err.request_id ? { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: err.code, domain: "dots-bridge", metadata: { request_id: err.request_id } }] } : {}),
    },
  };
}

export function latestGeminiText(payload: Obj): string {
  const contents = payload.contents;
  if (!Array.isArray(contents) || !contents.length) throw new ProtocolError("contents must be a non-empty array.", { param: "contents" });
  for (let i = contents.length - 1; i >= 0; i--) {
    const c = contents[i];
    if (!isObject(c) || (c.role !== undefined && c.role !== "user")) continue;
    const parts = Array.isArray(c.parts) ? c.parts : [];
    const pieces = parts.filter((p) => isObject(p) && typeof p.text === "string" && !p.thought).map((p) => (p as Obj).text as string);
    return text(pieces.join("\n"), `contents[${i}].parts`);
  }
  throw new ProtocolError("contents must contain a user turn.", { param: "contents" });
}

function geminiOptions(payload: Obj, ignoreTools: boolean): void {
  tools(payload, ["tools"], ignoreTools);
  if (payload.toolConfig !== undefined && payload.toolConfig !== null) {
    if (ignoreTools) delete payload.toolConfig;
    else throw new ProtocolError("Client-side tool calling is not supported.", { param: "toolConfig" });
  }
  const config = payload.generationConfig;
  if (config === undefined || config === null) return;
  if (!isObject(config)) throw new ProtocolError("generationConfig must be an object.", { param: "generationConfig" });
  if (config.candidateCount !== undefined && config.candidateCount !== null && config.candidateCount !== 1) {
    throw new ProtocolError("Only candidateCount=1 is supported.", { param: "generationConfig.candidateCount" });
  }
  const mime = config.responseMimeType;
  if ((mime !== undefined && mime !== null && mime !== "text/plain") || !empty(config.responseSchema) || !empty(config.responseJsonSchema)) {
    throw new ProtocolError("Structured output is not supported.", { param: "generationConfig.responseMimeType" });
  }
  const modalities = config.responseModalities;
  if (!empty(modalities) && !(Array.isArray(modalities) && modalities.every((m) => String(m).toUpperCase() === "TEXT"))) {
    throw new ProtocolError("Only text output is supported.", { param: "generationConfig.responseModalities" });
  }
}

/** `model` comes from the URL; `stream` is streamGenerateContent; `sseMode` is ?alt=sse. */
export function geminiFormat(model: string, stream: boolean, sseMode: boolean): HttpFormat {
  const chunk = (ctx: Ctx, value: string, final: boolean, output: string, extra: Obj = {}): Obj => {
    const prompt = tokens(ctx.inputText);
    const out = tokens(output);
    return {
      candidates: [{ content: { role: "model", parts: [{ text: value }] }, ...(final ? { finishReason: "STOP" } : {}), index: 0 }],
      usageMetadata: { promptTokenCount: prompt, ...(final ? { candidatesTokenCount: out } : {}), totalTokenCount: prompt + (final ? out : 0) },
      modelVersion: ctx.model,
      responseId: ctx.requestId,
      ...extra,
    };
  };
  return {
    protocol: stream ? "gemini.stream" : "gemini",
    parse(payload, _defaultModel, ignoreTools) {
      geminiOptions(payload, ignoreTools);
      return { model: checkModel(model), text: latestGeminiText(payload), stream };
    },
    reply: (value, ctx) => chunk(ctx, value, true, value),
    cancelled: (ctx, supersededBy) => chunk(ctx, "", true, "", { dotsBridge: { kind: "cancel", requestId: ctx.requestId, supersededBy } }),
    error: geminiError,
    stream(ctx) {
      let output = "";
      let first = true;
      // Without alt=sse the API streams one JSON array, written element by element.
      const item = (value: Obj) => {
        if (sseMode) return sse(null, value);
        const prefix = first ? "" : ",\r\n";
        first = false;
        return prefix + JSON.stringify(value);
      };
      return {
        contentType: sseMode ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8",
        open: () => (sseMode ? "" : "["),
        // SDKs parse every line as JSON, so a keep-alive is an empty text chunk, not an SSE comment.
        heartbeat: () => item(chunk(ctx, "", false, "")),
        message(m) {
          const value = chunkText(m);
          output += value;
          return item(chunk(ctx, value, m.kind === "reply", output));
        },
        cancel: (m) => item(chunk(ctx, "", true, output, { dotsBridge: { kind: "cancel", requestId: ctx.requestId, supersededBy: m.superseded_by ?? null } })),
        error: (status, err) => item(geminiError(status, err)),
        close: () => (sseMode ? "" : "]"),
      };
    },
  };
}

export function geminiModel(model: string): Obj {
  return {
    name: "models/" + model,
    baseModelId: model,
    version: "1",
    displayName: model,
    description: "dots via dots-bridge",
    inputTokenLimit: 4000,
    outputTokenLimit: 65536,
    supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"],
  };
}
