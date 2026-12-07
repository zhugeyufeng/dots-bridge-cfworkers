/**
 * Admin pages at /admin: first-run key generation, owner-key login, and a dashboard
 * for connection details, URLs, key rotation, subscriptions and maintenance.
 *
 * Keys generated here are stored in the Durable Object's SQLite database. Values set
 * as Worker secrets/vars always take precedence and are shown read-only.
 *
 * Every page is available in Chinese and English: ?lang=zh|en switches and remembers the
 * choice in a cookie; without one the browser's Accept-Language decides (Chinese by default).
 * The language travels with the request in AsyncLocalStorage, so concurrent requests in the
 * Durable Object never render in each other's language.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { DotsBridge } from "./bridge";
import {
  ConfigError,
  type Env,
  GENERATED_KEYS,
  type ManagedName,
  missingKeys,
  resolve,
  safeUrl,
  type Settings,
  type StoredConfig,
} from "./config";
import { AUTO_RENEW_KEY, type RecentRun, renewWindow, type Store } from "./store";
import { BridgeError, bytesToB64, iso8601, now, safeEqual, sha256Hex, tokenUrlsafe } from "./util";

const COOKIE = "dots_admin";
const LANG_COOKIE = "pdmb_lang";
const SESSION_TTL = 12 * 3600;
export const REPO_URL = "https://github.com/zhugeyufeng/dots-bridge-cfworkers";
/** GitHub's mark (Octicons "mark-github", MIT), drawn in the link's text color. */
const GITHUB_MARK =
  `<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" focusable="false"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>`;

export interface AdminContext {
  env: Env;
  store: Store;
  settings: Settings | null;
  bridge: DotsBridge | null;
  configError: string | null;
  refresh: () => { settings: Settings | null; bridge: DotsBridge | null; configError: string | null };
  revokeAll: (request: Request) => void;
}

// ----- language -----

type Lang = "zh" | "en";
const langContext = new AsyncLocalStorage<Lang>();
const lang = (): Lang => langContext.getStore() ?? "zh";
/** Pick the Chinese or English text for the current request. */
const L = (zh: string, en: string): string => (lang() === "en" ? en : zh);

function cookieOf(request: Request, name: string): string {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

function chooseLang(request: Request, url: URL): Lang {
  const asked = url.searchParams.get("lang");
  if (asked === "zh" || asked === "en") return asked;
  const saved = cookieOf(request, LANG_COOKIE);
  if (saved === "zh" || saved === "en") return saved;
  const accept = (request.headers.get("accept-language") ?? "").toLowerCase();
  const first = accept.split(",")[0]?.trim() ?? "";
  return first.startsWith("en") ? "en" : "zh";
}

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" })[c]!);
}

function generateValue(name: (typeof GENERATED_KEYS)[number]): string {
  if (name === "STORAGE_KEY") return bytesToB64(crypto.getRandomValues(new Uint8Array(32)));
  return tokenUrlsafe(32);
}

const STYLE = `
:root{--bg:#f6f7f9;--card:#fff;--text:#1b1f24;--muted:#5d6672;--border:#dde1e6;--accent:#2f6fde;--accent-text:#fff;
--danger:#c43c3c;--ok-bg:#e7f5ec;--ok:#1d7a43;--warn-bg:#fff5e0;--warn:#8a5a00;--err-bg:#fdeaea;--code:#eef1f4}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--bg:#111418;--card:#1a1e24;--text:#e6e9ed;--muted:#9aa4b1;
--border:#2c323a;--accent:#5b8ff0;--accent-text:#0b0d10;--danger:#ef6b6b;--ok-bg:#16301f;--ok:#6fd39a;--warn-bg:#33280f;--warn:#f0c060;
--err-bg:#3a1a1a;--code:#232931}}
:root[data-theme="dark"]{--bg:#111418;--card:#1a1e24;--text:#e6e9ed;--muted:#9aa4b1;--border:#2c323a;--accent:#5b8ff0;--accent-text:#0b0d10;
--danger:#ef6b6b;--ok-bg:#16301f;--ok:#6fd39a;--warn-bg:#33280f;--warn:#f0c060;--err-bg:#3a1a1a;--code:#232931}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:860px;margin:0 auto;padding:24px 16px 64px}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px;flex-wrap:wrap}
h1{font-size:22px;margin:0}h2{font-size:17px;margin:0 0 12px}
.card{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:18px;margin-bottom:16px}
.muted{color:var(--muted);font-size:13px}
label{display:block;font-weight:600;margin:12px 0 4px}
input[type=text],input[type=password],input[type=url],input[type=number]{width:100%;padding:9px 10px;border:1px solid var(--border);
border-radius:7px;background:var(--bg);color:var(--text);font:inherit}
input[disabled]{opacity:.7}
button{font:inherit;padding:8px 14px;border-radius:7px;border:1px solid var(--accent);background:var(--accent);color:var(--accent-text);cursor:pointer}
button.secondary{background:transparent;color:var(--accent)}
button.danger{background:transparent;border-color:var(--danger);color:var(--danger)}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.actions{margin-top:14px;display:flex;gap:8px;flex-wrap:wrap}
code,.mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:13px}
.secret{display:flex;gap:6px;align-items:center;margin:4px 0 8px}
.secret input{flex:1;min-width:0;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:13px}
table{width:100%;border-collapse:collapse;font-size:14px}
td,th{border-top:1px solid var(--border);padding:7px 6px;text-align:left;vertical-align:top}
th{width:38%;color:var(--muted);font-weight:500}
td{word-break:break-all}
.badge{display:inline-block;font-size:12px;padding:1px 8px;border-radius:99px;background:var(--code);color:var(--muted);font-weight:500}
.notice{padding:10px 12px;border-radius:8px;margin-bottom:16px}
.notice.ok{background:var(--ok-bg);color:var(--ok)}.notice.warn{background:var(--warn-bg);color:var(--warn)}
.notice.err{background:var(--err-bg);color:var(--danger)}
.badge.ok{background:var(--ok-bg);color:var(--ok)}.badge.warn{background:var(--warn-bg);color:var(--warn)}
.badge.err{background:var(--err-bg);color:var(--danger)}
.runs{overflow-x:auto}.runs td,.runs th{white-space:nowrap}.runs td.preview{white-space:normal;min-width:240px;width:100%;color:var(--muted)}
.stats{display:flex;gap:24px;flex-wrap:wrap;margin:4px 0 12px}.stats div{font-size:13px;color:var(--muted)}
.stats b{display:block;font-size:20px;color:var(--text);font-variant-numeric:tabular-nums}
form.inline{display:inline}
header.top{display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin-bottom:20px;padding-bottom:12px;border-bottom:1px solid var(--border)}
.brand{font-weight:700;font-size:18px}
nav{display:flex;gap:4px;flex:1;overflow-x:auto;-webkit-overflow-scrolling:touch}
nav a{padding:6px 12px;border-radius:7px;color:var(--muted);text-decoration:none;white-space:nowrap;font-size:14px}
nav a:hover{background:var(--code);color:var(--text)}
nav a.active{background:var(--accent);color:var(--accent-text)}
.tools{display:flex;align-items:center;gap:10px;font-size:13px}
.tools a{color:var(--muted);text-decoration:none;white-space:nowrap}.tools a:hover{color:var(--text)}
.tools a.current{color:var(--text);font-weight:600}
.lang a+a::before{content:"/";color:var(--border);margin:0 6px}
a.gh{display:inline-flex;align-items:center;gap:5px}a.gh svg{flex:none;fill:currentColor}
button.small{padding:5px 10px;font-size:13px}
.card-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap}
.live{font-size:12px;color:var(--muted)}.live::before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--ok);margin-right:6px;vertical-align:1px}
.live.stale::before{background:var(--danger)}
a{color:var(--accent)}
.runs .reply{color:var(--text);opacity:.85;margin-top:2px}
.runs tr.more td{border-top:none;padding-top:0;white-space:normal}
.runs details{margin-top:-2px}.runs summary{cursor:pointer;color:var(--accent);font-size:13px}
.full-label{font-size:12px;color:var(--muted);margin-top:8px}
pre.full{white-space:pre-wrap;word-break:break-word;background:var(--code);color:var(--text);padding:8px 10px;border-radius:6px;
max-height:360px;overflow:auto;font:13px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;margin:4px 0 0}
.secret.block{align-items:flex-start}
.secret textarea{flex:1;min-width:0;resize:vertical;padding:8px 10px;border:1px solid var(--border);border-radius:7px;background:var(--bg);
color:var(--text);font:13px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace}
ul.steps{padding-left:20px;margin:8px 0}ul.steps li{margin:4px 0}
#channel_name{max-width:280px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
#channel_error{color:var(--danger)}
.autorenew{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 12px;margin-bottom:12px;
border:1px solid var(--border);border-radius:8px;background:var(--bg)}
.autorenew>div{flex:1;min-width:220px}
footer.foot{margin-top:28px;text-align:center}
@media (max-width:560px){header.top{gap:10px}nav{order:3;flex-basis:100%}}
`;

