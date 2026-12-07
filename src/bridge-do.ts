/**
 * The single-owner bridge as one SQLite-backed Durable Object.
 *
 * Upstream runs one uvicorn worker with SQLite and a background delivery task.
 * Here one Durable Object instance owns the database, serializes writes, runs
 * webhook delivery from alarms and wakes waiting SSE/WebSocket/HTTP clients.
 */

import { DurableObject } from "cloudflare:workers";
import { DotsBridge, parseMessageInput } from "./bridge";
import { ConfigError, type Env, loadSettings, type Settings } from "./config";
import { type AdminContext, handleAdmin } from "./admin";
import { handleMcp } from "./mcp";
import { PersonalOAuth } from "./oauth";
import { OpenAIConnector } from "./openai/connector";
import { AUTO_RENEW_KEY, renewWindow, Store } from "./store";
import { BridgeError, json, now, safeEqual } from "./util";
import { makeWebhookPost } from "./webhooks";

const MAX_REQUEST_BYTES = 300 * 1024;
/** File uploads and model API requests (which may carry base64 images) get a larger limit. */
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const LARGE_BODY = /^\/(?:api\/files$|files\/upload$|v1\/|v1beta\/|v1alpha\/)/;
const MAX_DELIVERIES_PER_ALARM = 50;

