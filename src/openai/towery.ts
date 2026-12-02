/**
 * Towery relay. A Towery member (dsh, Codex, Claude Code, ...) is woken with a bare
 * notification such as "[towery] #channel: 3 unread ... Run: towery read" and a long
 * Agent Guide. None of that is useful to dots, so the bridge drives the Towery side itself
 * through the agent's shell tool:
 *
 *   notification          -> bridge asks the agent to run `towery read` (dots is not called)
 *   read output (content) -> forwarded to dots as the task
 *   dots' text reply      -> bridge asks the agent to run `towery send` with it
 *   send output           -> bridge ends the turn (dots is not called)
 *
 * The Agent Guide (<towery-context> ... </towery-context>) is never forwarded.
 */

import { isObject } from "../util";
import { callId, resultsText, textBudget, type ToolCall, type ToolResult, type ToolSpec } from "./tools";

type Obj = Record<string, unknown>;

const NOTIFICATION = /^\s*\[towery\][^\n]*\bRun:\s*(towery read\b[^\n]*?)\s*$/m;
const READ_BYTES = 12000;

export const isToweryCommand = (args: string, verb: "read" | "send") => new RegExp(`\\b(?:towery|twr)(?:\\.cmd)?\\s+(?:message\\s+)?${verb}\\b`).test(args);

/** Remove Towery's Agent Guide from standing instructions. */
export function stripGuide(instructions: string | null): string | null {
  if (!instructions) return instructions;
  const rest = instructions.replace(/<towery-context>[\s\S]*?<\/towery-context>/g, "").trim();
  return rest || null;
}

/** The read command a Towery wake-up notification asks for, or null. */
export function notificationCommand(text: string): string | null {
  const m = NOTIFICATION.exec(text);
  if (!m) return null;
  // --mine prints in full only what involves this member (one stub line for the rest),
  // as the Agent Guide asks members to read on wake; it keeps dots' input small.
  let command = m[1];
  if (!/--mine\b/.test(command)) command += " --mine";
  if (!/--max-bytes\b/.test(command)) command += ` --max-bytes ${READ_BYTES}`;
  return command;
}

interface Shell {
  tool: ToolSpec;
  powershell: boolean;
  build(command: string): Obj;
}

const SHELL_NAMES = /^(bash|shell|shell_command|exec_command|run_shell_command|execute_command|run_command|terminal|powershell|run_terminal_cmd|execute|exec|cmd)$/i;
const COMMAND_KEYS = ["command", "cmd", "script", "commands"];

/** Find the agent's shell tool and how to pass it one command line. */
export function findShell(tools: ToolSpec[]): Shell | null {
  const candidates = tools
    .filter((t) => t.kind === "function" && isObject(t.parameters) && isObject((t.parameters as Obj).properties))
    .map((t) => {
      const props = (t.parameters as Obj).properties as Obj;
      const key = COMMAND_KEYS.find((k) => isObject(props[k]));
      return key ? { t, key, prop: props[key] as Obj, props } : null;
    })
    .filter((c): c is NonNullable<typeof c> => c !== null)
    .sort((a, b) => Number(SHELL_NAMES.test(b.t.name)) - Number(SHELL_NAMES.test(a.t.name)));
  const best = candidates[0];
  if (!best) return null;
  const { t, key, prop, props } = best;
  const powershell = /powershell|pwsh/i.test(`${t.name} ${t.description} ${JSON.stringify(prop)}`);
  const required = Array.isArray((t.parameters as Obj).required) ? ((t.parameters as Obj).required as unknown[]) : [];
  return {
    tool: t,
    powershell,
    build(command) {
      const args: Obj = {};
      if (prop.type === "array") args[key] = powershell ? ["powershell.exe", "-NoProfile", "-Command", command] : ["bash", "-lc", command];
      else args[key] = command;
      // Fill other required string fields (e.g. Claude Code's Bash "description") with something sensible.
      for (const name of required) {
        if (typeof name !== "string" || name in args) continue;
        const p = props[name];
        if (isObject(p) && p.type === "string") args[name] = "Towery relay (dots-bridge)";
      }
      return args;
    },
  };
}

function call(shell: Shell, command: string): ToolCall {
  return { id: callId(), name: shell.tool.name, arguments: shell.build(command), kind: "function" };
}

