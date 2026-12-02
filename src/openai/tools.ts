/**
 * Tool-call passthrough. dots cannot emit native tool calls, so when a client sends tool
 * definitions (agent runtimes such as dsh, Codex or Claude Code always do) the bridge:
 *
 *   1. appends a compact tool list and a reply protocol to the text dots receives;
 *   2. turns a reply of the form {"tool_calls":[{"name":..,"arguments":{..}}]} into the
 *      client's native tool calls, which the client then runs on its own machine;
 *   3. forwards the client's tool results to dots as the next message.
 *
 * Everything dots receives must fit in one 16000-character bridge message.
 */

import { isObject, uuidHex } from "../util";

type Obj = Record<string, unknown>;

export type ToolMode = "passthrough" | "ignore" | "reject";

export interface ToolSpec {
  name: string;
  description: string;
  parameters: unknown;
  /** "custom" tools (OpenAI Responses) take one free-form string instead of JSON arguments. */
  kind: "function" | "custom";
}

export interface ToolCall {
  id: string;
  name: string;
  /** JSON arguments for function tools; for custom tools, { input: string }. */
  arguments: Obj;
  kind: "function" | "custom";
}

export interface ToolResult {
  name: string;
  arguments: string;
  output: string;
}

/** The text dots works on this turn plus the tools it may call. */
export interface Turn {
  text: string;
  tools: ToolSpec[];
}

export const MAX_MESSAGE = 16000;
const MAX_TOOL_PROMPT = 6000;
const MAX_ORIGINAL = 1500;

export const callId = () => "call_" + uuidHex().slice(0, 24);

function clip(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, Math.max(0, max - 40)) + `\n…[truncated ${value.length - max + 40} chars]`;
}

function oneLine(value: unknown, max: number): string {
  return clip(typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "", max);
}

/** Keep only properties, types, enums and required: enough for dots to fill arguments. */
function compactSchema(schema: unknown, depth = 0): unknown {
  if (!isObject(schema) || depth > 3) return undefined;
  const out: Obj = {};
  if (schema.type !== undefined) out.type = schema.type;
  if (Array.isArray(schema.enum)) out.enum = schema.enum.slice(0, 12);
  if (typeof schema.description === "string" && depth > 0) out.description = oneLine(schema.description, 120);
  if (isObject(schema.properties)) {
    const props: Obj = {};
    for (const [key, value] of Object.entries(schema.properties).slice(0, 20)) props[key] = compactSchema(value, depth + 1) ?? {};
    out.properties = props;
  }
  if (schema.items !== undefined) out.items = compactSchema(schema.items, depth + 1);
  if (Array.isArray(schema.required) && schema.required.length) out.required = schema.required;
  return out;
}

export function toolPrompt(tools: ToolSpec[]): string {
  const head =
    "\n\n---\n[dots-bridge] The app that sent this message runs on the user's own computer and can run these tools there for you:\n";
  const tail =
    '\nTo run tools, reply with ONLY one JSON object and no other text:\n{"tool_calls":[{"name":"<tool name>","arguments":{...}}]}\n' +
    'For a tool marked (free-form), use {"name":"<tool name>","arguments":{"input":"<text>"}}.\n' +
    "The tool results come back to you in the next message. When you are finished, or need no tool, reply with plain text instead.";
  const lines: string[] = [];
  let used = head.length + tail.length;
  for (const tool of tools) {
    const schema = tool.kind === "custom" ? "(free-form)" : JSON.stringify(compactSchema(tool.parameters) ?? {});
    let line = `- ${tool.name} ${clip(schema, 700)}: ${oneLine(tool.description, 300)}`;
    if (used + line.length + 1 > MAX_TOOL_PROMPT) {
      line = `- ${tool.name} ${clip(schema, 200)}`;
      if (used + line.length + 1 > MAX_TOOL_PROMPT) break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return head + lines.join("\n") + tail;
}

/** The message for a turn that carries tool results instead of a new user message. */
export function resultsText(original: string | null, results: ToolResult[], budget: number): string {
  const parts: string[] = ["[dots-bridge] Results of the tools you asked to run:"];
  if (original) parts.push(`(Your task: ${clip(original, MAX_ORIGINAL)})`);
  const fixed = parts.join("\n").length + results.length * 200;
  const each = Math.max(500, Math.floor((budget - fixed) / Math.max(1, results.length)));
  for (const r of results) {
    parts.push(`\n### ${r.name} ${clip(r.arguments, 300)}\n${clip(r.output || "(no output)", each)}`);
  }
  return clip(parts.join("\n"), budget);
}

/** Combine the turn text with the tool list, keeping the whole message within the bridge limit. */
export function composeTurn(turn: Turn): string {
  if (!turn.tools.length) return turn.text;
  const prompt = toolPrompt(turn.tools);
  return clip(turn.text, MAX_MESSAGE - prompt.length) + prompt;
}

export function textBudget(tools: ToolSpec[]): number {
  return MAX_MESSAGE - (tools.length ? toolPrompt(tools).length : 0);
}

function jsonCandidates(reply: string): string[] {
  const trimmed = reply.trim();
  const out = [trimmed];
  for (const m of trimmed.matchAll(/```(?:json|tool_calls?)?\s*\n([\s\S]*?)```/g)) out.push(m[1].trim());
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) out.push(trimmed.slice(first, last + 1));
  return out;
}

/** Return the tool calls in a reply that follows the protocol, or null for a normal text reply. */
export function parseToolCalls(reply: string, tools: ToolSpec[]): ToolCall[] | null {
  if (!tools.length || !reply.includes("tool_calls")) return null;
  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const candidate of jsonCandidates(reply)) {
    let value: unknown;
    try {
      value = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!isObject(value) || !Array.isArray(value.tool_calls) || !value.tool_calls.length) continue;
    const calls: ToolCall[] = [];
    for (const raw of value.tool_calls) {
      if (!isObject(raw) || typeof raw.name !== "string") return null;
      const spec = byName.get(raw.name);
      if (!spec) return null;
      let args: unknown = raw.arguments ?? raw.input ?? {};
      if (typeof args === "string") {
        if (spec.kind === "custom") args = { input: args };
        else {
          try {
            args = JSON.parse(args);
          } catch {
            return null;
          }
        }
      }
      if (!isObject(args)) return null;
      if (spec.kind === "custom" && typeof args.input !== "string") return null;
      calls.push({ id: callId(), name: spec.name, arguments: args, kind: spec.kind });
    }
    return calls;
  }
  return null;
}

/** Flatten a tool output (string, or a list of text/content parts) into text. */
export function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .map((part) => (typeof part === "string" ? part : isObject(part) && typeof part.text === "string" ? part.text : isObject(part) ? `[${String(part.type ?? "content")}]` : ""))
      .join("\n");
  }
  if (output === undefined || output === null) return "";
  return JSON.stringify(output);
}

export const argText = (args: unknown) => (typeof args === "string" ? args : JSON.stringify(args ?? {}));
