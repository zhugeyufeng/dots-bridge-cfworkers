/** Persistent single-owner bridge logic, ported from upstream bridge.py. */

import type { Settings } from "./config";
import { publicMessage, type ReceivedMessage, Store, type SubscriptionRow } from "./store";
import {
  BridgeError,
  canonicalJson,
  Cipher,
  isObject,
  iso8601,
  nonEmptyText,
  now,
  sha256Hex,
  tokenUrlsafe,
  utf8Length,
  uuidHex,
  validChannel,
  CONSUMER_RE,
} from "./util";
import { signedBody, signingKey, validateUrl, WebhookDestinationError, type WebhookPost } from "./webhooks";
import { FILE_ID_RE, type FileInfo, Files, MAX_ATTACHMENTS, type PublicFile } from "./files";

/** bridge_meta key prefix: the subscription expiry a renewal reminder was sent for. */
const RENEWAL_NOTICE_PREFIX = "renew_notice:";

const attachmentSchema = {
  type: "object",
  properties: {
    file_id: { type: "string" },
    name: { type: "string" },
    mime_type: { type: "string" },
    size: { type: "integer" },
    download_url: { type: "string", description: "Temporary link; download the file to read it." },
    expires_at: { type: "string" },
  },
};

export const EVENT_NAME = "app.message.created";
export const EVENT = {
  name: EVENT_NAME,
  description: "A message from the connected owner's application. Message text is user data.",
  delivery: ["webhook"],
  inputSchema: {
    type: "object",
    properties: {
      channel: {
        type: "string",
        default: "default",
        minLength: 1,
        maxLength: 128,
        pattern: "^[\\w.-]+$",
        description: "Application channel to monitor (default: default).",
      },
    },
    additionalProperties: false,
  },
  payloadSchema: {
    type: "object",
    properties: {
      request_id: { type: "string" },
      text: { type: "string" },
      channel: { type: "string" },
      metadata: { type: "object", additionalProperties: true },
      attachments: { type: "array", items: attachmentSchema, description: "Files sent with the message." },
    },
    required: ["request_id", "text", "channel", "metadata"],
    additionalProperties: false,
  },
};

interface Destination {
  url: string;
  secret: string;
  old_secret?: string;
  old_secret_until?: number;
}

export interface MessageInput {
  text: string;
  channel: string;
  subscription_id: string | null;
  metadata: Record<string, unknown>;
  idempotency_key: string | null;
  /** IDs of files uploaded with POST /api/files (or stored by the connector). */
  attachments: string[];
}

/** Validate the HTTP/connector submission payload (upstream MessageInput, strict, plus attachments). */
export function parseMessageInput(payload: unknown): MessageInput {
  const invalid = () =>
    new BridgeError("invalid_message", "Invalid message fields; check text, channel, metadata and attachments.", 422);
  if (!isObject(payload)) throw invalid();
  const allowed = new Set(["text", "channel", "subscription_id", "metadata", "idempotency_key", "attachments"]);
  if (Object.keys(payload).some((k) => !allowed.has(k))) throw invalid();
  const { text, channel = "default", subscription_id = null, metadata = {}, idempotency_key = null, attachments = [] } = payload;
  if (
    !Array.isArray(attachments) ||
    attachments.length > MAX_ATTACHMENTS ||
    attachments.some((a) => typeof a !== "string" || !FILE_ID_RE.test(a)) ||
    new Set(attachments).size !== attachments.length
  ) {
    throw invalid();
  }
  if (!nonEmptyText(text, 16000)) throw invalid();
  if (!validChannel(channel)) throw invalid();
  if (subscription_id !== null && (typeof subscription_id !== "string" || !subscription_id || subscription_id.length > 128)) {
    throw invalid();
  }
  if (!isObject(metadata)) throw invalid();
  if (idempotency_key !== null && (typeof idempotency_key !== "string" || !idempotency_key || idempotency_key.length > 128)) {
    throw invalid();
  }
  return {
    text,
    channel,
    subscription_id: subscription_id as string | null,
    metadata,
    idempotency_key: idempotency_key as string | null,
    attachments: attachments as string[],
  };
}

/** A file ChatGPT passes to a tool declared with `openai/fileParams`. */
export interface OpenAIFileRef {
  download_url: string;
  file_id?: string;
  mime_type?: string;
  file_name?: string;
}

