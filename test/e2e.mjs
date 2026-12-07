// End-to-end test against a running `wrangler dev` (local only).
//
//   node scripts/gen-secrets.mjs --dev-vars   # once
//   npx wrangler dev --port 8787              # terminal 1
//   node test/e2e.mjs                         # terminal 2
//
// It plays the role of dots: completes the OAuth consent, calls MCP tools, and
// runs a local Standard Webhooks receiver that answers each delivered event.

import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const BASE = process.env.BRIDGE_URL ?? "http://127.0.0.1:8787";
const varsFile = process.env.E2E_VARS_FILE ?? ".dev.vars";
const fileVars = Object.fromEntries(
  readFileSync(varsFile, "utf8")
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
// Keys generated on the admin page can be passed in the environment instead.
const vars = {
  ...fileVars,
  ...Object.fromEntries(["API_KEY", "OWNER_KEY", "REDIRECT_URI"].filter((k) => process.env[k]).map((k) => [k, process.env[k]])),
};
const API_KEY = vars.API_KEY;
const OWNER_KEY = vars.OWNER_KEY;
const REDIRECT = vars.REDIRECT_URI;
const HOOK_PORT = 9998;
const HOOK_URL = `http://127.0.0.1:${HOOK_PORT}/hook`;
const SECRET_KEY = randomBytes(32);
const SECRET = "whsec_" + SECRET_KEY.toString("base64");
const RUN = randomBytes(4).toString("hex"); // keeps runs independent of persisted local state

let failures = 0;
let passes = 0;
function check(name, condition, detail) {
  if (condition) {
    passes++;
    console.log("  ok  ", name);
  } else {
    failures++;
    console.log("  FAIL", name, detail !== undefined ? JSON.stringify(detail).slice(0, 400) : "");
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64url = (buf) => buf.toString("base64url");

async function api(method, path, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${API_KEY}`, ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data, headers: res.headers };
}

// ---------------------------------------------------------------- OAuth
async function login() {
  console.log("OAuth");
  const meta = await (await fetch(BASE + "/.well-known/oauth-authorization-server")).json();
  check("authorization server metadata", meta.token_endpoint === BASE + "/token" && meta.code_challenge_methods_supported[0] === "S256", meta);
  const prm = await (await fetch(BASE + "/.well-known/oauth-protected-resource/mcp")).json();
  check("protected resource metadata", prm.resource === BASE + "/mcp", prm);
  const unauth = await fetch(BASE + "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  check("unauthenticated /mcp is 401 with resource_metadata", unauth.status === 401 && /resource_metadata=/.test(unauth.headers.get("www-authenticate") ?? ""));

  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const authorize = new URL(BASE + "/authorize");
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: "dots-bridge",
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    scope: "events:read messages:reply",
    resource: BASE + "/mcp",
  })) authorize.searchParams.set(k, v);
  let res = await fetch(authorize, { redirect: "manual" });
  check("authorize redirects to consent", res.status === 302 && res.headers.get("location").includes("/consent?request_id="), res.status);
  const consentUrl = res.headers.get("location");
  const requestId = new URL(consentUrl).searchParams.get("request_id");
  res = await fetch(consentUrl);
  const cookie = res.headers.get("set-cookie").split(";")[0];
  check("consent page renders", res.status === 200 && (await res.text()).includes("Owner key"));
  res = await fetch(BASE + "/consent", {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE, cookie },
    body: new URLSearchParams({ request_id: requestId, owner_key: "wrong-key" }),
  });
  check("wrong owner key rejected", res.status === 403);
  res = await fetch(BASE + "/consent", {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE, cookie },
    body: new URLSearchParams({ request_id: requestId, owner_key: OWNER_KEY }),
  });
  const location = res.headers.get("location") ?? "";
  check("consent redirects to callback with code+state", res.status === 302 && location.startsWith(REDIRECT) && location.includes("state=xyz"), location);
  const code = new URL(location).searchParams.get("code");
  const tokenReq = (params) =>
    fetch(BASE + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params) });
  res = await tokenReq({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: "dots-bridge", code_verifier: "bad".repeat(15) });
  check("bad PKCE verifier rejected", res.status === 400);
  res = await tokenReq({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: "dots-bridge", code_verifier: verifier, resource: BASE + "/mcp" });
  let token = await res.json();
  check("code exchanged for tokens", res.status === 200 && token.access_token && token.refresh_token && token.scope === "events:read messages:reply", token);
  res = await tokenReq({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: "dots-bridge", code_verifier: verifier });
  check("authorization code is single use", res.status === 400);
  const firstRefresh = token.refresh_token;
  res = await tokenReq({ grant_type: "refresh_token", refresh_token: firstRefresh, client_id: "dots-bridge" });
  token = await res.json();
  check("refresh rotates tokens", res.status === 200 && token.refresh_token !== firstRefresh, token);
  return token.access_token;
}

// ---------------------------------------------------------------- MCP
let ACCESS = "";
let rpcId = 0;
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
async function rpc(method, params = {}, { modern = true } = {}) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${ACCESS}` };
  const body = { jsonrpc: "2.0", id: ++rpcId, method, params: modern ? { ...params, _meta: META } : params };
  if (modern) {
    headers["mcp-protocol-version"] = "2026-07-28";
    headers["mcp-method"] = method;
    if (method === "tools/call") headers["mcp-name"] = params.name;
  }
  const res = await fetch(BASE + "/mcp", { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, ...(await res.json()) };
}
async function tool(name, args) {
  const r = await rpc("tools/call", { name, arguments: args });
  return r.result;
}

// ---------------------------------------------------------------- fake dot (webhook receiver)
const delivered = [];
let behaviour = "reply"; // reply | progress-reply | none | fail-once
let failedOnce = false;
const receivedTexts = [];

// Plays a dot that follows the bridge's tool protocol. The bridge wraps the turn text in an
// optional instructions header and an optional tool list; "call:<tool> <path>" asks for a tool
// call, anything else is echoed back without the wrapping.
// Attachments: the dot downloads every attached file and mentions it ("[got name: content]");
// "send me a file" makes it reply with a file served by this hook, as ChatGPT would pass one.
const REPORT = "REPORT-CONTENT";
const dotFile = { download_url: `http://127.0.0.1:${HOOK_PORT}/dl/report.txt`, file_id: "file-openai-1", file_name: "report.txt", mime_type: "text/plain" };
async function dotReply(received, attachments = []) {
  receivedTexts.push(received);
  // A [PDMB] renewal reminder: renew through the official refresh (subscribe again), then reply.
  if (received.startsWith("[PDMB] Subscription renewal needed")) {
    const r = await rpc("events/subscribe", { name: "app.message.created", arguments: {}, delivery: { mode: "webhook", url: HOOK_URL, secret: SECRET } });
    return "renewed, refreshBefore " + r.result?.refreshBefore;
  }
  const toolList = received.indexOf("\n\n---\n[dots-bridge] The app that sent");
  let body = toolList >= 0 ? received.slice(0, toolList) : received;
  body = body.replace(/^\[dots-bridge\] Standing instructions[\s\S]*?\n---\n\n/, "").replace(/^\[dots-bridge\] \(The app's standing[^\n]*\n\n/, "");
  let got = "";
  for (const a of attachments) got += ` [got ${a.name}: ${await (await fetch(a.download_url)).text()}]`;
  if (body.includes("send me a file")) return { text: "here is the file" + got, attachments: [dotFile] };
  if (body.includes("please say hi")) return "reply-to: 5\nhi from dots" + got;
  const call = /^call:(\S+) (\S+)$/.exec(body);
  if (call && toolList >= 0) return JSON.stringify({ tool_calls: [{ name: call[1], arguments: { path: call[2] } }] });
  return "echo: " + body + got;
}
function startHook() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/dl/report.txt") {
        res.writeHead(200, { "content-type": "text/plain" }).end(REPORT);
        return;
      }
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const id = req.headers["webhook-id"];
        const ts = req.headers["webhook-timestamp"];
        const expected = "v1," + createHmac("sha256", SECRET_KEY).update(`${id}.${ts}.${raw}`).digest("base64");
        const valid = (req.headers["webhook-signature"] ?? "").split(" ").includes(expected);
        const body = JSON.parse(raw);
        if (!valid) {
          res.writeHead(401).end();
          return;
        }
        if (body.type === "verification") {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ challenge: body.challenge }));
          return;
        }
        if (behaviour === "fail-once" && !failedOnce) {
          failedOnce = true;
          res.writeHead(503, { "retry-after": "1" }).end();
          return;
        }
        delivered.push(body);
        res.writeHead(202).end();
        const data = body.data;
        if (behaviour === "none") return;
        setTimeout(async () => {
          if (behaviour === "progress-reply") {
            await tool("report_progress", { request_id: data.request_id, text: "working on it", idempotency_key: "p1" });
            await sleep(300);
          }
          const out = await dotReply(data.text, data.attachments ?? []);
          const reply = typeof out === "string" ? { text: out } : out;
          await tool("reply_to_app", { request_id: data.request_id, ...reply });
        }, 200);
      });
    });
    server.listen(HOOK_PORT, "127.0.0.1", () => resolve(server));
  });
}

