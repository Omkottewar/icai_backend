// Admin test panel for SabPaisa's new Merchant API v2 (lib/sabpaisa/v2.ts).
// Test payments are kept in sabpaisa_v2_tests — never in `payments` — so
// nothing here can affect real bookings, reports or the pending-payment checker.
//
//   GET  /api/admin/payments/test-v2               config status + recent tests
//   POST /api/admin/payments/test-v2               create a test payment → checkout link
//   POST /api/admin/payments/test-v2/:id/enquire   transaction enquiry
//   POST /api/admin/payments/test-v2/:id/refund    create refund { amount_paise?, reason? }
//   POST /api/admin/payments/test-v2/:id/refund-status
import { Router } from "express";
import { sql } from "drizzle-orm";
import { db } from "../../../db/client.js";
import { ApiError, handleApiError, trim } from "../../lib/apiError.js";
import type { AuthedRequest } from "../../middleware/requireUser.js";
import {
  checkoutLinks, createPaymentV2, enquireV2, ensureV2TestTable, newMerchantTxnId,
  refundStatusV2, refundV2, statusOf, v2Config, v2Status, type V2Config,
} from "../../lib/sabpaisa/v2.js";

export const sabpaisaV2TestRouter = Router();

function cfgOr503(): V2Config {
  try { return v2Config(); }
  catch (e) {
    throw new ApiError(503, `SabPaisa v2 is not set up yet (${e instanceof Error ? e.message : String(e)}). Set the SABPAISA_V2_* secrets on Fly.`);
  }
}

async function getRow(id: string): Promise<any> {
  await ensureV2TestTable();
  const rows = (await db.execute(sql`SELECT * FROM sabpaisa_v2_tests WHERE id = ${id}::uuid LIMIT 1`)) as unknown as any[];
  if (!rows[0]) throw new ApiError(404, "Test payment not found");
  return rows[0];
}

async function spCall<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (e) { throw new ApiError(502, `Could not reach SabPaisa: ${e instanceof Error ? e.message : String(e)}`); }
}

const json = (v: unknown) => JSON.stringify(v ?? null);

sabpaisaV2TestRouter.get("/", async (_req, res, next) => {
  try {
    await ensureV2TestTable();
    const rows = await db.execute(sql`
      SELECT id, merchant_txn_id, env, amount_paise, note, status, sp_txn_id, payment_id,
             create_response, return_params, return_sig_ok, enquiry, refund, refund_status, webhooks,
             created_at, updated_at
      FROM sabpaisa_v2_tests ORDER BY created_at DESC LIMIT 20`);
    res.json({ config: v2Status(), tests: rows });
  } catch (err) { handleApiError(err, res, next); }
});

sabpaisaV2TestRouter.post("/", async (req: AuthedRequest, res, next) => {
  try {
    const cfg = cfgOr503();
    const admin = req.user!;
    const amount = Math.max(100, Math.min(100_000_00, Math.round(Number(req.body?.amount_paise ?? 100))));
    const note = String(req.body?.description ?? "SabPaisa v2 test").slice(0, 200);
    const phone = String(req.body?.phone ?? admin.phone ?? "").replace(/\D/g, "").slice(-10);
    if (!/^[6-9]\d{9}$/.test(phone)) throw new ApiError(400, "Enter a 10-digit mobile number starting with 6–9 (SabPaisa requires it).");

    await ensureV2TestTable();
    const merchantTxnId = newMerchantTxnId();
    const { request, reply } = await spCall(() => createPaymentV2(cfg, {
      merchantTxnId, amountPaise: amount,
      name: (admin.name || "Test User").slice(0, 100),
      email: admin.email || "test@example.com",
      phone, description: note,
    }));
    const links = checkoutLinks(reply.body);
    const d = reply.body?.data ?? reply.body ?? {};
    // clientSecret is "returned only once" — keep it out of what we store.
    const stored = { ...reply, body: reply.body ? JSON.parse(JSON.stringify(reply.body, (k, v) => (k === "clientSecret" || k === "client_secret") ? "(hidden)" : v)) : null };
    const rows = (await db.execute(sql`
      INSERT INTO sabpaisa_v2_tests (merchant_txn_id, env, amount_paise, note, status, payment_id, created_by, create_response)
      VALUES (${merchantTxnId}, ${cfg.env}, ${amount}, ${note},
              ${reply.ok ? (statusOf(reply.body) || "PENDING") : "create_failed"},
              ${d.paymentId ?? d.txnId ?? null}, ${admin.id}::uuid,
              ${json({ request, reply: stored })}::jsonb)
      RETURNING id`)) as unknown as Array<{ id: string }>;

    res.status(reply.ok ? 201 : 200).json({
      id: rows[0].id,
      merchant_txn_id: merchantTxnId,
      ok: reply.ok,
      checkout_url: links.withSecret,
      checkout_url_plain: links.plain,
      request, reply: stored,
    });
  } catch (err) { handleApiError(err, res, next); }
});

sabpaisaV2TestRouter.post("/:id/enquire", async (req, res, next) => {
  try {
    const cfg = cfgOr503();
    const row = await getRow(trim(req.params.id));
    const reply = await spCall(() => enquireV2(cfg, row.merchant_txn_id, row.sp_txn_id));
    const st = reply.ok ? statusOf(reply.body) : null;
    const d = reply.body?.data ?? reply.body ?? {};
    await db.execute(sql`
      UPDATE sabpaisa_v2_tests SET
        enquiry = ${json({ at: new Date().toISOString(), ...reply })}::jsonb,
        status = COALESCE(${st}, status),
        sp_txn_id = COALESCE(${d.txnId ?? null}, sp_txn_id),
        updated_at = now()
      WHERE id = ${row.id}::uuid`);
    res.json({ ok: reply.ok, status: st, reply });
  } catch (err) { handleApiError(err, res, next); }
});

sabpaisaV2TestRouter.post("/:id/refund", async (req, res, next) => {
  try {
    const cfg = cfgOr503();
    const row = await getRow(trim(req.params.id));
    if (!row.sp_txn_id) throw new ApiError(400, "No SabPaisa transaction id yet — pay first, then run “Check status”.");
    const amount = Math.max(100, Math.min(row.amount_paise, Math.round(Number(req.body?.amount_paise ?? row.amount_paise))));
    const reason = String(req.body?.reason ?? "Admin test refund").slice(0, 500);
    const reply = await spCall(() => refundV2(cfg, row.sp_txn_id, amount, reason));
    await db.execute(sql`
      UPDATE sabpaisa_v2_tests SET refund = ${json({ at: new Date().toISOString(), amount_paise: amount, reason, ...reply })}::jsonb,
             updated_at = now()
      WHERE id = ${row.id}::uuid`);
    res.json({ ok: reply.ok, reply });
  } catch (err) { handleApiError(err, res, next); }
});

sabpaisaV2TestRouter.post("/:id/refund-status", async (req, res, next) => {
  try {
    const cfg = cfgOr503();
    const row = await getRow(trim(req.params.id));
    const b = row.refund?.body;
    const refundId = b?.data?.refundId ?? b?.refundId;
    if (!refundId) throw new ApiError(400, "No refund id yet — create a refund first.");
    const reply = await spCall(() => refundStatusV2(cfg, String(refundId)));
    await db.execute(sql`
      UPDATE sabpaisa_v2_tests SET refund_status = ${json({ at: new Date().toISOString(), ...reply })}::jsonb, updated_at = now()
      WHERE id = ${row.id}::uuid`);
    res.json({ ok: reply.ok, reply });
  } catch (err) { handleApiError(err, res, next); }
});
