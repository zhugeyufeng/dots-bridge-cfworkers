/**
 * Admin pages at /admin: first-run key generation, owner-key login, and a dashboard
 * for connection details, URLs, key rotation, subscriptions and maintenance.
 *
 * Keys generated here are stored in the Durable Object's SQLite database. Values set
 * as Worker secrets/vars always take precedence and are shown read-only.
 */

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
const SESSION_TTL = 12 * 3600;

export interface AdminContext {
  env: Env;
  store: Store;
  settings: Settings | null;
  bridge: DotsBridge | null;
  configError: string | null;
  refresh: () => { settings: Settings | null; bridge: DotsBridge | null; configError: string | null };
  revokeAll: (request: Request) => void;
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
header{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px}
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
.endpoints td{word-break:break-all}.endpoints th{width:26%}
.secret.block{align-items:flex-start}
.secret textarea{flex:1;min-width:0;resize:vertical;padding:8px 10px;border:1px solid var(--border);border-radius:7px;background:var(--bg);
color:var(--text);font:13px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace}
ul.steps{padding-left:20px;margin:8px 0}ul.steps li{margin:4px 0}
#channel_name{max-width:280px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
#channel_error{color:var(--danger)}
.autorenew{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 12px;margin-bottom:12px;
border:1px solid var(--border);border-radius:8px;background:var(--bg)}
.autorenew>div{flex:1;min-width:220px}@media (max-width:560px){header.top{gap:10px}nav{order:3;flex-basis:100%}}
`;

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
    t.textContent = d.toLocaleString("zh-CN", { hour12: false }) + " " + zoneAbbr(d);
    t.title = d.toLocaleString("zh-CN", { hour12: false, timeZoneName: "long" });
  }
}
localTimes(document);
// Same format as the server's duration()
function duration(s) {
  if (s < 60) return s.toFixed(1) + " 秒";
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  return m < 60 ? m + " 分 " + String(r).padStart(2, "0") + " 秒" : Math.floor(m / 60) + " 小时 " + (m % 60) + " 分";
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
    if (stamp) stamp.textContent = "每 5 秒自动刷新 · 更新于 " + new Date().toLocaleTimeString("zh-CN", { hour12: false }) + " " + zoneAbbr(new Date());
  } catch {
    if (live) { live.classList.add("stale"); live.textContent = "自动刷新失败，可能需要重新登录"; }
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
    if (error) error.textContent = ok ? "" : "频道名只能包含字母、数字、下划线、点或连字符（1–128 个）。";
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
    t.textContent = input.type === "password" ? "显示" : "隐藏";
  } else {
    try { await navigator.clipboard.writeText(input.value); t.textContent = "已复制"; }
    catch { input.type = "text"; input.select(); }
    setTimeout(() => (t.textContent = "复制"), 1500);
  }
});
`;

function page(title: string, body: string, init: ResponseInit & { headers?: Record<string, string> } = {}): Response {
  const nonce = tokenUrlsafe(16);
  const html =
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>` +
    `<style nonce="${nonce}">${STYLE}</style></head><body><main>${body}</main>` +
    `<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
  return new Response(html, {
    status: init.status ?? 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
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
    `<button type="button" class="secondary" data-reveal="${id}">${visible ? "隐藏" : "显示"}</button>` +
    `<button type="button" class="secondary" data-copy="${id}">复制</button></div>`
  );
}

function copyField(id: string, value: string): string {
  return `<div class="secret"><input id="${id}" type="text" value="${esc(value)}" readonly><button type="button" class="secondary" data-copy="${id}">复制</button></div>`;
}

function redirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store", ...headers } });
}

function sourceBadge(source: "secret" | "admin" | "none"): string {
  return `<span class="badge">${source === "secret" ? "Worker Secret / 变量" : source === "admin" ? "管理页面" : "未设置"}</span>`;
}

// ----- sessions -----

function cookieValue(request: Request): string {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return v.join("=");
  }
  return "";
}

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

