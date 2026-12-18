import { Router } from "express";
import { eq, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import {
  users,
  memberProfiles,
  studentProfiles,
  employers,
  employerUsers,
} from "../../schema/index.js";
import { requireUser, type AuthedRequest } from "../middleware/requireUser.js";
import { sameOrigin } from "../middleware/sameOrigin.js";
import { alertUnlistedMember, cleanMrn, mrnInDirectory, mrnOwnership, MRN_TAKEN_MESSAGE } from "../lib/signupAlerts.js";
import { applyNameParts, readNameParts } from "../lib/nameParts.js";
import { readMemberFirm, saveMemberFirm, stashMemberFirm } from "../lib/memberFirm.js";

export const onboardingRouter = Router();

// ─── GET /api/onboarding/prefill ─────────────────────────────────────────
// What we already know, so the form doesn't ask again: the MRN given at
// sign-up (or already linked), mobile, and — when the MRN is linked to this
// account or the ICAI list has this same email — the ICAI list's details
// (mobile, city, firm, FCA). `mrn_locked` = MRN already linked; the form
// shows it instead of asking.
onboardingRouter.get("/prefill", requireUser, async (req: AuthedRequest, res, next) => {
  try {
    const user = req.user!;
    const [u] = (await db.execute(sql`
      SELECT u.phone, u.signup_mrn, mp.mrn AS linked_mrn, mp.is_fca, mp.is_practising, mp.gender::text AS gender,
             mp.city, mp.pincode,
             to_jsonb(mp) ->> 'firm_name' AS firm_name, to_jsonb(mp) ->> 'firm_gstin' AS firm_gstin
      FROM users u LEFT JOIN member_profiles mp ON mp.user_id = u.id AND mp.deleted_at IS NULL
      WHERE u.id = ${user.id}::uuid`)) as unknown as Array<Record<string, any>>;
    const mrn = cleanMrn(u?.linked_mrn || u?.signup_mrn || "");
    let dir: Record<string, any> | undefined;
    if (mrn) {
      [dir] = (await db.execute(sql`
        SELECT name, email, phone, city, firm_name, fca_flag FROM icai_member_master
        WHERE ltrim(mrn, '0') = ${mrn} LIMIT 1`)) as unknown as Array<Record<string, any>>;
    }
    // Only show the ICAI list's details to the person they belong to.
    const trusted = !!dir && (!!u?.linked_mrn || String(dir.email ?? "").trim().toLowerCase() === String(user.email ?? "").trim().toLowerCase());
    const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "").slice(-10);
    res.set("cache-control", "no-store");
    res.json({
      mrn: u?.linked_mrn || u?.signup_mrn || "",
      mrn_locked: !!u?.linked_mrn,
      phone: digits(u?.phone) || (trusted ? digits(dir!.phone) : ""),
      is_fca: u?.linked_mrn ? !!u.is_fca || (trusted && !!dir!.fca_flag) : (trusted && !!dir!.fca_flag),
      is_practising: !!u?.is_practising,
      gender: u?.gender || "unspecified",
      city: u?.city || (trusted ? dir!.city : "") || "",
      pincode: u?.pincode || "",
      firm_name: u?.firm_name || (trusted ? dir!.firm_name : "") || "",
      firm_gstin: u?.firm_gstin || "",
    });
  } catch (err) { next(err); }
});

// â”€â”€â”€ helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const trim = (v: unknown) => (typeof v === "string" ? v.trim() : "");

class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
const need = (val: string, label: string) => {
  if (!val) throw new ApiError(400, `${label} is required`);
  return val;
};

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const PAN_RE   = /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/;
const PHONE_RE = /^[6-9]\d{9}$/;

function validateCommon(body: any) {
  const name    = need(trim(body.name),  "Name");
  const phone   = need(trim(body.phone), "Phone");
  const consent = body.consent === true;
  if (!PHONE_RE.test(phone)) throw new ApiError(400, "Enter a valid 10-digit Indian mobile number");
  if (!consent) throw new ApiError(400, "You must accept the Web-Media Policy to continue");
  return { name, phone };
}

