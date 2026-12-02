/**
 * Attachment storage in the Durable Object's SQLite database.
 *
 * Files are kept in 1 MiB chunks (a SQLite row holds at most 2 MB), expire after
 * FILE_TTL_SECONDS and are linked to the messages that carry them ("msg:<request_id>" for
 * application requests, "rcv:<received id>" for replies, progress and pushes).
 *
 * Anyone holding a signed link can download a file until the link expires: dots and the
 * agents that relay Towery attachments cannot send the application API key. Upload links
 * work the same way, so an agent can upload a local file without seeing a secret.
 */

import type { Store } from "./store";
import { b64ToBytes, b64url, BridgeError, iso8601, now, sha256Hex, tokenUrlsafe, uuidHex } from "./util";
import { validateUrl } from "./webhooks";

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
/** Attachments are kept for 10 minutes after they are stored; links never outlive the file. */
export const FILE_TTL_SECONDS = 10 * 60;
const CHUNK_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;

export const FILE_ID_RE = /^file_[a-f0-9]{32}$/;

export interface FileInfo {
  id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  created_at: number;
  expires_at: number;
  source: string;
}

/** What applications, dots and clients see for one attachment. */
export interface PublicFile {
  file_id: string;
  name: string;
  mime_type: string;
  size: number;
  download_url: string;
  expires_at: string;
}

/** A file name that is safe in a URL path, a header and on any file system. */
export function safeName(name: unknown, fallback = "attachment"): string {
  const base = typeof name === "string" ? name.split(/[\\/]/).pop()! : "";
  const cleaned = base.replace(/[\x00-\x1f\x7f"<>:|?*]/g, "_").replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 120);
  return cleaned || fallback;
}

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "application/json": "json",
};

export function defaultName(mime: string, index: number): string {
  return `attachment-${index + 1}.${EXTENSIONS[mime] ?? "bin"}`;
}

function cleanMime(mime: unknown): string {
  const value = typeof mime === "string" ? mime.split(";")[0].trim().toLowerCase() : "";
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(value) ? value : "application/octet-stream";
}

/** Types a browser may show inline from our origin; everything else downloads. */
const INLINE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "text/plain"]);

export class Files {
  private key: Promise<CryptoKey> | null = null;

  constructor(private store: Store) {}

  private signingKey(): Promise<CryptoKey> {
    if (!this.key) {
      let secret = this.store.meta("file_sign_key");
      if (!secret) {
        secret = tokenUrlsafe(32);
        this.store.setMeta("file_sign_key", secret);
      }
      this.key = crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    }
    return this.key;
  }

  private async sign(message: string): Promise<string> {
    const signature = await crypto.subtle.sign("HMAC", await this.signingKey(), new TextEncoder().encode(message));
    return b64url(new Uint8Array(signature));
  }

