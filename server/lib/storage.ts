import { mkdir, writeFile, unlink, readFile } from "node:fs/promises";
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createClient, SupabaseClient } from "@supabase/supabase-js";

// Thin abstraction over the bytes-on-disk operations the file pipeline needs.
// Two drivers ship today:
//
//   LocalDiskDriver     — writes to ./uploads/<bucket>/<file>, URL is /uploads/...
//   SupabaseDriver      — uploads to a Supabase Storage bucket, URL is the
//                         project's public Storage URL
//
// Driver selection is by env var (see `storage()` at the bottom). Callers
// never instantiate a driver directly.
//
// `storage_path` shape:  <bucket>/<filename>
// (so a "Supabase folder" structure is `<supabase-bucket>/<bucket>/<filename>`)

// ─── Private files ───────────────────────────────────────────────────────────
// Folders holding personal documents. They live in a separate PRIVATE
// Supabase bucket and are never served from a public URL: the API hands out
// short-lived signed links (/api/media/p/<token>) to people it has already
// checked may see the file, and the server streams the bytes. A forwarded
// link stops working when it expires.
export const PRIVATE_FOLDERS = [
  "resumes",               // job application resumes
  "articleship_cvs",       // articleship matching CVs
  "scholarship_documents", // marksheets, income certificates…
  "bills",                 // vendor bill copies
  "chat",                  // event-chat attachments (served via the chat route)
  "paper-submissions",     // paper presentation entries before review
  "upi_screenshots",       // payment proofs (legacy UPI flow)
  "payment_proofs",
] as const;

export function isPrivatePath(storagePath: string): boolean {
  const first = String(storagePath || "").replace(/^\/+/, "").split("/")[0];
  return (PRIVATE_FOLDERS as readonly string[]).includes(first);
}

/** How long a signed link to a private file keeps working. */
const MEDIA_TTL_SECONDS = 12 * 60 * 60;

function mediaSecret(): string {
  const s = process.env.MEDIA_SIGNING_SECRET || process.env.JWT_SECRET;
  if (!s) throw new Error("JWT_SECRET (or MEDIA_SIGNING_SECRET) is required to sign file links");
  return `media:${s}`;
}
const b64u = (buf: Buffer) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** `/api/media/p/<token>` — a time-limited link to one private file. */
export function signedMediaUrl(storagePath: string, ttlSeconds = MEDIA_TTL_SECONDS): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const p = b64u(Buffer.from(storagePath, "utf8"));
  const sig = b64u(createHmac("sha256", mediaSecret()).update(`${p}.${exp}`).digest()).slice(0, 32);
  return `/api/media/p/${p}.${exp}.${sig}`;
}

