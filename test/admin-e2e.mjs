// Admin page test against a `wrangler dev` started WITHOUT any secrets and with empty state:
//
//   npx wrangler dev --port 8788 --env-file fresh.env --persist-to <empty dir>
//   (fresh.env: REDIRECT_URI=http://127.0.0.1:9999/callback and DEV_ALLOW_INSECURE_CALLBACKS=true)
//   BRIDGE_URL=http://127.0.0.1:8788 node test/admin-e2e.mjs
//
// It claims the bridge on the setup page, logs in, changes settings, rotates the API key,
// then runs test/e2e.mjs with the generated keys.

import { spawnSync } from "node:child_process";

const BASE = process.env.BRIDGE_URL ?? "http://127.0.0.1:8788";
let failures = 0;
let passes = 0;
function check(name, condition, detail) {
  if (condition) {
    passes++;
    console.log("  ok  ", name);
  } else {
    failures++;
    console.log("  FAIL", name, detail !== undefined ? String(detail).slice(0, 300) : "");
  }
}
const post = (path, form, headers = {}) =>
  fetch(BASE + path, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE, ...headers },
    body: new URLSearchParams(form),
  });
const inputValue = (html, id) => html.match(new RegExp(`id="${id}" type="(?:text|password)" value="([^"]*)"`))?.[1];
const cookieOf = (res) => (res.headers.get("set-cookie") ?? "").split(";")[0];

