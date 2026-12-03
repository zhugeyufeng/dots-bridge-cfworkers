/**
 * Towery relay. A Towery member (dsh, Codex, Claude Code, ...) is woken with a bare
 * notification such as "[towery] #channel: 3 unread ... Run: towery read" and a long
 * Agent Guide. None of that is useful to dots, so the bridge drives the Towery side itself
 * through the agent's shell tool:
 *
 *   notification          -> bridge asks the agent to run `towery read` (dots is not called)
 *   read output           -> attachments Towery saved locally are uploaded to the bridge
 *                            through a signed upload link (dots is not called)
 *   content + files       -> forwarded to dots as the task
 *   dots' reply (+ files) -> bridge asks the agent to download dots' files and run
 *                            `towery send [--attach ...]` with the reply
 *   send output           -> bridge ends the turn (dots is not called)
 *
 * The Agent Guide (<towery-context> ... </towery-context>) is never forwarded.
 */

import { isObject } from "../util";
import { safeName, type PublicFile } from "../files";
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
  // Not --mine: it prints in full only what the hub marks as concerning this member and
  // reduces everything else to a one-line stub while still moving the cursor past it, so a
  // message meant for dots that the hub did not mark (a reply, a follow-up in a topic) would
  // be lost. A plain read shows every unread message in full; long reads are split (--part).
  let command = m[1];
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

const GUIDE = /<towery-context>[\s\S]*?<\/towery-context>/g;
/** `towery read` saves attachments locally and prints: msg#14 attachment 1: "<absolute path>" */
const ATTACHMENT_LINE = /^msg#(\d+) attachment (\d+): ("(?:[^"\\]|\\.)*")(.*)$/gm;
/** Attachments it could not prepare come with the command that fetches them one by one. */
const RETRY = /Retry: (towery read (?:--channel \S+ )?\d+ --attachment \d+)/g;
const UPLOAD_MARK = "/files/upload?";
const MAX_UPLOADS = 10;

const quoteBash = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const quotePs = (s: string) => `'${s.replace(/'/g, "''")}'`;
const baseName = (path: string) => path.split(/[\\/]/).pop() || "attachment";

/** Local paths of the attachments `towery read` saved, in order, without duplicates. */
export function localAttachments(outputs: string[]): string[] {
  const paths: string[] = [];
  for (const output of outputs) {
    for (const m of output.matchAll(ATTACHMENT_LINE)) {
      try {
        const path = JSON.parse(m[3]);
        if (typeof path === "string" && !paths.includes(path)) paths.push(path);
      } catch {
        /* not a JSON string */
      }
    }
  }
  return paths;
}

/** Upload every local file to the bridge; each upload prints the JSON describing the stored file. */
export function uploadCommand(paths: string[], uploadUrl: string, powershell: boolean): string {
  return paths
    .map((path) => {
      const url = `${uploadUrl}&name=${encodeURIComponent(baseName(path))}`;
      return powershell
        ? `curl.exe -fsS -X POST --data-binary ${quotePs("@" + path)} -H 'Content-Type: application/octet-stream' ${quotePs(url)}; Write-Output ''`
        : `curl -fsS -X POST --data-binary @${quoteBash(path)} -H 'Content-Type: application/octet-stream' ${quoteBash(url)}; echo`;
    })
    .join(powershell ? "; " : " ; ");
}

/** File IDs printed by the upload command. */
export function uploadedIds(output: string): string[] {
  return [...new Set([...output.matchAll(/"file_id"\s*:\s*"(file_[a-f0-9]{32})"/g)].map((m) => m[1]))];
}

