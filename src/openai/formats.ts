/**
 * Wire formats served over HTTP: OpenAI Chat Completions, OpenAI Responses, Anthropic
 * Messages and the Gemini API. Each format only parses its request into a Turn (the text
 * dots should work on, the client's tools and standing instructions), and renders replies,
 * tool calls, cancellations, errors and stream frames in its own shape;
 * OpenAIConnector.serve() does the bridge work for all of them.
 *
 * Streaming carries whole progress/final messages rather than generated tokens.
 */

import type { ReceivedMessage } from "../store";
import { isObject } from "../util";
import { ATTACHMENTS_ONLY, chatChunks, chatCompletion, latestChatText, latestResponseText, ProtocolError, ResponseEventStream, text } from "./protocol";
import { argText, outputText, resultsText, textBudget, type ToolCall, type ToolMode, type ToolResult, type ToolSpec } from "./tools";

type Obj = Record<string, unknown>;

export interface Turn {
  text: string;
  tools: ToolSpec[];
  /** System / developer instructions, forwarded to dots when they change. */
  instructions: string | null;
  /** The latest plain user message (before any tool results). */
  userText?: string | null;
  /** Arguments of every tool call made since that message. */
  calls?: string[];
  /** Tool results returned in this request. */
  results?: ToolResult[];
  /** Images and files in the latest user message, stored as attachments for dots. */
  media?: Media[];
}

/** One image or file from a client request: inline data, a URL, or plain text. */
export interface Media {
  data?: string;
  url?: string;
  text?: string;
  mime?: string;
  name?: string;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** Images and files in OpenAI Chat / Responses content parts. */
function openAIMedia(content: unknown): Media[] {
  if (!Array.isArray(content)) return [];
  const out: Media[] = [];
  for (const p of content) {
    if (!isObject(p)) continue;
    if (p.type === "image_url") {
      const url = isObject(p.image_url) ? str(p.image_url.url) : str(p.image_url);
      if (url) out.push({ url });
    } else if (p.type === "input_image") {
      const url = str(p.image_url) ?? (isObject(p.image_url) ? str(p.image_url.url) : undefined);
      if (url) out.push({ url });
    } else if (p.type === "file" && isObject(p.file)) {
      const data = str(p.file.file_data);
      if (data) out.push({ data, name: str(p.file.filename) });
    } else if (p.type === "input_file") {
      const data = str(p.file_data);
      const url = str(p.file_url);
      if (data) out.push({ data, name: str(p.filename) });
      else if (url) out.push({ url, name: str(p.filename) });
    }
  }
  return out;
}

/** Images and documents in Anthropic content blocks. */
function anthropicMedia(content: unknown): Media[] {
  if (!Array.isArray(content)) return [];
  const out: Media[] = [];
  for (const b of content) {
    if (!isObject(b) || (b.type !== "image" && b.type !== "document") || !isObject(b.source)) continue;
    const s = b.source;
    const name = str(b.title);
    if (s.type === "base64" && str(s.data)) out.push({ data: s.data as string, mime: str(s.media_type), name });
    else if (s.type === "url" && str(s.url)) out.push({ url: s.url as string, name });
    else if (s.type === "text" && typeof s.data === "string") out.push({ text: s.data, mime: str(s.media_type) ?? "text/plain", name: name ?? "document.txt" });
  }
  return out;
}

/** inlineData / fileData parts of a Gemini turn. */
function geminiMedia(parts: unknown): Media[] {
  if (!Array.isArray(parts)) return [];
  const out: Media[] = [];
  for (const p of parts) {
    if (!isObject(p)) continue;
    const inline = isObject(p.inlineData) ? p.inlineData : isObject(p.inline_data) ? p.inline_data : null;
    const file = isObject(p.fileData) ? p.fileData : isObject(p.file_data) ? p.file_data : null;
    if (inline && str(inline.data)) out.push({ data: inline.data as string, mime: str(inline.mimeType) ?? str(inline.mime_type), name: str(inline.displayName) });
    else if (file && str(file.fileUri ?? file.file_uri)) out.push({ url: (file.fileUri ?? file.file_uri) as string, mime: str(file.mimeType) ?? str(file.mime_type), name: str(file.displayName) });
  }
  return out;
}

export interface Parsed {
  turn: Turn;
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
  /** The final reply asked for tool calls. */
  toolCalls(calls: ToolCall[], m: ReceivedMessage): string;
  cancel(m: ReceivedMessage): string;
  error(status: number, err: Obj): string;
  close(): string;
}

export interface HttpFormat {
  protocol: string;
  parse(payload: Obj, defaultModel: string, tools: ToolMode): Parsed;
  reply(text: string, ctx: Ctx): Obj;
  toolReply(calls: ToolCall[], ctx: Ctx): Obj;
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

/** Drop tool definitions (ignore), reject them like upstream (reject), or leave them for the parser (passthrough). */
function tools(payload: Obj, keys: string[], mode: ToolMode): void {
  for (const key of keys) {
    if (empty(payload[key])) continue;
    if (mode === "ignore") delete payload[key];
    else if (mode === "reject") throw new ProtocolError("Client-supplied tools are not supported.", { param: key });
  }
}

function joinInstructions(pieces: string[]): string | null {
  const value = pieces.map((p) => p.trim()).filter(Boolean).join("\n\n");
  return value || null;
}

/** Plain text of a content value: a string, or text parts of any of the supported formats. */
function looseText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (isObject(p) && typeof p.text === "string" && (p.type === undefined || /text$/.test(String(p.type))) ? p.text : ""))
    .filter(Boolean)
    .join("\n");
}

