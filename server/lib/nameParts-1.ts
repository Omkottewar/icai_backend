// First / middle / last name, stored separately next to the full name.
//
// users and cabf_contributions get first_name, middle_name, last_name.
// The full `name` column stays as it is (everything that shows names keeps
// using it). The three parts are filled two ways:
//   1. Forms send them exactly as typed (name_parts) → applyNameParts().
//   2. A database trigger splits the full name whenever a name is saved
//      some other way (Google sign-in, admin edits, imports): first word,
//      last word, and everything in between; a leading "CA" is skipped.
// Existing rows are filled once from their current name.
//
// Read/written with raw SQL only (not in the Drizzle schema) so no query
// breaks on a machine that boots before the columns exist.

import { sql, type SQL } from "drizzle-orm";
import { db } from "../../db/client.js";

export type NameParts = { first: string; middle: string; last: string };

const clean = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 60);

/** Read { first, middle, last } from a request body field; null if absent/empty. */
export function readNameParts(raw: unknown): NameParts | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const p = { first: clean(r.first), middle: clean(r.middle), last: clean(r.last) };
  return p.first || p.last ? p : null;
}

/**
 * SQL for a user's name shown as "SURNAME FIRST MIDDLE" (capitals), without "CA".
 * Uses the saved name parts; when they're empty, splits the full name the
 * same way the database trigger does (last word = surname). Reads the row as JSON so it still works on a
 * database where the part columns haven't been added yet.
 */
export function surnameFirstSql(userId: SQL) {
  return sql<string | null>`(SELECT upper(nullif(btrim(regexp_replace(
      CASE WHEN coalesce(j->>'first_name', '') <> '' OR coalesce(j->>'last_name', '') <> ''
        THEN concat_ws(' ', nullif(j->>'last_name', ''), nullif(j->>'first_name', ''), nullif(j->>'middle_name', ''))
        ELSE coalesce((SELECT concat_ws(' ', p.last_name, p.first_name, p.middle_name) FROM icai_name_parts(j->>'name') p), j->>'name', '') END,
      '^\\s*CA\\.?\\s+', '', 'i')), ''))
    FROM (SELECT to_jsonb(un) AS j FROM users un WHERE un.id = ${userId}) nm)`;
}

export function joinNameParts(p: NameParts): string {
  return [p.first, p.middle, p.last].filter(Boolean).join(" ");
}

let ensured: Promise<void> | null = null;
export function ensureNamePartsColumns(): Promise<void> {
  if (!ensured) {
    ensured = (async () => {
      // cabf_contributions is created on first use — skip it if not there yet.
      const tables: string[] = [];
      for (const t of ["users", "cabf_contributions"]) {
        const [r] = (await db.execute(sql`SELECT to_regclass(${t}) IS NOT NULL AS ok`)) as unknown as Array<{ ok: boolean }>;
        if (r?.ok) tables.push(t);
      }
      for (const t of tables) {
        await db.execute(sql.raw(`ALTER TABLE ${t}
          ADD COLUMN IF NOT EXISTS first_name text,
          ADD COLUMN IF NOT EXISTS middle_name text,
          ADD COLUMN IF NOT EXISTS last_name text`));
      }
      await db.execute(sql.raw(`
        CREATE OR REPLACE FUNCTION icai_name_parts(full_name text, OUT first_name text, OUT middle_name text, OUT last_name text)
        LANGUAGE plpgsql IMMUTABLE AS $f$
        DECLARE t text[]; n int;
        BEGIN
          t := regexp_split_to_array(btrim(regexp_replace(coalesce(full_name, ''), '\\s+', ' ', 'g')), ' ');
          IF coalesce(array_length(t, 1), 0) > 1 AND upper(t[1]) IN ('CA', 'CA.') THEN t := t[2:]; END IF;
          n := coalesce(array_length(t, 1), 0);
          IF n = 0 OR t[1] = '' THEN RETURN; END IF;
          first_name := t[1];
          IF n >= 2 THEN last_name := t[n]; END IF;
          IF n >= 3 THEN middle_name := array_to_string(t[2:n-1], ' '); END IF;
        END $f$`));
      await db.execute(sql.raw(`
        CREATE OR REPLACE FUNCTION icai_fill_name_parts() RETURNS trigger
        LANGUAGE plpgsql AS $f$
        DECLARE p record;
        BEGIN
          IF (TG_OP = 'INSERT' AND NEW.first_name IS NULL AND NEW.middle_name IS NULL AND NEW.last_name IS NULL)
             OR (TG_OP = 'UPDATE' AND NEW.name IS DISTINCT FROM OLD.name
                 AND NEW.first_name IS NOT DISTINCT FROM OLD.first_name
                 AND NEW.middle_name IS NOT DISTINCT FROM OLD.middle_name
                 AND NEW.last_name IS NOT DISTINCT FROM OLD.last_name) THEN
            SELECT * INTO p FROM icai_name_parts(NEW.name);
            NEW.first_name := p.first_name; NEW.middle_name := p.middle_name; NEW.last_name := p.last_name;
          END IF;
          RETURN NEW;
        END $f$`));
      for (const t of tables) {
        await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${t}_name_parts ON ${t}`));
        await db.execute(sql.raw(`CREATE TRIGGER ${t}_name_parts BEFORE INSERT OR UPDATE ON ${t}
          FOR EACH ROW EXECUTE FUNCTION icai_fill_name_parts()`));
        // One-time fill for rows saved before the columns existed.
        await db.execute(sql.raw(`UPDATE ${t} x SET first_name = p.first_name, middle_name = p.middle_name, last_name = p.last_name
          FROM ${t} y CROSS JOIN LATERAL icai_name_parts(y.name) p
          WHERE x.id = y.id AND x.first_name IS NULL AND x.middle_name IS NULL AND x.last_name IS NULL AND coalesce(y.name, '') <> ''`));
      }
    })().catch((e) => { ensured = null; throw e; });
  }
  return ensured;
}

/** Save the parts exactly as typed (and keep the full name in step). */
export async function applyNameParts(table: "users" | "cabf_contributions", id: string, parts: NameParts | null) {
  if (!parts || !id) return;
  try {
    await ensureNamePartsColumns();
    const full = joinNameParts(parts);
    await db.execute(sql`
      UPDATE ${sql.raw(table)} SET
        first_name = ${parts.first || null}, middle_name = ${parts.middle || null}, last_name = ${parts.last || null},
        name = CASE
          WHEN regexp_replace(coalesce(name, ''), '^\\s*CA\\.?\\s+', '', 'i') = ${full} THEN name
          ELSE ${full} END
      WHERE id = ${id}::uuid`);
  } catch (e) {
    // Never block a sign-up or booking over the name split.
    console.error("[nameParts] could not save name parts:", e instanceof Error ? e.message : e); // eslint-disable-line no-console
  }
}