async function waitFor(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(150);
  }
}

// ---------------------------------------------------------------- main
async function main() {
  const health = await fetch(BASE + "/health");
  check("health", health.status === 200);
  ACCESS = await login();
  const hook = await startHook();

  console.log("MCP");
  let r = await rpc("server/discover");
  check("server/discover advertises events", r.result?.capabilities?.events && r.result.supportedVersions[0] === "2026-07-28", r);
  r = await rpc("tools/list");
  const names = r.result?.tools?.map((t) => t.name) ?? [];
  check("tools/list has 6 tools with securitySchemes", names.length === 6 && r.result.tools.every((t) => t.securitySchemes), names);
  r = await rpc("events/list");
  check("events/list", r.result?.events?.[0]?.name === "app.message.created", r);
  r = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }, { modern: false });
  check("legacy initialize", r.result?.protocolVersion === "2025-06-18", r);
  r = await rpc("nosuch");
  check("unknown method -> 404/-32601", r.status === 404 && r.error.code === -32601, r);
  const res = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ACCESS}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", _meta: META } }),
  });
  check("mcp-method header mismatch -> 400", res.status === 400);
  let t = await tool("get_current_user", {});
  check("get_current_user", t.structuredContent?.user_id === "owner", t);
  t = await tool("reply_to_app", {});
  check("tool argument validation", t.isError === true, t);

  console.log("Subscription and delivery");
  let a = await api("POST", "/api/messages", { text: "hello" });
  check("submit without subscription -> 409", a.status === 409 && a.data.code === "no_subscription", a.data);
  r = await rpc("events/subscribe", { name: "app.message.created", arguments: {}, delivery: { mode: "webhook", url: HOOK_URL, secret: SECRET } });
  check("events/subscribe verifies challenge", r.result?.id?.startsWith("sub_") && r.result.cursor === null, r);
  const subId = r.result?.id;
  a = await api("GET", "/api/subscriptions");
  check("subscription listed", a.data?.subscriptions?.[0]?.id === subId, a.data);

  behaviour = "progress-reply";
  a = await api("POST", "/api/messages", { text: "hello", metadata: { source: "e2e" }, idempotency_key: `k-1-${RUN}` });
  check("submit returns 202", a.status === 202 && a.data.request_id?.startsWith("req_"), a.data);
  const req1 = a.data.request_id;
  const again = await api("POST", "/api/messages", { text: "hello", metadata: { source: "e2e" }, idempotency_key: `k-1-${RUN}` });
  check("idempotent resubmit returns same request", again.data?.request_id === req1, again.data);
  const conflict = await api("POST", "/api/messages", { text: "different", idempotency_key: `k-1-${RUN}` });
  check("idempotency conflict -> 409", conflict.status === 409, conflict.data);
  const replied = await waitFor(async () => {
    const m = await api("GET", `/api/messages/${req1}`);
    return m.data?.reply_status === "replied" ? m.data : null;
  });
  check("webhook delivered, dot replied", replied?.reply === "echo: hello" && replied.delivery_status === "accepted", replied);
  const event1 = delivered.find((e) => e.data.request_id === req1);
  check("delivered event shape", event1?.name === "app.message.created" && event1.data.metadata.source === "e2e", event1);
  a = await api("GET", `/api/messages/${req1}/responses`);
  check("responses list: progress then reply", a.data?.messages?.map((m) => m.kind).join(",") === "progress,reply", a.data);
  t = await tool("reply_to_app", { request_id: req1, text: "other" });
  check("second different reply rejected", t.isError && t.content[0].text.startsWith("reply_conflict"), t);

  console.log("Retry via alarms");
  behaviour = "fail-once";
  const retried = (await api("POST", "/api/messages", { text: "retry me" })).data.request_id;
  const afterRetry = await waitFor(async () => {
    const m = await api("GET", `/api/messages/${retried}`);
    return m.data?.reply_status === "replied" ? m.data : null;
  }, 15000);
  check("503 + Retry-After is retried, then accepted", afterRetry?.attempts === 2 && afterRetry.delivery_status === "accepted", afterRetry);

  console.log("Consumers");
  a = await api("GET", `/api/consumers/e2e-${RUN}?channel=default`);
  check("consumer cursor starts at 0", a.data?.cursor === 0, a.data);
  const recv = await api("GET", "/api/received?after=0&limit=100&channel=default");
  const last = recv.data.messages.at(-1).sequence;
  a = await api("POST", `/api/consumers/e2e-${RUN}/ack`, { sequence: last, channel: "default" });
  check("ack advances cursor", a.data?.cursor === last, a.data);

  console.log("Cancellation");
  behaviour = "none";
  const old = (await api("POST", "/api/messages", { text: "old task" })).data.request_id;
  const newer = (await api("POST", "/api/messages", { text: "new task" })).data.request_id;
  await waitFor(async () => delivered.some((e) => e.data.request_id === newer));
  t = await tool("cancel_request", { request_id: newer, superseded_by: old });
  check("cannot cancel in favour of an older request", t.isError, t);
  t = await tool("cancel_request", { request_id: old, superseded_by: newer });
  check("cancel_request", !t.isError && t.structuredContent.kind === "cancel", t);
  a = await api("GET", `/api/messages/${old}`);
  check("cancelled request status", a.data?.reply_status === "cancelled" && a.data.superseded_by === newer, a.data);
  t = await tool("reply_to_app", { request_id: old, text: "late" });
  check("reply to cancelled request rejected", t.isError, t);
  await tool("reply_to_app", { request_id: newer, text: "done" });

  console.log("OpenAI connector");
  behaviour = "reply";
  let c = await fetch(BASE + "/v1/models", { headers: { authorization: `Bearer ${API_KEY}` } });
  check("/v1/models", (await c.json()).data?.[0]?.id === "dots");
  c = await fetch(BASE + "/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  check("connector rejects missing key", c.status === 401);
  c = await fetch(BASE + "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "dots", messages: [{ role: "system", content: "x" }, { role: "user", content: "rest hi" }] }),
  });
  let body = await c.json();
  check("chat completion (REST)", body.choices?.[0]?.message?.content === "echo: rest hi" && c.headers.get("x-dots-request-id"), body);
  c = await fetch(BASE + "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "dots",
      messages: [{ role: "user", content: "tools hi" }],
      tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: {} } } }],
      tool_choice: "required",
      parallel_tool_calls: true,
    }),
  });
  body = await c.json();
  check(
    "tools are offered to dots; a text reply stays text",
    body.choices?.[0]?.message?.content === "echo: tools hi" && receivedTexts.at(-1).includes("- read_file"),
    JSON.stringify(body) + receivedTexts.at(-1),
  );

  behaviour = "progress-reply";
  c = await fetch(BASE + "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "dots", stream: true, messages: [{ role: "user", content: "sse hi" }] }),
  });
  const sse = await c.text();
  const chunks = sse.split("\n\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6));
  const kinds = chunks.filter((x) => x !== "[DONE]").map((x) => JSON.parse(x)).map((x) => x.dots_bridge?.kind).filter(Boolean);
  check("chat completion (SSE): progress, reply, [DONE]", kinds.join(",") === "progress,reply" && chunks.at(-1) === "[DONE]", sse.slice(0, 600));

  console.log("Other API formats");
  const postJson = (path, payload, headers) =>
    fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(payload) });
  const sseEvents = (raw) =>
    raw.split("\n\n").filter((b) => b.includes("data: ")).map((b) => {
      const event = /^event: (.*)$/m.exec(b)?.[1] ?? null;
      return { event, data: JSON.parse(/^data: (.*)$/m.exec(b)[1]) };
    });
  const bearer = { authorization: `Bearer ${API_KEY}` };

  c = await postJson("/v1/responses", { model: "dots", input: [{ role: "user", content: "resp hi" }], tools: [{ type: "function", name: "x" }] }, bearer);
  body = await c.json();
  check("Responses HTTP", body.object === "response" && body.status === "completed" && body.output.at(-1).content[0].text === "echo: resp hi", body);
  c = await postJson("/v1/responses", { model: "dots", input: "resp sse", stream: true }, bearer);
  let evs = sseEvents(await c.text());
  check(
    "Responses HTTP SSE: created ... completed",
    evs[0].event === "response.created" && evs.at(-1).data.type === "response.completed" && evs.some((e) => e.data.delta === "echo: resp sse"),
    JSON.stringify(evs.map((e) => e.event)),
  );

  const anthropicHeaders = { "x-api-key": API_KEY, "anthropic-version": "2023-06-01" };
  c = await postJson("/v1/messages", { model: "claude-x", max_tokens: 100, messages: [{ role: "user", content: "x" }] }, { "x-api-key": "wrong" });
  body = await c.json();
  check("Anthropic: wrong key -> authentication_error", c.status === 401 && body.type === "error" && body.error.type === "authentication_error", body);
  c = await postJson(
    "/v1/messages",
    {
      model: "claude-x",
      max_tokens: 100,
      system: "be brief",
      messages: [{ role: "user", content: [{ type: "text", text: "anth hi" }] }],
      tools: [{ name: "read_file", input_schema: { type: "object" } }],
      tool_choice: { type: "any" },
    },
    anthropicHeaders,
  );
  body = await c.json();
  check("Anthropic Messages", body.type === "message" && body.content[0].text === "echo: anth hi" && body.stop_reason === "end_turn" && body.model === "claude-x", body);
  c = await postJson("/v1/messages", { model: "claude-x", max_tokens: 100, stream: true, messages: [{ role: "user", content: "anth sse" }] }, anthropicHeaders);
  evs = sseEvents(await c.text());
  const text = evs.filter((e) => e.event === "content_block_delta").map((e) => e.data.delta.text).join("");
  check(
    "Anthropic SSE: message_start ... message_stop",
    evs[0].event === "message_start" && evs.at(-1).event === "message_stop" && text === "working on it\n\necho: anth sse",
    JSON.stringify(evs.map((e) => e.event)) + " " + JSON.stringify(text),
  );
  c = await postJson("/v1/messages/count_tokens", { model: "claude-x", messages: [{ role: "user", content: "12345678" }] }, anthropicHeaders);
  check("Anthropic count_tokens", (await c.json()).input_tokens === 2);

  const googHeaders = { "x-goog-api-key": API_KEY };
  const contents = (t) => [{ role: "user", parts: [{ text: t }] }];
  c = await postJson("/v1beta/models/gemini-x:generateContent", { contents: contents("gem hi"), tools: [{ functionDeclarations: [{ name: "f" }] }] }, googHeaders);
  body = await c.json();
  check("Gemini generateContent", body.candidates?.[0]?.content?.parts?.[0]?.text === "echo: gem hi" && body.candidates[0].finishReason === "STOP", body);
  c = await postJson(`/v1beta/models/gemini-x:streamGenerateContent?alt=sse&key=${API_KEY}`, { contents: contents("gem sse") }, {});
  evs = sseEvents(await c.text());
  check(
    "Gemini streamGenerateContent (SSE, ?key=)",
    evs.length === 2 && evs[1].data.candidates[0].finishReason === "STOP" && evs[1].data.candidates[0].content.parts[0].text === "echo: gem sse",
    JSON.stringify(evs),
  );
  c = await postJson("/v1beta/models/gemini-x:streamGenerateContent", { contents: contents("gem arr") }, googHeaders);
  const arr = JSON.parse(await c.text());
  check("Gemini streamGenerateContent (JSON array)", Array.isArray(arr) && arr.at(-1).candidates[0].content.parts[0].text === "echo: gem arr", arr);
  c = await postJson("/v1beta/models/gemini-x:generateContent", { contents: contents("x"), generationConfig: { responseMimeType: "application/json" } }, googHeaders);
  body = await c.json();
  check("Gemini rejects structured output", c.status === 400 && body.error?.status === "INVALID_ARGUMENT", body);
  c = await fetch(BASE + "/v1beta/models", { headers: googHeaders });
  check("Gemini models list", (await c.json()).models?.[0]?.name === "models/dots");

  console.log("Tool passthrough");
  behaviour = "reply";
  const fnSchema = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
  const chatTools = [{ type: "function", function: { name: "read_file", description: "Read a file", parameters: fnSchema } }];
  c = await postJson("/v1/chat/completions", { model: "dots", tools: chatTools, messages: [{ role: "user", content: "call:read_file a.txt" }] }, bearer);
  body = await c.json();
  const chatCall = body.choices?.[0]?.message?.tool_calls?.[0];
  check(
    "Chat: dot's tool request -> tool_calls",
    body.choices?.[0]?.finish_reason === "tool_calls" && chatCall?.function?.name === "read_file" && JSON.parse(chatCall.function.arguments).path === "a.txt",
    body,
  );
  c = await postJson(
    "/v1/chat/completions",
    {
      model: "dots",
      tools: chatTools,
      messages: [
        { role: "user", content: "call:read_file a.txt" },
        { role: "assistant", content: null, tool_calls: [chatCall] },
        { role: "tool", tool_call_id: chatCall?.id, content: "A-CONTENTS" },
      ],
    },
    bearer,
  );
  body = await c.json();
  let content = body.choices?.[0]?.message?.content ?? "";
  check("Chat: tool result reaches dots", content.includes("Results of the tools") && content.includes("read_file") && content.includes("A-CONTENTS"), content);
  c = await postJson("/v1/chat/completions", { model: "dots", stream: true, tools: chatTools, messages: [{ role: "user", content: "call:read_file s.txt" }] }, bearer);
  evs = sseEvents((await c.text()).replace("data: [DONE]\n\n", ""));
  check(
    "Chat SSE: tool_calls delta + finish_reason",
    evs.some((e) => e.data.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === "read_file") && evs.at(-1).data.choices[0].finish_reason === "tool_calls",
    JSON.stringify(evs),
  );

  const respTools = [{ type: "function", name: "read_file", description: "Read a file", parameters: fnSchema }];
  c = await postJson("/v1/responses", { model: "dots", stream: true, tools: respTools, input: "call:read_file b.txt" }, bearer);
  evs = sseEvents(await c.text());
  const completed = evs.at(-1).data.response;
  const fc = completed?.output?.[0];
  check(
    "Responses SSE: function_call item",
    evs.some((e) => e.event === "response.function_call_arguments.done") && fc?.type === "function_call" && JSON.parse(fc.arguments).path === "b.txt",
    JSON.stringify(evs.map((e) => e.event)),
  );
  c = await postJson(
    "/v1/responses",
    {
      model: "dots",
      tools: respTools,
      instructions: `RULES-${RUN}`,
      input: [{ role: "user", content: "call:read_file b.txt" }, fc, { type: "function_call_output", call_id: fc?.call_id, output: "B-CONTENTS" }],
    },
    bearer,
  );
  body = await c.json();
  content = body.output?.at(-1)?.content?.[0]?.text ?? "";
  check("Responses: function_call_output reaches dots", content.includes("B-CONTENTS") && content.includes("read_file"), body);
  check("Responses: instructions forwarded", receivedTexts.at(-1).startsWith("[dots-bridge] Standing instructions") && receivedTexts.at(-1).includes(`RULES-${RUN}`));
  c = await postJson("/v1/responses", { model: "dots", instructions: `RULES-${RUN}`, input: "again" }, bearer);
  await c.json();
  check("unchanged instructions are not resent", receivedTexts.at(-1).includes("unchanged") && !receivedTexts.at(-1).includes(`RULES-${RUN}`), receivedTexts.at(-1));

  const anthTools = [{ name: "read_file", description: "Read a file", input_schema: fnSchema }];
  c = await postJson("/v1/messages", { model: "claude-x", max_tokens: 100, stream: true, tools: anthTools, messages: [{ role: "user", content: "call:read_file c.txt" }] }, anthropicHeaders);
  evs = sseEvents(await c.text());
  const useStart = evs.find((e) => e.event === "content_block_start" && e.data.content_block.type === "tool_use");
  const partial = evs.find((e) => e.data.delta?.type === "input_json_delta");
  check(
    "Anthropic SSE: tool_use block, stop_reason tool_use",
    useStart?.data.content_block.name === "read_file" && JSON.parse(partial.data.delta.partial_json).path === "c.txt" &&
      evs.find((e) => e.event === "message_delta").data.delta.stop_reason === "tool_use",
    JSON.stringify(evs.map((e) => e.event)),
  );
  const toolUseId = useStart?.data.content_block.id;
  c = await postJson(
    "/v1/messages",
    {
      model: "claude-x",
      max_tokens: 100,
      tools: anthTools,
      messages: [
        { role: "user", content: "call:read_file c.txt" },
        { role: "assistant", content: [{ type: "tool_use", id: toolUseId, name: "read_file", input: { path: "c.txt" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: "C-CONTENTS" }] },
      ],
    },
    anthropicHeaders,
  );
  body = await c.json();
  content = body.content?.[0]?.text ?? "";
  check("Anthropic: tool_result reaches dots", content.includes("C-CONTENTS") && content.includes("Your task: call:read_file c.txt"), body);

  console.log("Towery relay");
  const notification = "[towery] #ops: 2 unread (latest from alice, you were mentioned). Run: towery read";
  const guide = "<towery-context>GUIDE-SECRET towery rules</towery-context>";
  const shellTools = [
    { type: "function", name: "shell", description: "Runs a shell command", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
    { type: "function", name: "apply_patch", description: "Edit files with a patch", parameters: { type: "object", properties: { patch: { type: "string" } } } },
  ];
  let before = receivedTexts.length;
  c = await postJson("/v1/responses", { model: "dots", tools: shellTools, instructions: guide, input: [{ role: "user", content: notification }] }, bearer);
  body = await c.json();
  const readCall = body.output?.[0];
  check(
    "notification -> bridge asks the agent to run towery read (dots not called)",
    c.headers.get("x-dots-bridge-local") === "towery" &&
      readCall?.type === "function_call" &&
      JSON.parse(readCall.arguments).command === "towery read --max-bytes 12000" &&
      receivedTexts.length === before,
    body,
  );
  const history = [{ role: "user", content: notification }, readCall, { type: "function_call_output", call_id: readCall?.call_id, output: "msg#5 alice: @dots please say hi\n" }];
  c = await postJson("/v1/responses", { model: "dots", tools: shellTools, instructions: guide, input: history }, bearer);
  body = await c.json();
  const sent = receivedTexts.at(-1) ?? "";
  check("dots receives only the read content", receivedTexts.length === before + 1 && sent.includes("please say hi") && !sent.includes("[towery]") && !sent.includes("GUIDE-SECRET"), sent);
  check("Towery task offers only the shell tool", sent.includes("- shell ") && !sent.includes("apply_patch"), sent);
  const sendCall = body.output?.[0];
  const sendCommand = sendCall?.type === "function_call" ? JSON.parse(sendCall.arguments).command : "";
  check(
    "dots' reply -> towery send (bash heredoc, reply-to)",
    sendCommand.startsWith("towery send --reply-to 5 - <<'DOTS_BRIDGE_EOF'\nhi from dots\nDOTS_BRIDGE_EOF"),
    JSON.stringify(body.output),
  );
  before = receivedTexts.length;
  c = await postJson(
    "/v1/responses",
    { model: "dots", tools: shellTools, instructions: guide, input: [...history, sendCall, { type: "function_call_output", call_id: sendCall?.call_id, output: "sent msg#6" }] },
    bearer,
  );
  body = await c.json();
  check("towery send output -> bridge ends the turn (dots not called)", body.output?.[0]?.content?.[0]?.text === "Posted the result to Towery." && receivedTexts.length === before, body);

  const bashTool = [{ name: "Bash", description: "Executes a PowerShell command", input_schema: { type: "object", properties: { command: { type: "string" }, description: { type: "string" } }, required: ["command", "description"] } }];
  c = await postJson("/v1/messages", { model: "claude-x", max_tokens: 100, system: guide, tools: bashTool, messages: [{ role: "user", content: notification }] }, anthropicHeaders);
  body = await c.json();
  const use = body.content?.[0];
  check("Anthropic: notification -> Bash tool_use towery read", body.stop_reason === "tool_use" && use?.input?.command?.startsWith("towery read") && use.input.description, body);
  c = await postJson(
    "/v1/messages",
    {
      model: "claude-x",
      max_tokens: 100,
      stream: true,
      system: guide,
      tools: bashTool,
      messages: [
        { role: "user", content: notification },
        { role: "assistant", content: [use] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: use?.id, content: "msg#5 alice: please say hi" }] },
      ],
    },
    anthropicHeaders,
  );
  evs = sseEvents(await c.text());
  const ps = evs.find((e) => e.data.delta?.type === "input_json_delta");
  const psCommand = ps ? JSON.parse(ps.data.delta.partial_json).command : "";
  check("Anthropic SSE: towery send via PowerShell here-string", psCommand === "@'\nhi from dots\n'@ | towery send --reply-to 5 -", psCommand);

  console.log("Attachments");
  const waitReply = (requestId) =>
    waitFor(async () => {
      const r = await api("GET", `/api/messages/${requestId}`);
      return r.data?.reply ? r.data : null;
    });
  const up = await fetch(BASE + "/api/files?name=hello.txt", { method: "POST", headers: { ...bearer, "content-type": "text/plain" }, body: "HELLO-FILE" });
  const upBody = await up.json();
  check("upload a file (API)", up.status === 201 && /^file_[a-f0-9]{32}$/.test(upBody.file_id) && upBody.name === "hello.txt", upBody);
  check("signed download works without the API key", (await (await fetch(upBody.download_url)).text()) === "HELLO-FILE");
  check("tampered download link rejected", (await fetch(upBody.download_url.replace(/s=[^&]+/, "s=AAAA"))).status === 403);
  check("API download with the key", (await (await fetch(`${BASE}/api/files/${upBody.file_id}`, { headers: bearer })).text()) === "HELLO-FILE");
  a = await api("POST", "/api/messages", { text: "file test", attachments: [upBody.file_id] });
  let msg = await waitReply(a.data.request_id);
  check("dots downloads the attachment from the event", msg?.reply === "echo: file test [got hello.txt: HELLO-FILE]" && msg.attachments?.[0]?.file_id === upBody.file_id, msg);
  a = await api("POST", "/api/messages", { text: "send me a file" });
  msg = await waitReply(a.data.request_id);
  const replyFile = msg?.reply_attachments?.[0];
  check("dots' reply attachment is stored and downloadable", replyFile?.name === "report.txt" && (await (await fetch(replyFile.download_url)).text()) === REPORT, msg);
  a = await api("POST", "/api/messages", { text: "x", attachments: ["file_" + "0".repeat(32)] });
  check("unknown attachment rejected", a.status === 422, a.data);

  const png = Buffer.from("IMG-BYTES").toString("base64");
  c = await postJson(
    "/v1/chat/completions",
    { model: "dots", messages: [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } }] }] },
    bearer,
  );
  body = await c.json();
  check("Chat: an image becomes an attachment for dots", body.choices?.[0]?.message?.content === "echo: look [got attachment-1.png: IMG-BYTES]", body);
  c = await postJson(
    "/v1/messages",
    { model: "claude-x", max_tokens: 100, messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: png } }] }] },
    anthropicHeaders,
  );
  body = await c.json();
  check("Anthropic: an image-only message works", (body.content?.[0]?.text ?? "").includes("[got attachment-1.png: IMG-BYTES]"), body);
  c = await postJson("/v1/chat/completions", { model: "dots", messages: [{ role: "user", content: "send me a file" }] }, bearer);
  body = await c.json();
  const link = /\[report\.txt\]\((http[^)]+)\)/.exec(body.choices?.[0]?.message?.content ?? "")?.[1];
  check("Chat: dots' file comes back as a download link", !!link && (await (await fetch(link)).text()) === REPORT, body);

  // Towery: an attachment Towery saved locally is uploaded by the agent, then reaches dots.
  before = receivedTexts.length;
  let hist = [
    { role: "user", content: notification },
    readCall,
    { type: "function_call_output", call_id: readCall?.call_id, output: `msg#7 alice: @dots see the spec\nmsg#7 attachment 1: ${JSON.stringify("C:\\tmp\\spec.txt")}\n` },
  ];
  c = await postJson("/v1/responses", { model: "dots", tools: shellTools, input: hist }, bearer);
  body = await c.json();
  const upCall = body.output?.[0];
  const upCmd = upCall?.type === "function_call" ? JSON.parse(upCall.arguments).command : "";
  check(
    "Towery attachment -> the agent uploads it (dots not called)",
    c.headers.get("x-dots-bridge-local") === "towery" && upCmd.includes("/files/upload?") && upCmd.includes("@'C:\\tmp\\spec.txt'") && receivedTexts.length === before,
    upCmd,
  );
  const upUrl = /'(http[^']+\/files\/upload\?[^']+)'/.exec(upCmd)?.[1];
  const upOut = await (await fetch(upUrl, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: "SPEC-CONTENT" })).text();
  hist = [...hist, upCall, { type: "function_call_output", call_id: upCall?.call_id, output: upOut }];
  c = await postJson("/v1/responses", { model: "dots", tools: shellTools, input: hist }, bearer);
  body = await c.json();
  const sendWithFile = body.output?.[0]?.type === "function_call" ? JSON.parse(body.output[0].arguments).command : "";
  check(
    "dots gets Towery's file; its reply goes to towery send",
    receivedTexts.at(-1).includes("spec.txt (attached to this message as a file)") && sendWithFile.startsWith("towery send") && sendWithFile.includes("[got spec.txt: SPEC-CONTENT]"),
    sendWithFile + "\n" + receivedTexts.at(-1),
  );
  // Towery: a file dots sends is downloaded by the agent and posted with --attach.
  hist = [{ role: "user", content: notification }, readCall, { type: "function_call_output", call_id: readCall?.call_id, output: "msg#8 alice: @dots send me a file\n" }];
  c = await postJson("/v1/responses", { model: "dots", tools: shellTools, input: hist }, bearer);
  body = await c.json();
  const attachCmd = body.output?.[0]?.type === "function_call" ? JSON.parse(body.output[0].arguments).command : "";
  const fileUrl = /curl -fsSL -o "\$d\/report\.txt" '(http[^']+)'/.exec(attachCmd)?.[1];
  check(
    "dots' file -> the agent downloads it and runs towery send --attach",
    !!fileUrl && attachCmd.includes(`towery send --attach "$d/report.txt" - <<'DOTS_BRIDGE_EOF'\nhere is the file`) && (await (await fetch(fileUrl)).text()) === REPORT,
    attachCmd,
  );
  behaviour = "progress-reply";

  // Optional: run an external client (e.g. test/sdk_check.py) while this script plays dots.
  if (process.env.E2E_EXTRA_CMD) {
    const { spawn } = await import("node:child_process");
    const [cmd, ...args] = process.env.E2E_EXTRA_CMD.split(" ");
    const code = await new Promise((resolve) =>
      spawn(cmd, args, { stdio: "inherit", env: { ...process.env, BRIDGE_URL: BASE, API_KEY } }).on("exit", resolve),
    );
    check("E2E_EXTRA_CMD succeeded", code === 0, code);
  }

  // WebSocket: response with progress, then push + ack.
  const wsUrl = BASE.replace(/^http/, "ws") + "/v1/responses";
  const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${API_KEY}` } });
  const events = [];
  const waiters = [];
  ws.addEventListener("message", (ev) => {
    const e = JSON.parse(ev.data);
    events.push(e);
    for (const w of [...waiters]) w();
  });
  const until = (pred, ms = 8000) =>
    new Promise((resolve) => {
      const end = setTimeout(() => resolve(null), ms);
      const test = () => {
        const hit = events.find(pred);
        if (hit) {
          clearTimeout(end);
          resolve(hit);
        }
      };
      waiters.push(test);
      test();
    });
  await new Promise((r) => ws.addEventListener("open", r));
  ws.send(JSON.stringify({ type: "response.create", model: "dots", input: "ws hi", stream_id: "s1" }));
  const done = await until((e) => e.type === "response.completed");
  const phases = done?.response?.output?.map((o) => o.phase).join(",");
  check("Responses WebSocket: commentary + final_answer", phases === "commentary,final_answer" && done.stream_id === "s1", done);

  ws.send(JSON.stringify({ type: "dots.subscribe", consumer_id: `e2e-agent-${RUN}` }));
  const sub = await until((e) => e.type === "dots.subscribed");
  check("dots.subscribe", sub?.consumer_id === `e2e-agent-${RUN}`, sub);
  t = await tool("send_to_app", { text: `proactive hello ${RUN}`, idempotency_key: `push-${RUN}` });
  check("send_to_app", !t.isError && t.structuredContent.kind === "push", t);
  // Older pushes from earlier runs arrive first; acknowledge them until ours shows up.
  let push = null;
  for (let i = 0; i < 50 && !push; i++) {
    const next = await until((e) => e.type === "dots.push" && !e.seen);
    if (!next) break;
    next.seen = true;
    if (next.message.text === `proactive hello ${RUN}`) push = next;
    else {
      ws.send(JSON.stringify({ type: "dots.push.ack", message_id: next.message.id }));
      await until((e) => e.type === "dots.push.acked" && e.message_id === next.message.id);
    }
  }
  check("dots.push received", push?.message?.text === `proactive hello ${RUN}` && push.message.request_id === null, push);
  ws.send(JSON.stringify({ type: "dots.push.ack", message_id: push?.message?.id }));
  const acked = await until((e) => e.type === "dots.push.acked" && e.message_id === push?.message?.id);
  check("dots.push.acked", acked?.message_id === push?.message?.id, acked);
  ws.close();

  console.log("Subscription renewal");
  // The dot renews by subscribing again; here it asks for a short lifetime so it is about to expire.
  r = await rpc("events/subscribe", { name: "app.message.created", arguments: {}, delivery: { mode: "webhook", url: HOOK_URL, secret: SECRET }, ttlMs: 60000 });
  check("subscribing again keeps the same subscription", r.result?.id === subId, r);
  const adminPost = (path, form, cookie = "") =>
    fetch(BASE + path, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE, ...(cookie ? { cookie } : {}) },
      body: new URLSearchParams(form),
    });
  const adminCookie = ((await adminPost("/admin/login", { owner_key: OWNER_KEY })).headers.get("set-cookie") ?? "").split(";")[0];
  let adminHtml = await (await fetch(BASE + "/admin", { headers: { cookie: adminCookie } })).text();
  check("overview warns about the expiring subscription", /频道 default 的订阅将在 \d+ 分后到期/.test(adminHtml), adminHtml.slice(adminHtml.indexOf("<h2>状态"), adminHtml.indexOf("<h2>状态") + 600));
  adminHtml = await (await fetch(BASE + "/admin/subscriptions", { headers: { cookie: adminCookie } })).text();
  check("subscriptions page marks it as expiring soon", /badge warn">剩余 \d+ 分/.test(adminHtml) && adminHtml.includes('action="/admin/renew"'));
  // "通知 dot 续期": the bridge only reminds; the dot renews through events/subscribe.
  const expiresIn = async () => Date.parse((await api("GET", "/api/subscriptions")).data?.subscriptions?.[0]?.expires_at) - Date.now();
  const remindersBefore = receivedTexts.filter((t) => t.startsWith("[PDMB] Subscription renewal needed")).length;
  const renewRes = await adminPost("/admin/renew", { id: "all" }, adminCookie);
  check("renew button sends a reminder", renewRes.status === 303 && (renewRes.headers.get("location") ?? "").includes("ok="), renewRes.headers.get("location"));
  check("the bridge did not extend the subscription itself", (await expiresIn()) < 120 * 1000);
  const renewedByDot = await waitFor(async () => ((await expiresIn()) > 6.9 * 86400 * 1000 ? true : null));
  check(
    "the dot got the reminder and renewed with events/subscribe",
    !!renewedByDot && receivedTexts.filter((t) => t.startsWith("[PDMB] Subscription renewal needed")).length === remindersBefore + 1,
  );
  adminHtml = await (await fetch(BASE + "/admin", { headers: { cookie: adminCookie } })).text();
  check("warning gone after renewal", !adminHtml.includes("的订阅将在"));
  check("the reminder shows up in recent runs", adminHtml.includes("续订提醒"));

  // Automatic reminders: when on, a subscription about to expire triggers one reminder.
  const shorten = () =>
    rpc("events/subscribe", { name: "app.message.created", arguments: {}, delivery: { mode: "webhook", url: HOOK_URL, secret: SECRET }, ttlMs: 60000 });
  let toggle = await adminPost("/admin/autorenew", { value: "on" }, adminCookie);
  check("automatic reminders switched on", toggle.status === 303 && (toggle.headers.get("location") ?? "").includes("ok="), toggle.headers.get("location"));
  adminHtml = await (await fetch(BASE + "/admin/subscriptions", { headers: { cookie: adminCookie } })).text();
  check("subscriptions page shows automatic reminders on", adminHtml.includes(">已开启<") && adminHtml.includes("关闭自动提醒"));
  await shorten();
  const autoRenewed = await waitFor(async () => ((await expiresIn()) > 6.9 * 86400 * 1000 ? true : null));
  check("an automatic reminder makes the dot renew", !!autoRenewed);
  toggle = await adminPost("/admin/autorenew", { value: "off" }, adminCookie);
  await shorten();
  await sleep(1500);
  check("with automatic reminders off nothing renews it", (await expiresIn()) < 120 * 1000);

  console.log("Maintenance");
  a = await api("POST", "/api/admin/prune", { days: 30 });
  check("prune endpoint", a.status === 200 && typeof a.data.deleted === "number", a.data);
  a = await api("DELETE", `/api/subscriptions/${subId}`);
  check("unsubscribe via API", a.status === 200);
  a = await api("POST", "/api/messages", { text: "after unsubscribe" });
  check("no subscription after delete", a.status === 409, a.data);
  a = await api("GET", "/api/subscriptions", null, { authorization: "Bearer nope" });
  check("API rejects wrong key", a.status === 401);

  hook.close();
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