// ----- OpenAI option checks (Chat Completions, Responses) -----

export function checkOptions(payload: Obj, responses: boolean, mode: ToolMode): void {
  if ("n" in payload && payload.n !== 1) throw new ProtocolError("Only n=1 is supported.", { param: "n" });
  if (mode !== "reject") {
    // dots decides on its own whether to call a tool; forcing one is not possible.
    for (const key of ["tool_choice", "function_call", "parallel_tool_calls"]) delete payload[key];
  }
  tools(payload, ["tools", "functions"], mode);
  for (const key of ["tool_choice", "function_call"]) {
    const v = payload[key];
    if (v !== undefined && v !== null && v !== "none" && v !== "auto") {
      throw new ProtocolError("Client-side tool calling is not supported.", { param: key });
    }
  }
  const modalities = payload.modalities;
  if (modalities !== undefined && modalities !== null && !(Array.isArray(modalities) && modalities.length === 1 && modalities[0] === "text")) {
    throw new ProtocolError("Only text output is supported.", { param: "modalities" });
  }
  if (payload.audio !== undefined && payload.audio !== null) throw new ProtocolError("Audio output is not supported.", { param: "audio" });
  const isTextFormat = (v: unknown) => v === undefined || v === null || (isObject(v) && Object.keys(v).length === 1 && v.type === "text");
  if (!isTextFormat(payload.response_format)) throw new ProtocolError("Structured output is not supported.", { param: "response_format" });
  const textOptions = payload.text;
  if (textOptions !== undefined && textOptions !== null) {
    if (!isObject(textOptions)) throw new ProtocolError("text must be an object.", { param: "text" });
    if (!isTextFormat(textOptions.format)) throw new ProtocolError("Structured output is not supported.", { param: "text.format" });
  }
  if (responses && payload.background !== undefined && payload.background !== null && payload.background !== false) {
    throw new ProtocolError("background responses are not supported.", { param: "background" });
  }
  if (responses && payload.generate !== undefined && payload.generate !== null && payload.generate !== true) {
    throw new ProtocolError("Warmup without generation is not supported.", { param: "generate" });
  }
}

function spec(name: unknown, description: unknown, parameters: unknown, kind: ToolSpec["kind"] = "function"): ToolSpec | null {
  if (typeof name !== "string" || !name) return null;
  return { name, description: typeof description === "string" ? description : "", parameters, kind };
}

// ----- OpenAI Chat Completions -----

