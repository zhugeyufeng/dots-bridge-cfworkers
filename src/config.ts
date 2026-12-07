/** Environment-based configuration, replacing upstream's bridge.toml. */

import type { ToolMode } from "./openai/tools";

function toolMode(env: Env): ToolMode {
  const value = (env.CONNECTOR_TOOLS || "").toLowerCase();
  if (value === "passthrough" || value === "ignore" || value === "reject") return value;
  if (value) throw new ConfigError("CONNECTOR_TOOLS must be passthrough, ignore or reject");
  return (env.CONNECTOR_IGNORE_TOOLS ?? "").toLowerCase() === "false" ? "reject" : "passthrough";
}

export interface Env {
  BRIDGE: DurableObjectNamespace;
  /** wrangler.jsonc version_metadata: the running deployment's version ID and upload time. */
  CF_VERSION_METADATA?: { id?: string; tag?: string; timestamp?: string };
  // Secrets (wrangler secret put ...)
  OWNER_KEY: string;
  API_KEY: string;
  STORAGE_KEY: string;
  // Vars (wrangler.jsonc "vars")
  PUBLIC_BASE_URL?: string;
  REDIRECT_URI?: string;
  CLIENT_ID?: string;
  OWNER_USER_ID?: string;
  SUBSCRIPTION_TTL_SECONDS?: string;
  REPLY_TIMEOUT_SECONDS?: string;
  MAX_DELIVERY_ATTEMPTS?: string;
  RETRY_BASE_SECONDS?: string;
  CONNECTOR_ENABLED?: string;
  CONNECTOR_CHANNEL?: string;
  CONNECTOR_SUBSCRIPTION_ID?: string;
  CONNECTOR_REPLY_TIMEOUT_SECONDS?: string;
  CONNECTOR_MODEL?: string;
  /** Client tool definitions: passthrough (default), ignore, or reject (upstream behaviour). */
  CONNECTOR_TOOLS?: string;
  /** Older switch: "false" means reject. Used only when CONNECTOR_TOOLS is unset. */
  CONNECTOR_IGNORE_TOOLS?: string;
  /** Local development only: accept http:// and loopback webhook callbacks. */
  DEV_ALLOW_INSECURE_CALLBACKS?: string;
}

export interface Settings {
  publicBaseUrl: string | null;
  redirectUri: string | null;
  clientId: string;
  ownerUserId: string;
  ownerKey: string;
  apiKey: string;
  storageKey: string;
  subscriptionTtlSeconds: number;
  replyTimeoutSeconds: number;
  maxDeliveryAttempts: number;
  retryBaseSeconds: number;
  connectorEnabled: boolean;
  connectorChannel: string;
  connectorSubscriptionId: string | null;
  connectorReplyTimeout: number;
  connectorModel: string;
  connectorTools: ToolMode;
  allowInsecureCallbacks: boolean;
}

export class ConfigError extends Error {}