/** `towery send` with the body passed through stdin, quoted for the agent's shell. */
export function sendCommand(body: string, replyTo: string | null, powershell: boolean): string {
  const flags = replyTo ? ` --reply-to ${replyTo}` : "";
  if (powershell) {
    // In a single-quoted here-string only a line starting with '@ ends it.
    const safe = body.replace(/^'@/gm, " '@");
    return `@'\n${safe}\n'@ | towery send${flags} -`;
  }
  let tag = "DOTS_BRIDGE_EOF";
  while (body.includes(tag)) tag += "_";
  return `towery send${flags} - <<'${tag}'\n${body}\n${tag}`;
}

/** dots may start its reply with "reply-to: 14" (or msg#14) to answer a specific message. */
export function splitReplyTo(reply: string): { replyTo: string | null; body: string } {
  const m = /^\s*reply-to:\s*(?:msg#)?(\d+)\s*\n/i.exec(reply);
  if (!m) return { replyTo: null, body: reply.trim() };
  return { replyTo: m[1], body: reply.slice(m[0].length).trim() };
}

export type ToweryPlan =
  /** Answer the agent at once with this tool call; dots is not involved. */
  | { kind: "call"; call: ToolCall }
  /** Answer the agent at once with this text; dots is not involved. */
  | { kind: "text"; text: string }
  /**
   * Ask dots; wrap its plain-text reply into `towery send`. Only the shell tool is offered:
   * dots can still run any command it needs, with a much shorter tool list to read.
   */
  | { kind: "task"; text: string; tools: ToolSpec[]; wrap: (reply: string) => ToolCall };

const TASK_HINT =
  "\n\n---\n[dots-bridge] When you are done, reply with your result as plain text; it is posted back to the Towery channel for you. " +
  'If it answers one specific message, put "reply-to: <message number>" alone on the first line.';

/**
 * Decide how to handle a turn from a Towery member. `userText` is the latest user message,
 * `calls` every tool call (arguments text) since it, `results` the tool results returned now.
 */
export function plan(userText: string | null, calls: string[], results: ToolResult[], tools: ToolSpec[]): ToweryPlan | null {
  const command = userText ? notificationCommand(userText) : null;
  const inTask = command !== null || calls.some((c) => isToweryCommand(c, "read"));
  if (!inTask) return null;
  const shell = findShell(tools);
  if (!shell) return null;
  const wrap = (reply: string) => {
    const { replyTo, body } = splitReplyTo(reply);
    return call(shell, sendCommand(body || reply, replyTo, shell.powershell));
  };

  if (!results.length) return command ? { kind: "call", call: call(shell, command) } : null;

  const latest = results[results.length - 1];
  if (isToweryCommand(latest.arguments, "send")) return { kind: "text", text: "Posted the result to Towery." };
  if (isToweryCommand(latest.arguments, "read")) {
    const output = latest.output;
    // A changed Agent Guide must be confirmed before messages are returned; a long read is split.
    const confirm = /(towery read --guide-seen \S+)/.exec(output);
    if (confirm) return { kind: "call", call: call(shell, `${confirm[1]} --max-bytes ${READ_BYTES}`) };
    const part = /\b(towery read --part \d+)\b/.exec(output);
    const reads = results.filter((r) => isToweryCommand(r.arguments, "read") && !/towery read --guide-seen/.test(r.output));
    const content = reads.map((r) => r.output.replace(/<towery-context>[\s\S]*?<\/towery-context>/g, "").trim()).filter(Boolean).join("\n\n");
    if (part && !calls.some((c) => c.includes(part[1]))) return { kind: "call", call: call(shell, part[1]) };
    if (!content) return { kind: "text", text: "Nothing new in Towery." };
    return { kind: "task", text: `[dots-bridge] New message(s) for you from Towery, a team chat:\n\n${content}${TASK_HINT}`, tools: [shell.tool], wrap };
  }
  // Results of tools dots asked for while working on the Towery task (the read output, if
  // present in this request, comes along as context; the notification itself does not).
  const visible = results.map((r) => ({ ...r, output: r.output.replace(/<towery-context>[\s\S]*?<\/towery-context>/g, "").trim() }));
  return { kind: "task", text: resultsText(null, visible, textBudget([shell.tool]) - TASK_HINT.length) + TASK_HINT, tools: [shell.tool], wrap };
}