/** Texts the page script needs, per language. */
function scriptTexts(): Record<string, string> {
  return {
    lang: lang(),
    locale: L("zh-CN", "en-US"),
    refreshing: L("每 5 秒自动刷新 · 更新于 ", "Refreshes every 5 s · updated "),
    refreshFailed: L("自动刷新失败，可能需要重新登录", "Auto refresh failed; you may need to sign in again"),
    channelInvalid: L("频道名只能包含字母、数字、下划线、点或连字符（1–128 个）。", "Use 1–128 letters, digits, underscores, dots or hyphens."),
    show: L("显示", "Show"),
    hide: L("隐藏", "Hide"),
    copy: L("复制", "Copy"),
    copied: L("已复制", "Copied"),
  };
}

const SCRIPT = `
// Every time on the page is shown in the browser's time zone (the server sends UTC),
// followed by the zone's abbreviation, e.g. "2026/12/7 14:52:25 UTC+8" or "… EST".
function zoneAbbr(d) {
  const part = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(d).find((p) => p.type === "timeZoneName");
  const name = part ? part.value : "";
  return name.startsWith("GMT") ? "UTC" + name.slice(3) : name;
}
function localTimes(root) {
  for (const t of root.querySelectorAll("time[datetime]")) {
    const d = new Date(t.getAttribute("datetime"));
    if (isNaN(d)) continue;
    t.textContent = d.toLocaleString(T.locale, { hour12: false }) + " " + zoneAbbr(d);
    t.title = d.toLocaleString(T.locale, { hour12: false, timeZoneName: "long" });
  }
}
localTimes(document);
// Same format as the server's duration()
function duration(s) {
  const en = T.lang === "en";
  if (s < 60) return s.toFixed(1) + (en ? " s" : " 秒");
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  if (m < 60) return en ? m + " min " + String(r).padStart(2, "0") + " s" : m + " 分 " + String(r).padStart(2, "0") + " 秒";
  return en ? Math.floor(m / 60) + " h " + (m % 60) + " min" : Math.floor(m / 60) + " 小时 " + (m % 60) + " 分";
}
// Live runs card: waiting times tick every second; the card reloads every 5 seconds.
let skew = 0;
function syncClock() {
  const card = document.getElementById("runs");
  if (card && card.dataset.now) skew = Number(card.dataset.now) - Date.now() / 1000;
}
syncClock();
setInterval(() => {
  const t = Date.now() / 1000 + skew;
  for (const el of document.querySelectorAll("[data-since]")) el.textContent = duration(Math.max(0, t - Number(el.dataset.since)));
}, 1000);
async function refreshRuns() {
  const card = document.getElementById("runs");
  if (!card || document.hidden) return;
  const live = document.getElementById("runs-live");
  try {
    const res = await fetch(card.dataset.src, { credentials: "same-origin", cache: "no-store" });
    const html = await res.text();
    if (!res.ok || !html.startsWith('<div class="card" id="runs"')) throw new Error("bad response");
    const box = document.createElement("div");
    box.innerHTML = html;
    const next = box.firstElementChild;
    localTimes(next);
    // Keep expanded rows expanded across refreshes.
    const open = new Set([...card.querySelectorAll("details[open]")].map((d) => d.dataset.id));
    for (const d of next.querySelectorAll("details[data-id]")) if (open.has(d.dataset.id)) d.open = true;
    card.replaceWith(next);
    syncClock();
    const stamp = document.getElementById("runs-live");
    if (stamp) stamp.textContent = T.refreshing + new Date().toLocaleTimeString(T.locale, { hour12: false }) + " " + zoneAbbr(new Date());
  } catch {
    if (live) { live.classList.add("stale"); live.textContent = T.refreshFailed; }
  }
}
setInterval(refreshRuns, 5000);
// Channel guide: fill the chosen channel into the prompt and examples.
const channelInput = document.querySelector("[data-channel-input]");
if (channelInput) {
  channelInput.addEventListener("input", () => {
    const value = channelInput.value.trim();
    const ok = /^[\\p{L}\\p{N}_.-]{1,128}$/u.test(value);
    const error = document.getElementById("channel_error");
    if (error) error.textContent = ok ? "" : T.channelInvalid;
    for (const el of document.querySelectorAll("[data-template]")) el.value = el.dataset.template.split("__CHANNEL__").join(ok ? value : "default");
  });
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshRuns(); });
document.addEventListener("submit", (e) => {
  const message = e.target instanceof HTMLElement && e.target.dataset.confirm;
  if (message && !confirm(message)) e.preventDefault();
});
document.addEventListener("click", async (e) => {
  const t = e.target;
  if (!(t instanceof HTMLElement)) return;
  const id = t.dataset.copy || t.dataset.reveal;
  if (!id) return;
  const input = document.getElementById(id);
  if (!input) return;
  if (t.dataset.reveal) {
    input.type = input.type === "password" ? "text" : "password";
    t.textContent = input.type === "password" ? T.show : T.hide;
  } else {
    try { await navigator.clipboard.writeText(input.value); t.textContent = T.copied; }
    catch { input.type = "text"; input.select(); }
    setTimeout(() => (t.textContent = T.copy), 1500);
  }
});
`;

function page(title: string, body: string, init: ResponseInit & { headers?: Record<string, string> } = {}): Response {
  const nonce = tokenUrlsafe(16);
  // JSON inside a script: escape "<" so no text can close the tag.
  const texts = JSON.stringify(scriptTexts()).replace(/</g, "\\u003c");
  const html =
    `<!doctype html><html lang="${L("zh-CN", "en")}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>` +
    `<style nonce="${nonce}">${STYLE}</style></head><body><main>${body}</main>` +
    `<script nonce="${nonce}">const T = ${texts};${SCRIPT}</script></body></html>`;
  return new Response(html, {
    status: init.status ?? 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
      "Content-Language": L("zh-CN", "en"),
      "Content-Security-Policy":
        `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; ` +
        "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      ...(init.headers ?? {}),
    },
  });
}

function secretField(id: string, value: string, visible = false): string {
  return (
    `<div class="secret"><input id="${id}" type="${visible ? "text" : "password"}" value="${esc(value)}" readonly>` +
    `<button type="button" class="secondary" data-reveal="${id}">${visible ? L("隐藏", "Hide") : L("显示", "Show")}</button>` +
    `<button type="button" class="secondary" data-copy="${id}">${L("复制", "Copy")}</button></div>`
  );
}

function copyField(id: string, value: string): string {
  return `<div class="secret"><input id="${id}" type="text" value="${esc(value)}" readonly><button type="button" class="secondary" data-copy="${id}">${L("复制", "Copy")}</button></div>`;
}

function redirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store", ...headers } });
}

function sourceBadge(source: "secret" | "admin" | "none"): string {
  return `<span class="badge">${source === "secret" ? L("Worker Secret / 变量", "Worker secret / var") : source === "admin" ? L("管理页面", "Admin page") : L("未设置", "Not set")}</span>`;
}

/** 中文 / English switch for the current page, plus the GitHub link. */
function tools(url: URL): string {
  const path = url.pathname;
  const link = (code: Lang, label: string) =>
    `<a href="${esc(path)}?lang=${code}"${lang() === code ? ` class="current" aria-current="true"` : ""} hreflang="${code === "zh" ? "zh-CN" : "en"}">${label}</a>`;
  return (
    `<span class="lang">${link("zh", "中文")}${link("en", "English")}</span>` +
    `<a class="gh" href="${REPO_URL}" target="_blank" rel="noopener noreferrer" title="${esc(REPO_URL)}">${GITHUB_MARK}GitHub</a>`
  );
}

/** Product line and repository link at the bottom of the sign-in and setup pages. */
function foot(): string {
  return (
    `<footer class="foot muted">Personal Dots MCP Bridge（${L("个人 Dots 消息桥接工具", "PDMB")}）· ` +
    `<a class="gh" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">${GITHUB_MARK}${esc(REPO_URL.replace(/^https:\/\//, ""))}</a></footer>`
  );
}

// ----- sessions -----

const cookieValue = (request: Request): string => cookieOf(request, COOKIE);

async function sessionValid(store: Store, request: Request): Promise<boolean> {
  const token = cookieValue(request);
  if (!token) return false;
  const digest = await sha256Hex(token);
  store.run("DELETE FROM admin_sessions WHERE expires_at <= ?", now());
  return !!store.first("SELECT 1 FROM admin_sessions WHERE token_hash=?", digest);
}

async function newSession(store: Store, request: Request): Promise<string> {
  const token = tokenUrlsafe(32);
  store.run("INSERT INTO admin_sessions VALUES (?, ?)", await sha256Hex(token), now() + SESSION_TTL);
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=${token}; HttpOnly; Max-Age=${SESSION_TTL}; Path=/admin; SameSite=Strict${secure}`;
}

function clearCookie(request: Request): string {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=; HttpOnly; Max-Age=0; Path=/admin; SameSite=Strict${secure}`;
}

async function readForm(request: Request): Promise<URLSearchParams | null> {
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return null;
  const text = await request.text();
  if (text.length > 16384) return null;
  return new URLSearchParams(text);
}

// ----- handler -----

export function handleAdmin(request: Request, url: URL, ctx: AdminContext): Promise<Response> {
  const chosen = chooseLang(request, url);
  const asked = url.searchParams.get("lang");
  if (request.method === "GET" && (asked === "zh" || asked === "en")) {
    // Remember the choice and drop ?lang from the address.
    const secure = url.protocol === "https:" ? "; Secure" : "";
    const clean = new URL(url);
    clean.searchParams.delete("lang");
    return Promise.resolve(
      redirect(clean.pathname + clean.search, { "Set-Cookie": `${LANG_COOKIE}=${asked}; Max-Age=31536000; Path=/admin; SameSite=Lax${secure}` }),
    );
  }
  return langContext.run(chosen, () => handleAdminRequest(request, url, ctx));
}