console.log("Before setup");
let res = await fetch(BASE + "/api/subscriptions");
let body = await res.json();
check("API reports configuration_error", res.status === 500 && body.code === "configuration_error", JSON.stringify(body));
res = await fetch(BASE + "/admin");
let html = await res.text();
check("/admin shows the setup page", res.status === 200 && html.includes("/admin/setup"), html);
check("admin page has a strict CSP", /script-src 'nonce-/.test(res.headers.get("content-security-policy") ?? ""));
res = await post("/admin/setup", {}, { origin: "https://evil.example" });
check("setup rejects a foreign Origin", res.status === 403);

console.log("Setup");
res = await post("/admin/setup", {});
html = await res.text();
const ownerKey = inputValue(html, "gen_OWNER_KEY");
let apiKey = inputValue(html, "gen_API_KEY");
const session = cookieOf(res);
check("setup generates OWNER_KEY and API_KEY", ownerKey?.length >= 43 && apiKey?.length >= 43 && ownerKey !== apiKey, html);
check("setup logs the owner in", session.startsWith("dots_admin="));
res = await post("/admin/setup", {});
check("second setup attempt does not regenerate keys", res.status === 303);
res = await fetch(BASE + "/api/subscriptions", { headers: { authorization: `Bearer ${apiKey}` } });
check("API works with the generated key", res.status === 200, await res.text());

console.log("Login");
res = await fetch(BASE + "/admin");
html = await res.text();
check("without a session /admin asks for login", html.includes("/admin/login"));
res = await post("/admin/login", { owner_key: "wrong" });
check("wrong owner key rejected", res.status === 403);
res = await post("/admin/login", { owner_key: ownerKey });
const login = cookieOf(res);
check("login sets a session cookie", res.status === 303 && login.startsWith("dots_admin="));
res = await fetch(BASE + "/admin", { headers: { cookie: login } });
html = await res.text();
check("overview page has the menu", ["/admin/connect", "/admin/subscriptions", "/admin/config", "/admin/maintenance"].every((p) => html.includes(`href="${p}"`)) && /class="active"[^>]*>概览/.test(html), html.slice(0, 800));
html = await (await fetch(BASE + "/admin/connect", { headers: { cookie: login } })).text();
check("connect page shows the MCP URL", html.includes(`${BASE}/mcp`) && /class="active"[^>]*>连接 Dots/.test(html), html);
check(
  "header links to GitHub and offers 中文 / English",
  /<a class="gh" href="https:\/\/github\.com\/zhugeyufeng\/dots-bridge-cfworkers"[^>]*><svg [^>]*aria-hidden="true"[\s\S]*?<\/svg>GitHub<\/a>/.test(html) &&
    html.includes('href="/admin/connect?lang=en"') &&
    html.includes('href="/admin/connect?lang=zh"'),
);
res = await fetch(BASE + "/admin/connect?lang=en", { redirect: "manual", headers: { cookie: login } });
const langCookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
check("?lang=en remembers English and drops the parameter", res.status === 303 && res.headers.get("location") === "/admin/connect" && langCookie === "pdmb_lang=en");
html = await (await fetch(BASE + "/admin/connect", { headers: { cookie: `${login}; ${langCookie}` } })).text();
check(
  "English pages: menu, headings and buttons",
  html.includes('<html lang="en">') &&
    html.includes(">Connect Dots<") &&
    html.includes("Model API endpoints") &&
    html.includes("Channels: how to listen") &&
    // No Chinese left except the "中文" switch (the page script holds both languages' units).
    !/[一-鿿]/.test(html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/中文/g, "")),
  (html.replace(/<script[\s\S]*?<\/script>/g, "").match(/[一-鿿][^<]{0,40}/g) ?? []).slice(0, 8).join(" | "),
);
const signIn = await (await fetch(BASE + "/admin", { headers: { "accept-language": "en-US,en;q=0.9" } })).text();
check("Accept-Language picks English on the sign-in page", signIn.includes("Sign in") && signIn.includes("Owner key (OWNER_KEY)"));
const subsHtml = await (await fetch(BASE + "/admin/subscriptions", { headers: { cookie: login } })).text();
check(
  "subscriptions page: own menu entry, reminder switch, browser-local times",
  /class="active"[^>]*>订阅</.test(subsHtml) &&
    subsHtml.includes('action="/admin/autorenew"') &&
    /当前时间：<time datetime="[^"]+Z">/.test(subsHtml) &&
    !subsHtml.includes("按浏览器所在时区显示"),
  subsHtml.slice(subsHtml.indexOf("<h2>订阅"), subsHtml.indexOf("<h2>订阅") + 400),
);
html = await (await fetch(BASE + "/admin/connect", { headers: { cookie: login } })).text();
check("connect page no longer holds the subscriptions", !html.includes('action="/admin/autorenew"') && !html.includes("<h2>订阅</h2>"));
check(
  "connect page explains channels with a ready-to-paste subscribe prompt",
  html.includes("频道（channel）使用说明") &&
    /<textarea id="prompt_subscribe"[^>]*data-template="[^"]*channel=&quot;__CHANNEL__&quot;[^"]*">[^<]*channel=&quot;default&quot;/.test(html) &&
    html.includes('id="example_send"') &&
    html.includes('id="example_receive"'),
  html.slice(html.indexOf("频道（channel）"), html.indexOf("频道（channel）") + 800),
);
check(
  "connect page lists the model API endpoints",
  inputValue(html, "ep_chat") === `${BASE}/v1` && inputValue(html, "ep_anthropic") === BASE && html.includes(`${BASE}/v1beta/models/`),
  html.slice(html.indexOf("模型 API"), html.indexOf("模型 API") + 600),
);
html = await (await fetch(BASE + "/admin/config", { headers: { cookie: login } })).text();
check("config page shows the API key", inputValue(html, "api_key") === apiKey);
html = await (await fetch(BASE + "/admin/maintenance", { headers: { cookie: login } })).text();
check("maintenance page has prune and revoke", html.includes('action="/admin/prune"') && html.includes('action="/admin/revoke"'));

console.log("Settings");
res = await post("/admin/settings", { PUBLIC_BASE_URL: "not a url", REDIRECT_URI: "" }, { cookie: login });
check("invalid URL rejected", res.status === 303 && res.headers.get("location").includes("err="));
res = await post("/admin/settings", { PUBLIC_BASE_URL: BASE + "/", REDIRECT_URI: "" }, { cookie: login });
check("settings saved", res.status === 303 && res.headers.get("location").includes("ok="));
body = await (await fetch(BASE + "/.well-known/oauth-authorization-server")).json();
check("PUBLIC_BASE_URL takes effect", body.token_endpoint === BASE + "/token", JSON.stringify(body));
check("settings redirect back to the config page", res.headers.get("location").startsWith("/admin/config?"));
res = await fetch(BASE + "/admin/config", { headers: { cookie: login } });
html = await res.text();
check("REDIRECT_URI from env is read-only", /id="REDIRECT_URI"[^>]*disabled/.test(html));

console.log("Rotate API key");
res = await post("/admin/rotate", { key: "API_KEY" }, { cookie: login });
html = await res.text();
const newKey = inputValue(html, "gen_API_KEY");
check("new API key shown", newKey && newKey !== apiKey, html);
res = await fetch(BASE + "/api/subscriptions", { headers: { authorization: `Bearer ${apiKey}` } });
check("old API key rejected", res.status === 401);
res = await fetch(BASE + "/api/subscriptions", { headers: { authorization: `Bearer ${newKey}` } });
check("new API key accepted", res.status === 200);
apiKey = newKey;