export class BridgeObject extends DurableObject<Env> {
  private settings: Settings | null = null;
  private configError: string | null = null;
  private configFingerprint = "";
  private store: Store;
  private bridge: DotsBridge | null = null;
  private connector: OpenAIConnector | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage);
    this.store.initialize();
    this.refreshSettings();
  }

  /**
   * (Re)load settings from Worker secrets/vars plus values saved by the admin page.
   * Settings are updated in place so long-running waits keep working; the bridge is
   * only rebuilt when the storage key changes.
   */
  private refreshSettings(): void {
    const stored = this.store.storedConfig();
    const fingerprint = JSON.stringify(stored);
    if (fingerprint === this.configFingerprint && (this.settings || this.configError)) return;
    this.configFingerprint = fingerprint;
    try {
      const next = loadSettings(this.env, stored);
      this.configError = null;
      if (this.settings && this.bridge && this.settings.storageKey === next.storageKey) {
        Object.assign(this.settings, next);
        return;
      }
      this.settings = next;
      this.bridge = new DotsBridge(next, this.store, makeWebhookPost(next.allowInsecureCallbacks), (at) =>
        this.scheduleDelivery(at),
      );
      this.connector = new OpenAIConnector(this.bridge, next);
    } catch (error) {
      this.configError = error instanceof ConfigError || error instanceof Error ? error.message : "Invalid configuration";
      this.settings = null;
      this.bridge = null;
      this.connector = null;
    }
  }

  private async scheduleDelivery(atSeconds: number): Promise<void> {
    const at = Math.max(Date.now(), Math.ceil(atSeconds * 1000));
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  private async reschedule(): Promise<void> {
    const next = this.store.nextDeliveryAt();
    if (next !== null) await this.scheduleDelivery(next);
  }

  async alarm(): Promise<void> {
    this.refreshSettings();
    if (!this.bridge) return;
    await this.bridge.initialize();
    for (let i = 0; i < MAX_DELIVERIES_PER_ALARM; i++) {
      try {
        if (!(await this.bridge.processNext())) break;
      } catch (error) {
        // Keep the durable queue alive; the lease expires and the entry is retried.
        console.error("Delivery worker error", error instanceof BridgeError ? error.code : (error as Error)?.name);
        break;
      }
    }
    await this.reschedule();
    await this.remindRenewals();
  }

  /**
   * Admin "自动提醒续期": when a subscription has less than a day left, ask its dot (once per
   * expiry) to renew it through the official events/subscribe refresh. The bridge never
   * extends a subscription itself. An alarm is kept for the next one that will be due, so
   * reminders go out even without traffic.
   */
  private async remindRenewals(): Promise<void> {
    if (!this.settings || !this.bridge || this.store.meta(AUTO_RENEW_KEY) !== "1") return;
    const window = renewWindow(this.settings.subscriptionTtlSeconds);
    let next: number | null = null;
    for (const sub of this.store.subscriptions(this.settings.ownerUserId)) {
      if (this.bridge.remindedFor(sub)) continue;
      const due = sub.expires_at - window;
      if (due > now()) {
        if (next === null || due < next) next = due;
        continue;
      }
      try {
        const requestId = await this.bridge.remindRenewal(sub.id);
        console.log(JSON.stringify({ event: "renewal_reminder_sent", subscription_id: sub.id, request_id: requestId }));
      } catch (error) {
        console.warn(JSON.stringify({ event: "renewal_reminder_failed", subscription_id: sub.id, code: error instanceof BridgeError ? error.code : "error" }));
      }
    }
    if (next !== null) await this.scheduleDelivery(next);
  }

  private adminContext(): AdminContext {
    return {
      env: this.env,
      store: this.store,
      settings: this.settings,
      bridge: this.bridge,
      configError: this.configError,
      refresh: () => {
        this.configFingerprint = "";
        this.refreshSettings();
        return { settings: this.settings, bridge: this.bridge, configError: this.configError };
      },
      revokeAll: (request) => this.oauth(request).revokeAll(),
    };
  }

  private oauth(request: Request): PersonalOAuth {
    const base = this.settings!.publicBaseUrl ?? new URL(request.url).origin;
    return new PersonalOAuth(this.settings!, this.store, base, () => this.bridge!.revokeSubscriptions());
  }

  async fetch(request: Request): Promise<Response> {
    const response = await this.route(request);
    try {
      await this.remindRenewals();
    } catch (error) {
      console.error("Renewal reminder error", (error as Error)?.name);
    }
    if (response.status === 101) return response;
    const headers = new Headers(response.headers);
    if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
    headers.set("x-content-type-options", "nosniff");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/health") return json({ status: "ok" });
    this.refreshSettings();
    if (path === "/" && request.method === "GET") {
      return new Response(null, { status: 302, headers: { Location: "/admin" } });
    }
    if (path === "/admin" || path.startsWith("/admin/")) {
      if (this.bridge) {
        try {
          await this.bridge.initialize();
        } catch (error) {
          if (!(error instanceof BridgeError)) throw error;
        }
      }
      return handleAdmin(request, url, this.adminContext());
    }
    if (!this.settings || !this.bridge) {
      return json({ code: "configuration_error", message: this.configError ?? "Invalid configuration" }, 500);
    }
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (!Number.isFinite(declared) || declared < 0 || declared > (LARGE_BODY.test(path) ? MAX_UPLOAD_BYTES : MAX_REQUEST_BYTES)) {
      return json({ code: "body_too_large", message: "Request body is too large." }, 413);
    }
    try {
      await this.bridge.initialize();
    } catch (error) {
      if (error instanceof BridgeError) return json({ code: error.code, message: error.message }, error.status);
      throw error;
    }
    try {
      return await this.dispatch(request, url, path);
    } catch (error) {
      if (error instanceof BridgeError) {
        const headers: Record<string, string> = error.status === 401 ? { "WWW-Authenticate": "Bearer" } : {};
        return json({ code: error.code, message: error.message }, error.status, headers);
      }
      console.error("Unhandled error", (error as Error)?.name, (error as Error)?.message);
      return json({ code: "internal_error", message: "Internal server error." }, 500);
    }
  }

  private async dispatch(request: Request, url: URL, path: string): Promise<Response> {
    const method = request.method;
    const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "*" };

    if (method === "OPTIONS" && (path.startsWith("/.well-known/") || path === "/token" || path === "/revoke")) {
      return new Response(null, { status: 204, headers: cors });
    }
    if (path === "/.well-known/oauth-authorization-server" && method === "GET") return this.oauth(request).metadata();
    if ((path === "/.well-known/oauth-protected-resource/mcp" || path === "/.well-known/oauth-protected-resource") && method === "GET") {
      return this.oauth(request).protectedResource();
    }
    if (path === "/authorize" && (method === "GET" || method === "POST")) return this.oauth(request).authorize(request);
    if (path === "/token" && method === "POST") return withHeaders(await this.oauth(request).token(request), cors);
    if (path === "/revoke" && method === "POST") return withHeaders(await this.oauth(request).revoke(request), cors);
    if (path === "/consent" && method === "GET") return this.oauth(request).consentGet(request);
    if (path === "/consent" && method === "POST") return this.oauth(request).consentPost(request);

    if (path === "/mcp") {
      const oauth = this.oauth(request);
      const token = await oauth.verifyAccessToken(request);
      if (token === "missing" || token === null) return oauth.unauthorized(token === null);
      return handleMcp(request, this.bridge!, token, this.settings!.publicBaseUrl ?? url.origin);
    }

    // Attachments: signed links, so dots and relaying agents need no API key.
    if (path === "/files/upload" && method === "POST") return this.bridge!.files.uploadSigned(request, url, this.settings!.publicBaseUrl ?? url.origin);
    if (/^\/files\/file_[a-f0-9]{32}\/[^/]+$/.test(path) && method === "GET") return this.bridge!.files.serveSigned(url);

    if (path.startsWith("/api/")) return this.api(request, url, path);

    // /v1/* serves the OpenAI and Anthropic formats; /v1beta/* and /v1alpha/* the Gemini API.
    if (path.startsWith("/v1/") || path.startsWith("/v1beta/") || path.startsWith("/v1alpha/")) {
      if (!this.settings!.connectorEnabled) return json({ code: "not_found", message: "Not found." }, 404);
      return this.connector!.handle(request, path);
    }

    return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  }

  // ----- application HTTP API (upstream app.py) -----

  private async api(request: Request, url: URL, path: string): Promise<Response> {
    const settings = this.settings!;
    const bridge = this.bridge!;
    const origin = request.headers.get("origin");
    const base = settings.publicBaseUrl ?? url.origin;
    if (origin && origin !== base) return json({ code: "origin_rejected", message: "Origin not allowed." }, 403);
    const header = request.headers.get("authorization") ?? "";
    if (header.slice(0, 7).toLowerCase() !== "bearer " || !(await safeEqual(header.slice(7), settings.apiKey))) {
      throw new BridgeError("unauthorized", "Invalid or missing application API credentials.", 401);
    }
    const method = request.method;
    const segments = path.split("/").slice(2).map(decodeURIComponent); // after "/api"

    const query = (allowed: string[]) => {
      const keys = [...url.searchParams.keys()];
      if (keys.some((k) => !allowed.includes(k)) || new Set(keys).size !== keys.length) {
        throw new BridgeError("invalid_received_query", "Invalid or repeated query parameters.", 422);
      }
      return url.searchParams;
    };
    const intParam = (params: URLSearchParams, name: string, fallback: number, message: string) => {
      const raw = params.get(name);
      if (raw === null) return fallback;
      if (!/^-?\d+$/.test(raw.trim())) throw new BridgeError("invalid_received_query", message, 422);
      return Number(raw);
    };

    if (segments[0] === "subscriptions" && segments.length === 1 && method === "GET") {
      return json({ subscriptions: bridge.listSubscriptions() });
    }
    if (segments[0] === "subscriptions" && segments.length === 2 && method === "DELETE") {
      this.store.deleteSubscription(segments[1], bridge.ownerUserId);
      bridge.notify();
      return json({});
    }
    if (segments[0] === "files" && segments.length === 1 && method === "POST") {
      return bridge.files.upload(request, url, "api", base);
    }
    if (segments[0] === "files" && segments.length === 2 && method === "GET") {
      return bridge.files.serve(segments[1]);
    }
    if (segments[0] === "messages" && segments.length === 1 && method === "POST") {
      const payload = await parseBody(request);
      return json(await bridge.submit(parseMessageInput(payload), base), 202);
    }
    if (segments[0] === "messages" && segments.length === 2 && method === "GET") {
      return json(await bridge.describeMessage(segments[1], base));
    }
    if (segments[0] === "messages" && segments.length === 3 && segments[2] === "responses" && method === "GET") {
      const params = query(["after", "limit"]);
      const after = intParam(params, "after", 0, "Invalid after or limit.");
      const limit = intParam(params, "limit", 100, "Invalid after or limit.");
      return json({ messages: await bridge.withFiles(bridge.listResponseMessages(segments[1], after, limit), base) });
    }
    if (segments[0] === "received" && segments.length === 1 && method === "GET") {
      const params = query(["after", "limit", "channel"]);
      const after = intParam(params, "after", 0, "after and limit must be integers.");
      const limit = intParam(params, "limit", 100, "after and limit must be integers.");
      return json({ messages: await bridge.withFiles(bridge.listReceived(after, limit, params.get("channel")), base) });
    }
    if (segments[0] === "consumers" && segments.length === 2 && method === "GET") {
      const params = query(["channel"]);
      return json({ cursor: bridge.getConsumerCursor(segments[1], params.get("channel")) });
    }
    if (segments[0] === "consumers" && segments.length === 3 && segments[2] === "ack" && method === "POST") {
      const payload = await parseBody(request);
      const invalid = () => new BridgeError("invalid_received_cursor", "Invalid sequence or channel.", 422);
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw invalid();
      const body = payload as Record<string, unknown>;
      if (Object.keys(body).some((k) => k !== "sequence" && k !== "channel")) throw invalid();
      const sequence = body.sequence;
      const channel = body.channel ?? null;
      if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0) throw invalid();
      if (channel !== null && typeof channel !== "string") throw invalid();
      return json({ cursor: bridge.acknowledgeReceived(segments[1], sequence, channel as string | null) });
    }
    // Maintenance endpoints replacing upstream's local CLI commands.
    if (segments[0] === "admin" && segments[1] === "prune" && segments.length === 2 && method === "POST") {
      const payload = (await parseBody(request, true)) ?? {};
      const days = (payload as Record<string, unknown>).days ?? 30;
      if (typeof days !== "number" || !Number.isFinite(days) || days < 0) {
        throw new BridgeError("invalid_days", "days must be a non-negative number.", 422);
      }
      return json({ deleted: this.store.prune(now() - days * 86400) });
    }
    if (segments[0] === "admin" && segments[1] === "revoke" && segments.length === 2 && method === "POST") {
      this.oauth(request).revokeAll();
      return json({ revoked: true });
    }
    return json({ code: "not_found", message: "Not found." }, 404);
  }
}

async function parseBody(request: Request, optional = false): Promise<unknown> {
  const text = await request.text();
  if (optional && !text) return null;
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim();
  if (type !== "application/json") throw new BridgeError("invalid_content_type", "Expected application/json.", 415);
  if (new TextEncoder().encode(text).length > MAX_REQUEST_BYTES) {
    throw new BridgeError("body_too_large", "Request body is too large.", 413);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new BridgeError("invalid_json", "Expected a valid JSON request body.", 400);
  }
}

function withHeaders(response: Response, extra: Record<string, string>): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return new Response(response.body, { status: response.status, headers });
}
