/** Small, dependency-free helpers shared by the bridge, OAuth and connector code. */

export class BridgeError extends Error {
  /** An error safe to return through HTTP and MCP (contains no credentials). */
  constructor(
    public code: string,
    message: string,
    public status = 400,
    public rpcCode = -32602,
  ) {
    super(message);
  }
}

const encoder = new TextEncoder();

export const now = (): number => Date.now() / 1000;

/** UTC ISO 8601 with a trailing Z (millisecond precision). */
export function iso8601(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

export function bytesToB64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function b64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function b64url(bytes: Uint8Array): string {
  return bytesToB64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Equivalent to Python's secrets.token_urlsafe(n). */
export function tokenUrlsafe(n = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(n)));
}

export function uuidHex(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

export async function sha256Hex(value: string | Uint8Array): Promise<string> {
  const data = typeof value === "string" ? encoder.encode(value) : value;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256B64url(value: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

/** Constant-time comparison of two strings (compares SHA-256 digests). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0 && a.length === b.length;
}

export function utf8Length(value: string): number {
  return encoder.encode(value).length;
}

/** True when the string contains no lone UTF-16 surrogates. */
export function isWellFormed(value: string): boolean {
  const fn = (value as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof fn === "function") return fn.call(value);
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Sorted-key, compact JSON used for idempotency fingerprints. Rejects non-finite numbers. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Non-finite JSON number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (isObject(value)) {
    const keys = Object.keys(value).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
  }
  throw new TypeError("Unsupported JSON value");
}

export const CHANNEL_RE = /^[\p{L}\p{N}_.-]+$/u;
export const CONSUMER_RE = /^[A-Za-z0-9_.:-]+$/;

export function validChannel(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 128 && CHANNEL_RE.test(value);
}

export function nonEmptyText(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= max &&
    value.trim().length > 0 &&
    isWellFormed(value)
  );
}

export function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  const h = new Headers(headers);
  if (!h.has("content-type")) h.set("content-type", "application/json");
  return new Response(JSON.stringify(body), { status, headers: h });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** AES-256-GCM encryption for stored webhook destinations (replaces Fernet). */
export class Cipher {
  private keyPromise: Promise<CryptoKey>;

  constructor(base64Key: string) {
    let raw: Uint8Array;
    try {
      raw = b64ToBytes(base64Key.replace(/-/g, "+").replace(/_/g, "/"));
    } catch {
      throw new Error("STORAGE_KEY must be base64");
    }
    if (raw.length !== 32) throw new Error("STORAGE_KEY must decode to 32 bytes");
    this.keyPromise = crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  async encrypt(plain: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.keyPromise, encoder.encode(plain)),
    );
    const out = new Uint8Array(iv.length + data.length);
    out.set(iv);
    out.set(data, iv.length);
    return bytesToB64(out);
  }

  /** Encrypt bytes: 12-byte IV followed by the ciphertext; `aad` binds it to its place (e.g. file chunk). */
  async encryptBytes(plain: Uint8Array, aad: string): Promise<Uint8Array> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(aad) }, await this.keyPromise, plain),
    );
    const out = new Uint8Array(iv.length + data.length);
    out.set(iv);
    out.set(data, iv.length);
    return out;
  }

  async decryptBytes(sealed: Uint8Array, aad: string): Promise<Uint8Array> {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: sealed.subarray(0, 12), additionalData: encoder.encode(aad) },
        await this.keyPromise,
        sealed.subarray(12),
      ),
    );
  }

  async decrypt(token: string): Promise<string> {
    const bytes = b64ToBytes(token);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.subarray(0, 12) },
      await this.keyPromise,
      bytes.subarray(12),
    );
    return new TextDecoder().decode(plain);
  }
}