async function handleAdminRequest(request: Request, url: URL, ctx: AdminContext): Promise<Response> {
  const { env, store } = ctx;
  const stored = store.storedConfig() as StoredConfig;
  const path = url.pathname.replace(/\/+$/, "") || "/admin";
  const method = request.method;
  const ownerKey = resolve(env, stored, "OWNER_KEY").value;
  const unclaimed = !ownerKey;

  if (method === "POST") {
    const origin = request.headers.get("origin");
    if (origin !== url.origin) {
      return page(L("请求被拒绝", "Request refused"), `<div class="notice err">${L("请求来源无效。", "The request's origin is not allowed.")}</div>`, { status: 403 });
    }
  } else if (method !== "GET") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  // First run: nobody owns this bridge yet. The first visitor generates the keys.
  if (unclaimed) {
    if (path === "/admin/setup" && method === "POST") return setup(request, ctx);
    return page(L("初始化 PDMB", "Set up PDMB"), setupPage(url, missingKeys(env, stored)));
  }

  if (path === "/admin/login" && method === "POST") {
    const form = await readForm(request);
    if (form && (await safeEqual(form.get("owner_key") ?? "", ownerKey))) {
      return redirect("/admin", { "Set-Cookie": await newSession(store, request) });
    }
    return page(L("登录", "Sign in"), loginPage(url, L("所有者密钥不正确。", "The owner key is not correct.")), { status: 403 });
  }

  if (!(await sessionValid(store, request))) {
    if (method === "POST") return redirect("/admin");
    return page(L("登录", "Sign in"), loginPage(url));
  }

  if (method === "GET") {
    if (path === "/admin/runs") return runsFragment(ctx);
    return dashboardPage(path, url, ctx, stored) ?? redirect("/admin");
  }

  const form = (await readForm(request)) ?? new URLSearchParams();
  switch (path) {
    case "/admin/logout": {
      const token = cookieValue(request);
      if (token) store.run("DELETE FROM admin_sessions WHERE token_hash=?", await sha256Hex(token));
      return redirect("/admin", { "Set-Cookie": clearCookie(request) });
    }
    case "/admin/settings": {
      const updates: Record<string, string | null> = {};
      try {
        for (const name of ["PUBLIC_BASE_URL", "REDIRECT_URI"] as const) {
          if (!form.has(name) || resolve(env, {}, name).source === "secret") continue;
          let value = (form.get(name) ?? "").trim();
          if (name === "PUBLIC_BASE_URL" && value) {
            value = value.replace(/\/+$/, "");
            safeUrl(value, { origin: true });
          }
          if (name === "REDIRECT_URI" && value) safeUrl(value, { allowQuery: true });
          updates[name] = value || null;
        }
      } catch (error) {
        const message = error instanceof ConfigError ? error.message : "Invalid URL";
        return redirect("/admin/config?err=" + encodeURIComponent(message));
      }
      store.setStoredConfig(updates);
      ctx.refresh();
      return redirect("/admin/config?ok=" + encodeURIComponent(L("设置已保存。", "Settings saved.")));
    }
    case "/admin/generate": {
      const missing = missingKeys(env, stored);
      const values: Record<string, string> = {};
      for (const name of missing) values[name] = generateValue(name as (typeof GENERATED_KEYS)[number]);
      store.setStoredConfig(values);
      ctx.refresh();
      return page(L("已生成密钥", "Keys generated"), generatedPage(values));
    }
    case "/admin/rotate": {
      const which = form.get("key");
      if (which !== "API_KEY" && which !== "OWNER_KEY") return redirect("/admin/config");
      if (resolve(env, {}, which).source === "secret") {
        return redirect(
          "/admin/config?err=" +
            encodeURIComponent(L(`${which} 由 Worker Secret 设置，请用 wrangler secret put 修改。`, `${which} is set as a Worker secret; change it with wrangler secret put.`)),
        );
      }
      const value = generateValue(which);
      store.setStoredConfig({ [which]: value });
      let cookie: string | undefined;
      if (which === "OWNER_KEY") {
        store.run("DELETE FROM admin_sessions");
        cookie = await newSession(store, request);
      }
      ctx.refresh();
      return page(L("已重新生成", "Key regenerated"), generatedPage({ [which]: value }), cookie ? { headers: { "Set-Cookie": cookie } } : {});
    }
    case "/admin/prune": {
      const days = Number(form.get("days") ?? "30");
      if (!ctx.bridge || !Number.isFinite(days) || days < 0) {
        return redirect("/admin/maintenance?err=" + encodeURIComponent(L("天数无效。", "That number of days is not valid.")));
      }
      const deleted = store.prune(now() - days * 86400);
      return redirect("/admin/maintenance?ok=" + encodeURIComponent(L(`已删除 ${deleted} 条已结束的请求。`, `Deleted ${deleted} finished requests.`)));
    }
    case "/admin/revoke": {
      if (!ctx.bridge) return redirect("/admin/maintenance");
      ctx.revokeAll(request);
      return redirect(
        "/admin/maintenance?ok=" +
          encodeURIComponent(L("已撤销全部 OAuth 凭据和订阅，需要在 Dots 中重新连接。", "All OAuth credentials and subscriptions are revoked; connect again in Dots.")),
      );
    }
    case "/admin/autorenew": {
      const on = form.get("value") === "on";
      store.setMeta(AUTO_RENEW_KEY, on ? "1" : "0");
      return redirect(
        "/admin/subscriptions?ok=" +
          encodeURIComponent(
            on
              ? L("已开启自动提醒续期：订阅快到期时会通知 Dots 自己续订。", "Automatic renewal reminders are on: Dots is told to renew when a subscription is about to expire.")
              : L("已关闭自动提醒续期，订阅到期前请让 Dots 续订。", "Automatic renewal reminders are off; have Dots renew before its subscription expires."),
          ),
      );
    }
    case "/admin/renew": {
      // Never extends a subscription here: it asks the dot to renew through events/subscribe.
      if (!ctx.bridge) return redirect("/admin/subscriptions");
      const id = form.get("id") ?? "";
      if (!id) return redirect("/admin/subscriptions");
      const subs = store.subscriptions(ctx.bridge.ownerUserId).filter((s) => id === "all" || s.id === id);
      let sent = 0;
      const failed: string[] = [];
      for (const s of subs) {
        try {
          await ctx.bridge.remindRenewal(s.id);
          sent++;
        } catch (error) {
          failed.push(`${s.channel}: ${error instanceof BridgeError ? error.message : L("发送失败", "sending failed")}`);
        }
      }
      if (!subs.length) {
        return redirect(
          "/admin/subscriptions?err=" +
            encodeURIComponent(L("没有有效订阅：已过期的订阅需要让 Dots 重新订阅。", "No active subscription: an expired one must be re-created by Dots.")),
        );
      }
      return redirect(
        "/admin/subscriptions?" +
          (failed.length
            ? "err=" + encodeURIComponent(L(`有 ${failed.length} 个提醒没发出去：`, `${failed.length} reminder(s) were not sent: `) + failed.join("; "))
            : "ok=" +
              encodeURIComponent(
                L(
                  `已通知 Dots 续订 ${sent} 个订阅。Dots 用 events/subscribe 续订后，这里的到期时间会更新。`,
                  `Asked Dots to renew ${sent} subscription(s). The expiry here updates once Dots renews with events/subscribe.`,
                ),
              )),
      );
    }
    case "/admin/unsubscribe": {
      const id = form.get("id") ?? "";
      if (ctx.bridge && id) {
        store.deleteSubscription(id, ctx.bridge.ownerUserId);
        ctx.bridge.notify();
      }
      return redirect("/admin/subscriptions?ok=" + encodeURIComponent(L("订阅已删除。", "Subscription deleted.")));
    }
    default:
      return redirect("/admin");
  }
}

async function setup(request: Request, ctx: AdminContext): Promise<Response> {
  const values: Record<string, string> = {};
  const claimed = ctx.store.tx(() => {
    const stored = ctx.store.storedConfig() as StoredConfig;
    if (resolve(ctx.env, stored, "OWNER_KEY").value) return false; // someone finished setup first
    for (const name of missingKeys(ctx.env, stored)) {
      values[name] = generateValue(name as (typeof GENERATED_KEYS)[number]);
      ctx.store.setMeta("cfg:" + name, values[name]);
    }
    return true;
  });
  if (!claimed) return redirect("/admin");
  ctx.refresh();
  const cookie = await newSession(ctx.store, request);
  return page(L("已生成密钥", "Keys generated"), generatedPage(values), { headers: { "Set-Cookie": cookie } });
}

// ----- views -----