function chatTurn(payload: Obj, mode: ToolMode): Turn {
  const toolList: ToolSpec[] = [];
  if (mode === "passthrough") {
    for (const t of Array.isArray(payload.tools) ? payload.tools : []) {
      if (isObject(t) && t.type === "function" && isObject(t.function)) {
        const s = spec(t.function.name, t.function.description, t.function.parameters);
        if (s) toolList.push(s);
      }
    }
    for (const f of Array.isArray(payload.functions) ? payload.functions : []) {
      if (isObject(f)) {
        const s = spec(f.name, f.description, f.parameters);
        if (s) toolList.push(s);
      }
    }
  }
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const instructions = joinInstructions(
    messages.filter((m) => isObject(m) && (m.role === "system" || m.role === "developer")).map((m) => looseText((m as Obj).content)),
  );
  let last = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (isObject(messages[i]) && (messages[i] as Obj).role === "user") { last = i; break; }
  const calls = new Map<string, { name: string; args: string }>();
  const results: ToolResult[] = [];
  if (toolList.length) {
    for (const m of messages.slice(last + 1)) {
      if (!isObject(m)) continue;
      if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
        for (const c of m.tool_calls) {
          if (isObject(c) && typeof c.id === "string" && isObject(c.function)) calls.set(c.id, { name: String(c.function.name), args: argText(c.function.arguments) });
        }
      } else if (m.role === "tool") {
        const call = calls.get(String(m.tool_call_id));
        results.push({ name: call?.name ?? "tool", arguments: call?.args ?? "", output: outputText(m.content) });
      } else if (m.role === "function") {
        results.push({ name: String(m.name ?? "function"), arguments: "", output: outputText(m.content) });
      }
    }
  }
  const userText = last >= 0 ? looseText((messages[last] as Obj).content) : null;
  const chain = { userText, calls: [...calls.values()].map((c) => c.args), results };
  if (results.length) return { text: resultsText(userText, results, textBudget(toolList)), tools: toolList, instructions, ...chain };
  const media = last >= 0 ? openAIMedia((messages[last] as Obj).content) : [];
  return { text: latestChatText(payload), tools: toolList, instructions, ...chain, media };
}

export function chatFormat(): HttpFormat {
  let includeUsage = false;
  const meta = (m: ReceivedMessage) => ({
    kind: m.kind,
    request_id: m.request_id,
    message_id: m.id,
    sequence: m.sequence,
    ...(m.kind === "cancel" ? { superseded_by: m.superseded_by } : {}),
  });
  const toolCallObjects = (calls: ToolCall[]) =>
    calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } }));
  return {
    protocol: "chat.completions",
    parse(payload, defaultModel, mode) {
      checkOptions(payload, false, mode);
      const model = checkModel(payload.model ?? defaultModel);
      const turn = chatTurn(payload, mode);
      const stream = streamFlag(payload);
      const options = payload.stream_options;
      if (options !== undefined && options !== null && !isObject(options)) throw new ProtocolError("stream_options must be an object.", { param: "stream_options" });
      includeUsage = isObject(options) && !!options.include_usage;
      return { turn, model, stream };
    },
    reply: (value, ctx) => chatCompletion(value, "chatcmpl-" + ctx.requestId, ctx.created, ctx.model),
    toolReply(calls, ctx) {
      const result = chatCompletion("", "chatcmpl-" + ctx.requestId, ctx.created, ctx.model);
      result.choices = [{ index: 0, message: { role: "assistant", content: null, tool_calls: toolCallObjects(calls) }, finish_reason: "tool_calls", logprobs: null }];
      return result;
    },
    cancelled(ctx, supersededBy) {
      const result = chatCompletion("", "chatcmpl-" + ctx.requestId, ctx.created, ctx.model);
      result.dots_bridge = { kind: "cancel", request_id: ctx.requestId, superseded_by: supersededBy };
      return result;
    },
    error: (_status, err) => ({ error: err }),
    stream(ctx) {
      const id = "chatcmpl-" + ctx.requestId;
      const [opening, , ] = chatChunks("", id, ctx.created, ctx.model);
      const data = (v: unknown) => sse(null, v);
      const content = (m: ReceivedMessage, value: string) => {
        const chunk = chatChunks(value, id, ctx.created, ctx.model)[1];
        chunk.dots_bridge = meta(m);
        return data(chunk);
      };
      const finish = (reason: string) => data({ ...opening, choices: [{ index: 0, delta: {}, finish_reason: reason, logprobs: null }] });
      return {
        contentType: "text/event-stream; charset=utf-8",
        open: () => data(opening),
        heartbeat: () => ": keep-alive\n\n",
        message: (m) => content(m, chunkText(m)) + (m.kind === "reply" ? finish("stop") : ""),
        toolCalls(calls, m) {
          const delta = { tool_calls: toolCallObjects(calls).map((c, index) => ({ index, ...c })) };
          return data({ ...opening, choices: [{ index: 0, delta, finish_reason: null, logprobs: null }], dots_bridge: meta(m) }) + finish("tool_calls");
        },
        cancel: (m) => content(m, m.text) + finish("stop"),
        error: (_status, err) => data({ error: err }),
        close: () => (includeUsage ? data({ ...opening, choices: [], usage: null }) : "") + "data: [DONE]\n\n",
      };
    },
  };
}

