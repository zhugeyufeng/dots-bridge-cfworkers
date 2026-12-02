/**
 * Single-owner OAuth 2.1 (authorization code + PKCE S256, refresh rotation),
 * ported from upstream auth.py plus the MCP SDK's authorize/token/revoke handlers.
 *
 * Only token digests are persisted. Every consent belongs to the configured owner.
 * Dynamic client registration is disabled; one preregistered public client.
 */

import type { Settings } from "./config";
import { safeUrl } from "./config";
import type { Store } from "./store";
import { json, now, safeEqual, sha256B64url, sha256Hex, tokenUrlsafe } from "./util";

export const SCOPES = ["events:read", "messages:reply"];
const COOKIE = "dots_oauth_csrf";
const ACCESS_TTL = 3600;
const REFRESH_TTL = 30 * 24 * 3600;
const CONSENT_TTL = 300;
const MAX_PENDING = 256;
const HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

interface AuthParams {
  state: string | null;
  scopes: string[];
  code_challenge: string;
  redirect_uri: string;
  redirect_uri_provided_explicitly: boolean;
  resource: string | null;
}

interface StoredParams {
  params: AuthParams;
  client_id: string;
  subject: string;
  resource: string;
}

export interface AccessToken {
  clientId: string;
  scopes: string[];
  subject: string;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" })[c]!);
}

function oauthError(error: string, description: string, status = 400): Response {
  return json({ error, error_description: description }, status, HEADERS);
}

async function readForm(request: Request, max = 65536): Promise<URLSearchParams | null> {
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return null;
  const text = await request.text();
  if (text.length > max) return null;
  return new URLSearchParams(text);
}

function single(form: URLSearchParams, name: string): string | null {
  const values = form.getAll(name);
  return values.length === 1 ? values[0] : null;
}