/** Download dots' files next to the agent, then post the reply with them attached. */
export function sendWithFiles(body: string, replyTo: string | null, files: PublicFile[], powershell: boolean): string {
  const flags = replyTo ? ` --reply-to ${replyTo}` : "";
  const names: string[] = [];
  for (const f of files) {
    let name = safeName(f.name).replace(/[$`\\']/g, "_");
    for (let i = 2; names.includes(name); i++) name = `${i}-${safeName(f.name).replace(/[$`\\']/g, "_")}`;
    names.push(name);
  }
  if (powershell) {
    const fetches = files.map((f, i) => `curl.exe -fsSL -o (Join-Path $d '${names[i]}') ${quotePs(f.download_url)}; if ($LASTEXITCODE) { exit $LASTEXITCODE }`);
    const attach = names.map((n) => ` --attach (Join-Path $d '${n}')`).join("");
    const head =
      "$d = Join-Path $(if ($env:TOWERY_MEMBER_HOME) { $env:TOWERY_MEMBER_HOME } else { $HOME }) 'dots-bridge-files'; " +
      "New-Item -ItemType Directory -Force -Path $d | Out-Null; " +
      fetches.join("; ") +
      "; ";
    if (!body) return `${head}towery send${attach}${flags}`;
    return `${head}@'\n${body.replace(/^'@/gm, " '@")}\n'@ | towery send${attach}${flags} -`;
  }
  const fetches = files.map((f, i) => `curl -fsSL -o "$d/${names[i]}" ${quoteBash(f.download_url)}`);
  const attach = names.map((n) => ` --attach "$d/${n}"`).join("");
  const head = `d="\${TOWERY_MEMBER_HOME:-$HOME}/dots-bridge-files" && mkdir -p "$d" && ${fetches.join(" && ")} && `;
  if (!body) return `${head}towery send${attach}${flags}`;
  let tag = "DOTS_BRIDGE_EOF";
  while (body.includes(tag)) tag += "_";
  return `${head}towery send${attach}${flags} - <<'${tag}'\n${body}\n${tag}`;
}

export type ToweryPlan =
  /** Answer the agent at once with this tool call; dots is not involved. */
  | { kind: "call"; call: ToolCall }
  /** Answer the agent at once with this text; dots is not involved. */
  | { kind: "text"; text: string }
  /**
   * Ask dots (with these bridge file IDs attached); wrap its plain-text reply and files into
   * `towery send`. Only the shell tool is offered: dots can still run any command it needs.
   */
  | { kind: "task"; text: string; tools: ToolSpec[]; attachments: string[]; wrap: (reply: string, files: PublicFile[]) => ToolCall };

const TASK_HINT =
  "\n\n---\n[dots-bridge] When you are done, reply with your result as plain text; it is posted back to the Towery channel for you. " +
  'If it answers one specific message, put "reply-to: <message number>" alone on the first line. ' +
  "Files attached to this message come from those Towery messages; to send files back, attach them to your reply.";

/**
 * Decide how to handle a turn from a Towery member. `userText` is the latest user message,
 * `calls` every tool call (arguments text) since it, `results` the tool results since it,
 * `uploadUrl` a signed link the agent may upload local attachments to.
 */
export function plan(userText: string | null, calls: string[], results: ToolResult[], tools: ToolSpec[], uploadUrl = ""): ToweryPlan | null {
  const command = userText ? notificationCommand(userText) : null;
  const inTask = command !== null || calls.some((c) => isToweryCommand(c, "read"));
  if (!inTask) return null;
  const shell = findShell(tools);
  if (!shell) return null;
  const wrap = (reply: string, files: PublicFile[] = []) => {
    const { replyTo, body } = splitReplyTo(reply);
    const text = body || (files.length ? "" : reply);
    return call(shell, files.length ? sendWithFiles(text, replyTo, files, shell.powershell) : sendCommand(text, replyTo, shell.powershell));
  };
  const task = (text: string, attachments: string[] = []): ToweryPlan => ({ kind: "task", text, tools: [shell.tool], attachments, wrap });

  if (!results.length) return command ? { kind: "call", call: call(shell, command) } : null;

  const latest = results[results.length - 1];
  const isUpload = (r: ToolResult) => r.arguments.includes(UPLOAD_MARK);
  if (isToweryCommand(latest.arguments, "send")) return { kind: "text", text: "Posted the result to Towery." };
  if (isToweryCommand(latest.arguments, "read") || isUpload(latest)) {
    if (!isUpload(latest)) {
      // A changed Agent Guide must be confirmed before messages are returned; a long read is split.
      const confirm = /(towery read --guide-seen \S+)/.exec(latest.output);
      if (confirm) return { kind: "call", call: call(shell, `${confirm[1]} --max-bytes ${READ_BYTES}`) };
      const part = /\b(towery read --part \d+)\b/.exec(latest.output);
      if (part && !calls.some((c) => c.includes(part[1]))) return { kind: "call", call: call(shell, part[1]) };
    }
    const reads = results.filter((r) => isToweryCommand(r.arguments, "read") && !isUpload(r) && !/towery read --guide-seen/.test(r.output));
    const outputs = reads.map((r) => r.output.replace(GUIDE, "").trim());
    // Attachments that did not fit the read's budget: fetch them, once.
    const retries = [...new Set(outputs.flatMap((o) => [...o.matchAll(RETRY)].map((m) => m[1])))].filter((c) => !calls.some((x) => x.includes(c)));
    if (retries.length && !results.some(isUpload)) return { kind: "call", call: call(shell, retries.slice(0, MAX_UPLOADS).join(shell.powershell ? "; " : " ; ")) };
    // Attachments saved locally: upload them to the bridge so dots can download them.
    const paths = localAttachments(outputs).slice(0, MAX_UPLOADS);
    const uploads = results.filter(isUpload);
    if (paths.length && !uploads.length && uploadUrl) return { kind: "call", call: call(shell, uploadCommand(paths, uploadUrl, shell.powershell)) };
    const ids = uploads.flatMap((r) => uploadedIds(r.output));
    const content = outputs
      .filter(Boolean)
      .join("\n\n")
      .replace(ATTACHMENT_LINE, (line, seq, index, path) => {
        if (!ids.length) return line;
        try {
          return `msg#${seq} attachment ${index}: ${baseName(JSON.parse(path))} (attached to this message as a file)`;
        } catch {
          return line;
        }
      });
    if (!content) return { kind: "text", text: "Nothing new in Towery." };
    return task(`[dots-bridge] New message(s) for you from Towery, a team chat:\n\n${content}${TASK_HINT}`, ids);
  }
  // Results of tools dots asked for while working on the Towery task (the read output, if
  // present in this request, comes along as context; the notification itself does not).
  const visible = results.map((r) => ({ ...r, output: r.output.replace(GUIDE, "").trim() }));
  return task(resultsText(null, visible, textBudget([shell.tool]) - TASK_HINT.length) + TASK_HINT);
}