// ----- OpenAI Responses (HTTP + SSE) -----

function responsesTurn(payload: Obj, mode: ToolMode): Turn {
  const toolList: ToolSpec[] = [];
  if (mode === "passthrough") {
    for (const t of Array.isArray(payload.tools) ? payload.tools : []) {
      if (!isObject(t)) continue;
      const s = t.type === "function" ? spec(t.name, t.description, t.parameters) : t.type === "custom" ? spec(t.name, t.description, null, "custom") : null;
      if (s) toolList.push(s);
    }
  }
  const input = payload.input;
  const items = Array.isArray(input) ? input : [];
  const instructions = joinInstructions([
    typeof payload.instructions === "string" ? payload.instructions : "",
    ...items.filter((m) => isObject(m) && (m.role === "system" || m.role === "developer")).map((m) => looseText((m as Obj).content)),
  ]);
  if (typeof input === "string") return { text: latestResponseText(payload), tools: toolList, instructions, userText: input, calls: [], results: [] };
  let last = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    const m = items[i];
    if (isObject(m) && m.role === "user" && (m.type ?? "message") === "message") { last = i; break; }
  }
  const calls = new Map<string, { name: string; args: string }>();
  const results: ToolResult[] = [];
  if (toolList.length) {
    for (const m of items.slice(last + 1)) {
      if (!isObject(m)) continue;
      if (m.type === "function_call" || m.type === "custom_tool_call") {
        calls.set(String(m.call_id), { name: String(m.name), args: m.type === "custom_tool_call" ? String(m.input ?? "") : argText(m.arguments) });
      } else if (m.type === "function_call_output" || m.type === "custom_tool_call_output") {
        const call = calls.get(String(m.call_id));
        results.push({ name: call?.name ?? "tool", arguments: call?.args ?? "", output: outputText(m.output) });
      }
    }
  }
  const userText = last >= 0 ? looseText((items[last] as Obj).content) : null;
  const chain = { userText, calls: [...calls.values()].map((c) => c.args), results };
  if (results.length) return { text: resultsText(userText, results, textBudget(toolList)), tools: toolList, instructions, ...chain };
  const media = last >= 0 ? openAIMedia((items[last] as Obj).content) : [];
  return { text: latestResponseText(payload), tools: toolList, instructions, ...chain, media };
}

