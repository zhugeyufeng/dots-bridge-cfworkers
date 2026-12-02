/** Environment-based configuration, replacing upstream's bridge.toml. */

export interface Env {
  BRIDGE: DurableObjectNamespace;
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

export function loadSettings(env: Env): Settings {
  const ownerKey = env.OWNER_KEY ?? "";
  const apiKey = env.API_KEY ?? "";
  const storageKey = env.STORAGE_KEY ?? "";
  if (ownerKey.length < 32) throw new ConfigError("OWNER_KEY secret must contain at least 32 characters");
  if (apiKey.length < 32) throw new ConfigError("API_KEY secret must contain at least 32 characters");
  if (ownerKey === apiKey) throw new ConfigError("Use separate OWNER_KEY and API_KEY values");
  if (!storageKey) throw new ConfigError("STORAGE_KEY secret is required");
  let publicBaseUrl: string | null = null;
  if (env.PUBLIC_BASE_URL) {
    const raw = env.PUBLIC_BASE_URL.replace(/\/+$/, "");
    safeUrl(raw, { origin: true });
    publicBaseUrl = raw;
  }
  let redirectUri: string | null = env.REDIRECT_URI || null;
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
    allowInsecureCallbacks: (env.DEV_ALLOW_INSECURE_CALLBACKS ?? "").toLowerCase() === "true",
  };
}