// â”€â”€â”€ POST /api/onboarding â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Single endpoint; branches by the user's primary_role.
// Idempotent: every role check-and-updates an existing row rather than
// always inserting, so double-submission can't create duplicates.
onboardingRouter.post("/", sameOrigin, requireUser, async (req: AuthedRequest, res, next) => {
  try {
    const user = req.user!;
    const role = user.primary_role;

    const { name, phone } = validateCommon(req.body);
    // Optional firm name + GSTIN for members (checked before saving anything).
    let firm: ReturnType<typeof readMemberFirm> = {};
    if (role === "member") {
      try { firm = readMemberFirm(req.body ?? {}); }
      catch (e: any) { throw new ApiError(400, e?.message || "GSTIN doesn't look right"); }
    }

    // Members: check the MRN against the ICAI member list. Covers Google
    // sign-ups, which give their MRN here rather than on the sign-up form.
    // A number not in the list never blocks — admins are alerted once per number.
    let mrnCheck: { mrn: string; inDirectory: boolean; alert: boolean; canLink: boolean } | null = null;
    if (role === "member") {
      const mrn = trim(req.body.mrn);
      if (!mrn || !cleanMrn(mrn)) throw new ApiError(400, "Membership Registration Number (MRN) is required");
      const own = await mrnOwnership(mrn, user.email, user.id);
      if (own.taken) throw new ApiError(409, MRN_TAKEN_MESSAGE);
      const inDirectory = await mrnInDirectory(mrn);
      const [prev] = await db.select({ signup_mrn: users.signup_mrn }).from(users).where(eq(users.id, user.id)).limit(1);
      const changed = cleanMrn(prev?.signup_mrn) !== cleanMrn(mrn);
      mrnCheck = { mrn, inDirectory, alert: !inDirectory && changed, canLink: own.canLink };
    }

    await db.transaction(async (tx) => {
      await tx.update(users).set({ name, phone, updated_at: new Date() }).where(eq(users.id, user.id));

      if (role === "member") {
        const mrn          = need(trim(req.body.mrn), "Membership Registration Number (MRN)");
        await tx.update(users).set({ signup_mrn: mrn, signup_mrn_in_directory: mrnCheck!.inDirectory })
          .where(eq(users.id, user.id));
        const isFca        = req.body.is_fca === true;
        const isPractising = req.body.is_practising === true;
        const gender       = ["male", "female", "other", "unspecified"].includes(req.body.gender)
          ? req.body.gender : "unspecified";
        const city         = trim(req.body.city) || null;
        const pincode      = trim(req.body.pincode) || null;

        const existing = await tx
          .select()
          .from(memberProfiles)
          .where(eq(memberProfiles.user_id, user.id))
          .limit(1);

        // The MRN is linked here only when that's safe (mrnOwnership): if the
        // ICAI list gives it to another email, the member confirms it with an
        // emailed code when they first book (member-verify link flow).
        const linkMrn = mrnCheck!.canLink;
        if (existing[0]) {
          await tx.update(memberProfiles).set({
            ...(linkMrn ? { mrn } : {}), is_fca: isFca, is_practising: isPractising, gender, city, pincode,
          }).where(eq(memberProfiles.user_id, user.id));
        } else if (linkMrn) {
          await tx.insert(memberProfiles).values({
            user_id: user.id, mrn, is_fca: isFca, is_practising: isPractising, gender, city, pincode,
          });
        }
      }

      else if (role === "student") {
        const srn               = need(trim(req.body.srn), "Student Registration Number (SRN)");
        const level             = ["foundation", "intermediate", "final"].includes(req.body.level)
          ? req.body.level : null;
        if (!level) throw new ApiError(400, "Please choose your CA level");
        const ARTICLESHIP = ["not_started", "ongoing", "completed", "terminated"] as const;
        const rawStatus = trim(req.body.articleship_status);
        const articleshipStatus: typeof ARTICLESHIP[number] =
          (ARTICLESHIP as readonly string[]).includes(rawStatus)
            ? rawStatus as typeof ARTICLESHIP[number]
            : "not_started";

        const existing = await tx
          .select()
          .from(studentProfiles)
          .where(eq(studentProfiles.user_id, user.id))
          .limit(1);

        if (existing[0]) {
          await tx.update(studentProfiles).set({
            srn, level, articleship_status: articleshipStatus,
          }).where(eq(studentProfiles.user_id, user.id));
        } else {
          await tx.insert(studentProfiles).values({
            user_id: user.id, srn, level, articleship_status: articleshipStatus,
          });
        }
      }

      else if (role === "employer") {
        const companyName = need(trim(req.body.company_name), "Company name");
        const gstin       = trim(req.body.gstin).toUpperCase();
        const pan         = trim(req.body.pan).toUpperCase();
        const website     = trim(req.body.website) || null;
        const address     = trim(req.body.address) || null;
        if (gstin && !GSTIN_RE.test(gstin)) throw new ApiError(400, "GSTIN format looks wrong");
        if (pan && !PAN_RE.test(pan)) throw new ApiError(400, "PAN format looks wrong");

        // Idempotency: if this user is already an owner of an employer row,
        // update that row instead of creating a new one. Otherwise create a
        // fresh employer and link the user as the owner.
        const existingLink = await tx
          .select({ employer_id: employerUsers.employer_id })
          .from(employerUsers)
          .where(eq(employerUsers.user_id, user.id))
          .limit(1);

        if (existingLink[0]) {
          await tx.update(employers).set({
            company_name: companyName,
            gstin: gstin || null,
            pan: pan || null,
            website,
            address,
            updated_at: new Date(),
          }).where(eq(employers.id, existingLink[0].employer_id));
        } else {
          const [emp] = await tx.insert(employers).values({
            company_name: companyName, gstin: gstin || null, pan: pan || null, website, address,
          }).returning();
          await tx.insert(employerUsers).values({
            employer_id: emp.id, user_id: user.id, role: "owner",
          });
        }
      }

      // Branch office staff / admins: just name + mobile (saved above).
      else if (role === "staff" || role === "admin" || role === "non_member") {
        /* nothing role-specific */
      }

      else {
        throw new ApiError(400, `Role '${role}' cannot self-onboard`);
      }
    });

    if (mrnCheck?.alert) {
      alertUnlistedMember({ id: user.id, name, email: user.email, phone }, mrnCheck.mrn, "Onboarding form (after Google / social sign-in)");
    }

    // First / middle / surname exactly as typed on the form.
    await applyNameParts("users", user.id, readNameParts(req.body?.name_parts));
    if (role === "member" && (firm.firm_name || firm.firm_gstin)) {
      // Saved on the profile if it's linked now, otherwise held until it is.
      const saved = await saveMemberFirm(user.id, firm);
      if (!saved) await stashMemberFirm(user.email, firm);
    }

    res.json({ ok: true, redirect: user.primary_role === "employer" ? "/employer" : (role === "staff" || role === "admin") ? "/admin" : "/dashboard" });
  } catch (err) {
    if (err instanceof ApiError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});