export function responsesFormat(): HttpFormat {
  const meta = (ctx: Ctx) => ({ dots_bridge_request_id: ctx.requestId });
  const events = (ctx: Ctx) => new ResponseEventStream("resp_" + ctx.requestId, ctx.created, ctx.model, null);
  const frames = (list: Obj[]) => list.map((e) => sse(e.type as string, e)).join("");
  const items = (calls: ToolCall[]): Obj[] =>
    calls.map((c) =>
      c.kind === "custom"
        ? { type: "custom_tool_call", id: "ctc_" + c.id.slice(5), call_id: c.id, name: c.name, input: String(c.arguments.input), status: "completed" }
        : { type: "function_call", id: "fc_" + c.id.slice(5), call_id: c.id, name: c.name, arguments: JSON.stringify(c.arguments), status: "completed" },
    );
  return {
    protocol: "responses",
    parse(payload, defaultModel, mode) {
      checkOptions(payload, true, mode);
      return { model: checkModel(payload.model ?? defaultModel), turn: responsesTurn(payload, mode), stream: streamFlag(payload) };
    },
    reply(value, ctx) {
      const done = events(ctx).message(value, true, meta(ctx));
      const response = done[done.length - 1].response as Obj;
      response.usage = usage(ctx.inputText, value);
      return response;
    },
    toolReply(calls, ctx) {
      const done = events(ctx).toolCalls(items(calls), meta(ctx));
      const response = done[done.length - 1].response as Obj;
      response.usage = usage(ctx.inputText, "");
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
        toolCalls: (calls) => frames(es.toolCalls(items(calls), meta(ctx))),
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

const plainBlocks = (content: unknown) =>
  typeof content === "string" ? [content] : Array.isArray(content) ? content.filter((b) => isObject(b) && b.type === "text" && typeof b.text === "string").map((b) => (b as Obj).text as string) : [];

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

function anthropicTurn(payload: Obj, mode: ToolMode): Turn {
  const toolList: ToolSpec[] = [];
  if (mode === "passthrough") {
    for (const t of Array.isArray(payload.tools) ? payload.tools : []) {
      // Server tools (web_search_..., code_execution_...) carry a versioned type and run at Anthropic, not the client.
      if (isObject(t) && (t.type === undefined || t.type === "custom")) {
        const s = spec(t.name, t.description, t.input_schema);
        if (s) toolList.push(s);
      }
    }
  }
  const instructions = joinInstructions(typeof payload.system === "string" ? [payload.system] : plainBlocks(payload.system));
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  let last = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (isObject(messages[i]) && (messages[i] as Obj).role === "user") { last = i; break; }
  const latest = last >= 0 ? (messages[last] as Obj) : null;
  const resultBlocks = toolList.length && latest && Array.isArray(latest.content) ? latest.content.filter((b) => isObject(b) && b.type === "tool_result") : [];
  if (resultBlocks.length) {
    const calls = new Map<string, { name: string; args: string }>();
    for (const m of messages) {
      if (!isObject(m) || m.role !== "assistant" || !Array.isArray(m.content)) continue;
      for (const b of m.content) if (isObject(b) && b.type === "tool_use") calls.set(String(b.id), { name: String(b.name), args: argText(b.input) });
    }
    const toResult = (b: unknown): ToolResult => {
      const block = b as Obj;
      const call = calls.get(String(block.tool_use_id));
      const output = blockText(block.content).join("\n");
      return { name: call?.name ?? "tool", arguments: call?.args ?? "", output: block.is_error ? "[error] " + output : output };
    };
    const results: ToolResult[] = resultBlocks.map(toResult);
    let original: string | null = null;
    let originalIndex = -1;
    for (let i = last - 1; i >= 0 && original === null; i--) {
      const m = messages[i];
      if (isObject(m) && m.role === "user" && !(Array.isArray(m.content) && m.content.some((b) => isObject(b) && b.type === "tool_result"))) {
        const pieces = plainBlocks(m.content);
        if (pieces.length) {
          original = pieces.join("\n");
          originalIndex = i;
        }
      }
    }
    // Every tool call and result since the original message (the Towery relay needs earlier read output).
    const chainCalls: string[] = [];
    const chainResults: ToolResult[] = [];
    for (const m of messages.slice(originalIndex + 1)) {
      if (!isObject(m) || !Array.isArray(m.content)) continue;
      if (m.role === "assistant") for (const b of m.content) if (isObject(b) && b.type === "tool_use") chainCalls.push(argText(b.input));
      if (m.role === "user") for (const b of m.content) if (isObject(b) && b.type === "tool_result") chainResults.push(toResult(b));
    }
    const extra = plainBlocks(latest!.content).join("\n").trim();
    const body = resultsText(original, results, textBudget(toolList) - (extra ? Math.min(extra.length, 2000) + 40 : 0));
    const text = extra ? `${body}\n\n[The user also wrote]\n${extra.slice(0, 2000)}` : body;
    return { text, tools: toolList, instructions, userText: original, calls: chainCalls, results: chainResults };
  }
  const userText = latest ? plainBlocks(latest.content).join("\n") : null;
  const media = latest ? anthropicMedia(latest.content) : [];
  const turnText = media.length && !blockText(latest!.content).join("").trim() ? ATTACHMENTS_ONLY : latestAnthropicText(payload);
  return { text: turnText, tools: toolList, instructions, userText, calls: [], results: [], media };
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
  const toolUse = (c: ToolCall): Obj => ({ type: "tool_use", id: "toolu_" + c.id.slice(5), name: c.name, input: c.arguments });
  return {
    protocol: "anthropic.messages",
    parse(payload, defaultModel, mode) {
      tools(payload, ["tools"], mode);
      const choice = payload.tool_choice;
      if (choice !== undefined && choice !== null) {
        if (mode !== "reject") delete payload.tool_choice;
        else if (!isObject(choice) || (choice.type !== "auto" && choice.type !== "none")) {
          throw new ProtocolError("Client-side tool calling is not supported.", { param: "tool_choice" });
        }
      }
      return { model: checkModel(payload.model ?? defaultModel), turn: anthropicTurn(payload, mode), stream: streamFlag(payload) };
    },
    reply: (value, ctx) => message(ctx, [{ type: "text", text: value }], "end_turn", value),
    toolReply: (calls, ctx) => message(ctx, calls.map(toolUse), "tool_use", JSON.stringify(calls.map((c) => c.arguments))),
    cancelled(ctx, supersededBy) {
      return { ...message(ctx, [], "end_turn", ""), dots_bridge: { kind: "cancel", request_id: ctx.requestId, superseded_by: supersededBy } };
    },
    error: anthropicError,
    stream(ctx) {
      let output = "";
      const finish = (reason: string) =>
        sse("message_delta", { type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: tokens(output) } }) +
        sse("message_stop", { type: "message_stop" });
      const stopText = sse("content_block_stop", { type: "content_block_stop", index: 0 });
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
          return m.kind === "reply" ? frame + stopText + finish("end_turn") : frame;
        },
        toolCalls(calls) {
          let frames = stopText;
          calls.forEach((c, i) => {
            const json = JSON.stringify(c.arguments);
            output += json;
            const block = toolUse(c);
            frames +=
              sse("content_block_start", { type: "content_block_start", index: i + 1, content_block: { ...block, input: {} } }) +
              sse("content_block_delta", { type: "content_block_delta", index: i + 1, delta: { type: "input_json_delta", partial_json: json } }) +
              sse("content_block_stop", { type: "content_block_stop", index: i + 1 });
          });
          return frames + finish("tool_use");
        },
        cancel: () => stopText + finish("end_turn"),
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

// ----- Gemini API (text only; tools are dropped unless CONNECTOR_TOOLS=reject) -----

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

function geminiOptions(payload: Obj, mode: ToolMode): void {
  const toolMode = mode === "passthrough" ? "ignore" : mode;
  tools(payload, ["tools"], toolMode);
  if (payload.toolConfig !== undefined && payload.toolConfig !== null) {
    if (toolMode === "ignore") delete payload.toolConfig;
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
  const unsupported = () => {
    throw new Error("Gemini tool calls are not supported");
  };
  return {
    protocol: stream ? "gemini.stream" : "gemini",
    parse(payload, _defaultModel, mode) {
      geminiOptions(payload, mode);
      const system = payload.systemInstruction;
      const instructions = isObject(system) && Array.isArray(system.parts) ? joinInstructions(system.parts.map((p) => (isObject(p) && typeof p.text === "string" ? p.text : ""))) : null;
      const contents = Array.isArray(payload.contents) ? payload.contents : [];
      const latest = [...contents].reverse().find((c) => isObject(c) && (c.role === undefined || c.role === "user")) as Obj | undefined;
      const media = latest ? geminiMedia(latest.parts) : [];
      const hasText = !!latest && Array.isArray(latest.parts) && latest.parts.some((p) => isObject(p) && typeof p.text === "string" && p.text.trim() && !p.thought);
      const turnText = media.length && !hasText ? ATTACHMENTS_ONLY : latestGeminiText(payload);
      return { model: checkModel(model), turn: { text: turnText, tools: [], instructions, media }, stream };
    },
    reply: (value, ctx) => chunk(ctx, value, true, value),
    toolReply: unsupported,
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
        toolCalls: unsupported,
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