function int(value: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be an integer in ${min}..${max}`);
  return n;
}

function num(value: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= min || n > max) throw new ConfigError(`${name} must be a number in (${min}, ${max}]`);
  return n;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Validate an HTTPS origin (HTTP allowed only on loopback). */
export function safeUrl(value: string, { allowQuery = false, origin = false } = {}): URL {
  if (/\s/.test(value)) throw new ConfigError("URL must not contain whitespace");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError("Invalid URL");
  }
  const localHttp = url.protocol === "http:" && LOOPBACK.has(url.hostname);
  if (
    !url.hostname ||
    (url.protocol !== "https:" && !localHttp) ||
    url.username ||
    url.password ||
    value.includes("#") ||
    (url.search && !allowQuery)
  ) {
    throw new ConfigError("URLs must use HTTPS (HTTP is allowed only on loopback)");
  }
  if (origin && url.pathname !== "/") throw new ConfigError("PUBLIC_BASE_URL must be an origin without a path");
  return url;
}

/** Settings the admin page can store in the Durable Object. Worker secrets/vars take precedence. */
export const MANAGED = ["OWNER_KEY", "API_KEY", "STORAGE_KEY", "PUBLIC_BASE_URL", "REDIRECT_URI"] as const;
export type ManagedName = (typeof MANAGED)[number];
export type StoredConfig = Partial<Record<ManagedName, string>>;
export const GENERATED_KEYS = ["OWNER_KEY", "API_KEY", "STORAGE_KEY"] as const;

/** Effective value and where it came from. */
export function resolve(env: Env, stored: StoredConfig, name: ManagedName): { value: string; source: "secret" | "admin" | "none" } {
  const fromEnv = (env[name] ?? "").trim();
  if (fromEnv) return { value: fromEnv, source: "secret" };
  const fromStore = (stored[name] ?? "").trim();
  if (fromStore) return { value: fromStore, source: "admin" };
  return { value: "", source: "none" };
}

/** Keys that are neither set as secrets nor generated yet; non-empty means setup is required. */
export function missingKeys(env: Env, stored: StoredConfig): string[] {
  return GENERATED_KEYS.filter((name) => !resolve(env, stored, name).value);
}

export function validateStorageKey(value: string): void {
  let bytes = 0;
  try {
    bytes = atob(value.replace(/-/g, "+").replace(/_/g, "/")).length;
  } catch {
    throw new ConfigError("STORAGE_KEY must be base64");
  }
  if (bytes !== 32) throw new ConfigError("STORAGE_KEY must decode to 32 bytes");
}

export function loadSettings(env: Env, stored: StoredConfig = {}): Settings {
  const ownerKey = resolve(env, stored, "OWNER_KEY").value;
  const apiKey = resolve(env, stored, "API_KEY").value;
  const storageKey = resolve(env, stored, "STORAGE_KEY").value;
  if (ownerKey.length < 32) throw new ConfigError("OWNER_KEY must contain at least 32 characters (open /admin to generate keys)");
  if (apiKey.length < 32) throw new ConfigError("API_KEY must contain at least 32 characters (open /admin to generate keys)");
  if (ownerKey === apiKey) throw new ConfigError("Use separate OWNER_KEY and API_KEY values");
  if (!storageKey) throw new ConfigError("STORAGE_KEY is required (open /admin to generate keys)");
  validateStorageKey(storageKey);
  let publicBaseUrl: string | null = null;
  const base = resolve(env, stored, "PUBLIC_BASE_URL").value;
  if (base) {
    const raw = base.replace(/\/+$/, "");
    safeUrl(raw, { origin: true });
    publicBaseUrl = raw;
  }
  const redirectUri: string | null = resolve(env, stored, "REDIRECT_URI").value || null;
  if (redirectUri) safeUrl(redirectUri, { allowQuery: true });
  const clientId = (env.CLIENT_ID ?? "dots-bridge").trim() || "dots-bridge";
  const ownerUserId = (env.OWNER_USER_ID ?? "owner").trim() || "owner";
  const channel = env.CONNECTOR_CHANNEL || "default";
  if (!/^[\p{L}\p{N}_.-]{1,128}$/u.test(channel)) throw new ConfigError("CONNECTOR_CHANNEL is invalid");
  const model = env.CONNECTOR_MODEL || "dots";
  if (model.length > 128) throw new ConfigError("CONNECTOR_MODEL is too long");
  return {
    publicBaseUrl,
    redirectUri,
    clientId,
    ownerUserId,
    ownerKey,
    apiKey,
    storageKey,
    subscriptionTtlSeconds: int(env.SUBSCRIPTION_TTL_SECONDS, 86400, 1, 604800, "SUBSCRIPTION_TTL_SECONDS"),
    replyTimeoutSeconds: int(env.REPLY_TIMEOUT_SECONDS, 3600, 1, 604800, "REPLY_TIMEOUT_SECONDS"),
    maxDeliveryAttempts: int(env.MAX_DELIVERY_ATTEMPTS, 5, 1, 20, "MAX_DELIVERY_ATTEMPTS"),
    retryBaseSeconds: num(env.RETRY_BASE_SECONDS, 1, 0, 3600, "RETRY_BASE_SECONDS"),
    connectorEnabled: (env.CONNECTOR_ENABLED ?? "true").toLowerCase() !== "false",
    connectorChannel: channel,
    connectorSubscriptionId: env.CONNECTOR_SUBSCRIPTION_ID || null,
    connectorReplyTimeout: num(env.CONNECTOR_REPLY_TIMEOUT_SECONDS, 600, 0, 86400, "CONNECTOR_REPLY_TIMEOUT_SECONDS"),
    connectorModel: model,
    connectorTools: toolMode(env),
    allowInsecureCallbacks: (env.DEV_ALLOW_INSECURE_CALLBACKS ?? "").toLowerCase() === "true",
  };
}