export async function handleAdmin(request: Request, url: URL, ctx: AdminContext): Promise<Response> {
  const { env, store } = ctx;
  const stored = store.storedConfig() as StoredConfig;
  const path = url.pathname.replace(/\/+$/, "") || "/admin";
  const method = request.method;
  const ownerKey = resolve(env, stored, "OWNER_KEY").value;
  const unclaimed = !ownerKey;

  if (method === "POST") {
    const origin = request.headers.get("origin");
    if (origin !== url.origin) return page("请求被拒绝", `<div class="notice err">请求来源无效。</div>`, { status: 403 });
  } else if (method !== "GET") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  // First run: nobody owns this bridge yet. The first visitor generates the keys.
  if (unclaimed) {
    if (path === "/admin/setup" && method === "POST") return setup(request, ctx);
    return page("初始化 PDMB", setupPage(missingKeys(env, stored)));
  }

  if (path === "/admin/login" && method === "POST") {
    const form = await readForm(request);
    if (form && (await safeEqual(form.get("owner_key") ?? "", ownerKey))) {
      return redirect("/admin", { "Set-Cookie": await newSession(store, request) });
    }
    return page("登录", loginPage("所有者密钥不正确。"), { status: 403 });
  }

  if (!(await sessionValid(store, request))) {
    if (method === "POST") return redirect("/admin");
    return page("登录", loginPage());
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
      return redirect("/admin/config?ok=" + encodeURIComponent("设置已保存。"));
    }
    case "/admin/generate": {
      const missing = missingKeys(env, stored);
      const values: Record<string, string> = {};
      for (const name of missing) values[name] = generateValue(name as (typeof GENERATED_KEYS)[number]);
      store.setStoredConfig(values);
      ctx.refresh();
      return page("已生成密钥", generatedPage(values));
    }
    case "/admin/rotate": {
      const which = form.get("key");
      if (which !== "API_KEY" && which !== "OWNER_KEY") return redirect("/admin/config");
      if (resolve(env, {}, which).source === "secret") {
        return redirect("/admin/config?err=" + encodeURIComponent(`${which} 由 Worker Secret 设置，请用 wrangler secret put 修改。`));
      }
      const value = generateValue(which);
      store.setStoredConfig({ [which]: value });
      let cookie: string | undefined;
      if (which === "OWNER_KEY") {
        store.run("DELETE FROM admin_sessions");
        cookie = await newSession(store, request);
      }
      ctx.refresh();
      return page("已重新生成", generatedPage({ [which]: value }), cookie ? { headers: { "Set-Cookie": cookie } } : {});
    }
    case "/admin/prune": {
      const days = Number(form.get("days") ?? "30");
      if (!ctx.bridge || !Number.isFinite(days) || days < 0) return redirect("/admin/maintenance?err=" + encodeURIComponent("天数无效。"));
      const deleted = store.prune(now() - days * 86400);
      return redirect("/admin/maintenance?ok=" + encodeURIComponent(`已删除 ${deleted} 条已结束的请求。`));
    }
    case "/admin/revoke": {
      if (!ctx.bridge) return redirect("/admin/maintenance");
      ctx.revokeAll(request);
      return redirect("/admin/maintenance?ok=" + encodeURIComponent("已撤销全部 OAuth 凭据和订阅，需要在 dots 中重新连接。"));
    }
    case "/admin/autorenew": {
      const on = form.get("value") === "on";
      store.setMeta(AUTO_RENEW_KEY, on ? "1" : "0");
      // Turning it on renews anything already due right away (the Durable Object runs the
      // renewal check after this request) and keeps an alarm set for the next expiry.
      return redirect(
        "/admin/connect?ok=" +
          encodeURIComponent(on ? "已开启自动提醒续期：订阅快到期时会通知 dot 自己续订。" : "已关闭自动提醒续期，订阅到期前请让 dot 续订。"),
      );
    }
    case "/admin/renew": {
      // Never extends a subscription here: it asks the dot to renew through events/subscribe.
      if (!ctx.bridge) return redirect("/admin/connect");
      const id = form.get("id") ?? "";
      if (!id) return redirect("/admin/connect");
      const subs = store.subscriptions(ctx.bridge.ownerUserId).filter((s) => id === "all" || s.id === id);
      let sent = 0;
      const failed: string[] = [];
      for (const s of subs) {
        try {
          await ctx.bridge.remindRenewal(s.id);
          sent++;
        } catch (error) {
          failed.push(`${s.channel}：${error instanceof BridgeError ? error.message : "发送失败"}`);
        }
      }
      if (!subs.length) return redirect("/admin/connect?err=" + encodeURIComponent("没有有效订阅：已过期的订阅需要让 dot 重新订阅。"));
      return redirect(
        "/admin/connect?" +
          (failed.length
            ? "err=" + encodeURIComponent(`有 ${failed.length} 个提醒没发出去：${failed.join("；")}`)
            : "ok=" + encodeURIComponent(`已通知 dot 续订 ${sent} 个订阅。dot 用 events/subscribe 续订后，这里的到期时间会更新。`)),
      );
    }
    case "/admin/unsubscribe": {
      const id = form.get("id") ?? "";
      if (ctx.bridge && id) {
        store.deleteSubscription(id, ctx.bridge.ownerUserId);
        ctx.bridge.notify();
      }
      return redirect("/admin/connect?ok=" + encodeURIComponent("订阅已删除。"));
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
  return page("已生成密钥", generatedPage(values), { headers: { "Set-Cookie": cookie } });
}

// ----- views -----

function setupPage(missing: string[]): string {
  return (
    `<header><h1>初始化 PDMB</h1><div class="muted">Personal Dot MCP Bridge · 个人 Dot 消息桥接工具</div></header>` +
    `<div class="card"><h2>生成密钥</h2>` +
    `<p>尚未配置所需的密钥：${missing.map((k) => `<code>${esc(k)}</code>`).join("、")}。点击下方按钮会随机生成并保存在本 Worker 的 Durable Object 中。</p>` +
    `<div class="notice warn">第一个完成初始化的人将成为这个 MCP 服务的所有者。部署后请立即完成这一步。` +
    `生成后页面会显示一次 <code>OWNER_KEY</code>，它是登录本页面和 OAuth 同意页的密码，请妥善保存。</div>` +
    `<form method="post" action="/admin/setup"><button type="submit">生成密钥并完成初始化</button></form>` +
    `<p class="muted">如果更希望使用 Worker Secret，也可以运行 <code>node scripts/gen-secrets.mjs</code> 并用 <code>npx wrangler secret put</code> 设置；Secret 会优先于此处生成的值。</p>` +
    `</div>`
  );
}

function loginPage(error?: string): string {
  return (
    `<header><h1>PDMB 管理</h1><div class="muted">Personal Dot MCP Bridge · 个人 Dot 消息桥接工具</div></header>` +
    (error ? `<div class="notice err">${esc(error)}</div>` : "") +
    `<div class="card"><h2>登录</h2><form method="post" action="/admin/login">` +
    `<label for="owner_key">所有者密钥（OWNER_KEY）</label>` +
    `<input id="owner_key" name="owner_key" type="password" required autocomplete="current-password">` +
    `<div class="actions"><button type="submit">登录</button></div></form></div>`
  );
}

function generatedPage(values: Record<string, string>): string {
  const labels: Record<string, string> = {
    OWNER_KEY: "所有者密钥：登录本页面、在 OAuth 同意页输入",
    API_KEY: "应用密钥：调用 /api/* 和 /v1/* 时作为 Bearer token",
    STORAGE_KEY: "存储加密密钥：仅内部使用，无需记录",
  };
  const rows = Object.entries(values)
    .filter(([name]) => name !== "STORAGE_KEY")
    .map(([name, value]) => `<label>${esc(name)}</label><div class="muted">${esc(labels[name])}</div>${copyField("gen_" + name, value)}`)
    .join("");
  const storageNote = "STORAGE_KEY" in values ? `<p class="muted">已同时生成 <code>STORAGE_KEY</code>（内部使用，不显示）。</p>` : "";
  return (
    `<header><h1>密钥已生成</h1></header>` +
    `<div class="notice warn">请立即保存下面的密钥。<code>OWNER_KEY</code> 之后不会再次显示；<code>API_KEY</code> 可以在管理页面查看。</div>` +
    `<div class="card">${rows || "<p>没有需要生成的密钥。</p>"}${storageNote}` +
    `<div class="actions"><a href="/admin"><button type="button">我已保存，进入管理页面</button></a></div></div>`
  );
}

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)} 秒`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return m < 60 ? `${m} 分 ${String(s).padStart(2, "0")} 秒` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

const timeTag = (t: number) => `<time datetime="${esc(iso8601(t))}">${esc(iso8601(t))}</time>`;

interface RunState {
  label: string;
  tone: "ok" | "warn" | "err";
  detail: string;
}

function runState(r: RecentRun, t: number): RunState {
  if (r.replied_at !== null) return { label: "已回复", tone: "ok", detail: "" };
  if (r.superseded_by) return { label: "已被替代", tone: "warn", detail: `被 ${r.superseded_by.slice(0, 12)}… 取代` };
  if (r.reply_cancelled) return { label: "已取消", tone: "warn", detail: "" };
  if (r.delivery_status === "failed") return { label: "投递失败", tone: "err", detail: r.error ?? (r.status_code ? `HTTP ${r.status_code}` : "") };
  if (r.delivery_status === "cancelled") return { label: "未投递", tone: "err", detail: r.error === "subscription_inactive" ? "没有有效订阅" : (r.error ?? "") };
  if (r.expires_at <= t) return { label: "超时未回复", tone: "err", detail: "dots 在回复期限内没有回复" };
  if (r.delivery_status === "queued" || r.delivery_status === "delivering") {
    return { label: r.attempts > 0 ? "重试投递中" : "等待投递", tone: "warn", detail: r.error ? `上次：${r.error}` : "" };
  }
  return { label: r.first_progress_at ? "处理中" : "等待 dots 回复", tone: "warn", detail: "" };
}

function source(r: RecentRun): string {
  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(r.metadata);
  } catch {
    /* keep empty */
  }
  if (metadata.kind === "renewal_reminder") return "续订提醒";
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
 * The last runs with their status and how long dots took, newest first. The card refreshes
 * itself every few seconds from /admin/runs, and waiting times tick every second.
 */
function runsCard(runs: RecentRun[]): string {
  const t = now();
  const since = (from: number) => `<span data-since="${from}">${esc(duration(t - from))}</span>`;
  let html =
    `<div class="card" id="runs" data-src="/admin/runs" data-now="${t}">` +
    `<div class="card-head"><h2>最近运行</h2><span class="live" id="runs-live">每 5 秒自动刷新</span></div>`;
  if (!runs.length) return html + `<p class="muted">还没有任务。</p></div>`;

  const latest = runs[0];
  const state = runState(latest, t);
  const summary =
    state.tone === "ok"
      ? `最近一次任务正常：${esc(duration(latest.replied_at! - latest.created_at))}后收到 dots 的回复。`
      : state.tone === "warn"
        ? `最近一次任务${esc(state.label)}，已等待 ${since(latest.created_at)}。`
        : `最近一次任务异常：${esc(state.label)}${state.detail ? `（${esc(state.detail)}）` : ""}。`;
  html += `<div class="notice ${state.tone}">${summary}</div>`;

  const done = runs.filter((r) => r.replied_at !== null).map((r) => r.replied_at! - r.created_at);
  const firstProgress = runs.filter((r) => r.first_progress_at !== null).map((r) => r.first_progress_at! - r.created_at);
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  html += `<div class="stats">`;
  html += `<div><b>${done.length} / ${runs.length}</b>已完成</div>`;
  html += `<div><b>${done.length ? esc(duration(avg(done))) : "—"}</b>平均耗时</div>`;
  html += `<div><b>${done.length ? esc(duration(Math.max(...done))) : "—"}</b>最长耗时</div>`;
  html += `<div><b>${firstProgress.length ? esc(duration(avg(firstProgress))) : "—"}</b>平均首次进度</div>`;
  html += `</div>`;

  html += `<div class="runs"><table><tr><th>时间</th><th>来源</th><th>状态</th><th>耗时</th><th>内容</th></tr>`;
  for (const r of runs) {
    const s = runState(r, t);
    const took = r.replied_at !== null ? esc(duration(r.replied_at - r.created_at)) : s.tone === "warn" ? `已等 ${since(r.created_at)}` : "—";
    const task = taskText(r.text);
    const flat = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, 80);
    html +=
      `<tr><td>${timeTag(r.created_at)}</td><td>${esc(source(r))}</td>` +
      `<td><span class="badge ${s.tone}">${esc(s.label)}</span>${s.detail ? `<div class="muted">${esc(s.detail)}</div>` : ""}</td>` +
      `<td>${took}</td><td class="preview"><div>${esc(flat(task))}</div>` +
      (r.reply !== null ? `<div class="reply">↳ ${esc(flat(r.reply))}</div>` : "") +
      `</td></tr>` +
      // Full request and reply in a row of their own, so they get the table's whole width.
      `<tr class="more"><td colspan="5"><details data-id="${esc(r.request_id)}"><summary>展开完整内容</summary>` +
      `<div class="full-label">请求</div><pre class="full">${esc(task)}</pre>` +
      (r.reply !== null ? `<div class="full-label">dots 的回复</div><pre class="full">${esc(r.reply)}</pre>` : `<div class="muted">还没有回复。</div>`) +
      `</details></td></tr>`;
  }
  html += `</table></div>`;
  html += `<p class="muted">耗时 = MCP 服务收到任务到收到 dots 最终回复的时间，基本就是 dots 自己的处理时间。Towery 的读取和发送两步由 MCP 服务通过本机 agent 完成，不计入这里。</p></div>`;
  return html;
}

// ----- dashboard pages -----

type PageId = "overview" | "connect" | "config" | "maintenance";

export const PAGES: { id: PageId; path: string; label: string }[] = [
  { id: "overview", path: "/admin", label: "概览" },
  { id: "connect", path: "/admin/connect", label: "连接 dots" },
  { id: "config", path: "/admin/config", label: "地址与密钥" },
  { id: "maintenance", path: "/admin/maintenance", label: "维护" },
];

/** Header with the page menu, plus the ok/err notice a form redirect carried. */
function layout(active: PageId, url: URL, body: string): string {
  const ok = url.searchParams.get("ok");
  const err = url.searchParams.get("err");
  const nav = PAGES.map((p) => `<a href="${p.path}"${p.id === active ? ` class="active" aria-current="page"` : ""}>${esc(p.label)}</a>`).join("");
  return (
    `<header class="top"><div class="brand" title="Personal Dot MCP Bridge（个人 Dot 消息桥接工具）">PDMB</div><nav>${nav}</nav>` +
    `<form class="inline" method="post" action="/admin/logout"><button class="secondary small" type="submit">退出登录</button></form></header>` +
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
  if (missing.length) todo.push(`缺少密钥：${missing.join("、")}（到“地址与密钥”页生成）`);
  if (!resolve(env, stored, "REDIRECT_URI").value) todo.push("尚未设置 REDIRECT_URI（OAuth 回调地址），dots 无法完成连接");
  if (!resolve(env, stored, "PUBLIC_BASE_URL").value) todo.push(`尚未设置 PUBLIC_BASE_URL，当前使用请求来源 ${url.origin}`);
  if (ctx.bridge) {
    const subs = ctx.store.subscriptions(ctx.bridge.ownerUserId);
    const ttl = ctx.settings?.subscriptionTtlSeconds ?? 86400;
    if (!subs.length) todo.push("dots 还没有订阅 app.message.created，任务发不出去（见“连接 dots”页）");
    for (const s of subs) {
      if (expiringSoon(s.expires_at - now(), ttl)) {
        const reminded = ctx.bridge.remindedFor(s) ? "，已通知 dot 续订，等它完成" : "，到“连接 dots”页通知 dot 续订";
        todo.push(`频道 ${s.channel} 的订阅将在 ${remaining(s.expires_at - now())}后到期${reminded}`);
      }
    }
  }
  const deploy = deployInfo(ctx);
  const up = now() - deploy.since;
  let html = `<div class="card"><h2>状态</h2>`;
  html += configError
    ? `<div class="notice err">配置错误：${esc(configError)}</div>`
    : `<div class="notice ok">MCP 服务运行正常，本次部署已运行 ${esc(remaining(up))}。</div>`;
  if (ctx.bridge) {
    const s = ctx.store.runStats(deploy.since);
    html += `<div class="stats">`;
    html += `<div><b>${esc(remaining(up))}</b>${configError ? "运行时间" : "正常运行时间"}</div>`;
    html += `<div><b>${s.total}</b>部署以来处理的任务</div>`;
    html += `<div><b>${s.replied}</b>已回复</div>`;
    html += `<div><b>${s.failed}</b>失败 / 超时</div>`;
    html += `<div><b>${s.pending}</b>进行中</div>`;
    html += `<div><b>${s.avgSeconds !== null ? esc(duration(s.avgSeconds)) : "—"}</b>平均耗时</div>`;
    html += `</div>`;
    html +=
      `<p class="muted">部署于 ${timeTag(deploy.since)}` +
      (deploy.version ? ` · 版本 <code>${esc(deploy.version.slice(0, 8))}</code>` : "") +
      (deploy.fromMetadata ? "" : "（未取到部署时间，按本版本首次运行的时间计算）") +
      (s.cancelled ? ` · 另有 ${s.cancelled} 个被新请求取代而取消` : "") +
      `。任务数包括 HTTP API 和模型 API（含 Towery）发来的请求；在“维护”页清理过的旧请求不再计入。</p>`;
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
    ["Client secret", "留空"],
    ["Token endpoint authentication method", "none"],
    ["Scopes", "events:read messages:reply"],
    ["Authorization URL", `${base}/authorize`],
    ["Token URL", `${base}/token`],
    ["Authorization server base URL", base],
    ["Resource identifier", `${base}/mcp`],
  ];
  let html =
    `<div class="card"><h2>在 dots 中注册插件</h2>` +
    `<p class="muted">在 <a href="https://chatgpt.com/plugins">ChatGPT 插件页面</a>注册自定义 MCP 服务器时填写以下内容，在同意页输入 OWNER_KEY。注册界面给出的回调 URL 填到“地址与密钥”页的 REDIRECT_URI。</p>` +
    `<table>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td class="mono">${esc(v)}</td></tr>`).join("")}</table></div>`;

  html += channelCard(base, settings, bridge ? (bridge.listSubscriptions() as { channel: string }[]).map((s) => s.channel) : []);
  html += endpointsCard(base, settings);

  html += `<div class="card"><h2>订阅</h2>`;
  if (!bridge) html += `<p class="muted">完成配置后显示。</p>`;
  else {
    const subs = ctx.store.subscriptions(bridge.ownerUserId);
    const ttl = settings?.subscriptionTtlSeconds ?? 86400;
    const auto = autoRenewOn(ctx.store);
    html +=
      `<div class="autorenew"><div><b>自动提醒续期：</b><span class="badge ${auto ? "ok" : ""}">${auto ? "已开启" : "已关闭"}</span>` +
      `<div class="muted">开启后，订阅剩余不到 ${esc(remaining(renewWindow(ttl)))}时，MCP 服务会自动给 dot 发一条续订提醒（每次到期只发一次），由 dot 通过官方的 <code>events/subscribe</code> 刷新机制自己续订。MCP 服务不会单方面延长订阅。</div></div>` +
      `<form class="inline" method="post" action="/admin/autorenew"><input type="hidden" name="value" value="${auto ? "off" : "on"}">` +
      `<button class="${auto ? "secondary" : ""}" type="submit">${auto ? "关闭自动提醒" : "开启自动提醒"}</button></form></div>`;
    if (!subs.length) {
      html += `<p class="muted">暂无有效订阅。连接插件后，把上面“频道使用说明”第 1 步的话发给 dot。订阅过期后也需要这样重新订阅。</p>`;
    } else {
      html += `<table><tr><th>ID / 频道</th><td>到期</td></tr>`;
      for (const s of subs) {
        const left = s.expires_at - now();
        const soon = expiringSoon(left, ttl);
        const reminded = bridge.remindedFor(s);
        html +=
          `<tr><th><span class="mono">${esc(s.id.slice(0, 16))}…</span><br>${esc(s.channel)}</th>` +
          `<td>${timeTag(s.expires_at)} <span class="badge ${soon ? "warn" : "ok"}">剩余 ${esc(remaining(left))}</span>` +
          (reminded ? ` <span class="badge">已提醒 dot 续订</span>` : "") +
          `<div class="actions"><form class="inline" method="post" action="/admin/renew"><input type="hidden" name="id" value="${esc(s.id)}">` +
          `<button class="secondary small" type="submit">通知 dot 续期</button></form>` +
          `<form class="inline" method="post" action="/admin/unsubscribe" data-confirm="确定删除这个订阅？未投递的请求会被取消。"><input type="hidden" name="id" value="${esc(s.id)}">` +
          `<button class="danger small" type="submit">删除</button></form></div></td></tr>`;
      }
      html += `</table>`;
      html +=
        `<div class="actions"><form class="inline" method="post" action="/admin/renew"><input type="hidden" name="id" value="all">` +
        `<button class="secondary" type="submit">全部通知 dot 续期</button></form></div>` +
        `<p class="muted">续期使用官方的订阅刷新机制：点按钮后，MCP 服务给对应的 dot 发一条续订提醒，dot 调用 <code>events/subscribe</code> 重新订阅同一频道，到期时间就会更新为从那时起最多 ${esc(remaining(ttl))}（<code>SUBSCRIPTION_TTL_SECONDS</code>）。MCP 服务不会单方面延长订阅。提醒会出现在概览页的“最近运行”里；已经过期的订阅无法续期，需要让 dot 重新订阅。</p>`;
    }
    const grants = ctx.store.first<{ n: number }>("SELECT count(*) AS n FROM oauth_grants")?.n ?? 0;
    html += `<p class="muted">有效的 OAuth 授权：${grants} 个。当前时间：${timeTag(now())}</p>`;
  }
  return html + `</div>`;
}