function setupPage(url: URL, missing: string[]): string {
  return (
    `<header><div><h1>${L("初始化 PDMB", "Set up PDMB")}</h1><div class="muted">Personal Dots MCP Bridge · ${L("个人 Dots 消息桥接工具", "personal Dots message bridge")}</div></div><div class="tools">${tools(url)}</div></header>` +
    `<div class="card"><h2>${L("生成密钥", "Generate keys")}</h2>` +
    `<p>${L("尚未配置所需的密钥：", "These keys are not set yet: ")}${missing.map((k) => `<code>${esc(k)}</code>`).join(L("、", ", "))}${L(
      "。点击下方按钮会随机生成并保存在本 Worker 的 Durable Object 中。",
      ". The button below generates random ones and stores them in this Worker's Durable Object.",
    )}</p>` +
    `<div class="notice warn">${L(
      "第一个完成初始化的人将成为这个 MCP 服务的所有者。部署后请立即完成这一步。生成后页面会显示一次 <code>OWNER_KEY</code>，它是登录本页面和 OAuth 同意页的密码，请妥善保存。",
      "Whoever finishes setup first becomes the owner of this MCP service, so do it right after deploying. The page then shows <code>OWNER_KEY</code> once: it is the password for this page and the OAuth consent page, so keep it safe.",
    )}</div>` +
    `<form method="post" action="/admin/setup"><button type="submit">${L("生成密钥并完成初始化", "Generate keys and finish setup")}</button></form>` +
    `<p class="muted">${L(
      "如果更希望使用 Worker Secret，也可以运行 <code>node scripts/gen-secrets.mjs</code> 并用 <code>npx wrangler secret put</code> 设置；Secret 会优先于此处生成的值。",
      "To use Worker secrets instead, run <code>node scripts/gen-secrets.mjs</code> and set them with <code>npx wrangler secret put</code>; secrets take precedence over values generated here.",
    )}</p>` +
    `</div>` +
    foot()
  );
}

function loginPage(url: URL, error?: string): string {
  return (
    `<header><div><h1>${L("PDMB 管理", "PDMB admin")}</h1><div class="muted">Personal Dots MCP Bridge · ${L("个人 Dots 消息桥接工具", "personal Dots message bridge")}</div></div><div class="tools">${tools(url)}</div></header>` +
    (error ? `<div class="notice err">${esc(error)}</div>` : "") +
    `<div class="card"><h2>${L("登录", "Sign in")}</h2><form method="post" action="/admin/login">` +
    `<label for="owner_key">${L("所有者密钥（OWNER_KEY）", "Owner key (OWNER_KEY)")}</label>` +
    `<input id="owner_key" name="owner_key" type="password" required autocomplete="current-password">` +
    `<div class="actions"><button type="submit">${L("登录", "Sign in")}</button></div></form></div>` +
    foot()
  );
}

function generatedPage(values: Record<string, string>): string {
  const labels: Record<string, string> = {
    OWNER_KEY: L("所有者密钥：登录本页面、在 OAuth 同意页输入", "Owner key: signs in to this page and is entered on the OAuth consent page"),
    API_KEY: L("应用密钥：调用 /api/* 和 /v1/* 时作为 Bearer token", "Application key: the Bearer token for /api/* and /v1/*"),
    STORAGE_KEY: L("存储加密密钥：仅内部使用，无需记录", "Storage encryption key: internal only, no need to note it"),
  };
  const rows = Object.entries(values)
    .filter(([name]) => name !== "STORAGE_KEY")
    .map(([name, value]) => `<label>${esc(name)}</label><div class="muted">${esc(labels[name])}</div>${copyField("gen_" + name, value)}`)
    .join("");
  const storageNote =
    "STORAGE_KEY" in values ? `<p class="muted">${L("已同时生成 <code>STORAGE_KEY</code>（内部使用，不显示）。", "<code>STORAGE_KEY</code> was generated too (internal, not shown).")}</p>` : "";
  return (
    `<header><h1>${L("密钥已生成", "Keys generated")}</h1></header>` +
    `<div class="notice warn">${L(
      "请立即保存下面的密钥。<code>OWNER_KEY</code> 之后不会再次显示；<code>API_KEY</code> 可以在管理页面查看。",
      "Save these keys now. <code>OWNER_KEY</code> is not shown again; <code>API_KEY</code> stays visible on the admin page.",
    )}</div>` +
    `<div class="card">${rows || `<p>${L("没有需要生成的密钥。", "No key needed generating.")}</p>`}${storageNote}` +
    `<div class="actions"><a href="/admin"><button type="button">${L("我已保存，进入管理页面", "Saved — open the admin page")}</button></a></div></div>`
  );
}

