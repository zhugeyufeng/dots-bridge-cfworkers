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
check("dashboard shows the MCP URL", html.includes(`${BASE}/mcp`), html);
check("dashboard shows the API key", inputValue(html, "api_key") === apiKey);

console.log("Settings");
res = await post("/admin/settings", { PUBLIC_BASE_URL: "not a url", REDIRECT_URI: "" }, { cookie: login });
check("invalid URL rejected", res.status === 303 && res.headers.get("location").includes("err="));
res = await post("/admin/settings", { PUBLIC_BASE_URL: BASE + "/", REDIRECT_URI: "" }, { cookie: login });
check("settings saved", res.status === 303 && res.headers.get("location").includes("ok="));
body = await (await fetch(BASE + "/.well-known/oauth-authorization-server")).json();
check("PUBLIC_BASE_URL takes effect", body.token_endpoint === BASE + "/token", JSON.stringify(body));
res = await fetch(BASE + "/admin", { headers: { cookie: login } });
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
process.exit(failures || run.status ? 1 : 0);