/** "6 天 23 小时", "5 小时 12 分", "12 分" */
function remaining(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return h ? `${d} 天 ${h} 小时` : `${d} 天`;
  if (h) return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
  return `${Math.max(1, m)} 分`;
}

/** Warn when less than a day (or a quarter of the lifetime, for short lifetimes) is left. */
const expiringSoon = (left: number, ttl: number) => left < renewWindow(ttl);

const autoRenewOn = (store: Store) => store.meta(AUTO_RENEW_KEY) === "1";

const CHANNEL_SLOT = "__CHANNEL__";

/** The instruction to paste into a connected dot so it listens on a channel (same wording as upstream). */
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
    `<button type="button" class="secondary" data-copy="${id}">复制</button></div>`
  );
}

/** How channels work and the exact steps to make a dot listen on one. */
function channelCard(base: string, settings: Settings | null, subscribed: string[]): string {
  const connectorChannel = settings?.connectorChannel ?? "default";
  const ttl = settings?.subscriptionTtlSeconds ?? 86400;
  const send =
    `curl -s ${base}/api/messages \\\n  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \\\n` +
    `  -d '{"channel":"${CHANNEL_SLOT}","text":"帮我整理今天的日程"}'`;
  const receive = `curl -s "${base}/api/received?channel=${CHANNEL_SLOT}&after=0" \\\n  -H "Authorization: Bearer $API_KEY"`;
  const list = subscribed.length ? [...new Set(subscribed)].map((c) => `<code>${esc(c)}</code>`).join("、") : "（还没有）";
  return (
    `<div class="card"><h2>频道（channel）使用说明</h2>` +
    `<p>频道是应用和 dot 之间的“收件地址”：dot 订阅某个频道后，应用发到这个频道的消息才会投递给它。只用一个 dot 时，全部用默认的 <code>default</code> 即可；想把不同来源的任务分开（例如工作 / 个人、不同的应用），就用不同的频道，各自让 dot 订阅。</p>` +
    `<ul class="steps">` +
    `<li><b>当前已订阅的频道：</b>${list}。模型 API 兼容接口（Chat / Responses / Anthropic / Gemini 以及 Towery 成员）发出的请求走频道 <code>${esc(connectorChannel)}</code>（<code>CONNECTOR_CHANNEL</code>）。</li>` +
    `<li><b>频道名：</b>1–128 个字母、数字、下划线、点或连字符，例如 <code>default</code>、<code>work</code>、<code>towery.ceo</code>。</li>` +
    `<li><b>有效期与续订：</b>订阅最长 ${esc(remaining(ttl))}。到期前可以续订：dot 用同一个频道再订阅一次（第 1 步的话已要求它在 <code>refreshBefore</code> 前自己续订），或者在下方“订阅”里点“通知 dot 续期”，也可以开启“自动提醒续期”，快到期时自动提醒 dot。续订都由 dot 通过官方的刷新机制完成。快到期时概览页会提醒；已过期的订阅不能续期，要把第 1 步的话再发给 dot。</li>` +
    `<li><b>没人订阅的频道：</b>发送会返回 409 <code>no_subscription</code>；同一频道有多个订阅时需要在消息里带 <code>subscription_id</code>。</li>` +
    `</ul>` +
    `<label for="channel_name">频道名</label>` +
    `<div class="row"><input id="channel_name" type="text" value="default" maxlength="128" data-channel-input autocomplete="off" spellcheck="false"></div>` +
    `<div class="muted" id="channel_error"></div>` +
    `<label>第 1 步：把这段话发给已连接插件的 dot</label><div class="muted">让 dot 订阅这个频道，并按约定回复。dot 会告诉你订阅是否成功。</div>` +
    copyBlock("prompt_subscribe", SUBSCRIBE_PROMPT, 8) +
    `<label>第 2 步：应用往这个频道发消息</label><div class="muted">dot 处理后用 <code>reply_to_app</code> 回复，应用用 <code>GET /api/messages/&lt;request_id&gt;</code> 取回复。</div>` +
    copyBlock("example_send", send, 3) +
    `<label>接收 dot 主动发来的消息</label><div class="muted">dot 用 <code>send_to_app</code> 主动发消息时（需要你授权它这样做），应用从这里按顺序拉取；<code>after</code> 填上次拿到的最大 <code>sequence</code>。也可以用 <code>/api/consumers/&lt;名字&gt;</code> 记录读取位置，或在 Responses WebSocket 上发 <code>dots.subscribe</code> 接收推送。</div>` +
    copyBlock("example_receive", receive, 2) +
    `</div>`
  );
}