/** Returns the storage path a token points at, or null if forged / expired. */
export function verifyMediaToken(token: string): string | null {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const [p, expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return null;
  const want = b64u(createHmac("sha256", mediaSecret()).update(`${p}.${exp}`).digest()).slice(0, 32);
  const a = Buffer.from(sig);
  const b = Buffer.from(want);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const path = Buffer.from(p.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  if (!path || path.includes("..")) return null;
  return path;
}

const EXT_MIME: Record<string, string> = {
  pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png",
  webp: "image/webp", gif: "image/gif", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
};
export function mimeFromPath(p: string): string {
  const ext = (p.split(".").pop() || "").toLowerCase();
  return EXT_MIME[ext] || "application/octet-stream";
}

export interface StorageDriver {
  /**
   * Write `bytes` under `bucket/<filename>` and return the storage_path
   * that should be persisted on the files row. For the SupabaseDriver, the
   * returned path is the path *within* the configured Supabase bucket, so
   * the on-disk equivalent layout is preserved.
   */
  put(bucket: string, filename: string, bytes: Buffer, mimeType?: string): Promise<string>;

  /**
   * URL the SPA can use. Public files → their public address; private
   * files → a signed, expiring /api/media link (see signedMediaUrl).
   */
  url(storagePath: string): string;

  /** Read a file's bytes (used to stream private files). Null if missing. */
  get(storagePath: string): Promise<{ data: Buffer; contentType: string } | null>;

  /** Best-effort delete — failures swallowed. */
  remove(storagePath: string): Promise<void>;
}

const UPLOAD_DIR = "uploads";

class LocalDiskDriver implements StorageDriver {
  async put(bucket: string, filename: string, bytes: Buffer): Promise<string> {
    const fileAbs = join(process.cwd(), UPLOAD_DIR, bucket, filename);
    // filename can carry sub-folders (e.g. resumes/<user>/<file>.pdf).
    const dirAbs = dirname(fileAbs);
    if (!existsSync(dirAbs)) await mkdir(dirAbs, { recursive: true });
    await writeFile(fileAbs, bytes);
    return `${bucket}/${filename}`;
  }

  url(storagePath: string): string {
    return isPrivatePath(storagePath) ? signedMediaUrl(storagePath) : `/uploads/${storagePath}`;
  }

  async get(storagePath: string) {
    try {
      const data = await readFile(join(process.cwd(), UPLOAD_DIR, storagePath));
      return { data, contentType: mimeFromPath(storagePath) };
    } catch { return null; }
  }

  async remove(storagePath: string): Promise<void> {
    try {
      await unlink(join(process.cwd(), UPLOAD_DIR, storagePath));
    } catch {
      // Swallow ENOENT and friends — orphan row is gone, no integrity issue.
    }
  }
}

// ─── Supabase Storage driver ──────────────────────────────────────────────────
// Two Supabase buckets:
//   • the PUBLIC bucket (SUPABASE_BUCKET, default "public-content") for site
//     images, banners, newsletters… Its files are served to browsers as
//     https://nagpur.icai.org/media/<path> (Vercel proxies /media to the
//     bucket — see mediaUrlRewrite in server/index.ts), so pages don't show
//     the Supabase project address.
//   • the PRIVATE bucket (SUPABASE_PRIVATE_BUCKET, default "private-files")
//     for PRIVATE_FOLDERS. Created automatically on first use; never public.
// The "bucket" arg from callers is a folder prefix inside these buckets, so
// `files.storage_path` stays "<folder>/<file>" either way.

export class SupabaseDriver implements StorageDriver {
  client: SupabaseClient;
  bucket: string;
  privateBucket: string;
  publicUrlBase: string;
  private privateReady: Promise<void> | null = null;

  constructor(url: string, serviceKey: string, bucket: string, privateBucket: string) {
    this.client = createClient(url, serviceKey, {
      auth: { persistSession: false },
    });
    this.bucket = bucket;
    this.privateBucket = privateBucket;
    // Format is stable: <project>/storage/v1/object/public/<bucket>/<path>
    this.publicUrlBase = `${url.replace(/\/+$/, "")}/storage/v1/object/public/${bucket}`;
  }

  /** Create the private bucket if it doesn't exist yet (idempotent). */
  ensurePrivateBucket(): Promise<void> {
    this.privateReady ??= (async () => {
      const { data } = await this.client.storage.getBucket(this.privateBucket);
      if (data) {
        if (data.public) await this.client.storage.updateBucket(this.privateBucket, { public: false });
        return;
      }
      const { error } = await this.client.storage.createBucket(this.privateBucket, { public: false });
      if (error && !/already exists/i.test(error.message)) throw error;
    })().catch((e) => { this.privateReady = null; throw e; });
    return this.privateReady;
  }

  async put(bucket: string, filename: string, bytes: Buffer, mimeType?: string): Promise<string> {
    const path = `${bucket}/${filename}`;
    const priv = isPrivatePath(path);
    if (priv) await this.ensurePrivateBucket();
    const target = priv ? this.privateBucket : this.bucket;
    const { error } = await this.client.storage.from(target).upload(
      path,
      bytes,
      {
        contentType: mimeType,
        upsert: true,
        cacheControl: priv ? "0" : "31536000",   // public bytes at <uuid>.<ext> are immutable
      },
    );
    if (error) {
      // Supabase's "Invalid path specified in request URL" almost always
      // means the bucket itself doesn't exist (their message is misleading).
      const anyErr = error as { name?: string; statusCode?: string | number; message: string };
      const hint = /invalid path/i.test(anyErr.message)
        ? ` — does the Supabase bucket "${target}" exist?`
        : "";
      throw new Error(
        `Supabase upload failed (bucket="${target}", path="${path}"): ${anyErr.message}${hint}`,
      );
    }
    return path;
  }

  url(storagePath: string): string {
    return isPrivatePath(storagePath) ? signedMediaUrl(storagePath) : `${this.publicUrlBase}/${storagePath}`;
  }

  async get(storagePath: string) {
    // Private files: the private bucket — or, for files not yet moved by the
    // one-off migration, the public bucket.
    const order = isPrivatePath(storagePath) ? [this.privateBucket, this.bucket] : [this.bucket];
    for (const b of order) {
      const { data, error } = await this.client.storage.from(b).download(storagePath);
      if (!error && data) {
        return {
          data: Buffer.from(await data.arrayBuffer()),
          contentType: data.type || mimeFromPath(storagePath),
        };
      }
    }
    return null;
  }

  async remove(storagePath: string): Promise<void> {
    for (const b of isPrivatePath(storagePath) ? [this.privateBucket, this.bucket] : [this.bucket]) {
      try {
        await this.client.storage.from(b).remove([storagePath]);
      } catch {
        // Swallow — orphan in the bucket is fine.
      }
    }
  }
}

/** The public bucket's URL prefix (null on local disk) — see mediaUrlRewrite. */
export function publicStoragePrefix(): string | null {
  const d = storage();
  return d instanceof SupabaseDriver ? `${d.publicUrlBase}/` : null;
}

// ─── Driver selection ─────────────────────────────────────────────────────────
// Supabase wins iff all three env vars are present. Otherwise local disk.
// The driver is constructed lazily on first call so a missing env var only
// matters for code paths that actually upload.
let _driver: StorageDriver | null = null;

export function storage(): StorageDriver {
  if (_driver) return _driver;

  const rawUrl     = process.env.SUPABASE_URL;
  const supaKey    = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const supaBucket = (process.env.SUPABASE_BUCKET ?? "public-content").trim();
  const privBucket = (process.env.SUPABASE_PRIVATE_BUCKET ?? "private-files").trim();

  if (rawUrl && supaKey) {
    // The Supabase JS SDK expects the *project* URL only — it appends
    // /rest/v1/ for Postgres and /storage/v1/ for Storage internally. If
    // an operator pastes "https://<proj>.supabase.co/rest/v1/" (the
    // PostgREST URL shown in the dashboard's Project Settings → API page),
    // the SDK ends up building URLs like /rest/v1/storage/v1/... which
    // Supabase routes nowhere, yielding the confusing "Invalid path
    // specified in request URL" error on every upload. Strip any path
    // before handing the URL to createClient.
    const cleanedUrl = stripPathFromSupabaseUrl(rawUrl);
    if (cleanedUrl !== rawUrl) {
      // eslint-disable-next-line no-console
      console.warn(
        `[storage] SUPABASE_URL had a path/query — normalised "${rawUrl}" → "${cleanedUrl}". Update your .env to suppress this warning.`,
      );
    }
    _driver = new SupabaseDriver(cleanedUrl, supaKey, supaBucket, privBucket);
    // eslint-disable-next-line no-console
    console.log(`[storage] Using Supabase Storage (public: ${supaBucket}, private: ${privBucket})`);
  } else {
    _driver = new LocalDiskDriver();
    // eslint-disable-next-line no-console
    console.log("[storage] Using local disk (./uploads). Set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY to switch.");
  }
  return _driver;
}

function stripPathFromSupabaseUrl(raw: string): string {
  try {
    const u = new URL(raw.trim());
    // Keep protocol + host; drop pathname, search, hash.
    return `${u.protocol}//${u.host}`;
  } catch {
    // If URL parsing fails, fall back to a regex that strips everything
    // after the first single slash that's not part of "https://".
    return raw.trim().replace(/^(https?:\/\/[^/]+).*$/i, "$1");
  }
}
