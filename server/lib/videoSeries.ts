// Podcast series ("Biz Builders" …) for gallery videos. Kept in its own
// column, added here at runtime and read with raw SQL so queries elsewhere
// don't depend on it existing yet.

import { sql } from "drizzle-orm";
import { db } from "../../db/client.js";

let ensured: Promise<void> | null = null;
export function ensureVideoSeries(): Promise<void> {
  if (!ensured) {
    ensured = db.execute(sql`ALTER TABLE gallery_videos ADD COLUMN IF NOT EXISTS series text`)
      .then(() => undefined)
      .catch((e) => { ensured = null; throw e; });
  }
  return ensured;
}

export const cleanSeries = (v: unknown): string | null => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  return s || null;
};

/** id → series name, for every video that has one. */
export async function videoSeriesMap(): Promise<Map<string, string>> {
  await ensureVideoSeries();
  const rows = (await db.execute(sql`SELECT id, series FROM gallery_videos WHERE series IS NOT NULL`)) as unknown as Array<{ id: string; series: string }>;
  return new Map(rows.map((r) => [r.id, r.series]));
}

/** undefined = leave as is. */
export async function setVideoSeries(id: string, raw: unknown): Promise<string | null | undefined> {
  if (raw === undefined) return undefined;
  await ensureVideoSeries();
  const s = cleanSeries(raw);
  await db.execute(sql`UPDATE gallery_videos SET series = ${s} WHERE id = ${id}::uuid`);
  return s;
}
