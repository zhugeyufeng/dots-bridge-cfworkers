/**
 * Pure text handling and wire objects for the OpenAI-compatible connector
 * (port of upstream connectors/_openai_protocol.py).
 *
 * Only the latest user message is forwarded. Streaming objects describe
 * complete progress/final messages, not token generation.
 */

import { isObject, isWellFormed } from "../util";

type Obj = Record<string, unknown>;

export class ProtocolError extends Error {
  readonly param: string | null;
  readonly status: number;
  readonly code: string;
  readonly errorType: string;

  constructor(
    message: string,
    { param = null, status = 400, code = "invalid_request_error", errorType }: {
      param?: string | null;
      status?: number;
      code?: string;
      errorType?: string;
    } = {},
  ) {
    super(message);
    this.param = param;
    this.status = status;
    this.code = code;
    this.errorType =
      errorType ??
      ({ 401: "authentication_error", 403: "permission_error", 429: "rate_limit_error" } as Record<number, string>)[status] ??
      (status >= 500 ? "server_error" : "invalid_request_error");
  }

  asDict(): Obj {
    return { message: this.message, type: this.errorType, param: this.param, code: this.code };
  }
}

/** The text dots receives for a message that has attachments but no text. */
export const ATTACHMENTS_ONLY = "(The user sent attachments without text; see the attached files.)";

/** Content parts carrying images or files; they become bridge attachments instead of text. */
export const MEDIA_PARTS = new Set(["image_url", "input_image", "input_file", "file", "image", "document"]);

export function text(content: unknown, param: string): string {
  let value: string;
  let media = false;
  if (typeof content === "string") value = content;
  else if (Array.isArray(content)) {
    const pieces: string[] = [];
    content.forEach((part, index) => {
      const partParam = `${param}[${index}]`;
      if (!isObject(part)) throw new ProtocolError("Each content part must be a text object.", { param: partParam });
      if (MEDIA_PARTS.has(String(part.type))) {
        media = true;
        return;
      }
      if (part.type !== "text" && part.type !== "input_text") {
        throw new ProtocolError("Only text, image and file content is supported; audio inputs are unsupported.", {
          param: `${partParam}.type`,
        });
      }
      if (typeof part.text !== "string") throw new ProtocolError("Text content must be a string.", { param: `${partParam}.text` });
      pieces.push(part.text);
    });
    value = pieces.join("\n");
  } else {
    throw new ProtocolError("Content must be a string or a list of text objects.", { param });
  }
  if (!value.trim()) {
    if (media) return ATTACHMENTS_ONLY;
    throw new ProtocolError("The latest user message must contain non-empty text.", { param });
  }
  if (value.length > 16000) throw new ProtocolError("The latest user message must not exceed 16000 characters.", { param });
  if (!isWellFormed(value)) throw new ProtocolError("The latest user message must contain valid Unicode text.", { param });
  return value;
}

export function latestChatText(payload: Obj): string {
  const messages = payload.messages;
  if (!Array.isArray(messages) || !messages.length) {
    throw new ProtocolError("messages must be a non-empty array.", { param: "messages" });
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (isObject(m) && m.role === "user") return text(m.content, `messages[${i}].content`);
  }
  throw new ProtocolError("messages must contain a user message.", { param: "messages" });
}

export function latestResponseText(payload: Obj): string {
  const inputs = payload.input;
  if (typeof inputs === "string") return text(inputs, "input");
  if (!Array.isArray(inputs) || !inputs.length) {
    throw new ProtocolError("input must be text or a non-empty message array.", { param: "input" });
  }
  for (let i = inputs.length - 1; i >= 0; i--) {
    const m = inputs[i];
    if (isObject(m) && m.role === "user") {
      if ((m.type ?? "message") !== "message") {
        throw new ProtocolError("The latest user input must be a message.", { param: `input[${i}].type` });
      }
      return text(m.content, `input[${i}].content`);
    }
  }
  throw new ProtocolError("input must contain a user message.", { param: "input" });
}

export function chatCompletion(content: string, id: string, created: number, model: string): Obj {
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop", logprobs: null }],
  };
}

export function chatChunks(content: string, id: string, created: number, model: string): Obj[] {
  const base = { id, object: "chat.completion.chunk", created, model };
  const rows: [Obj, string | null][] = [
    [{ role: "assistant", content: "" }, null],
    [{ content }, null],
    [{}, "stop"],
  ];
  return rows.map(([delta, finish_reason]) => ({
    ...base,
    choices: [{ index: 0, delta, finish_reason, logprobs: null }],
  }));
}

function part(value: string): Obj {
  return { type: "output_text", text: value, annotations: [], logprobs: [] };
}

function item(responseId: string, value: string | null, status: string, phase?: string): Obj {
  return {
    id: `msg_${responseId}`,
    type: "message",
    role: "assistant",
    status,
    content: value === null ? [] : [part(value)],
    ...(phase !== undefined ? { phase } : {}),
  };
}