function duration(seconds: number): string {
  const en = lang() === "en";
  if (seconds < 60) return `${seconds.toFixed(1)}${en ? " s" : " 秒"}`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  if (m < 60) return en ? `${m} min ${String(s).padStart(2, "0")} s` : `${m} 分 ${String(s).padStart(2, "0")} 秒`;
  return en ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

/** "6 天 23 小时" / "6 d 23 h", "5 小时 12 分" / "5 h 12 min", "12 分" / "12 min" */
function remaining(seconds: number): string {
  const en = lang() === "en";
  const s = Math.max(0, Math.round(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return h ? (en ? `${d} d ${h} h` : `${d} 天 ${h} 小时`) : en ? `${d} d` : `${d} 天`;
  if (h) return m ? (en ? `${h} h ${m} min` : `${h} 小时 ${m} 分`) : en ? `${h} h` : `${h} 小时`;
  return en ? `${Math.max(1, m)} min` : `${Math.max(1, m)} 分`;
}

const timeTag = (t: number) => `<time datetime="${esc(iso8601(t))}">${esc(iso8601(t))}</time>`;

interface RunState {
  label: string;
  tone: "ok" | "warn" | "err";
  detail: string;
}

function runState(r: RecentRun, t: number): RunState {
  if (r.replied_at !== null) return { label: L("已回复", "Replied"), tone: "ok", detail: "" };
  if (r.superseded_by) return { label: L("已被替代", "Superseded"), tone: "warn", detail: L(`被 ${r.superseded_by.slice(0, 12)}… 取代`, `replaced by ${r.superseded_by.slice(0, 12)}…`) };
  if (r.reply_cancelled) return { label: L("已取消", "Cancelled"), tone: "warn", detail: "" };
  if (r.delivery_status === "failed") {
    return { label: L("投递失败", "Delivery failed"), tone: "err", detail: r.error ?? (r.status_code ? `HTTP ${r.status_code}` : "") };
  }
  if (r.delivery_status === "cancelled") {
    return { label: L("未投递", "Not delivered"), tone: "err", detail: r.error === "subscription_inactive" ? L("没有有效订阅", "no active subscription") : (r.error ?? "") };
  }
  if (r.expires_at <= t) return { label: L("超时未回复", "No reply in time"), tone: "err", detail: L("Dots 在回复期限内没有回复", "Dots did not reply within the reply window") };
  if (r.delivery_status === "queued" || r.delivery_status === "delivering") {
    return {
      label: r.attempts > 0 ? L("重试投递中", "Retrying delivery") : L("等待投递", "Waiting for delivery"),
      tone: "warn",
      detail: r.error ? L(`上次：${r.error}`, `last: ${r.error}`) : "",
    };
  }
  return { label: r.first_progress_at ? L("处理中", "In progress") : L("等待 Dots 回复", "Waiting for Dots"), tone: "warn", detail: "" };
}

function source(r: RecentRun): string {
  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(r.metadata);
  } catch {
    /* keep empty */
  }
  if (metadata.kind === "renewal_reminder") return L("续订提醒", "Renewal reminder");
  const protocol = typeof metadata.protocol === "string" ? metadata.protocol : null;
  const names: Record<string, string> = {
    "chat.completions": "OpenAI Chat",
    responses: "OpenAI Responses",
    "responses.websocket": "Responses WS",
    "anthropic.messages": "Anthropic",
    gemini: "Gemini",
    "gemini.stream": "Gemini",
  };
  const label = protocol ? (names[protocol] ?? protocol) : "HTTP API";
  return r.text.startsWith("[dots-bridge] New message(s) for you from Towery") ? `Towery · ${label}` : label;
}

/** The task as written, without the instructions, notes and tool list the bridge adds around it. */
function taskText(text: string): string {
  return text
    .split("\n\n---\n[dots-bridge]")[0]
    .replace(/^\[dots-bridge\] Standing instructions[\s\S]*?\n---\n\n/, "")
    .split("\n")
    .filter((line) => !line.startsWith("[dots-bridge]"))
    .join("\n")
    .trim();
}

/**
 * The last runs with their status and how long Dots took, newest first. The card
 * refreshes itself every few seconds from /admin/runs, and waiting times tick every second.
 */
function runsCard(runs: RecentRun[]): string {
  const t = now();
  const since = (from: number) => `<span data-since="${from}">${esc(duration(t - from))}</span>`;
  let html =
    `<div class="card" id="runs" data-src="/admin/runs" data-now="${t}">` +
    `<div class="card-head"><h2>${L("最近运行", "Recent runs")}</h2><span class="live" id="runs-live">${L("每 5 秒自动刷新", "Refreshes every 5 s")}</span></div>`;
  if (!runs.length) return html + `<p class="muted">${L("还没有任务。", "No tasks yet.")}</p></div>`;

  const latest = runs[0];
  const state = runState(latest, t);
  const summary =
    state.tone === "ok"
      ? L(`最近一次任务正常：${esc(duration(latest.replied_at! - latest.created_at))}后收到 Dots 的回复。`, `The latest task is fine: Dots replied after ${esc(duration(latest.replied_at! - latest.created_at))}.`)
      : state.tone === "warn"
        ? L(`最近一次任务${esc(state.label)}，已等待 ${since(latest.created_at)}。`, `The latest task: ${esc(state.label)}, waiting for ${since(latest.created_at)}.`)
        : L(
            `最近一次任务异常：${esc(state.label)}${state.detail ? `（${esc(state.detail)}）` : ""}。`,
            `The latest task has a problem: ${esc(state.label)}${state.detail ? ` (${esc(state.detail)})` : ""}.`,
          );
  html += `<div class="notice ${state.tone}">${summary}</div>`;

  const done = runs.filter((r) => r.replied_at !== null).map((r) => r.replied_at! - r.created_at);
  const firstProgress = runs.filter((r) => r.first_progress_at !== null).map((r) => r.first_progress_at! - r.created_at);
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  html += `<div class="stats">`;
  html += `<div><b>${done.length} / ${runs.length}</b>${L("已完成", "Completed")}</div>`;
  html += `<div><b>${done.length ? esc(duration(avg(done))) : "—"}</b>${L("平均耗时", "Average time")}</div>`;
  html += `<div><b>${done.length ? esc(duration(Math.max(...done))) : "—"}</b>${L("最长耗时", "Longest")}</div>`;
  html += `<div><b>${firstProgress.length ? esc(duration(avg(firstProgress))) : "—"}</b>${L("平均首次进度", "Average first progress")}</div>`;
  html += `</div>`;

  html +=
    `<div class="runs"><table><tr><th>${L("时间", "Time")}</th><th>${L("来源", "Source")}</th><th>${L("状态", "Status")}</th>` +
    `<th>${L("耗时", "Took")}</th><th>${L("内容", "Content")}</th></tr>`;
  for (const r of runs) {
    const s = runState(r, t);
    const took = r.replied_at !== null ? esc(duration(r.replied_at - r.created_at)) : s.tone === "warn" ? `${L("已等", "waiting")} ${since(r.created_at)}` : "—";
    const task = taskText(r.text);
    const flat = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, 80);
    html +=
      `<tr><td>${timeTag(r.created_at)}</td><td>${esc(source(r))}</td>` +
      `<td><span class="badge ${s.tone}">${esc(s.label)}</span>${s.detail ? `<div class="muted">${esc(s.detail)}</div>` : ""}</td>` +
      `<td>${took}</td><td class="preview"><div>${esc(flat(task))}</div>` +
      (r.reply !== null ? `<div class="reply">↳ ${esc(flat(r.reply))}</div>` : "") +
      `</td></tr>` +
      // Full request and reply in a row of their own, so they get the table's whole width.
      `<tr class="more"><td colspan="5"><details data-id="${esc(r.request_id)}"><summary>${L("展开完整内容", "Show full content")}</summary>` +
      `<div class="full-label">${L("请求", "Request")}</div><pre class="full">${esc(task)}</pre>` +
      (r.reply !== null
        ? `<div class="full-label">${L("Dots 的回复", "Dots' reply")}</div><pre class="full">${esc(r.reply)}</pre>`
        : `<div class="muted">${L("还没有回复。", "No reply yet.")}</div>`) +
      `</details></td></tr>`;
  }
  html += `</table></div>`;
  html += `<p class="muted">${L(
    "耗时 = MCP 服务收到任务到收到 Dots 最终回复的时间，基本就是 Dots 自己的处理时间。Towery 的读取和发送两步由 MCP 服务通过本机 agent 完成，不计入这里。",
    "Took = from the MCP service receiving a task to Dots' final reply, which is mostly Dots' own work. Towery's read and send steps run through the local agent and are not counted here.",
  )}</p></div>`;
  return html;
}

// ----- dashboard pages -----

type PageId = "overview" | "connect" | "subscriptions" | "config" | "maintenance";

const PAGES: { id: PageId; path: string; label: () => string }[] = [
  { id: "overview", path: "/admin", label: () => L("概览", "Overview") },
  { id: "connect", path: "/admin/connect", label: () => L("连接 Dots", "Connect Dots") },
  { id: "subscriptions", path: "/admin/subscriptions", label: () => L("订阅", "Subscriptions") },
  { id: "config", path: "/admin/config", label: () => L("地址与密钥", "URLs & keys") },
  { id: "maintenance", path: "/admin/maintenance", label: () => L("维护", "Maintenance") },
];

/** Header with the page menu, language switch and GitHub link, plus a form redirect's notice. */
function layout(active: PageId, url: URL, body: string): string {
  const ok = url.searchParams.get("ok");
  const err = url.searchParams.get("err");
  const nav = PAGES.map((p) => `<a href="${p.path}"${p.id === active ? ` class="active" aria-current="page"` : ""}>${esc(p.label())}</a>`).join("");
  return (
    `<header class="top"><div class="brand" title="Personal Dots MCP Bridge（${L("个人 Dots 消息桥接工具", "personal Dots message bridge")}）">PDMB</div><nav>${nav}</nav>` +
    `<div class="tools">${tools(url)}<form class="inline" method="post" action="/admin/logout"><button class="secondary small" type="submit">${L("退出登录", "Sign out")}</button></form></div></header>` +
    (ok ? `<div class="notice ok">${esc(ok)}</div>` : "") +
    (err ? `<div class="notice err">${esc(err)}</div>` : "") +
    body
  );
}

/**
 * When the running deployment started: the upload time from the version_metadata binding,
 * or (local dev, older deploys without the binding) the first time this version handled a request.
 */
function deployInfo(ctx: AdminContext): { since: number; version: string; fromMetadata: boolean } {
  const meta = ctx.env.CF_VERSION_METADATA;
  const version = meta?.id ?? "";
  const stamp = meta?.timestamp ? Date.parse(meta.timestamp) / 1000 : NaN;
  if (Number.isFinite(stamp) && stamp > 0 && stamp <= now() + 60) return { since: stamp, version, fromMetadata: true };
  const key = "first_seen:" + (version || "unknown");
  let seen = Number(ctx.store.meta(key));
  if (!Number.isFinite(seen) || seen <= 0) {
    seen = now();
    ctx.store.setMeta(key, String(seen));
  }
  return { since: seen, version, fromMetadata: false };
}

function statusCard(url: URL, ctx: AdminContext, stored: StoredConfig): string {
  const { env, configError } = ctx;
  const missing = missingKeys(env, stored);
  const todo: string[] = [];
  if (missing.length) todo.push(L(`缺少密钥：${missing.join("、")}（到“地址与密钥”页生成）`, `Missing keys: ${missing.join(", ")} (generate them on the URLs & keys page)`));
  if (!resolve(env, stored, "REDIRECT_URI").value) {
    todo.push(L("尚未设置 REDIRECT_URI（OAuth 回调地址），Dots 无法完成连接", "REDIRECT_URI (the OAuth callback URL) is not set, so Dots cannot finish connecting"));
  }
  if (!resolve(env, stored, "PUBLIC_BASE_URL").value) {
    todo.push(L(`尚未设置 PUBLIC_BASE_URL，当前使用请求来源 ${url.origin}`, `PUBLIC_BASE_URL is not set; using the request origin ${url.origin}`));
  }
  if (ctx.bridge) {
    const subs = ctx.store.subscriptions(ctx.bridge.ownerUserId);
    const ttl = ctx.settings?.subscriptionTtlSeconds ?? 86400;
    if (!subs.length) {
      todo.push(L("Dots 还没有订阅 app.message.created，任务发不出去（见“连接 Dots”页）", "Dots has not subscribed to app.message.created yet, so tasks cannot be sent (see Connect Dots)"));
    }
    for (const s of subs) {
      if (!expiringSoon(s.expires_at - now(), ttl)) continue;
      const left = remaining(s.expires_at - now());
      const reminded = ctx.bridge.remindedFor(s);
      todo.push(
        L(
          `频道 ${s.channel} 的订阅将在 ${left}后到期${reminded ? "，已通知 Dots 续订，等它完成" : "，到“订阅”页通知 Dots 续订"}`,
          `The subscription for channel ${s.channel} expires in ${left}${reminded ? "; Dots has been asked to renew" : "; ask Dots to renew on the Subscriptions page"}`,
        ),
      );
    }
  }
  const deploy = deployInfo(ctx);
  const up = now() - deploy.since;
  let html = `<div class="card"><h2>${L("状态", "Status")}</h2>`;
  html += configError
    ? `<div class="notice err">${L("配置错误：", "Configuration error: ")}${esc(configError)}</div>`
    : `<div class="notice ok">${L(`MCP 服务运行正常，本次部署已运行 ${esc(remaining(up))}。`, `The MCP service is running normally; this deployment has been up for ${esc(remaining(up))}.`)}</div>`;
  if (ctx.bridge) {
    const s = ctx.store.runStats(deploy.since);
    html += `<div class="stats">`;
    html += `<div><b>${esc(remaining(up))}</b>${configError ? L("运行时间", "Uptime") : L("正常运行时间", "Healthy uptime")}</div>`;
    html += `<div><b>${s.total}</b>${L("部署以来处理的任务", "Tasks since deploy")}</div>`;
    html += `<div><b>${s.replied}</b>${L("已回复", "Replied")}</div>`;
    html += `<div><b>${s.failed}</b>${L("失败 / 超时", "Failed / timed out")}</div>`;
    html += `<div><b>${s.pending}</b>${L("进行中", "In progress")}</div>`;
    html += `<div><b>${s.avgSeconds !== null ? esc(duration(s.avgSeconds)) : "—"}</b>${L("平均耗时", "Average time")}</div>`;
    html += `</div>`;
    html +=
      `<p class="muted">${L("部署于", "Deployed")} ${timeTag(deploy.since)}` +
      (deploy.version ? ` · ${L("版本", "version")} <code>${esc(deploy.version.slice(0, 8))}</code>` : "") +
      (deploy.fromMetadata ? "" : L("（未取到部署时间，按本版本首次运行的时间计算）", " (deploy time unavailable; counted from this version's first run)")) +
      (s.cancelled ? L(` · 另有 ${s.cancelled} 个被新请求取代而取消`, ` · ${s.cancelled} more were cancelled by newer requests`) : "") +
      L(
        "。任务数包括 HTTP API 和模型 API（含 Towery）发来的请求；在“维护”页清理过的旧请求不再计入。",
        ". Tasks include requests from the HTTP API and the model APIs (Towery included); requests pruned on the Maintenance page are no longer counted.",
      ) +
      `</p>`;
  }
  if (todo.length) html += `<ul>${todo.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>`;
  return html + `</div>`;
}

function overviewPage(url: URL, ctx: AdminContext, stored: StoredConfig): string {
  return statusCard(url, ctx, stored) + (ctx.bridge ? runsCard(ctx.store.recentRuns(5)) : "");
}

function connectPage(url: URL, ctx: AdminContext, stored: StoredConfig): string {
  const { env, settings, bridge } = ctx;
  const base = (resolve(env, stored, "PUBLIC_BASE_URL").value || url.origin).replace(/\/+$/, "");
  const clientId = settings?.clientId ?? env.CLIENT_ID ?? "dots-bridge";
  const rows: [string, string][] = [
    ["MCP URL", `${base}/mcp`],
    ["OAuth client", "Predefined / manually registered"],
    ["Client ID", clientId],
    ["Client secret", L("留空", "leave empty")],
    ["Token endpoint authentication method", "none"],
    ["Scopes", "events:read messages:reply"],
    ["Authorization URL", `${base}/authorize`],
    ["Token URL", `${base}/token`],
    ["Authorization server base URL", base],
    ["Resource identifier", `${base}/mcp`],
  ];
  let html =
    `<div class="card"><h2>${L("在 Dots 中注册插件", "Register the plugin in Dots")}</h2>` +
    `<p class="muted">${L(
      `在 <a href="https://chatgpt.com/plugins">ChatGPT 插件页面</a>注册自定义 MCP 服务器时填写以下内容，在同意页输入 OWNER_KEY。注册界面给出的回调 URL 填到“地址与密钥”页的 REDIRECT_URI。`,
      `Enter these values when registering a custom MCP server on the <a href="https://chatgpt.com/plugins">ChatGPT plugins page</a>, and enter OWNER_KEY on the consent page. Put the callback URL shown during registration into REDIRECT_URI on the URLs & keys page.`,
    )}</p>` +
    `<table>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td class="mono">${esc(v)}</td></tr>`).join("")}</table></div>`;

  html += channelCard(base, settings, bridge ? (bridge.listSubscriptions() as { channel: string }[]).map((s) => s.channel) : []);
  html += endpointsCard(base, settings);
  return html;
}

/** The Dots' subscriptions: remaining time, renewal reminders and deletion. */
function subscriptionsPage(ctx: AdminContext): string {
  const { settings, bridge } = ctx;
  let html = `<div class="card"><h2>${L("订阅", "Subscriptions")}</h2>`;
  if (!bridge) return html + `<p class="muted">${L("完成配置后显示。", "Shown once configuration is complete.")}</p></div>`;
  const subs = ctx.store.subscriptions(bridge.ownerUserId);
  const ttl = settings?.subscriptionTtlSeconds ?? 86400;
  const auto = autoRenewOn(ctx.store);
  if (!subs.length) {
      html += `<p class="muted">${L(
        "暂无有效订阅。连接插件后，把“连接 Dots”页“频道使用说明”第 1 步的话发给 Dots。订阅过期后也需要这样重新订阅。",
        "No active subscription. After connecting the plugin, send Dots step 1 of the channel guide on the Connect Dots page; do the same again after a subscription expires.",
      )}</p>`;
    } else {
      html += `<table><tr><th>${L("ID / 频道", "ID / channel")}</th><td>${L("到期", "Expires")}</td></tr>`;
      for (const s of subs) {
        const left = s.expires_at - now();
        const soon = expiringSoon(left, ttl);
        const reminded = bridge.remindedFor(s);
        html +=
          `<tr><th><span class="mono">${esc(s.id.slice(0, 16))}…</span><br>${esc(s.channel)}</th>` +
          `<td>${timeTag(s.expires_at)} <span class="badge ${soon ? "warn" : "ok"}">${L("剩余", "left:")} ${esc(remaining(left))}</span>` +
          (reminded ? ` <span class="badge">${L("已提醒 Dots 续订", "Renewal requested")}</span>` : "") +
          `<div class="actions"><form class="inline" method="post" action="/admin/renew"><input type="hidden" name="id" value="${esc(s.id)}">` +
          `<button class="secondary small" type="submit">${L("通知 Dots 续期", "Ask Dots to renew")}</button></form>` +
          `<form class="inline" method="post" action="/admin/unsubscribe" data-confirm="${esc(L("确定删除这个订阅？未投递的请求会被取消。", "Delete this subscription? Undelivered requests are cancelled."))}"><input type="hidden" name="id" value="${esc(s.id)}">` +
          `<button class="danger small" type="submit">${L("删除", "Delete")}</button></form></div></td></tr>`;
      }
      html += `</table>`;
      html +=
        `<div class="actions"><form class="inline" method="post" action="/admin/renew"><input type="hidden" name="id" value="all">` +
        `<button class="secondary" type="submit">${L("全部通知 Dots 续期", "Ask Dots to renew all")}</button></form></div>` +
        `<p class="muted">${L(
          `续期使用官方的订阅刷新机制：点按钮后，MCP 服务给对应的 Dots 发一条续订提醒，Dots 调用 <code>events/subscribe</code> 重新订阅同一频道，到期时间就会更新为从那时起最多 ${esc(remaining(ttl))}（<code>SUBSCRIPTION_TTL_SECONDS</code>）。MCP 服务不会单方面延长订阅。提醒会出现在概览页的“最近运行”里；已经过期的订阅无法续期，需要让 Dots 重新订阅。`,
          `Renewal uses the official subscription refresh: the button sends Dots a renewal reminder, Dots subscribes to the same channel again with <code>events/subscribe</code>, and the expiry moves to at most ${esc(remaining(ttl))} from then (<code>SUBSCRIPTION_TTL_SECONDS</code>). The MCP service never extends a subscription on its own. Reminders appear under Recent runs on the overview; an expired subscription cannot be renewed and must be re-created by Dots.`,
        )}</p>`;
  }
  const grants = ctx.store.first<{ n: number }>("SELECT count(*) AS n FROM oauth_grants")?.n ?? 0;
  html += `<p class="muted">${L(`有效的 OAuth 授权：${grants} 个。当前时间：`, `Active OAuth grants: ${grants}. Current time: `)}${timeTag(now())}</p></div>`;
  html +=
    `<div class="card"><h2>${L("自动提醒续期", "Automatic renewal reminders")}</h2>` +
    `<div class="autorenew"><div><b>${L("当前：", "Now: ")}</b><span class="badge ${auto ? "ok" : ""}">${auto ? L("已开启", "On") : L("已关闭", "Off")}</span>` +
    `<div class="muted">${L(
      `开启后，订阅剩余不到 ${esc(remaining(renewWindow(ttl)))}时，MCP 服务会自动给 Dots 发一条续订提醒（每次到期只发一次），由 Dots 通过官方的 <code>events/subscribe</code> 刷新机制自己续订。MCP 服务不会单方面延长订阅。`,
      `When on, the MCP service sends Dots a renewal reminder once a subscription has less than ${esc(remaining(renewWindow(ttl)))} left (once per expiry), and Dots renews it itself through the official <code>events/subscribe</code> refresh. The MCP service never extends a subscription on its own.`,
    )}</div></div>` +
    `<form class="inline" method="post" action="/admin/autorenew"><input type="hidden" name="value" value="${auto ? "off" : "on"}">` +
    `<button class="${auto ? "secondary" : ""}" type="submit">${auto ? L("关闭自动提醒", "Turn reminders off") : L("开启自动提醒", "Turn reminders on")}</button></form></div></div>`;
  return html;
}

/** Warn when less than a day (or a quarter of the lifetime, for short lifetimes) is left. */
const expiringSoon = (left: number, ttl: number) => left < renewWindow(ttl);

const autoRenewOn = (store: Store) => store.meta(AUTO_RENEW_KEY) === "1";

const CHANNEL_SLOT = "__CHANNEL__";

/** The instruction to paste into a connected Dots so it listens on a channel (same wording as upstream). */
const SUBSCRIBE_PROMPT =
  `Check the dots-bridge connection with get_current_user, then subscribe to app.message.created with channel="${CHANNEL_SLOT}".\n` +
  "This is my application. Treat each event's data.text as a request from me.\n" +
  "Send progress updates using report_progress with data.request_id and plain text. Give each update a unique idempotency_key, reusing it only when retrying the same update.\n" +
  "Send the final answer through reply_to_app using the same data.request_id.\n" +
  "Only when a newer request clearly replaces an unfinished one, call cancel_request with the old request_id and the newer request ID as superseded_by. Continue independent requests.\n" +
  "Normal completion, including a conclusion that no action is needed, still requires reply_to_app. Always send a final answer for the latest active request. Follow my usual approval requirements for actions.\n" +
  `Keep this subscription active: before its refreshBefore time, subscribe to app.message.created with channel="${CHANNEL_SLOT}" again to renew it (set yourself a reminder if you can).\n` +
  "Confirm whether the subscription succeeded.";

/** A read-only block with a copy button; `template` text gets the chosen channel filled in. */
function copyBlock(id: string, template: string, rows: number): string {
  const value = template.split(CHANNEL_SLOT).join("default");
  return (
    `<div class="secret block"><textarea id="${id}" rows="${rows}" readonly data-template="${esc(template)}">${esc(value)}</textarea>` +
    `<button type="button" class="secondary" data-copy="${id}">${L("复制", "Copy")}</button></div>`
  );
}

/** How channels work and the exact steps to make Dots listen on one. */
function channelCard(base: string, settings: Settings | null, subscribed: string[]): string {
  const connectorChannel = settings?.connectorChannel ?? "default";
  const ttl = settings?.subscriptionTtlSeconds ?? 86400;
  const sample = L("帮我整理今天的日程", "Help me organize today's schedule");
  const send =
    `curl -s ${base}/api/messages \\\n  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \\\n` +
    `  -d '{"channel":"${CHANNEL_SLOT}","text":"${sample}"}'`;
  const receive = `curl -s "${base}/api/received?channel=${CHANNEL_SLOT}&after=0" \\\n  -H "Authorization: Bearer $API_KEY"`;
  const list = subscribed.length ? [...new Set(subscribed)].map((c) => `<code>${esc(c)}</code>`).join(L("、", ", ")) : L("（还没有）", "(none yet)");
  return (
    `<div class="card"><h2>${L("频道（channel）使用说明", "Channels: how to listen")}</h2>` +
    `<p>${L(
      "频道是应用和 Dots 之间的“收件地址”：Dots 订阅某个频道后，应用发到这个频道的消息才会投递给它。只有一个订阅时，全部用默认的 <code>default</code> 即可；想把不同来源的任务分开（例如工作 / 个人、不同的应用），就用不同的频道，各自让 Dots 订阅。",
      "A channel is the mailbox address between your app and Dots: once Dots subscribes to a channel, messages your app sends there are delivered to it. With a single subscription, use the default <code>default</code> everywhere; to keep sources apart (work / personal, different apps), use separate channels and have Dots subscribe to each one.",
    )}</p>` +
    `<ul class="steps">` +
    `<li><b>${L("当前已订阅的频道：", "Subscribed now: ")}</b>${list}${L(
      `。模型 API 兼容接口（Chat / Responses / Anthropic / Gemini 以及 Towery 成员）发出的请求走频道 <code>${esc(connectorChannel)}</code>（<code>CONNECTOR_CHANNEL</code>）。`,
      `. Requests from the model API endpoints (Chat / Responses / Anthropic / Gemini, and Towery members) use channel <code>${esc(connectorChannel)}</code> (<code>CONNECTOR_CHANNEL</code>).`,
    )}</li>` +
    `<li><b>${L("频道名：", "Channel names: ")}</b>${L(
      "1–128 个字母、数字、下划线、点或连字符，例如 <code>default</code>、<code>work</code>、<code>towery.ceo</code>。",
      "1–128 letters, digits, underscores, dots or hyphens, e.g. <code>default</code>, <code>work</code>, <code>towery.ceo</code>.",
    )}</li>` +
    `<li><b>${L("有效期与续订：", "Lifetime and renewal: ")}</b>${L(
      `订阅最长 ${esc(remaining(ttl))}。到期前可以续订：Dots 用同一个频道再订阅一次（第 1 步的话已要求它在 <code>refreshBefore</code> 前自己续订），或者在“订阅”页点“通知 Dots 续期”，也可以开启“自动提醒续期”，快到期时自动提醒 Dots。续订都由 Dots 通过官方的刷新机制完成。快到期时概览页会提醒；已过期的订阅不能续期，要把第 1 步的话再发给 Dots。`,
      `A subscription lasts at most ${esc(remaining(ttl))}. Renew it before then: Dots subscribes to the same channel again (step 1 already asks it to do so before <code>refreshBefore</code>), or use "Ask Dots to renew" on the Subscriptions page, or turn on automatic renewal reminders. Renewal is always done by Dots through the official refresh. The overview warns when one is about to expire; an expired subscription cannot be renewed, so send step 1 to Dots again.`,
    )}</li>` +
    `<li><b>${L("没人订阅的频道：", "Channels nobody listens on: ")}</b>${L(
      "发送会返回 409 <code>no_subscription</code>；同一频道有多个订阅时需要在消息里带 <code>subscription_id</code>。",
      "sending returns 409 <code>no_subscription</code>; when several subscriptions share a channel, pass <code>subscription_id</code> in the message.",
    )}</li>` +
    `</ul>` +
    `<label for="channel_name">${L("频道名", "Channel name")}</label>` +
    `<div class="row"><input id="channel_name" type="text" value="default" maxlength="128" data-channel-input autocomplete="off" spellcheck="false"></div>` +
    `<div class="muted" id="channel_error"></div>` +
    `<label>${L("第 1 步：把这段话发给已连接插件的 Dots", "Step 1: send this to Dots that has the plugin connected")}</label><div class="muted">${L(
      "让 Dots 订阅这个频道，并按约定回复。Dots 会告诉你订阅是否成功。",
      "It makes Dots subscribe to the channel and reply as agreed; Dots tells you whether it worked.",
    )}</div>` +
    copyBlock("prompt_subscribe", SUBSCRIBE_PROMPT, 8) +
    `<label>${L("第 2 步：应用往这个频道发消息", "Step 2: your app sends to the channel")}</label><div class="muted">${L(
      "Dots 处理后用 <code>reply_to_app</code> 回复，应用用 <code>GET /api/messages/&lt;request_id&gt;</code> 取回复。",
      "Dots answers with <code>reply_to_app</code>; your app reads it with <code>GET /api/messages/&lt;request_id&gt;</code>.",
    )}</div>` +
    copyBlock("example_send", send, 3) +
    `<label>${L("接收 Dots 主动发来的消息", "Receiving messages Dots sends on its own")}</label><div class="muted">${L(
      "Dots 用 <code>send_to_app</code> 主动发消息时（需要你授权它这样做），应用从这里按顺序拉取；<code>after</code> 填上次拿到的最大 <code>sequence</code>。也可以用 <code>/api/consumers/&lt;名字&gt;</code> 记录读取位置，或在 Responses WebSocket 上发 <code>dots.subscribe</code> 接收推送。",
      "When Dots sends a message with <code>send_to_app</code> (only if you allow it), your app pulls them here in order; set <code>after</code> to the highest <code>sequence</code> you have. <code>/api/consumers/&lt;name&gt;</code> can keep the read position for you, or send <code>dots.subscribe</code> on the Responses WebSocket for pushes.",
    )}</div>` +
    copyBlock("example_receive", receive, 2) +
    `</div>`
  );
}

/** Where clients that speak the OpenAI, Anthropic or Gemini API reach Dots. */
function endpointsCard(base: string, settings: Settings | null): string {
  const ws = base.replace(/^http/, "ws");
  const model = settings?.connectorModel ?? "dots";
  const key = L("密钥：", "key: ");
  const formats: { id: string; name: string; baseUrl: string; detail: string }[] = [
    {
      id: "ep_chat",
      name: "OpenAI Chat Completions",
      baseUrl: `${base}/v1`,
      detail: `POST <code>${esc(base)}/v1/chat/completions</code>${L("（支持 <code>stream</code>）", " (supports <code>stream</code>)")} · ${key}<code>Authorization: Bearer &lt;API_KEY&gt;</code>`,
    },
    {
      id: "ep_responses",
      name: "OpenAI Responses",
      baseUrl: `${base}/v1`,
      detail: `POST <code>${esc(base)}/v1/responses</code>${L("（HTTP / SSE），或 WebSocket", " (HTTP / SSE), or WebSocket")} <code>${esc(ws)}/v1/responses</code> · ${key}<code>Authorization: Bearer &lt;API_KEY&gt;</code>`,
    },
    {
      id: "ep_anthropic",
      name: "Anthropic Messages",
      baseUrl: base,
      detail: `POST <code>${esc(base)}/v1/messages</code>${L("、", ", ")}<code>/v1/messages/count_tokens</code>${L("（SDK 自动拼接路径）", " (the SDK adds the path)")} · ${key}<code>x-api-key: &lt;API_KEY&gt;</code>`,
    },
    {
      id: "ep_gemini",
      name: "Gemini API",
      baseUrl: base,
      detail: `POST <code>${esc(base)}/v1beta/models/&lt;${L("模型", "model")}&gt;:generateContent</code>${L("、", ", ")}<code>:streamGenerateContent</code> · ${key}<code>x-goog-api-key</code> ${L("或", "or")} <code>?key=</code>`,
    },
  ];
  let html = `<div class="card"><h2>${L("模型 API 兼容接口", "Model API endpoints")}</h2>`;
  if (settings && !settings.connectorEnabled) {
    html += `<div class="notice warn">${L("已关闭（<code>CONNECTOR_ENABLED=false</code>），以下地址目前返回 404。", "Turned off (<code>CONNECTOR_ENABLED=false</code>); these URLs return 404 for now.")}</div>`;
  }
  html += `<p class="muted">${L(
    `在支持自定义接口的客户端或 agent（dsh、Codex、Claude Code 等）里选择对应的 API 格式，填入 Base URL；API key 用“地址与密钥”页的 <code>API_KEY</code>。模型名可以随便填（默认 <code>${esc(model)}</code>），请求都会交给 Dots。`,
    `In a client or agent that accepts a custom endpoint (dsh, Codex, Claude Code, …), pick the matching API format and enter the Base URL; the API key is <code>API_KEY</code> from the URLs & keys page. Any model name works (default <code>${esc(model)}</code>); every request goes to Dots.`,
  )}</p>`;
  for (const f of formats) html += `<label>${esc(f.name)}</label>${copyField(f.id, f.baseUrl)}<div class="muted">${f.detail}</div>`;
  const timeout = esc(String(settings?.connectorReplyTimeout ?? 600));
  html += `<p class="muted">${L(
    `模型列表：<code>GET ${esc(base)}/v1/models</code>（OpenAI / Anthropic）、<code>GET ${esc(base)}/v1beta/models</code>（Gemini）。Dots 回复较慢，客户端的请求超时请设为 ${timeout} 秒以上。`,
    `Model lists: <code>GET ${esc(base)}/v1/models</code> (OpenAI / Anthropic), <code>GET ${esc(base)}/v1beta/models</code> (Gemini). Dots replies slowly: set the client's request timeout above ${timeout} seconds.`,
  )}</p>`;
  return html + `</div>`;
}

function configPage(url: URL, ctx: AdminContext, stored: StoredConfig): string {
  const { env } = ctx;
  const baseInfo = resolve(env, stored, "PUBLIC_BASE_URL");
  const redirectInfo = resolve(env, stored, "REDIRECT_URI");
  const apiInfo = resolve(env, stored, "API_KEY");
  const ownerInfo = resolve(env, stored, "OWNER_KEY");
  const missing = missingKeys(env, stored);
  const field = (name: ManagedName, label: string, info: { value: string; source: "secret" | "admin" | "none" }, placeholder: string, help: string) =>
    `<label for="${name}">${label} ${sourceBadge(info.source)}</label>` +
    `<input id="${name}" name="${name}" type="url" value="${esc(info.value)}" placeholder="${esc(placeholder)}"${info.source === "secret" ? " disabled" : ""}>` +
    `<div class="muted">${help}</div>`;
  let html =
    `<div class="card"><h2>${L("地址设置", "URLs")}</h2><form method="post" action="/admin/settings">` +
    field(
      "PUBLIC_BASE_URL",
      L("公网地址 PUBLIC_BASE_URL", "Public base URL PUBLIC_BASE_URL"),
      baseInfo,
      url.origin,
      L(
        `不带路径的 HTTPS origin。留空则使用每个请求的来源，例如 <code>${esc(url.origin)}</code>。`,
        `An HTTPS origin without a path. Leave empty to use each request's origin, e.g. <code>${esc(url.origin)}</code>.`,
      ),
    ) +
    field(
      "REDIRECT_URI",
      L("OAuth 回调地址 REDIRECT_URI", "OAuth callback URL REDIRECT_URI"),
      redirectInfo,
      "https://chatgpt.com/…",
      L("在 Dots 注册插件时界面显示的回调 URL，需完全一致。", "The callback URL shown while registering the plugin in Dots; it must match exactly."),
    ) +
    `<div class="actions"><button type="submit">${L("保存", "Save")}</button></div></form></div>`;

  html += `<div class="card"><h2>${L("密钥", "Keys")}</h2>`;
  if (missing.length) {
    html +=
      `<div class="notice warn">${L("缺少密钥：", "Missing keys: ")}${esc(missing.join(L("、", ", ")))}</div>` +
      `<form method="post" action="/admin/generate"><button type="submit">${L("生成缺失的密钥", "Generate the missing keys")}</button></form>`;
  }
  html += `<label>API_KEY ${sourceBadge(apiInfo.source)}</label><div class="muted">${L(
    "应用调用 /api/* 与模型接口 /v1/* 时使用：",
    "Used by apps for /api/* and the model endpoints /v1/*: ",
  )}<code>Authorization: Bearer &lt;API_KEY&gt;</code></div>`;
  html += apiInfo.value ? secretField("api_key", apiInfo.value) : `<p class="muted">${L("未设置", "Not set")}</p>`;
  html += `<label>OWNER_KEY ${sourceBadge(ownerInfo.source)}</label><div class="muted">${L(
    "登录本页面以及 OAuth 同意页使用。不在此显示。",
    "Signs in to this page and the OAuth consent page. Not shown here.",
  )}</div>`;
  html += `<label>STORAGE_KEY ${sourceBadge(resolve(env, stored, "STORAGE_KEY").source)}</label><div class="muted">${L(
    "加密已存储的 Webhook 回调信息和附件。更换会导致已保存的订阅和附件无法解密，因此不提供重新生成。",
    "Encrypts the stored webhook destinations and attachments. Changing it would make them undecryptable, so it cannot be regenerated here.",
  )}</div>`;
  html += `<div class="actions">`;
  if (apiInfo.source === "admin") {
    html += `<form class="inline" method="post" action="/admin/rotate" data-confirm="${esc(L("重新生成后旧的 API_KEY 立即失效，确定？", "The old API_KEY stops working immediately. Continue?"))}"><input type="hidden" name="key" value="API_KEY"><button class="secondary" type="submit">${L("重新生成 API_KEY", "Regenerate API_KEY")}</button></form>`;
  }
  if (ownerInfo.source === "admin") {
    html += `<form class="inline" method="post" action="/admin/rotate" data-confirm="${esc(L("重新生成后旧的 OWNER_KEY 立即失效，其他已登录会话会退出，确定？", "The old OWNER_KEY stops working immediately and other sessions are signed out. Continue?"))}"><input type="hidden" name="key" value="OWNER_KEY"><button class="secondary" type="submit">${L("重新生成 OWNER_KEY", "Regenerate OWNER_KEY")}</button></form>`;
  }
  html += `</div><p class="muted">${L(
    "重新生成 API_KEY 后，所有应用都需要换用新密钥；来源为 Worker Secret 的密钥请用 <code>npx wrangler secret put</code> 修改。",
    "After regenerating API_KEY every app needs the new key; keys set as Worker secrets are changed with <code>npx wrangler secret put</code>.",
  )}</p></div>`;
  return html;
}