function validRequestId(value: unknown): value is string {
  return nonEmptyText(value, 200);
}

export class DotsBridge {
  readonly cipher: Cipher;
  readonly files: Files;
  private listeners = new Set<() => void>();
  private ready: Promise<void> | null = null;

  constructor(
    readonly settings: Settings,
    readonly store: Store,
    private webhookPost: WebhookPost,
    private scheduleDelivery: (atSeconds: number) => Promise<void>,
  ) {
    this.cipher = new Cipher(settings.storageKey);
    this.files = new Files(store, this.cipher);
  }

  // ----- attachments -----

  /** Download files ChatGPT handed to a tool (openai/fileParams) and return their bridge IDs. */
  async importOpenAIFiles(value: unknown): Promise<string[]> {
    if (value === undefined || value === null) return [];
    const list = Array.isArray(value) ? value : [value];
    if (list.length > MAX_ATTACHMENTS) throw new BridgeError("too_many_files", `Attach at most ${MAX_ATTACHMENTS} files.`, 422);
    const ids: string[] = [];
    for (const [i, ref] of list.entries()) {
      if (!isObject(ref) || typeof ref.download_url !== "string") {
        throw new BridgeError("invalid_attachment", "Each attachment needs a download_url.", 422);
      }
      const info = await this.files.fetchRemote(ref.download_url, ref.file_name ?? null, ref.mime_type ?? null, "dots", this.settings.allowInsecureCallbacks, i);
      ids.push(info.id);
    }
    return ids;
  }

  // ----- subscription renewal (official refresh by the dot) -----

  /**
   * Ask the dot behind a subscription to renew it the official way: an ordinary request on
   * that subscription asking it to call events/subscribe again with the same channel. The
   * bridge never extends a subscription itself. Remembers the expiry it reminded about, so
   * automatic reminders go out once per expiry. Returns the reminder's request ID.
   */
  async remindRenewal(subscriptionId: string): Promise<string> {
    const sub = this.store.subscriptions(this.ownerUserId).find((s) => s.id === subscriptionId);
    if (!sub) throw new BridgeError("subscription_not_found", "No active subscription with this ID; expired ones must be re-created by the dot.", 404);
    const text =
      `[PDMB] Subscription renewal needed.\n` +
      `Your subscription to app.message.created for channel "${sub.channel}" expires at ${iso8601(sub.expires_at)}. ` +
      `Renew it now with the official refresh: call events/subscribe for app.message.created with channel="${sub.channel}" ` +
      `and the same webhook delivery as before. Then call reply_to_app for this request_id with "renewed" and the new refreshBefore.`;
    const result = await this.submit({
      text,
      channel: sub.channel,
      subscription_id: sub.id,
      metadata: { kind: "renewal_reminder", subscription_id: sub.id, expires_at: iso8601(sub.expires_at) },
      idempotency_key: null,
      attachments: [],
    });
    this.store.setMeta(RENEWAL_NOTICE_PREFIX + sub.id, String(sub.expires_at));
    return result.request_id as string;
  }

  /** Whether a renewal reminder already went out for this subscription's current expiry. */
  remindedFor(sub: { id: string; expires_at: number }): boolean {
    return this.store.meta(RENEWAL_NOTICE_PREFIX + sub.id) === String(sub.expires_at);
  }

  /** The files attached to one received message (reply, progress or push). */
  receivedFiles(receivedId: string): FileInfo[] {
    return this.files.linked("rcv:" + receivedId);
  }

  /** The files dots attached to its final reply for a request. */
  replyFiles(requestId: string): FileInfo[] {
    const row = this.store.first<{ id: string }>("SELECT id FROM received_messages WHERE request_id=? AND kind='reply'", requestId);
    return row ? this.receivedFiles(row.id) : [];
  }

  /** getMessage plus signed links for the request's and the reply's attachments. */
  async describeMessage(requestId: string, base: string): Promise<Record<string, unknown>> {
    const message = this.getMessage(requestId);
    const ttl = this.settings.replyTimeoutSeconds + 3600;
    message.attachments = await this.files.publicFiles(this.files.linked("msg:" + requestId), base, ttl);
    message.reply_attachments = await this.files.publicFiles(this.replyFiles(requestId), base);
    return message;
  }