export function responseObject(args: {
  responseId: string;
  created: number;
  model: string;
  status?: string;
  error?: Obj | null;
  metadata?: Obj | null;
  output?: Obj[];
}): Obj {
  return {
    id: args.responseId,
    object: "response",
    created_at: args.created,
    status: args.status ?? "in_progress",
    access_programs: null,
    error: args.error ? structuredClone(args.error) : null,
    incomplete_details: null,
    instructions: null,
    model: args.model,
    output: structuredClone(args.output ?? []),
    parallel_tool_calls: false,
    tool_choice: "none",
    tools: [],
    temperature: null,
    top_p: null,
    text: { format: { type: "text" } },
    store: false,
    usage: null,
    metadata: args.metadata ? structuredClone(args.metadata) : {},
  };
}

function messageEvents(value: string, responseId: string, outputIndex: number, phase: string): Obj[] {
  const itemIndex = { output_index: outputIndex };
  const contentIndex = { ...itemIndex, item_id: `msg_${responseId}`, content_index: 0 };
  return [
    { type: "response.output_item.added", ...itemIndex, item: item(responseId, null, "in_progress", phase) },
    { type: "response.content_part.added", ...contentIndex, part: part("") },
    { type: "response.output_text.delta", ...contentIndex, delta: value, logprobs: [] },
    { type: "response.output_text.done", ...contentIndex, text: value, logprobs: [] },
    { type: "response.content_part.done", ...contentIndex, part: part(value) },
    { type: "response.output_item.done", ...itemIndex, item: item(responseId, value, "completed", phase) },
  ];
}

/** One Responses lifecycle containing commentary messages and one final answer. */
export class ResponseEventStream {
  private sequence = 0;
  private output: Obj[] = [];
  private finished = false;

  constructor(
    readonly responseId: string,
    readonly created: number,
    readonly model: string,
    readonly streamId: string | null,
  ) {}

  private number(events: Obj[]): Obj[] {
    return events.map((event) => ({
      ...event,
      sequence_number: this.sequence++,
      ...(this.streamId !== null ? { stream_id: this.streamId } : {}),
    }));
  }

  private response(status: string, metadata: Obj | null, error: Obj | null = null): Obj {
    return responseObject({
      responseId: this.responseId,
      created: this.created,
      model: this.model,
      status,
      output: this.output,
      metadata,
      error,
    });
  }

  start(): Obj[] {
    return this.number(
      ["response.created", "response.in_progress"].map((type) => ({
        type,
        response: responseObject({ responseId: this.responseId, created: this.created, model: this.model }),
      })),
    );
  }

  message(value: string, final: boolean, metadata: Obj | null = null): Obj[] {
    if (this.finished) throw new Error("Response is already finished");
    const index = this.output.length;
    const itemResponseId = index === 0 ? this.responseId : `${this.responseId}_${index}`;
    const events = messageEvents(value, itemResponseId, index, final ? "final_answer" : "commentary");
    this.output.push(structuredClone(events[events.length - 1].item as Obj));
    if (final) {
      this.finished = true;
      events.push({ type: "response.completed", response: this.response("completed", metadata) });
    }
    return this.number(events);
  }

  /** Finish with tool calls for the client to run: function_call / custom_tool_call items. */
  toolCalls(items: Obj[], metadata: Obj | null = null): Obj[] {
    if (this.finished) throw new Error("Response is already finished");
    this.finished = true;
    const events: Obj[] = [];
    for (const done of items) {
      const outputIndex = this.output.length;
      const custom = done.type === "custom_tool_call";
      const value = (custom ? done.input : done.arguments) as string;
      const ids = { output_index: outputIndex, item_id: done.id };
      events.push({ type: "response.output_item.added", output_index: outputIndex, item: { ...done, status: "in_progress", ...(custom ? { input: "" } : { arguments: "" }) } });
      events.push({ type: custom ? "response.custom_tool_call_input.delta" : "response.function_call_arguments.delta", ...ids, delta: value });
      events.push({ type: custom ? "response.custom_tool_call_input.done" : "response.function_call_arguments.done", ...ids, ...(custom ? { input: value } : { arguments: value, name: done.name }) });
      events.push({ type: "response.output_item.done", output_index: outputIndex, item: done });
      this.output.push(structuredClone(done));
    }
    events.push({ type: "response.completed", response: this.response("completed", metadata) });
    return this.number(events);
  }

  fail(error: Obj, metadata: Obj | null = null): Obj[] {
    if (this.finished) throw new Error("Response is already finished");
    this.finished = true;
    return this.number([{ type: "response.failed", response: this.response("failed", metadata, error) }]);
  }

  cancel(metadata: Obj | null = null): Obj[] {
    if (this.finished) throw new Error("Response is already finished");
    this.finished = true;
    this.output = [];
    return this.number([{ type: "response.completed", response: this.response("cancelled", metadata) }]);
  }
}
