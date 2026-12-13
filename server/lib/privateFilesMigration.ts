// One-off move of personal documents out of the public storage bucket.
//
// Before this change every upload — resumes, CVs, scholarship documents,
// bill copies, chat attachments — sat in the PUBLIC bucket, so anyone holding
// a link could open the file forever. On boot (once, by whichever machine
// gets the lock first) this:
//   1. creates the private bucket,
//   2. copies every object under a PRIVATE_FOLDERS prefix into it and
//      deletes the public copy — old public links stop working,
//   3. rewrites chat messages' stored attachment links to the chat file
//      route, which checks the viewer may use that event's chat.
// It is safe to re-run: moved files are simply not found again. Progress is
// recorded in `storage_migrations`; the step re-runs on the next boot if it
// was interrupted. Set MIGRATE_PRIVATE_FILES=0 to skip.

import { sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { PRIVATE_FOLDERS, SupabaseDriver, storage } from "./storage.js";

const NAME = "private_files_v1";

async function listAll(d: SupabaseDriver, bucket: string, prefix: string): Promise<string[]> {
  const out: string[] = [];
  const PAGE = 1000;
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await d.client.storage.from(bucket).list(prefix, { limit: PAGE, offset });
    if (error) throw error;
    if (!data || data.length === 0) break;
    for (const e of data) {
      const full = `${prefix}/${e.name}`;
      // Folders come back without an id / metadata — recurse into them.
      if (!e.id) out.push(...await listAll(d, bucket, full));
      else out.push(full);
    }
    if (data.length < PAGE) break;
  }
  return out;
}

export async function migratePrivateFiles(): Promise<void> {
  if ((process.env.MIGRATE_PRIVATE_FILES ?? "").trim() === "0") return;
  const d = storage();
  if (!(d instanceof SupabaseDriver)) return; // local disk: nothing public to move

  await db.execute(sql`CREATE TABLE IF NOT EXISTS storage_migrations (
    name text PRIMARY KEY, done_at timestamptz NOT NULL DEFAULT now(), detail jsonb)`);
  const done = (await db.execute(sql`SELECT 1 FROM storage_migrations WHERE name = ${NAME}`)) as unknown as unknown[];
  if (done.length) return;

  // Only one machine does the work: claim a row (a claim older than 30
  // minutes is treated as abandoned, e.g. the machine restarted mid-way).
  const CLAIM = `${NAME}:running`;
  const claimed = (await db.execute(sql`
    INSERT INTO storage_migrations (name, done_at) VALUES (${CLAIM}, now())
    ON CONFLICT (name) DO UPDATE SET done_at = now()
      WHERE storage_migrations.done_at < now() - interval '30 minutes'
    RETURNING name`)) as unknown as unknown[];
  if (!claimed.length) return;
  try {
    await d.ensurePrivateBucket();
    let moved = 0;
    let failed = 0;
    for (const folder of PRIVATE_FOLDERS) {
      const paths = await listAll(d, d.bucket, folder);
      for (const path of paths) {
        try {
          const { data, error } = await d.client.storage.from(d.bucket).download(path);
          if (error || !data) throw error ?? new Error("download failed");
          const bytes = Buffer.from(await data.arrayBuffer());
          const up = await d.client.storage.from(d.privateBucket).upload(path, bytes, {
            contentType: data.type || undefined, upsert: true, cacheControl: "0",
          });
          if (up.error) throw up.error;
          const rm = await d.client.storage.from(d.bucket).remove([path]);
          if (rm.error) throw rm.error;
          moved++;
        } catch (e) {
          failed++;
          // eslint-disable-next-line no-console
          console.error(`[private-files] could not move ${path}:`, e instanceof Error ? e.message : e);
        }
      }
    }

    // Chat messages stored the upload's public URL. Point every attachment
    // that has a file id at the access-checked chat file route instead.
    await db.execute(sql`
      UPDATE forum_posts p
      SET attachments = (
        SELECT COALESCE(jsonb_agg(
          CASE WHEN a ? 'id'
               THEN a || jsonb_build_object('url', '/api/events/' || c.event_id || '/chat/files/' || (a->>'id'))
               ELSE a END), '[]'::jsonb)
        FROM jsonb_array_elements(p.attachments) a)
      FROM event_chat_channels c
      WHERE c.id = p.channel_id
        AND jsonb_typeof(p.attachments) = 'array'
        AND jsonb_array_length(p.attachments) > 0`);

    // eslint-disable-next-line no-console
    console.log(`[private-files] moved ${moved} file(s) to the private bucket, ${failed} failed`);
    if (failed === 0) {
      await db.execute(sql`INSERT INTO storage_migrations (name, detail)
        VALUES (${NAME}, ${JSON.stringify({ moved })}::jsonb) ON CONFLICT (name) DO NOTHING`);
    }
  } finally {
    await db.execute(sql`DELETE FROM storage_migrations WHERE name = ${CLAIM}`);
  }
}
