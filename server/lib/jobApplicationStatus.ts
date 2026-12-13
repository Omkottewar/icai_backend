// Shared job-application pipeline rules — used by the employer portal
// (routes/employer.ts) and the admin jobs page (routes/admin/jobs.ts), so a
// branch-posted job and an employer-posted job move applicants the same way.

import { eq, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { jobApplications, jobPostings } from "../../schema/index.js";
import { ApiError } from "./apiError.js";
import { notify } from "./notify.js";

/** Statuses a reviewer can set. "withdrawn" is the applicant's own action. */
export const REVIEW_STATUSES = ["applied", "shortlisted", "interview", "offered", "hired", "rejected"] as const;
export type ReviewStatus = typeof REVIEW_STATUSES[number];

const STATUS_LABEL: Record<string, string> = {
  applied:     "Received",
  shortlisted: "Shortlisted",
  interview:   "Interview scheduled",
  offered:     "Offered",
  hired:       "Hired",
  rejected:    "Not selected",
  withdrawn:   "Withdrawn",
};

function appBase(): string {
  return (process.env.PUBLIC_APP_URL || "https://nagpur.icai.org").replace(/\/+$/, "");
}

/** Where the posting owner reviews applicants. */
export function applicantsUrlFor(posting: { id: string; employer_id: string | null }): string {
  return posting.employer_id
    ? `${appBase()}/employer/postings#${posting.id}`
    : `${appBase()}/admin/jobs?applicants=${posting.id}`;
}

/**
 * Move an application to a new review status and tell the applicant.
 * `canAccess` decides whether the caller owns the posting (checked after
 * the row is loaded so both callers get the same 404 for "not yours").
 */
export async function setApplicationStatus(opts: {
  appId: string;
  status: string;
  note: string | null;
  reviewerId: string;
  canAccess: (posting: { employer_id: string | null }) => boolean;
}) {
  if (!/^[0-9a-f-]{36}$/i.test(opts.appId)) throw new ApiError(404, "Application not found");
  if (!(REVIEW_STATUSES as readonly string[]).includes(opts.status)) throw new ApiError(400, "Invalid status");

  const [existing] = await db
    .select({
      id: jobApplications.id,
      user_id: jobApplications.user_id,
      prev_status: jobApplications.status,
      posting_employer_id: jobPostings.employer_id,
      posting_title: jobPostings.title,
      firm_name: sql<string>`(SELECT name FROM firms WHERE id = ${jobPostings.firm_id})`,
      employer_name: sql<string>`(SELECT company_name FROM employers WHERE id = ${jobPostings.employer_id})`,
    })
    .from(jobApplications)
    .leftJoin(jobPostings, eq(jobPostings.id, jobApplications.posting_id))
    .where(eq(jobApplications.id, opts.appId))
    .limit(1);
  if (!existing || !opts.canAccess({ employer_id: existing.posting_employer_id })) {
    throw new ApiError(404, "Application not found");
  }
  if (existing.prev_status === "withdrawn") {
    throw new ApiError(400, "The applicant withdrew this application");
  }

  const [row] = await db.update(jobApplications)
    .set({
      status: opts.status as ReviewStatus,
      status_note: opts.note,
      reviewed_by: opts.reviewerId,
      reviewed_at: new Date(),
      updated_at: new Date(),
    })
    .where(eq(jobApplications.id, opts.appId))
    .returning();

  // Only on a real change — repeated saves shouldn't re-email the applicant.
  if (existing.prev_status !== opts.status) {
    const applicationsUrl = `${appBase()}/dashboard#jobs`;
    await notify({
      user_id: existing.user_id,
      template_key: "job_application_status_changed",
      link_url: applicationsUrl,
      vars: {
        posting_title: existing.posting_title,
        org_name: existing.firm_name || existing.employer_name || "ICAI Nagpur",
        status_label: STATUS_LABEL[opts.status] ?? opts.status,
        status_note_block: opts.note ? `Note from the employer:\n  ${opts.note}\n\n` : "",
        application_url: applicationsUrl,
      },
    });
  }
  return row;
}
