/**
 * Durable Object SQLite storage, ported from upstream store.py.
 *
 * Every mutating operation runs inside transactionSync so a thrown BridgeError
 * rolls back partial writes. Network calls and WebCrypto never run inside a
 * transaction (they are async; transactions are synchronous).
 */

import { BridgeError, iso8601, now } from "./util";

type Row = Record<string, SqlStorageValue>;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bridge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, channel TEXT NOT NULL,
    destination TEXT NOT NULL, expires_at REAL NOT NULL, verified_at REAL NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    request_id TEXT PRIMARY KEY, event_id TEXT NOT NULL UNIQUE,
    subscription_id TEXT NOT NULL, channel TEXT NOT NULL, text TEXT NOT NULL,
    metadata TEXT NOT NULL, created_at REAL NOT NULL, expires_at REAL NOT NULL,
    delivery_status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at REAL NOT NULL, lease_until REAL, status_code INTEGER, error TEXT,
    reply TEXT, replied_at REAL, reply_cancelled INTEGER NOT NULL DEFAULT 0,
    idempotency_key TEXT UNIQUE, fingerprint TEXT NOT NULL,
    event TEXT NOT NULL, superseded_by TEXT, cancelled_at REAL
  )`,
  `CREATE INDEX IF NOT EXISTS messages_pending ON messages(delivery_status, next_attempt_at)`,
  `CREATE TABLE IF NOT EXISTS received_consumers (
    consumer_id TEXT PRIMARY KEY, channel TEXT, cursor INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS received_messages (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('reply', 'progress', 'push', 'cancel')), request_id TEXT,
    channel TEXT NOT NULL, text TEXT NOT NULL, metadata TEXT NOT NULL,
    received_at REAL NOT NULL, idempotency_key TEXT, fingerprint TEXT NOT NULL,
    superseded_by TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS received_messages_channel ON received_messages(channel, sequence)`,
  `CREATE INDEX IF NOT EXISTS received_messages_request ON received_messages(request_id, sequence)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS received_messages_terminal ON received_messages(request_id)
    WHERE kind IN ('reply', 'cancel')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS received_messages_push_key ON received_messages(idempotency_key)
    WHERE kind='push'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS received_messages_progress_key
    ON received_messages(request_id, idempotency_key) WHERE kind='progress'`,
  // Attachments (files.ts): metadata, 1 MiB chunks, and links to the messages carrying them
  `CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
    sha256 TEXT NOT NULL, created_at REAL NOT NULL, expires_at REAL NOT NULL, source TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS file_chunks (
    file_id TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (file_id, idx)
  )`,
  `CREATE TABLE IF NOT EXISTS file_links (
    owner TEXT NOT NULL, file_id TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (owner, file_id)
  )`,
  `CREATE INDEX IF NOT EXISTS file_links_file ON file_links(file_id)`,
  // Admin page login sessions (token digests only)
  `CREATE TABLE IF NOT EXISTS admin_sessions (token_hash TEXT PRIMARY KEY, expires_at REAL NOT NULL)`,
  // OAuth (upstream auth.py)
  `CREATE TABLE IF NOT EXISTS oauth_pending (
    request_hash TEXT PRIMARY KEY, params TEXT NOT NULL, csrf_hash TEXT, expires_at REAL NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_codes (
    code_hash TEXT PRIMARY KEY, params TEXT NOT NULL, expires_at REAL NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_grants (
    grant_id TEXT PRIMARY KEY, client_id TEXT NOT NULL, scopes TEXT NOT NULL,
    resource TEXT NOT NULL, subject TEXT NOT NULL,
    access_hash TEXT NOT NULL UNIQUE, refresh_hash TEXT NOT NULL UNIQUE,
    access_expires_at INTEGER NOT NULL, refresh_expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_retired_refresh (
    token_hash TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES oauth_grants(grant_id) ON DELETE CASCADE
  )`,
];

export interface MessageRow {
  request_id: string;
  event_id: string;
  subscription_id: string;
  channel: string;
  text: string;
  metadata: string;
  created_at: number;
  expires_at: number;
  delivery_status: string;
  attempts: number;
  next_attempt_at: number;
  lease_until: number | null;
  status_code: number | null;
  error: string | null;
  reply: string | null;
  replied_at: number | null;
  reply_cancelled: number;
  idempotency_key: string | null;
  fingerprint: string;
  event: string;
  superseded_by: string | null;
  cancelled_at: number | null;
  creation_order?: number;
}

export interface RunStats {
  total: number;
  replied: number;
  cancelled: number;
  failed: number;
  pending: number;
  avgSeconds: number | null;
}

export interface RecentRun {
  request_id: string;
  channel: string;
  text: string;
  reply: string | null;
  metadata: string;
  created_at: number;
  expires_at: number;
  replied_at: number | null;
  delivery_status: string;
  attempts: number;
  status_code: number | null;
  error: string | null;
  reply_cancelled: number;
  superseded_by: string | null;
  first_progress_at: number | null;
}

export interface ReceivedRow {
  sequence: number;
  id: string;
  kind: "reply" | "progress" | "push" | "cancel";
  request_id: string | null;
  channel: string;
  text: string;
  metadata: string;
  received_at: number;
  idempotency_key: string | null;
  fingerprint: string;
  superseded_by: string | null;
}

/** A subscription counts as "expiring soon" (and auto-renew acts) within a day, or a quarter of short lifetimes. */
export const renewWindow = (ttl: number): number => Math.min(86400, ttl / 4);

/** bridge_meta key of the admin page's automatic renewal reminder switch ("1" = on). */
export const AUTO_RENEW_KEY = "auto_renew";

export interface SubscriptionRow {
  id: string;
  owner: string;
  channel: string;
  destination: string;
  expires_at: number;
  verified_at: number;
}

export interface ReceivedMessage {
  sequence: number;
  id: string;
  kind: "reply" | "progress" | "push" | "cancel";
  request_id: string | null;
  channel: string;
  text: string;
  metadata: Record<string, unknown>;
  received_at: string;
  superseded_by?: string | null;
}

export class Store {
  constructor(
    private storage: DurableObjectStorage,
    readonly sql: SqlStorage = storage.sql,
  ) {}

  initialize(): void {
    this.tx(() => {
      for (const statement of SCHEMA) this.sql.exec(statement);
    });
  }

  tx<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  all<T = Row>(query: string, ...bindings: unknown[]): T[] {
    return this.sql.exec(query, ...(bindings as SqlStorageValue[])).toArray() as T[];
  }

  first<T = Row>(query: string, ...bindings: unknown[]): T | null {
    const rows = this.all<T>(query, ...bindings);
    return rows.length ? rows[0] : null;
  }

  run(query: string, ...bindings: unknown[]): number {
    return this.sql.exec(query, ...(bindings as SqlStorageValue[])).rowsWritten;
  }

  // ----- meta -----

  meta(key: string): string | null {
    return this.first<{ value: string }>("SELECT value FROM bridge_meta WHERE key=?", key)?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.run(
      "INSERT INTO bridge_meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      key,
      value,
    );
  }

  /** Admin-managed configuration values (stored as bridge_meta rows "cfg:<NAME>"). */
  storedConfig(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const row of this.all<{ key: string; value: string }>("SELECT key, value FROM bridge_meta WHERE key LIKE 'cfg:%'")) {
      result[row.key.slice(4)] = row.value;
    }
    return result;
  }

  setStoredConfig(values: Record<string, string | null>): void {
    this.tx(() => {
      for (const [name, value] of Object.entries(values)) {
        if (value === null || value === "") this.run("DELETE FROM bridge_meta WHERE key=?", "cfg:" + name);
        else this.setMeta("cfg:" + name, value);
      }
    });
  }

  // ----- subscriptions -----

  subscription(id: string): SubscriptionRow | null {
    return this.first<SubscriptionRow>("SELECT * FROM subscriptions WHERE id=?", id);
  }

  subscriptions(owner: string): SubscriptionRow[] {
    return this.all<SubscriptionRow>(
      "SELECT * FROM subscriptions WHERE owner=? AND expires_at>? ORDER BY id",
      owner,
      now(),
    );
  }

  saveSubscription(sub: SubscriptionRow): void {
    this.tx(() => {
      const previous = this.first<{ expires_at: number }>(
        "SELECT expires_at FROM subscriptions WHERE id=?",
        sub.id,
      );
      if (previous && previous.expires_at <= now()) {
        // A new subscription after a lapse must not revive old requests.
        this.cancelRequests(sub.id, "subscription_expired");
      }
      this.run(
        "INSERT INTO subscriptions VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET destination=excluded.destination, " +
          "expires_at=excluded.expires_at, verified_at=excluded.verified_at",
        sub.id,
        sub.owner,
        sub.channel,
        sub.destination,
        sub.expires_at,
        sub.verified_at,
      );
    });
  }

  private cancelRequests(subscriptionId: string, reason: string): void {
    this.run("UPDATE messages SET reply_cancelled=1 WHERE subscription_id=? AND reply IS NULL", subscriptionId);
    this.run(
      "UPDATE messages SET delivery_status='cancelled', error=? " +
        "WHERE subscription_id=? AND delivery_status IN ('queued','delivering')",
      reason,
      subscriptionId,
    );
  }

  deleteSubscription(id: string, owner: string): void {
    this.tx(() => {
      if (!this.first("SELECT id FROM subscriptions WHERE id=? AND owner=?", id, owner)) return;
      this.cancelRequests(id, "subscription_removed");
      this.run("DELETE FROM subscriptions WHERE id=? AND owner=?", id, owner);
    });
  }

  revokeSubscriptions(owner: string): void {
    this.tx(() => {
      for (const sub of this.all<{ id: string }>("SELECT id FROM subscriptions WHERE owner=?", owner)) {
        this.cancelRequests(sub.id, "authorization_revoked");
      }
      this.run("DELETE FROM subscriptions WHERE owner=?", owner);
    });
  }

  // ----- requests -----

  byIdempotencyKey(key: string): MessageRow | null {
    return this.first<MessageRow>("SELECT * FROM messages WHERE idempotency_key=?", key);
  }

  insertMessage(message: Omit<MessageRow, "delivery_status" | "attempts" | "lease_until" | "status_code" | "error" | "reply" | "replied_at" | "reply_cancelled" | "superseded_by" | "cancelled_at">): MessageRow {
    return this.tx(() => {
      if (message.idempotency_key) {
        const row = this.byIdempotencyKey(message.idempotency_key);
        if (row) return row;
      }
      if (!this.first("SELECT id FROM subscriptions WHERE id=? AND expires_at>?", message.subscription_id, now())) {
        throw new BridgeError("no_subscription", "The selected dots subscription is no longer active.", 409);
      }
      const columns = Object.keys(message);
      this.run(
        `INSERT INTO messages (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
        ...Object.values(message),
      );
      return this.first<MessageRow>("SELECT * FROM messages WHERE request_id=?", message.request_id)!;
    });
  }

  message(requestId: string): MessageRow {
    const row = this.first<MessageRow>("SELECT * FROM messages WHERE request_id=?", requestId);
    if (!row) throw new BridgeError("message_not_found", "No matching message.", 404);
    return row;
  }

  private requireActive(row: MessageRow): void {
    if (row.superseded_by !== null) {
      throw new BridgeError("message_inactive", "This request was replaced by a newer request.", 409);
    }
    if (row.expires_at <= now()) throw new BridgeError("reply_expired", "The reply deadline has passed.", 410);
    const sub = this.first("SELECT id FROM subscriptions WHERE id=? AND expires_at>?", row.subscription_id, now());
    if (!sub || row.reply_cancelled || row.delivery_status === "failed" || row.delivery_status === "cancelled") {
      throw new BridgeError("message_inactive", "This request is no longer active.", 409);
    }
  }

  saveReply(requestId: string, text: string): MessageRow {
    return this.tx(() => {
      const row = this.message(requestId);
      if (row.reply !== null) {
        if (row.reply !== text) throw new BridgeError("reply_conflict", "A different final reply is already stored.", 409);
        return row;
      }
      this.requireActive(row);
      this.run("UPDATE messages SET reply=?, replied_at=? WHERE request_id=?", text, now(), requestId);
      const saved = this.message(requestId);
      this.appendReply(saved);
      return saved;
    });
  }

  private appendReply(row: MessageRow): void {
    this.run(
      "INSERT INTO received_messages (id, kind, request_id, channel, text, metadata, received_at, fingerprint) " +
        "VALUES (?, 'reply', ?, ?, ?, ?, ?, ?)",
      crypto.randomUUID(),
      row.request_id,
      row.channel,
      row.reply,
      row.metadata,
      row.replied_at ?? row.created_at,
      row.fingerprint,
    );
  }

  saveProgress(requestId: string, text: string, idempotencyKey: string, fingerprint: string): ReceivedMessage {
    return this.tx(() => {
      const request = this.message(requestId);
      const existing = this.first<ReceivedRow>(
        "SELECT * FROM received_messages WHERE kind='progress' AND request_id=? AND idempotency_key=?",
        requestId,
        idempotencyKey,
      );
      if (existing) {
        if (existing.text !== text) {
          throw new BridgeError("idempotency_conflict", "This idempotency key was used with different input.", 409);
        }
        return publicReceived(existing);
      }
      if (request.reply !== null) throw new BridgeError("reply_completed", "This request already has a final reply.", 409);
      this.requireActive(request);
      const id = crypto.randomUUID();
      this.run(
        "INSERT INTO received_messages (id, kind, request_id, channel, text, metadata, received_at, " +
          "idempotency_key, fingerprint) VALUES (?, 'progress', ?, ?, ?, ?, ?, ?, ?)",
        id,
        requestId,
        request.channel,
        text,
        request.metadata,
        now(),
        idempotencyKey,
        fingerprint,
      );
      return publicReceived(this.first<ReceivedRow>("SELECT * FROM received_messages WHERE id=?", id)!);
    });
  }

  cancelRequest(requestId: string, supersededBy: string): ReceivedMessage {
    return this.tx(() => {
      const request = this.first<MessageRow>(
        "SELECT rowid AS creation_order, * FROM messages WHERE request_id=?",
        requestId,
      );
      if (!request) throw new BridgeError("message_not_found", "No matching message.", 404);
      const existing = this.first<ReceivedRow>(
        "SELECT * FROM received_messages WHERE kind='cancel' AND request_id=?",
        requestId,
      );
      if (existing) {
        if (existing.superseded_by !== supersededBy) {
          throw new BridgeError("cancellation_conflict", "This request already has a different replacement.", 409);
        }
        return publicReceived(existing);
      }
      if (request.reply !== null) throw new BridgeError("reply_completed", "This request already has a final reply.", 409);
      this.requireActive(request);
      if (requestId === supersededBy) throw new BridgeError("invalid_replacement", "A request cannot replace itself.", 409);
      const replacement = this.first<MessageRow>(
        "SELECT rowid AS creation_order, * FROM messages WHERE request_id=?",
        supersededBy,
      );
      if (!replacement) throw new BridgeError("replacement_not_found", "The replacement request does not exist.", 404);
      const newer =
        replacement.created_at > request.created_at ||
        (replacement.created_at === request.created_at && replacement.creation_order! > request.creation_order!);
      if (
        replacement.channel !== request.channel ||
        replacement.subscription_id !== request.subscription_id ||
        !newer
      ) {
        throw new BridgeError(
          "invalid_replacement",
          "The replacement must be newer and use the same channel and subscription.",
          409,
        );
      }
      try {
        this.requireActive(replacement);
      } catch {
        throw new BridgeError("invalid_replacement", "The replacement request is no longer active.", 409);
      }
      const t = now();
      this.run(
        "UPDATE messages SET reply_cancelled=1, superseded_by=?, cancelled_at=?, " +
          "error=CASE WHEN delivery_status IN ('queued','delivering') THEN 'request_superseded' ELSE error END, " +
          "delivery_status=CASE WHEN delivery_status IN ('queued','delivering') THEN 'cancelled' ELSE delivery_status END, " +
          "lease_until=NULL WHERE request_id=?",
        supersededBy,
        t,
        requestId,
      );
      const id = crypto.randomUUID();
      this.run(
        "INSERT INTO received_messages (id, kind, request_id, channel, text, metadata, received_at, fingerprint, " +
          "superseded_by) VALUES (?, 'cancel', ?, ?, '', ?, ?, ?, ?)",
        id,
        requestId,
        request.channel,
        request.metadata,
        t,
        request.fingerprint,
        supersededBy,
      );
      return publicReceived(this.first<ReceivedRow>("SELECT * FROM received_messages WHERE id=?", id)!);
    });
  }

  savePush(args: {
    text: string;
    channel: string;
    metadata: string;
    idempotencyKey: string;
    fingerprint: string;
  }): ReceivedMessage {
    return this.tx(() => {
      const row = this.first<ReceivedRow>(
        "SELECT * FROM received_messages WHERE kind='push' AND idempotency_key=?",
        args.idempotencyKey,
      );
      if (row) {
        if (row.fingerprint !== args.fingerprint) {
          throw new BridgeError(
            "idempotency_conflict",
            "This idempotency key was already used with different message content.",
            409,
          );
        }
        return publicReceived(row);
      }
      const id = crypto.randomUUID();
      this.run(
        "INSERT INTO received_messages (id, kind, channel, text, metadata, received_at, idempotency_key, fingerprint) " +
          "VALUES (?, 'push', ?, ?, ?, ?, ?, ?)",
        id,
        args.channel,
        args.text,
        args.metadata,
        now(),
        args.idempotencyKey,
        args.fingerprint,
      );
      return publicReceived(this.first<ReceivedRow>("SELECT * FROM received_messages WHERE id=?", id)!);
    });
  }

  // ----- received messages and consumers -----

  listReceived(after: number, limit: number, channel: string | null): ReceivedMessage[] {
    const rows =
      channel !== null
        ? this.all<ReceivedRow>(
            "SELECT * FROM received_messages WHERE sequence>? AND channel=? ORDER BY sequence LIMIT ?",
            after,
            channel,
            limit,
          )
        : this.all<ReceivedRow>("SELECT * FROM received_messages WHERE sequence>? ORDER BY sequence LIMIT ?", after, limit);
    return rows.map(publicReceived);
  }

  listResponseMessages(requestId: string, after: number, limit: number): ReceivedMessage[] {
    if (!this.first("SELECT 1 FROM messages WHERE request_id=?", requestId)) {
      throw new BridgeError("message_not_found", "No matching message.", 404);
    }
    return this.all<ReceivedRow>(
      "SELECT * FROM received_messages WHERE request_id=? AND kind IN ('progress', 'reply', 'cancel') " +
        "AND sequence>? ORDER BY sequence LIMIT ?",
      requestId,
      after,
      limit,
    ).map(publicReceived);
  }

  private consumerCursor(consumerId: string, channel: string | null): number {
    const row = this.first<{ channel: string | null; cursor: number }>(
      "SELECT channel, cursor FROM received_consumers WHERE consumer_id=?",
      consumerId,
    );
    if (row) {
      if (row.channel !== channel) {
        throw new BridgeError(
          "consumer_channel_conflict",
          "This consumer ID is already bound to a different channel filter.",
          409,
        );
      }
      return row.cursor;
    }
    this.run("INSERT INTO received_consumers (consumer_id, channel) VALUES (?, ?)", consumerId, channel);
    return 0;
  }

  getConsumerCursor(consumerId: string, channel: string | null): number {
    return this.tx(() => this.consumerCursor(consumerId, channel));
  }

  acknowledgeReceived(consumerId: string, sequence: number, channel: string | null): number {
    return this.tx(() => {
      const cursor = this.consumerCursor(consumerId, channel);
      if (!Number.isSafeInteger(sequence) || sequence < 0) {
        throw new BridgeError("invalid_received_cursor", "Invalid received message sequence.");
      }
      if (sequence) {
        const row = this.first<{ channel: string }>("SELECT channel FROM received_messages WHERE sequence=?", sequence);
        if (!row || (channel !== null && row.channel !== channel)) {
          throw new BridgeError("invalid_received_cursor", "No matching received message at this sequence.");
        }
      }
      if (sequence > cursor) {
        this.run("UPDATE received_consumers SET cursor=? WHERE consumer_id=?", sequence, consumerId);
        return sequence;
      }
      return cursor;
    });
  }

  // ----- delivery outbox -----

  claim(maxAttempts: number): MessageRow | null {
    return this.tx(() => {
      const t = now();
      this.run(
        "UPDATE messages SET delivery_status='failed', error='delivery_expired' " +
          "WHERE delivery_status IN ('queued','delivering') AND expires_at<=?",
        t,
      );
      this.run(
        "UPDATE messages SET delivery_status='failed', error='attempts_exhausted' " +
          "WHERE delivery_status='delivering' AND lease_until<=? AND attempts>=?",
        t,
        maxAttempts,
      );
      this.run(
        "UPDATE messages SET delivery_status='cancelled', error='subscription_inactive' " +
          "WHERE delivery_status IN ('queued','delivering') AND subscription_id NOT IN " +
          "(SELECT id FROM subscriptions WHERE expires_at>?)",
        t,
      );
      const row = this.first<MessageRow>(
        "SELECT * FROM messages WHERE attempts<? AND expires_at>? AND " +
          "((delivery_status='queued' AND next_attempt_at<=?) OR " +
          "(delivery_status='delivering' AND lease_until<=?)) ORDER BY created_at LIMIT 1",
        maxAttempts,
        t,
        t,
        t,
      );
      if (!row) return null;
      this.run(
        "UPDATE messages SET delivery_status='delivering', attempts=attempts+1, lease_until=? WHERE request_id=?",
        t + 30,
        row.request_id,
      );
      return this.message(row.request_id);
    });
  }

  deliveryResult(requestId: string, status: string, statusCode: number | null, error: string | null, nextAttemptAt: number): void {
    this.run(
      "UPDATE messages SET delivery_status=?, status_code=?, error=?, next_attempt_at=?, " +
        "lease_until=NULL WHERE request_id=? AND delivery_status='delivering'",
      status,
      statusCode,
      error,
      nextAttemptAt,
      requestId,
    );
  }

  /** Earliest time (seconds) at which the outbox needs attention, or null. */
  nextDeliveryAt(): number | null {
    const row = this.first<{ t: number | null }>(
      "SELECT MIN(CASE WHEN delivery_status='queued' THEN next_attempt_at ELSE lease_until END) AS t " +
        "FROM messages WHERE delivery_status IN ('queued','delivering')",
    );
    return row?.t ?? null;
  }

  /** How the requests created since `since` (seconds) ended up, for the admin status card. */
  runStats(since: number): RunStats {
    const t = now();
    const row = this.first<Record<string, number | null>>(
      "SELECT count(*) AS total, " +
        "coalesce(sum(reply IS NOT NULL), 0) AS replied, " +
        "coalesce(sum(reply IS NULL AND reply_cancelled=1), 0) AS cancelled, " +
        "coalesce(sum(reply IS NULL AND reply_cancelled=0 AND (delivery_status IN ('failed','cancelled') OR expires_at<=?)), 0) AS failed, " +
        "avg(CASE WHEN reply IS NOT NULL THEN replied_at - created_at END) AS avg_seconds " +
        "FROM messages WHERE created_at>=?",
      t,
      since,
    );
    const total = Number(row?.total ?? 0);
    const replied = Number(row?.replied ?? 0);
    const cancelled = Number(row?.cancelled ?? 0);
    const failed = Number(row?.failed ?? 0);
    return { total, replied, cancelled, failed, pending: total - replied - cancelled - failed, avgSeconds: row?.avg_seconds ?? null };
  }

  /** The most recent requests, newest first, for the admin page's run history. */
  recentRuns(limit: number): RecentRun[] {
    return this.all<RecentRun>(
      "SELECT request_id, channel, text, reply, metadata, created_at, expires_at, replied_at, delivery_status, attempts, " +
        "status_code, error, reply_cancelled, superseded_by, " +
        "(SELECT min(received_at) FROM received_messages r WHERE r.request_id=m.request_id AND r.kind='progress') AS first_progress_at " +
        "FROM messages m ORDER BY created_at DESC LIMIT ?",
      limit,
    );
  }

  prune(olderThan: number): number {
    return this.run(
      "DELETE FROM messages WHERE expires_at<? AND delivery_status NOT IN ('queued','delivering')",
      olderThan,
    );
  }
}