  private async verify(message: string, signature: string | null): Promise<boolean> {
    if (!signature) return false;
    const expected = await this.sign(message);
    if (expected.length !== signature.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
    return diff === 0;
  }

  // ----- storage -----

  prune(): number {
    return this.store.tx(() => {
      const t = now();
      const expired = this.store.all<{ id: string }>("SELECT id FROM files WHERE expires_at<=? LIMIT 200", t);
      for (const { id } of expired) {
        this.store.run("DELETE FROM file_chunks WHERE file_id=?", id);
        this.store.run("DELETE FROM file_links WHERE file_id=?", id);
        this.store.run("DELETE FROM files WHERE id=?", id);
      }
      return expired.length;
    });
  }

  async put(bytes: Uint8Array, name: unknown, mime: unknown, source: string, index = 0): Promise<FileInfo> {
    if (bytes.length > MAX_FILE_BYTES) {
      throw new BridgeError("file_too_large", `A file may hold at most ${MAX_FILE_BYTES / 1024 / 1024} MiB.`, 413);
    }
    this.prune();
    const type = cleanMime(mime);
    const info: FileInfo = {
      id: "file_" + uuidHex(),
      name: safeName(name, defaultName(type, index)),
      mime: type,
      size: bytes.length,
      sha256: await sha256Hex(bytes),
      created_at: now(),
      expires_at: now() + FILE_TTL_SECONDS,
      source,
    };
    this.store.tx(() => {
      const used = this.store.first<{ n: number }>("SELECT coalesce(sum(size), 0) AS n FROM files")?.n ?? 0;
      if (used + bytes.length > MAX_TOTAL_BYTES) throw new BridgeError("storage_full", "Attachment storage is full; try again after old files expire.", 507);
      this.store.run(
        "INSERT INTO files (id, name, mime, size, sha256, created_at, expires_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        info.id, info.name, info.mime, info.size, info.sha256, info.created_at, info.expires_at, info.source,
      );
      const count = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
      for (let idx = 0; idx < count; idx++) {
        const chunk = bytes.slice(idx * CHUNK_BYTES, (idx + 1) * CHUNK_BYTES);
        this.store.run("INSERT INTO file_chunks (file_id, idx, data) VALUES (?, ?, ?)", info.id, idx, chunk.buffer);
      }
    });
    return info;
  }

  info(id: unknown): FileInfo | null {
    if (typeof id !== "string" || !FILE_ID_RE.test(id)) return null;
    return this.store.first<FileInfo>("SELECT * FROM files WHERE id=? AND expires_at>?", id, now());
  }

  read(id: string): Uint8Array {
    const chunks = this.store.all<{ data: ArrayBuffer }>("SELECT data FROM file_chunks WHERE file_id=? ORDER BY idx", id);
    const size = chunks.reduce((n, c) => n + c.data.byteLength, 0);
    const out = new Uint8Array(size);
    let offset = 0;
    for (const c of chunks) {
      out.set(new Uint8Array(c.data), offset);
      offset += c.data.byteLength;
    }
    return out;
  }

  /** Resolve application-supplied file IDs, rejecting unknown or expired ones. */
  resolve(ids: string[]): FileInfo[] {
    return ids.map((id) => {
      const info = this.info(id);
      if (!info) throw new BridgeError("unknown_attachment", `Attachment ${String(id).slice(0, 40)} does not exist or has expired.`, 422);
      return info;
    });
  }

  link(owner: string, ids: string[]): void {
    if (!ids.length) return;
    this.store.tx(() => {
      ids.forEach((id, position) => this.store.run("INSERT OR IGNORE INTO file_links (owner, file_id, position) VALUES (?, ?, ?)", owner, id, position));
    });
  }

  linked(owner: string): FileInfo[] {
    return this.store.all<FileInfo>(
      "SELECT f.* FROM file_links l JOIN files f ON f.id=l.file_id WHERE l.owner=? AND f.expires_at>? ORDER BY l.position",
      owner,
      now(),
    );
  }

  // ----- links -----

  async downloadUrl(info: FileInfo, base: string, ttlSeconds: number): Promise<{ url: string; expires: number }> {
    const expires = Math.floor(Math.min(info.expires_at, now() + ttlSeconds));
    const signature = await this.sign(`dl:${info.id}:${expires}`);
    return { url: `${base}/files/${info.id}/${encodeURIComponent(info.name)}?e=${expires}&s=${signature}`, expires };
  }

  async publicFile(info: FileInfo, base: string, ttlSeconds = 86400): Promise<PublicFile> {
    const { url, expires } = await this.downloadUrl(info, base, ttlSeconds);
    return { file_id: info.id, name: info.name, mime_type: info.mime, size: info.size, download_url: url, expires_at: iso8601(expires) };
  }

  async publicFiles(infos: FileInfo[], base: string, ttlSeconds = 86400): Promise<PublicFile[]> {
    return Promise.all(infos.map((i) => this.publicFile(i, base, ttlSeconds)));
  }

  async uploadUrl(base: string, ttlSeconds = 3600): Promise<string> {
    const expires = Math.floor(now() + ttlSeconds);
    const nonce = tokenUrlsafe(9);
    return `${base}/files/upload?e=${expires}&n=${nonce}&s=${await this.sign(`up:${nonce}:${expires}`)}`;
  }

  // ----- HTTP -----

  /** GET /files/<id>/<name>?e&s (signed) */
  async serveSigned(url: URL): Promise<Response> {
    const id = url.pathname.split("/")[2];
    const expires = Number(url.searchParams.get("e"));
    if (!Number.isFinite(expires) || expires < now() || !(await this.verify(`dl:${id}:${expires}`, url.searchParams.get("s")))) {
      return new Response("This download link is invalid or has expired.", { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    return this.serve(id);
  }

  serve(id: string): Response {
    const info = this.info(id);
    if (!info) return new Response("Not found.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    const inline = INLINE.has(info.mime);
    return new Response(this.read(info.id), {
      headers: {
        "content-type": inline ? info.mime : "application/octet-stream",
        "content-length": String(info.size),
        "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(info.name)}`,
        "content-security-policy": "sandbox; default-src 'none'",
        "cache-control": "private, max-age=300",
      },
    });
  }

  /** POST /files/upload?e&n&s (signed) */
  async uploadSigned(request: Request, url: URL, base: string): Promise<Response> {
    const expires = Number(url.searchParams.get("e"));
    const nonce = url.searchParams.get("n") ?? "";
    if (!Number.isFinite(expires) || expires < now() || !(await this.verify(`up:${nonce}:${expires}`, url.searchParams.get("s")))) {
      return Response.json({ code: "invalid_upload_link", message: "This upload link is invalid or has expired." }, { status: 403 });
    }
    return this.upload(request, url, "upload", base);
  }

  /** Store the request body (raw bytes, or every file of a multipart form) and describe the result. */
  async upload(request: Request, url: URL, source: string, base: string): Promise<Response> {
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_FILE_BYTES * 1.1 + 65536) throw new BridgeError("file_too_large", `A file may hold at most ${MAX_FILE_BYTES / 1024 / 1024} MiB.`, 413);
    const type = request.headers.get("content-type") ?? "";
    const stored: FileInfo[] = [];
    if (type.startsWith("multipart/form-data")) {
      const form = await request.formData();
      const files = [...form.values()].filter((v): v is File => typeof v !== "string");
      if (!files.length) throw new BridgeError("no_file", "The form contains no file.", 422);
      if (files.length > MAX_ATTACHMENTS) throw new BridgeError("too_many_files", `Upload at most ${MAX_ATTACHMENTS} files at once.`, 422);
      for (const [i, file] of files.entries()) stored.push(await this.put(new Uint8Array(await file.arrayBuffer()), file.name, file.type, source, i));
    } else {
      const bytes = new Uint8Array(await request.arrayBuffer());
      let name: string | null = url.searchParams.get("name") ?? request.headers.get("x-file-name");
      try {
        if (name) name = decodeURIComponent(name);
      } catch {
        /* keep as given */
      }
      stored.push(await this.put(bytes, name, type, source));
    }
    const files = await this.publicFiles(stored, base);
    return Response.json({ ...files[0], files }, { status: 201 });
  }

  /** Download a remote file (an OpenAI file download_url, a client's image URL) into storage. */
  async fetchRemote(url: string, name: unknown, mime: unknown, source: string, allowInsecure: boolean, index = 0): Promise<FileInfo> {
    let target: URL;
    try {
      target = validateUrl(url, allowInsecure);
    } catch {
      throw new BridgeError("invalid_attachment_url", "Attachment URLs must be public HTTPS URLs.", 422);
    }
    let response: Response;
    try {
      response = await fetch(target.toString(), { redirect: "follow", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    } catch {
      throw new BridgeError("attachment_unavailable", "Could not download the attachment.", 502);
    }
    if (!response.ok || !response.body) throw new BridgeError("attachment_unavailable", `Could not download the attachment (HTTP ${response.status}).`, 502);
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > MAX_FILE_BYTES) throw new BridgeError("file_too_large", `A file may hold at most ${MAX_FILE_BYTES / 1024 / 1024} MiB.`, 413);
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_FILE_BYTES) {
        await reader.cancel();
        throw new BridgeError("file_too_large", `A file may hold at most ${MAX_FILE_BYTES / 1024 / 1024} MiB.`, 413);
      }
      parts.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const p of parts) {
      bytes.set(p, offset);
      offset += p.length;
    }
    const fromUrl = decodeURIComponent(target.pathname.split("/").pop() ?? "");
    return this.put(bytes, name ?? (fromUrl.includes(".") ? fromUrl : null), mime ?? response.headers.get("content-type"), source, index);
  }

  /** Store a base64 payload, given bare or as a data: URL. */
  async putBase64(data: string, name: unknown, mime: unknown, source: string, index = 0): Promise<FileInfo> {
    let type = mime;
    let payload = data;
    const m = /^data:([^;,]*)(;[^,]*)?,(.*)$/s.exec(data);
    if (m) {
      type = type ?? (m[1] || undefined);
      if (!/;base64/i.test(m[2] ?? "")) return this.put(new TextEncoder().encode(decodeURIComponent(m[3])), name, type, source, index);
      payload = m[3];
    }
    let bytes: Uint8Array;
    try {
      bytes = b64ToBytes(payload.replace(/\s+/g, ""));
    } catch {
      throw new BridgeError("invalid_attachment", "Attachment data must be valid base64.", 422);
    }
    return this.put(bytes, name, type, source, index);
  }
}