/** Where clients that speak the OpenAI, Anthropic or Gemini API reach dots. */
function endpointsCard(base: string, settings: Settings | null): string {
  const ws = base.replace(/^http/, "ws");
  const model = settings?.connectorModel ?? "dots";
  const formats: { id: string; name: string; baseUrl: string; detail: string }[] = [
    {
      id: "ep_chat",
      name: "OpenAI Chat Completions",
      baseUrl: `${base}/v1`,
      detail: `POST <code>${esc(base)}/v1/chat/completions</code>（支持 <code>stream</code>）· 密钥：<code>Authorization: Bearer &lt;API_KEY&gt;</code>`,
    },
    {
      id: "ep_responses",
      name: "OpenAI Responses",
      baseUrl: `${base}/v1`,
      detail: `POST <code>${esc(base)}/v1/responses</code>（HTTP / SSE），或 WebSocket <code>${esc(ws)}/v1/responses</code> · 密钥：<code>Authorization: Bearer &lt;API_KEY&gt;</code>`,
    },
    {
      id: "ep_anthropic",
      name: "Anthropic Messages",
      baseUrl: base,
      detail: `POST <code>${esc(base)}/v1/messages</code>、<code>/v1/messages/count_tokens</code>（SDK 自动拼接路径）· 密钥：<code>x-api-key: &lt;API_KEY&gt;</code>`,
    },
    {
      id: "ep_gemini",
      name: "Gemini API",
      baseUrl: base,
      detail: `POST <code>${esc(base)}/v1beta/models/&lt;模型&gt;:generateContent</code>、<code>:streamGenerateContent</code> · 密钥：<code>x-goog-api-key</code> 或 <code>?key=</code>`,
    },
  ];
  let html = `<div class="card"><h2>模型 API 兼容接口</h2>`;
  if (settings && !settings.connectorEnabled) html += `<div class="notice warn">已关闭（<code>CONNECTOR_ENABLED=false</code>），以下地址目前返回 404。</div>`;
  html +=
    `<p class="muted">在支持自定义接口的客户端或 agent（dsh、Codex、Claude Code 等）里选择对应的 API 格式，填入 Base URL；` +
    `API key 用“地址与密钥”页的 <code>API_KEY</code>。模型名可以随便填（默认 <code>${esc(model)}</code>），请求都会交给 dots。</p>`;
  for (const f of formats) html += `<label>${esc(f.name)}</label>${copyField(f.id, f.baseUrl)}<div class="muted">${f.detail}</div>`;
  html += `<p class="muted">模型列表：<code>GET ${esc(base)}/v1/models</code>（OpenAI / Anthropic）、<code>GET ${esc(base)}/v1beta/models</code>（Gemini）。dots 回复较慢，客户端的请求超时请设为 ${esc(String(settings?.connectorReplyTimeout ?? 600))} 秒以上。</p>`;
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
    `<div class="card"><h2>地址设置</h2><form method="post" action="/admin/settings">` +
    field("PUBLIC_BASE_URL", "公网地址 PUBLIC_BASE_URL", baseInfo, url.origin, `不带路径的 HTTPS origin。留空则使用每个请求的来源，例如 <code>${esc(url.origin)}</code>。`) +
    field("REDIRECT_URI", "OAuth 回调地址 REDIRECT_URI", redirectInfo, "https://chatgpt.com/…", "在 dots 注册插件时界面显示的回调 URL，需完全一致。") +
    `<div class="actions"><button type="submit">保存</button></div></form></div>`;

  html += `<div class="card"><h2>密钥</h2>`;
  if (missing.length) {
    html += `<div class="notice warn">缺少密钥：${esc(missing.join("、"))}</div><form method="post" action="/admin/generate"><button type="submit">生成缺失的密钥</button></form>`;
  }
  html += `<label>API_KEY ${sourceBadge(apiInfo.source)}</label><div class="muted">应用调用 /api/* 与模型接口 /v1/* 时使用：<code>Authorization: Bearer &lt;API_KEY&gt;</code></div>`;
  html += apiInfo.value ? secretField("api_key", apiInfo.value) : `<p class="muted">未设置</p>`;
  html += `<label>OWNER_KEY ${sourceBadge(ownerInfo.source)}</label><div class="muted">登录本页面以及 OAuth 同意页使用。不在此显示。</div>`;
  html += `<label>STORAGE_KEY ${sourceBadge(resolve(env, stored, "STORAGE_KEY").source)}</label><div class="muted">加密已存储的 Webhook 回调信息。更换会导致已保存的订阅无法解密，因此不提供重新生成。</div>`;
  html += `<div class="actions">`;
  if (apiInfo.source === "admin") {
    html += `<form class="inline" method="post" action="/admin/rotate" data-confirm="重新生成后旧的 API_KEY 立即失效，确定？"><input type="hidden" name="key" value="API_KEY"><button class="secondary" type="submit">重新生成 API_KEY</button></form>`;
  }
  if (ownerInfo.source === "admin") {
    html += `<form class="inline" method="post" action="/admin/rotate" data-confirm="重新生成后旧的 OWNER_KEY 立即失效，其他已登录会话会退出，确定？"><input type="hidden" name="key" value="OWNER_KEY"><button class="secondary" type="submit">重新生成 OWNER_KEY</button></form>`;
  }
  html += `</div><p class="muted">重新生成 API_KEY 后，所有应用都需要换用新密钥；来源为 Worker Secret 的密钥请用 <code>npx wrangler secret put</code> 修改。</p></div>`;
  return html;
}