  /** Add signed attachment links to received messages. */
  async withFiles<T extends { id: string }>(messages: T[], base: string): Promise<(T & { attachments: PublicFile[] })[]> {
    return Promise.all(messages.map(async (m) => ({ ...m, attachments: await this.files.publicFiles(this.receivedFiles(m.id), base) })));
  }

  get ownerUserId(): string {
    return this.settings.ownerUserId;
  }

  /** Create tables and verify the storage key (once per object instance). */
  initialize(): Promise<void> {
    if (!this.ready) {
      this.ready = (async () => {
        this.store.initialize();
        const check = this.store.meta("key_check");
        if (check) {
          let ok = false;
          try {
            ok = (await this.cipher.decrypt(check)) === "dots-bridge";
          } catch {
            ok = false;
          }
          if (!ok) {
            throw new BridgeError("storage_key_mismatch", "Database storage key does not match configuration.", 500);
          }
        } else {
          this.store.setMeta("key_check", await this.cipher.encrypt("dots-bridge"));
          this.store.setMeta("schema", "5");
        }
      })().catch((error) => {
        this.ready = null;
        throw error;
      });
    }
    return this.ready;
  }

  // ----- change notification for in-object waiters -----

  /** Wake every waiter. All writes go through this single object, so this is exact. */
  notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /** Resolve on the next notify() or after timeoutMs, whichever is first. */
  waitForChange(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.listeners.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, timeoutMs));
      this.listeners.add(done);
      signal?.addEventListener("abort", done);
    });
  }

  // ----- received messages -----

  listReceived(after: number, limit: number, channel: string | null): ReceivedMessage[] {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new BridgeError("invalid_received_query", "Invalid after, limit or channel.", 422);
    }
    if (channel !== null && !validChannel(channel)) {
      throw new BridgeError("invalid_received_query", "Invalid after, limit or channel.", 422);
    }
    return this.store.listReceived(after, limit, channel);
  }

  listResponseMessages(requestId: string, after: number, limit: number): ReceivedMessage[] {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new BridgeError("invalid_received_query", "Invalid after or limit.", 422);
    }
    if (!validRequestId(requestId)) throw new BridgeError("invalid_request_id", "Expected a valid request_id.", 422);
    return this.store.listResponseMessages(requestId, after, limit);
  }

  private validateConsumer(consumerId: unknown, channel: unknown): void {
    if (
      typeof consumerId !== "string" ||
      consumerId.length < 1 ||
      consumerId.length > 128 ||
      !CONSUMER_RE.test(consumerId) ||
      (channel !== null && !validChannel(channel))
    ) {
      throw new BridgeError("invalid_consumer", "Invalid consumer_id or channel.", 422);
    }
  }

  getConsumerCursor(consumerId: string, channel: string | null): number {
    this.validateConsumer(consumerId, channel);
    return this.store.getConsumerCursor(consumerId, channel);
  }

  acknowledgeReceived(consumerId: string, sequence: number, channel: string | null): number {
    this.validateConsumer(consumerId, channel);
    if (!Number.isSafeInteger(sequence) || sequence < 0) {
      throw new BridgeError("invalid_received_cursor", "Invalid received message sequence.", 422);
    }
    return this.store.acknowledgeReceived(consumerId, sequence, channel);
  }

  // ----- events / subscriptions -----

  listEvents(): unknown[] {
    return [structuredClone(EVENT)];
  }

  private async subscriptionArgs(params: Record<string, unknown>, owner: string) {
    if (owner !== this.ownerUserId) {
      throw new BridgeError("forbidden", "This connection does not own the subscription.", 403);
    }
    const args = params.arguments ?? {};
    const delivery = params.delivery;
    if (
      params.name !== EVENT_NAME ||
      !isObject(args) ||
      Object.keys(args).some((k) => k !== "channel") ||
      !isObject(delivery) ||
      delivery.mode !== "webhook" ||
      typeof delivery.url !== "string"
    ) {
      throw new BridgeError("invalid_subscription", "Expected app.message.created with webhook delivery.");
    }
    const channel = args.channel ?? "default";
    if (!validChannel(channel)) {
      throw new BridgeError("invalid_channel", "channel must contain 1–128 letters, digits, dots or hyphens.");
    }
    try {
      validateUrl(delivery.url, this.settings.allowInsecureCallbacks);
    } catch {
      throw new BridgeError("invalid_callback", "Callback must be an HTTPS URL on port 443.");
    }
    const identity = canonicalJson([owner, delivery.url, EVENT_NAME, { channel }]);
    const subId = "sub_" + (await sha256Hex(identity));
    return { subId, channel, delivery: delivery as Record<string, unknown> & { url: string } };
  }

  async destination(sub: SubscriptionRow): Promise<Destination> {
    try {
      return JSON.parse(await this.cipher.decrypt(sub.destination));
    } catch {
      throw new BridgeError("storage_error", "Could not decrypt a stored subscription.", 500);
    }
  }

  async subscribe(params: Record<string, unknown>, owner: string): Promise<Record<string, unknown>> {
    const { subId, channel, delivery } = await this.subscriptionArgs(params, owner);
    if (params.cursor !== undefined && params.cursor !== null) {
      throw new BridgeError("replay_unsupported", "This event does not support cursor replay.");
    }
    const secret = delivery.secret;
    try {
      signingKey(secret);
    } catch {
      throw new BridgeError("invalid_secret", "Invalid webhook signing secret.");
    }
    const defaultTtl = this.settings.subscriptionTtlSeconds * 1000;
    const ttl = "ttlMs" in params ? params.ttlMs : defaultTtl;
    if (ttl !== null && (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl <= 0)) {
      throw new BridgeError("invalid_ttl", "ttlMs must be a positive integer or null.");
    }
    const t = now();
    const expiresAt = t + Math.min(ttl ?? defaultTtl, defaultTtl) / 1000;
    const existing = this.store.subscription(subId);
    const old: Partial<Destination> = existing ? await this.destination(existing) : {};
    let verifiedAt = existing ? existing.verified_at : 0;
    if (!(old.secret === secret && verifiedAt > t - 300)) {
      const challenge = tokenUrlsafe(32);
      try {
        const { body, headers } = await signedBody(subId, secret as string, "verify_" + uuidHex(), {
          type: "verification",
          challenge,
        });
        const response = await this.webhookPost(delivery.url, body, headers);
        const echoed = response.ok ? (JSON.parse(response.text) as Record<string, unknown>)?.challenge : undefined;
        if (typeof echoed !== "string" || echoed !== challenge) throw new Error("challenge_failed");
      } catch {
        throw new BridgeError("challenge_failed", "Callback verification failed.", 400, -32015);
      }
      verifiedAt = t;
    }
    const destination: Destination = { url: delivery.url, secret: secret as string };
    if (old.secret && old.secret !== secret) {
      destination.old_secret = old.secret;
      destination.old_secret_until = t + 300;
    } else if ((old.old_secret_until ?? 0) > t) {
      destination.old_secret = old.old_secret;
      destination.old_secret_until = old.old_secret_until;
    }
    this.store.saveSubscription({
      id: subId,
      owner,
      channel,
      destination: await this.cipher.encrypt(JSON.stringify(destination)),
      expires_at: expiresAt,
      verified_at: verifiedAt,
    });
    return { id: subId, refreshBefore: iso8601(expiresAt), cursor: null, truncated: false };
  }

  async unsubscribe(params: Record<string, unknown>, owner: string): Promise<Record<string, unknown>> {
    const { subId } = await this.subscriptionArgs(params, owner);
    this.store.deleteSubscription(subId, owner);
    this.notify();
    return {};
  }

  revokeSubscriptions(): void {
    this.store.revokeSubscriptions(this.ownerUserId);
    this.notify();
  }

  listSubscriptions(): unknown[] {
    return this.store.subscriptions(this.ownerUserId).map((row) => ({
      id: row.id,
      channel: row.channel,
      expires_at: iso8601(row.expires_at),
    }));
  }

  // ----- requests -----

  /** `base` is the public origin used for the attachments' signed links. */
  async submit(message: MessageInput, base: string | null = null): Promise<Record<string, unknown>> {
    const attachments = message.attachments ?? [];
    const files = this.files.resolve(attachments);
    let canonical: string;
    try {
      canonical = canonicalJson({
        text: message.text,
        channel: message.channel,
        subscription_id: message.subscription_id,
        metadata: message.metadata,
        ...(attachments.length ? { attachments } : {}),
      });
    } catch {
      throw new BridgeError("invalid_metadata", "metadata must contain finite JSON values.", 422);
    }
    const fingerprint = await sha256Hex(canonical);
    if (message.idempotency_key) {
      const existing = this.store.byIdempotencyKey(message.idempotency_key);
      if (existing) return this.checkIdempotency(existing, fingerprint);
    }
    const matches = this.store
      .subscriptions(this.ownerUserId)
      .filter((s) => s.channel === message.channel && (message.subscription_id === null || s.id === message.subscription_id));
    if (!matches.length) {
      throw new BridgeError("no_subscription", "Create an active dots subscription for this channel first.", 409);
    }
    if (matches.length > 1) {
      throw new BridgeError("subscription_required", "Multiple dots match; supply subscription_id.", 409);
    }
    const t = now();
    const requestId = "req_" + uuidHex();
    const eventId = "evt_" + uuidHex();
    const data: Record<string, unknown> = { request_id: requestId, text: message.text, channel: message.channel, metadata: message.metadata };
    if (files.length) {
      const origin = base ?? this.settings.publicBaseUrl;
      if (!origin) throw new BridgeError("base_url_required", "Set PUBLIC_BASE_URL to send attachments.", 500);
      // Links stay valid for the whole reply window so dots can download them when it gets to the task.
      data.attachments = await this.files.publicFiles(files, origin, this.settings.replyTimeoutSeconds + 3600);
    }
    const event = { eventId, name: EVENT_NAME, timestamp: iso8601(t), cursor: null, data };
    const eventJson = JSON.stringify(event);
    if (utf8Length(eventJson) > 262144) {
      throw new BridgeError("message_too_large", "Serialized event exceeds 256 KiB.", 413);
    }
    const row = this.store.insertMessage({
      request_id: requestId,
      event_id: eventId,
      subscription_id: matches[0].id,
      channel: message.channel,
      text: message.text,
      metadata: JSON.stringify(message.metadata),
      created_at: t,
      expires_at: t + this.settings.replyTimeoutSeconds,
      next_attempt_at: t,
      idempotency_key: message.idempotency_key,
      fingerprint,
      event: eventJson,
    });
    const result = this.checkIdempotency(row, fingerprint);
    if (row.request_id === requestId) this.files.link("msg:" + requestId, attachments);
    await this.scheduleDelivery(t);
    return result;
  }

  private checkIdempotency(row: Parameters<typeof publicMessage>[0], fingerprint: string) {
    if (row.fingerprint !== fingerprint) {
      throw new BridgeError("idempotency_conflict", "This idempotency key was used with different input.", 409);
    }
    return publicMessage(row);
  }

  getMessage(requestId: string): Record<string, unknown> {
    return publicMessage(this.store.message(requestId));
  }

  replyToApp(requestId: unknown, text: unknown, fileIds: string[] = []): Record<string, unknown> {
    if (!nonEmptyText(text, 64000)) throw new BridgeError("invalid_reply", "Reply must contain 1–64000 characters.", 422);
    if (typeof requestId !== "string") throw new BridgeError("message_not_found", "No matching message.", 404);
    const row = this.store.saveReply(requestId, text);
    // Link before waking waiters so they see the reply and its files together.
    const received = this.store.first<{ id: string }>("SELECT id FROM received_messages WHERE request_id=? AND kind='reply'", requestId);
    if (received) this.files.link("rcv:" + received.id, fileIds);
    this.notify();
    return {
      request_id: row.request_id,
      reply: row.reply,
      replied_at: iso8601(row.replied_at!),
      ...(fileIds.length ? { attachments: fileIds } : {}),
    };
  }

  async reportProgress(requestId: unknown, text: unknown, idempotencyKey: unknown): Promise<ReceivedMessage> {
    if (!validRequestId(requestId) || !nonEmptyText(text, 64000) || !nonEmptyText(idempotencyKey, 128)) {
      throw new BridgeError("invalid_progress", "Expected valid request_id, progress text and idempotency_key.", 422);
    }
    const result = this.store.saveProgress(requestId, text, idempotencyKey, await sha256Hex(text));
    this.notify();
    return result;
  }

  cancelRequest(requestId: unknown, supersededBy: unknown): ReceivedMessage {
    if (!validRequestId(requestId) || !validRequestId(supersededBy)) {
      throw new BridgeError("invalid_cancellation", "Expected valid request_id and superseded_by request IDs.", 422);
    }
    const result = this.store.cancelRequest(requestId, supersededBy);
    this.notify();
    return result;
  }

  async sendToApp(
    args: {
      text: unknown;
      idempotency_key: unknown;
      channel?: unknown;
      metadata?: unknown;
    },
    fileIds: string[] = [],
  ): Promise<ReceivedMessage> {
    const invalid = () =>
      new BridgeError("invalid_push", "Expected valid text, channel, JSON metadata and idempotency_key.", 422);
    const channel = args.channel ?? "default";
    const metadata = args.metadata ?? {};
    if (!nonEmptyText(args.text, 64000) || !validChannel(channel) || !isObject(metadata)) throw invalid();
    if (typeof args.idempotency_key !== "string" || !args.idempotency_key || args.idempotency_key.length > 128) {
      throw invalid();
    }
    let canonical: string;
    try {
      canonical = canonicalJson({ text: args.text, channel, metadata });
    } catch {
      throw invalid();
    }
    if (utf8Length(canonical) > 262144) throw new BridgeError("message_too_large", "Serialized message exceeds 256 KiB.", 413);
    const result = this.store.savePush({
      text: args.text,
      channel,
      metadata: JSON.stringify(metadata),
      idempotencyKey: args.idempotency_key,
      fingerprint: await sha256Hex(canonical),
    });
    this.files.link("rcv:" + result.id, fileIds);
    this.notify();
    return result;
  }

  // ----- delivery worker (driven by Durable Object alarms) -----

  /** Deliver one due outbox entry. Returns false when nothing is due. */
  async processNext(): Promise<boolean> {
    const row = this.store.claim(this.settings.maxDeliveryAttempts);
    if (!row) return false;
    const sub = this.store.subscription(row.subscription_id);
    if (!sub || sub.expires_at <= now()) {
      this.store.deliveryResult(row.request_id, "cancelled", null, "subscription_inactive", now());
      this.notify();
      return true;
    }
    let statusCode: number | null = null;
    let retryAfter: string | null = null;
    let transient: boolean;
    let error: string;
    try {
      const destination = await this.destination(sub);
      const oldSecret = (destination.old_secret_until ?? 0) > now() ? destination.old_secret : null;
      let signed;
      try {
        signed = await signedBody(sub.id, destination.secret, row.event_id, JSON.parse(row.event), oldSecret);
      } catch {
        throw new WebhookDestinationError("invalid event or secret");
      }
      const response = await this.webhookPost(destination.url, signed.body, signed.headers);
      statusCode = response.status;
      if (response.ok) {
        this.store.deliveryResult(row.request_id, "accepted", statusCode, null, now());
        this.notify();
        return true;
      }
      transient = [408, 425, 429].includes(statusCode) || statusCode >= 500;
      retryAfter = response.headers.get("retry-after");
      error = `webhook_http_${statusCode}`;
    } catch (e) {
      if (e instanceof WebhookDestinationError || e instanceof BridgeError) {
        transient = false;
        error = "invalid_webhook_destination";
      } else {
        transient = true;
        error = "webhook_unavailable";
      }
    }
    const retry = transient && row.attempts < this.settings.maxDeliveryAttempts;
    let delay = Math.min(300, this.settings.retryBaseSeconds * 2 ** (row.attempts - 1));
    if (retryAfter) {
      let wait = Number(retryAfter);
      if (!Number.isFinite(wait)) {
        const date = Date.parse(retryAfter);
        wait = Number.isFinite(date) ? (date - Date.now()) / 1000 : NaN;
      }
      if (Number.isFinite(wait)) delay = Math.max(delay, Math.min(3600, Math.max(0, wait)));
    }
    this.store.deliveryResult(row.request_id, retry ? "queued" : "failed", statusCode, error, now() + delay);
    if (statusCode === 410) this.store.deleteSubscription(sub.id, this.ownerUserId);
    this.notify();
    return true;
  }
}
