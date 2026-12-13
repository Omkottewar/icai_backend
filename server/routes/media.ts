// Serves PRIVATE files (resumes, CVs, scholarship documents, bill copies…)
// through the API instead of a public storage link.
//
//   GET /api/media/p/<token>[?download=1]
//
// The token is minted by storage().url() for a private path — only inside
// API responses that already checked the viewer may see that file (the
// employer's applicants list, the scholarship reviewer, the bills page…).
// It is signed and expires (see signedMediaUrl), so a link that gets
// forwarded stops working after a few hours. The bytes are streamed from the
// private bucket by this server, so the browser never sees a storage URL.

import { Router } from "express";
import { eq } from "drizzle-orm";
import { db } from "../../db/client.js";
import { files } from "../../schema/index.js";
import { storage, verifyMediaToken } from "../lib/storage.js";

export const mediaRouter = Router();

const INLINE_TYPES = /^(image\/|application\/pdf$|video\/|text\/plain$)/;

export async function sendStoredFile(
  res: import("express").Response,
  storagePath: string,
  opts: { download?: boolean } = {},
) {
  const obj = await storage().get(storagePath);
  if (!obj) {
    res.status(404).json({ error: "File not found" });
    return;
  }
  // Original filename for the download dialog / PDF tab title.
  let name = storagePath.split("/").pop() || "file";
  try {
    const [f] = await db.select({ name: files.name }).from(files).where(eq(files.storage_path, storagePath)).limit(1);
    if (f?.name) name = f.name;
  } catch { /* fall back to the stored name */ }
  const safe = name.replace(/[\r\n"]/g, "").slice(0, 150) || "file";
  const inline = !opts.download && INLINE_TYPES.test(obj.contentType);
  res.setHeader("Content-Type", obj.contentType);
  res.setHeader("Content-Length", String(obj.data.length));
  res.setHeader(
    "Content-Disposition",
    `${inline ? "inline" : "attachment"}; filename="${safe.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(safe)}`,
  );
  // Personal documents: never stored by shared caches, and not sniffed.
  res.setHeader("Cache-Control", "private, max-age=600");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.end(obj.data);
}

mediaRouter.get("/p/:token", async (req, res, next) => {
  try {
    const path = verifyMediaToken(String(req.params.token));
    if (!path) {
      res.status(410).type("text/plain").send("This file link has expired. Go back to the page and open the file again.");
      return;
    }
    await sendStoredFile(res, path, { download: req.query.download === "1" });
  } catch (err) { next(err); }
});