function maintenancePage(ctx: AdminContext): string {
  if (!ctx.bridge) return `<div class="card"><h2>维护</h2><p class="muted">完成配置后可用。</p></div>`;
  return (
    `<div class="card"><h2>清理旧请求</h2>` +
    `<form method="post" action="/admin/prune"><label for="days">清理已结束且过期超过 N 天的请求（不影响已接收消息和消费者位置）</label>` +
    `<div class="row"><input id="days" name="days" type="number" min="0" value="30"><button class="secondary" type="submit">清理</button></div></form></div>` +
    `<div class="card"><h2>撤销连接</h2><p class="muted">撤销后 dots 需要重新连接插件并重新订阅。</p>` +
    `<form class="inline" method="post" action="/admin/revoke" data-confirm="确定撤销全部 OAuth 凭据和订阅？之后需要在 dots 中重新连接。"><button class="danger" type="submit">撤销全部 OAuth 凭据和订阅</button></form></div>`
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
        : entry.id === "config"
          ? configPage(url, ctx, stored)
          : maintenancePage(ctx);
  return page(`${entry.label} · PDMB`, layout(entry.id, url, body));
}

/** The runs card alone, for the overview page's live refresh. */
function runsFragment(ctx: AdminContext): Response {
  const html = ctx.bridge ? runsCard(ctx.store.recentRuns(5)) : "";
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