function getCookie(request: Request, name: string): string {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

export class PersonalOAuth {
  readonly base: string;
  readonly origin: string;
  readonly resource: string;
  private secureCookie: boolean;
  private redirectOrigin = "";

  constructor(
    private settings: Settings,
    private store: Store,
    base: string,
    private onRevoke: () => void,
  ) {
    const url = safeUrl(base, { origin: true });
    this.base = base.replace(/\/+$/, "");
    this.origin = url.origin;
    this.resource = `${this.base}/mcp`;
    this.secureCookie = url.protocol === "https:";
    if (settings.redirectUri) this.redirectOrigin = new URL(settings.redirectUri).origin;
  }

  get clientId(): string {
    return this.settings.clientId;
  }

  /** Run a check-and-consume operation with expired rows purged first. */
  private tx<T>(fn: () => T): T {
    return this.store.tx(() => {
      const t = now();
      this.store.run("DELETE FROM oauth_pending WHERE expires_at <= ?", t);
      this.store.run("DELETE FROM oauth_codes WHERE expires_at <= ?", t);
      this.store.run(
        "DELETE FROM oauth_retired_refresh WHERE grant_id IN (SELECT grant_id FROM oauth_grants WHERE refresh_expires_at <= ?)",
        t,
      );
      this.store.run("DELETE FROM oauth_grants WHERE refresh_expires_at <= ?", t);
      return fn();
    });
  }

  private serialize(params: AuthParams): string {
    const stored: StoredParams = {
      params,
      client_id: this.clientId,
      subject: this.settings.ownerUserId,
      resource: this.resource,
    };
    return JSON.stringify(stored);
  }

  private deserialize(serialized: string): AuthParams | null {
    let data: StoredParams;
    try {
      data = JSON.parse(serialized);
    } catch {
      return null;
    }
    if (
      data?.client_id !== this.clientId ||
      data.subject !== this.settings.ownerUserId ||
      data.resource !== this.resource ||
      data.params?.redirect_uri !== this.settings.redirectUri
    ) {
      return null;
    }
    return data.params;
  }

  // ----- discovery -----

  metadata(): Response {
    return json(
      {
        issuer: `${this.base}/`,
        authorization_endpoint: `${this.base}/authorize`,
        token_endpoint: `${this.base}/token`,
        scopes_supported: SCOPES,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint: `${this.base}/revoke`,
        revocation_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
      },
      200,
      { "Access-Control-Allow-Origin": "*", ...HEADERS },
    );
  }

  protectedResource(): Response {
    return json(
      {
        resource: this.resource,
        authorization_servers: [`${this.base}/`],
        scopes_supported: SCOPES,
        bearer_methods_supported: ["header"],
      },
      200,
      { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
    );
  }

  get resourceMetadataUrl(): string {
    return `${this.base}/.well-known/oauth-protected-resource/mcp`;
  }

  // ----- /authorize -----

  async authorize(request: Request): Promise<Response> {
    let values: URLSearchParams;
    if (request.method === "GET") values = new URL(request.url).searchParams;
    else {
      const form = await readForm(request);
      if (!form) return oauthError("invalid_request", "Expected a URL-encoded form");
      values = form;
    }
    const get = (name: string) => {
      const all = values.getAll(name);
      return all.length === 1 ? all[0] : all.length === 0 ? null : undefined;
    };
    const clientId = get("client_id");
    const redirectParam = get("redirect_uri");
    // Without a verified client and redirect, errors are shown here instead of redirected.
    if (clientId === undefined || redirectParam === undefined) {
      return oauthError("invalid_request", "Repeated parameters are not allowed");
    }
    if (!this.settings.redirectUri) {
      return oauthError("temporarily_unavailable", "Configure REDIRECT_URI first", 400);
    }
    if (clientId !== this.clientId) return oauthError("invalid_request", "Unregistered client");
    if (redirectParam !== null && redirectParam !== this.settings.redirectUri) {
      return oauthError("invalid_request", "Unregistered callback URI");
    }
    const redirectUri = this.settings.redirectUri;
    const state = get("state");
    const fail = (error: string, description: string) => {
      const url = new URL(redirectUri);
      url.searchParams.set("error", error);
      url.searchParams.set("error_description", description);
      if (typeof state === "string") url.searchParams.set("state", state);
      return new Response(null, { status: 302, headers: { Location: url.toString(), ...HEADERS } });
    };
    if (state === undefined) return fail("invalid_request", "Repeated state parameter");
    if (get("response_type") !== "code") return fail("unsupported_response_type", "response_type must be code");
    if (get("code_challenge_method") !== "S256") return fail("invalid_request", "code_challenge_method must be S256");
    const challenge = get("code_challenge");
    if (typeof challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return fail("invalid_request", "A valid S256 PKCE challenge is required");
    }
    const resource = get("resource");
    if (resource !== this.resource) return fail("invalid_target", "The resource must identify this MCP endpoint");
    if (state !== null && state.length > 2048) return fail("invalid_request", "The state parameter is too large");
    const scopeParam = get("scope");
    if (scopeParam === undefined) return fail("invalid_request", "Repeated scope parameter");
    const scopes = scopeParam === null ? [...SCOPES] : scopeParam.split(" ").filter(Boolean);
    if (!scopes.length || scopes.some((s) => !SCOPES.includes(s))) return fail("invalid_scope", "Unsupported scope");
    const params: AuthParams = {
      state,
      scopes,
      code_challenge: challenge,
      redirect_uri: redirectUri,
      redirect_uri_provided_explicitly: redirectParam !== null,
      resource,
    };
    const requestId = tokenUrlsafe(32);
    const requestHash = await sha256Hex(requestId);
    const serialized = this.serialize(params);
    const ok = this.tx(() => {
      const count = this.store.first<{ n: number }>("SELECT count(*) AS n FROM oauth_pending")!.n;
      if (count >= MAX_PENDING) return false;
      this.store.run("INSERT INTO oauth_pending VALUES (?, ?, NULL, ?)", requestHash, serialized, now() + CONSENT_TTL);
      return true;
    });
    if (!ok) return fail("temporarily_unavailable", "Too many pending logins");
    const location = `${this.base}/consent?${new URLSearchParams({ request_id: requestId })}`;
    return new Response(null, { status: 302, headers: { Location: location, ...HEADERS } });
  }

  // ----- /consent -----

  async consentGet(request: Request): Promise<Response> {
    const requestId = new URL(request.url).searchParams.get("request_id") ?? "";
    const csrf = tokenUrlsafe(32);
    const [requestHash, csrfHash] = await Promise.all([sha256Hex(requestId), sha256Hex(csrf)]);
    const params = this.tx(() => {
      const row = this.store.first<{ params: string }>("SELECT params FROM oauth_pending WHERE request_hash=?", requestHash);
      if (!row) return null;
      const p = this.deserialize(row.params);
      if (!p) return null;
      this.store.run("UPDATE oauth_pending SET csrf_hash=? WHERE request_hash=?", csrfHash, requestHash);
      return p;
    });
    if (!params) return json({ error: "Invalid or expired login" }, 403, HEADERS);
    const scopes = params.scopes.map((s) => `<li>${escapeHtml(s)}</li>`).join("");
    const html =
      '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      "<title>Connect dots-bridge</title></head>" +
      "<body><h1>Connect dots-bridge</h1>" +
      "<p>Allow dots to receive your external messages and send replies or proactive messages.</p>" +
      `<p>Requested permissions:</p><ul>${scopes}</ul>` +
      '<form method="post" action="/consent">' +
      `<input type="hidden" name="request_id" value="${escapeHtml(requestId)}">` +
      '<label>Owner key <input type="password" name="owner_key" required autocomplete="off"></label>' +
      '<button type="submit">Allow</button></form></body></html>';
    const cookie =
      `${COOKIE}=${csrf}; HttpOnly; Max-Age=${CONSENT_TTL}; Path=/consent; SameSite=Strict` +
      (this.secureCookie ? "; Secure" : "");
    return new Response(html, {
      status: 200,
      headers: {
        ...HEADERS,
        "content-type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          `default-src 'none'; form-action 'self' ${this.redirectOrigin}; frame-ancestors 'none'; base-uri 'none'`,
        "Set-Cookie": cookie,
      },
    });
  }

  async consentPost(request: Request): Promise<Response> {
    if (request.headers.get("origin") !== this.origin) return json({ error: "Invalid request origin" }, 403, HEADERS);
    const form = await readForm(request, 8192);
    if (!form || [...new Set(form.keys())].length > 10) return json({ error: "Invalid consent form" }, 400, HEADERS);
    for (const key of new Set(form.keys())) {
      if (form.getAll(key).length !== 1) return json({ error: "Invalid consent form" }, 400, HEADERS);
    }
    const requestId = form.get("request_id") ?? "";
    if (!(await safeEqual(form.get("owner_key") ?? "", this.settings.ownerKey))) {
      return json({ error: "Invalid or expired login" }, 403, HEADERS);
    }
    const code = tokenUrlsafe(32);
    const [requestHash, csrfHash, codeHash] = await Promise.all([
      sha256Hex(requestId),
      sha256Hex(getCookie(request, COOKIE)),
      sha256Hex(code),
    ]);
    const params = this.tx(() => {
      const row = this.store.first<{ params: string; csrf_hash: string | null }>(
        "SELECT * FROM oauth_pending WHERE request_hash=?",
        requestHash,
      );
      if (!row || !row.csrf_hash) return null;
      const p = this.deserialize(row.params);
      if (!p || row.csrf_hash !== csrfHash) return null;
      this.store.run("DELETE FROM oauth_pending WHERE request_hash=?", requestHash);
      this.store.run("INSERT INTO oauth_codes VALUES (?, ?, ?)", codeHash, row.params, now() + CONSENT_TTL);
      return p;
    });
    if (!params) return json({ error: "Invalid or expired login" }, 403, HEADERS);
    const redirect = new URL(params.redirect_uri);
    redirect.searchParams.append("code", code);
    if (params.state !== null) redirect.searchParams.append("state", params.state);
    return new Response(null, {
      status: 302,
      headers: {
        ...HEADERS,
        Location: redirect.toString(),
        "Set-Cookie":
          `${COOKIE}=""; Max-Age=0; Path=/consent; HttpOnly; SameSite=Strict` + (this.secureCookie ? "; Secure" : ""),
      },
    });
  }

  // ----- /token -----

  private async issue(scopes: string[], grantId: string | null) {
    const access = tokenUrlsafe(32);
    const refresh = tokenUrlsafe(32);
    const [accessHash, refreshHash] = await Promise.all([sha256Hex(access), sha256Hex(refresh)]);
    const t = Math.floor(now());
    const values = [
      this.clientId,
      JSON.stringify(scopes),
      this.resource,
      this.settings.ownerUserId,
      accessHash,
      refreshHash,
      t + ACCESS_TTL,
      t + REFRESH_TTL,
    ];
    const write = () => {
      if (grantId === null) {
        this.store.run("INSERT INTO oauth_grants VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", tokenUrlsafe(24), ...values);
      } else {
        this.store.run(
          "UPDATE oauth_grants SET client_id=?, scopes=?, resource=?, subject=?, access_hash=?, refresh_hash=?, " +
            "access_expires_at=?, refresh_expires_at=? WHERE grant_id=?",
          ...values,
          grantId,
        );
      }
    };
    const body = {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_TTL,
      scope: scopes.join(" "),
      refresh_token: refresh,
    };
    return { write, body };
  }

  async token(request: Request): Promise<Response> {
    const form = await readForm(request);
    if (!form) return oauthError("invalid_request", "Expected a URL-encoded form");
    const grantType = single(form, "grant_type");
    const clientId = single(form, "client_id");
    if (clientId !== this.clientId || !this.settings.redirectUri) {
      return oauthError("invalid_client", "Unknown client", 401);
    }
    if (single(form, "client_secret")) return oauthError("invalid_client", "This client has no secret", 401);
    if (grantType === "authorization_code") return this.exchangeCode(form);
    if (grantType === "refresh_token") return this.exchangeRefresh(form);
    return oauthError("unsupported_grant_type", "Unsupported grant_type");
  }

  private async exchangeCode(form: URLSearchParams): Promise<Response> {
    const code = single(form, "code");
    const verifier = single(form, "code_verifier");
    if (!code || !verifier) return oauthError("invalid_request", "code and code_verifier are required");
    const codeHash = await sha256Hex(code);
    const row = this.tx(() =>
      this.store.first<{ params: string; expires_at: number }>("SELECT * FROM oauth_codes WHERE code_hash=?", codeHash),
    );
    if (!row) return oauthError("invalid_grant", "Invalid or already used authorization code");
    const params = this.deserialize(row.params);
    if (!params) return oauthError("invalid_grant", "Authorization settings have changed");
    const redirect = single(form, "redirect_uri");
    if (params.redirect_uri_provided_explicitly && redirect !== params.redirect_uri) {
      return oauthError("invalid_request", "redirect_uri did not match the authorization request");
    }
    if ((await sha256B64url(verifier)) !== params.code_challenge) {
      return oauthError("invalid_grant", "incorrect code_verifier");
    }
    const resource = single(form, "resource");
    if (resource !== null && resource !== this.resource) return oauthError("invalid_target", "Unknown resource");
    const issued = await this.issue(params.scopes, null);
    const consumed = this.tx(() => {
      if (!this.store.run("DELETE FROM oauth_codes WHERE code_hash=?", codeHash)) return false;
      issued.write();
      return true;
    });
    if (!consumed) return oauthError("invalid_grant", "Invalid or already used authorization code");
    return json(issued.body, 200, HEADERS);
  }

  private async exchangeRefresh(form: URLSearchParams): Promise<Response> {
    const token = single(form, "refresh_token");
    if (!token) return oauthError("invalid_request", "refresh_token is required");
    const digest = await sha256Hex(token);
    const lookup = this.tx(() => {
      const row = this.store.first<{ grant_id: string; scopes: string; resource: string; subject: string }>(
        "SELECT * FROM oauth_grants WHERE refresh_hash=? AND client_id=?",
        digest,
        this.clientId,
      );
      if (row) return { row, revoked: false };
      // Reuse of a rotated refresh token invalidates its successor.
      const grant = this.store.first<{ grant_id: string }>(
        "SELECT grant_id FROM oauth_retired_refresh WHERE token_hash=?",
        digest,
      );
      if (grant) {
        this.store.run("DELETE FROM oauth_retired_refresh WHERE grant_id=?", grant.grant_id);
        this.store.run("DELETE FROM oauth_grants WHERE grant_id=?", grant.grant_id);
      }
      return { row: null, revoked: !!grant };
    });
    if (lookup.revoked) this.onRevoke();
    const row = lookup.row;
    if (!row || row.resource !== this.resource || row.subject !== this.settings.ownerUserId) {
      return oauthError("invalid_grant", "Invalid or already used refresh token");
    }
    const granted: string[] = JSON.parse(row.scopes);
    const scopeParam = single(form, "scope");
    const scopes = scopeParam ? scopeParam.split(" ").filter(Boolean) : granted;
    if (scopes.some((s) => !granted.includes(s))) return oauthError("invalid_scope", "Cannot expand the granted scopes");
    const issued = await this.issue(scopes, row.grant_id);
    const ok = this.tx(() => {
      if (!this.store.first("SELECT 1 FROM oauth_grants WHERE refresh_hash=?", digest)) return false;
      this.store.run("INSERT INTO oauth_retired_refresh VALUES (?, ?)", digest, row.grant_id);
      issued.write();
      return true;
    });
    if (!ok) return oauthError("invalid_grant", "Invalid or already used refresh token");
    return json(issued.body, 200, HEADERS);
  }

  // ----- /revoke -----

  async revoke(request: Request): Promise<Response> {
    const form = await readForm(request);
    if (!form) return oauthError("invalid_request", "Expected a URL-encoded form");
    const token = single(form, "token");
    const clientId = single(form, "client_id");
    if (clientId !== null && clientId !== this.clientId) return oauthError("invalid_client", "Unknown client", 401);
    if (token) {
      const digest = await sha256Hex(token);
      this.tx(() => {
        const grants = this.store.all<{ grant_id: string }>(
          "SELECT grant_id FROM oauth_grants WHERE access_hash=? OR refresh_hash=? " +
            "OR grant_id IN (SELECT grant_id FROM oauth_retired_refresh WHERE token_hash=?)",
          digest,
          digest,
          digest,
        );
        for (const g of grants) {
          this.store.run("DELETE FROM oauth_retired_refresh WHERE grant_id=?", g.grant_id);
          this.store.run("DELETE FROM oauth_grants WHERE grant_id=?", g.grant_id);
        }
      });
      this.onRevoke();
    }
    return new Response(null, { status: 200, headers: HEADERS });
  }

  /** Invalidate every OAuth login, code and token; bridge data is separate. */
  revokeAll(): void {
    this.store.tx(() => {
      for (const table of ["oauth_pending", "oauth_codes", "oauth_retired_refresh", "oauth_grants"]) {
        this.store.run(`DELETE FROM ${table}`);
      }
    });
    this.onRevoke();
  }

  // ----- resource server -----

  async verifyAccessToken(request: Request): Promise<AccessToken | null | "missing"> {
    const header = request.headers.get("authorization") ?? "";
    const [scheme, token] = [header.slice(0, 7), header.slice(7)];
    if (scheme.toLowerCase() !== "bearer " || !token) return "missing";
    const digest = await sha256Hex(token);
    const row = this.store.first<{ client_id: string; scopes: string; resource: string; subject: string }>(
      "SELECT * FROM oauth_grants WHERE access_hash=? AND access_expires_at>?",
      digest,
      now(),
    );
    if (!row || row.resource !== this.resource || row.subject !== this.settings.ownerUserId || row.client_id !== this.clientId) {
      return null;
    }
    return { clientId: row.client_id, scopes: JSON.parse(row.scopes), subject: row.subject };
  }

  unauthorized(invalid: boolean): Response {
    const params = invalid
      ? `Bearer error="invalid_token", error_description="Authentication failed. The provided bearer token is invalid, expired, or no longer recognized by the server.", resource_metadata="${this.resourceMetadataUrl}"`
      : `Bearer resource_metadata="${this.resourceMetadataUrl}"`;
    const body = invalid
      ? { error: "invalid_token", error_description: "Authentication failed. The provided bearer token is invalid, expired, or no longer recognized by the server." }
      : { error: "invalid_token", error_description: "Authentication required" };
    return json(body, 401, { "WWW-Authenticate": params });
  }
}