export function publicMessage(row: MessageRow): Record<string, unknown> {
  const replied = row.reply !== null;
  const result: Record<string, unknown> = {
    request_id: row.request_id,
    event_id: row.event_id,
    subscription_id: row.subscription_id,
    channel: row.channel,
    text: row.text,
    metadata: JSON.parse(row.metadata),
    created_at: iso8601(row.created_at),
    expires_at: iso8601(row.expires_at),
    delivery_status: row.delivery_status,
    attempts: row.attempts,
    status_code: row.status_code,
    error: row.error,
    reply_status: replied
      ? "replied"
      : row.reply_cancelled
        ? "cancelled"
        : row.expires_at <= now()
          ? "expired"
          : "pending",
    reply: row.reply,
    replied_at: row.replied_at ? iso8601(row.replied_at) : null,
  };
  if (row.superseded_by !== null && row.superseded_by !== undefined) {
    result.superseded_by = row.superseded_by;
    result.cancelled_at = row.cancelled_at !== null ? iso8601(row.cancelled_at) : null;
  }
  return result;
}

export function publicReceived(row: ReceivedRow): ReceivedMessage {
  const result: ReceivedMessage = {
    sequence: row.sequence,
    id: row.id,
    kind: row.kind,
    request_id: row.request_id,
    channel: row.channel,
    text: row.text,
    metadata: JSON.parse(row.metadata),
    received_at: iso8601(row.received_at),
  };
  if (row.kind === "cancel") result.superseded_by = row.superseded_by;
  return result;
}