res = await post("/admin/logout", {}, { cookie: login });
res = await fetch(BASE + "/admin", { headers: { cookie: login } });
check("logout ends the session", (await res.text()).includes("/admin/login"));

console.log(`\n${passes} passed, ${failures} failed`);
console.log("\nFull bridge e2e with the generated keys:");
const run = spawnSync(process.execPath, ["test/e2e.mjs"], {
  stdio: "inherit",
  env: { ...process.env, BRIDGE_URL: BASE, API_KEY: apiKey, OWNER_KEY: ownerKey, E2E_VARS_FILE: process.env.E2E_VARS_FILE ?? ".dev.vars.example" },
});
console.log("\nRecent runs on the dashboard (after the e2e run)");
// The pooled keep-alive connection may have been closed while e2e.mjs ran; retry once on a fresh one.
res = await post("/admin/login", { owner_key: ownerKey }).catch(() => post("/admin/login", { owner_key: ownerKey }));
const again = cookieOf(res);
html = await (await fetch(BASE + "/admin", { headers: { cookie: again } })).text();
const runsSection = html.slice(html.indexOf('<div class="card" id="runs"'));
const rows = (runsSection.match(/<tr><td><time/g) ?? []).length;
check("overview shows the live recent-runs card", runsSection.startsWith('<div class="card" id="runs" data-src="/admin/runs"'), html.slice(0, 500));
check("five recent runs listed", rows === 5, runsSection.slice(0, 800));
check("run status and duration stats shown", /最近一次任务/.test(runsSection) && /平均耗时/.test(runsSection) && /\d+(\.\d)? 秒/.test(runsSection), runsSection.slice(0, 800));
check(
  "replies shown: summary line and full text",
  (runsSection.match(/<div class="reply">↳ /g) ?? []).length === 5 && (runsSection.match(/<div class="full-label">Dots 的回复<\/div><pre class="full">/g) ?? []).length === 5,
  runsSection.slice(0, 1500),
);
const statusSection = html.slice(html.indexOf("<h2>状态</h2>"), html.indexOf('<div class="card" id="runs"'));
const handled = Number(/<b>(\d+)<\/b>部署以来处理的任务/.exec(statusSection)?.[1] ?? -1);
check(
  "status card: MCP 服务 wording, uptime and tasks since deploy",
  statusSection.includes("MCP 服务运行正常") && statusSection.includes("正常运行时间") && handled >= 20 && statusSection.includes("部署于 <time"),
  statusSection.slice(0, 1200),
);
let noBridgeWord = true;
for (const p of ["/admin", "/admin/connect", "/admin/subscriptions", "/admin/config", "/admin/maintenance"]) {
  if ((await (await fetch(BASE + p, { headers: { cookie: again } })).text()).includes("网桥")) noBridgeWord = false;
}
check("no page calls it 网桥", noBridgeWord);
let singularDot = "";
for (const p of ["/admin", "/admin/connect", "/admin/subscriptions", "/admin/config", "/admin/maintenance"]) {
  for (const l of ["zh", "en"]) {
    const page = await (await fetch(BASE + p, { headers: { cookie: `${again}; pdmb_lang=${l}` } })).text();
    const prose = page.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<textarea[\s\S]*?<\/textarea>/g, "");
    const hit = /(?<![\w-])Dot(?![\w-])/.exec(prose);
    if (hit) singularDot ||= `${p} (${l}): …${prose.slice(Math.max(0, hit.index - 40), hit.index + 20)}…`;
  }
}
check("pages say Dots, never Dot (product: Personal Dots MCP Bridge)", !singularDot && html.includes("Personal Dots MCP Bridge"), singularDot);
res = await fetch(BASE + "/admin/runs", { headers: { cookie: again } });
const fragment = await res.text();
check("runs fragment for live refresh", res.status === 200 && fragment.startsWith('<div class="card" id="runs"') && !fragment.includes("<html"), fragment.slice(0, 300));
res = await fetch(BASE + "/admin/runs");
check("runs fragment needs a session", !(await res.text()).startsWith('<div class="card" id="runs"'));
console.log(`\nadmin: ${passes} passed, ${failures} failed`);
process.exit(failures || run.status ? 1 : 0);