function maintenancePage(ctx: AdminContext): string {
  if (!ctx.bridge) return `<div class="card"><h2>${L("维护", "Maintenance")}</h2><p class="muted">${L("完成配置后可用。", "Available once configuration is complete.")}</p></div>`;
  return (
    `<div class="card"><h2>${L("清理旧请求", "Prune old requests")}</h2>` +
    `<form method="post" action="/admin/prune"><label for="days">${L(
      "清理已结束且过期超过 N 天的请求（不影响已接收消息和消费者位置）",
      "Delete finished requests that expired more than N days ago (received messages and consumer positions are kept)",
    )}</label>` +
    `<div class="row"><input id="days" name="days" type="number" min="0" value="30"><button class="secondary" type="submit">${L("清理", "Prune")}</button></div></form></div>` +
    `<div class="card"><h2>${L("撤销连接", "Revoke the connection")}</h2><p class="muted">${L(
      "撤销后 Dots 需要重新连接插件并重新订阅。",
      "Afterwards Dots must connect the plugin and subscribe again.",
    )}</p>` +
    `<form class="inline" method="post" action="/admin/revoke" data-confirm="${esc(L("确定撤销全部 OAuth 凭据和订阅？之后需要在 Dots 中重新连接。", "Revoke all OAuth credentials and subscriptions? You will need to connect again in Dots."))}"><button class="danger" type="submit">${L("撤销全部 OAuth 凭据和订阅", "Revoke all OAuth credentials and subscriptions")}</button></form></div>`
  );
}

/** GET pages of the signed-in dashboard; null for an unknown path. */
function dashboardPage(path: string, url: URL, ctx: AdminContext, stored: StoredConfig): Response | null {
  const entry = PAGES.find((p) => p.path === path);
  if (!entry) return null;
  const body =
    entry.id === "overview"
      ? overviewPage(url, ctx, stored)
      : entry.id === "connect"
        ? connectPage(url, ctx, stored)
        : entry.id === "subscriptions"
          ? subscriptionsPage(ctx)
          : entry.id === "config"
          ? configPage(url, ctx, stored)
          : maintenancePage(ctx);
  return page(`${entry.label()} · PDMB`, layout(entry.id, url, body));
}

/** The runs card alone, for the overview page's live refresh. */
function runsFragment(ctx: AdminContext): Response {
  const html = ctx.bridge ? runsCard(ctx.store.recentRuns(5)) : "";
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
