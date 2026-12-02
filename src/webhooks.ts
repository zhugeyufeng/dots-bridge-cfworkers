/** Standard Webhooks signatures and bounded delivery to public HTTPS endpoints. */

import { b64ToBytes, bytesToB64 } from "./util";

export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_RESPONSE_BYTES = 16 * 1024;
export const DELIVERY_TIMEOUT_MS = 10_000;

const encoder = new TextEncoder();

/** A permanent, non-retryable destination problem (bad URL, oversized body or response). */
export class WebhookDestinationError extends Error {}

/** Decode a Standard Webhooks secret containing a 24–64 byte key. */
export function signingKey(secret: unknown): Uint8Array {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) throw new Error("Expected a whsec_ signing secret");
  const body = secret.slice(6);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(body) || body.length % 4 !== 0) throw new Error("Invalid signing secret");
  const key = b64ToBytes(body);
  if (key.length < 24 || key.length > 64) throw new Error("Signing key must contain 24–64 bytes");
  return key;
}

async function hmac(key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, message));
}

/**
 * Serialize once and sign the exact UTF-8 bytes, optionally with two keys.
 * The stable message ID identifies retries; timestamp and signatures change per attempt.
 */
export async function signedBody(
  subscriptionId: string,
  secret: string,
  messageId: string,
  payload: unknown,
  oldSecret?: string | null,
): Promise<{ body: Uint8Array; headers: Record<string, string> }> {
  const body = encoder.encode(JSON.stringify(payload));
  if (body.length > MAX_BODY_BYTES) throw new Error("Event exceeds 256 KiB");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const prefix = encoder.encode(`${messageId}.${timestamp}.`);
  const message = new Uint8Array(prefix.length + body.length);
  message.set(prefix);
  message.set(body, prefix.length);
  const keys = [signingKey(secret)];
  if (oldSecret) keys.push(signingKey(oldSecret));
  const signatures: string[] = [];
  for (const key of keys) {
    const signature = "v1," + bytesToB64(await hmac(key, message));
    if (!signatures.includes(signature)) signatures.push(signature);
  }
  return {
    body,
    headers: {
      "Content-Type": "application/json",
      "webhook-id": messageId,
      "webhook-timestamp": timestamp,
      "webhook-signature": signatures.join(" "),
      "X-MCP-Subscription-Id": subscriptionId,
    },
  };
}

function privateIPv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/**
 * Accept HTTPS callback URLs on port 443 whose host is a public name or address.
 *
 * Workers cannot resolve DNS or pin a validated IP before connecting the way
 * upstream does; Cloudflare's edge does not route Worker subrequests to private
 * networks, and literal private/loopback hosts are rejected here.
 */
export function validateUrl(url: unknown, allowInsecure = false): URL {
  const fail = () => new WebhookDestinationError("Callback must be an HTTPS URL on port 443");
  if (typeof url !== "string" || !url || /[\s\x00-\x1f\x7f\\#]/.test(url)) throw fail();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw fail();
  }
  if (allowInsecure) {
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw fail();
    return parsed;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "https:" ||
    !host ||
    parsed.username ||
    parsed.password ||
    (parsed.port !== "" && parsed.port !== "443") ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.startsWith("[") ||
    privateIPv4(host) ||
    !host.includes(".")
  ) {
    throw fail();
  }
  return parsed;
}

export interface WebhookResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  text: string;
}

export type WebhookPost = (url: string, body: Uint8Array, headers: Record<string, string>) => Promise<WebhookResponse>;

/** POST once without redirects, bounded in time and response size. */
export function makeWebhookPost(allowInsecure: boolean): WebhookPost {
  return async (url, body, headers) => {
    validateUrl(url, allowInsecure);
    if (body.length > MAX_BODY_BYTES) throw new WebhookDestinationError("Event exceeds 256 KiB");
    const response = await fetch(url, {
      method: "POST",
      body,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_RESPONSE_BYTES) {
          await reader.cancel();
          throw new WebhookDestinationError("Callback response exceeds 16 KiB");
        }
        chunks.push(value);
      }
    }
    const all = new Uint8Array(size);
    let offset = 0;
    for (const c of chunks) {
      all.set(c, offset);
      offset += c.length;
    }
    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      headers: response.headers,
      text: new TextDecoder().decode(all),
    };
  };
}

