// Public SabPaisa v2 endpoints — TEST ONLY (admin "SabPaisa v2 test" panel).
//
//   GET|POST /api/payments/sabpaisa-v2/return   SabPaisa sends the payer back here
//   POST     /api/payments/sabpaisa-v2/webhook  SabPaisa's server-to-server notice
//
// Mounted BEFORE the JSON body parsers in index.ts, because the webhook
// signature is computed over the exact raw body.
// Only rows in sabpaisa_v2_tests are touched; anything else is ignored.
import express, { Router } from "express";
import { sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import {
  enquireV2, ensureV2TestTable, statusOf, v2Config, verifyReturnSignature, verifyWebhookSignature,
} from "../lib/sabpaisa/v2.js";

export const sabpaisaV2PublicRouter = Router();

const json = (v: unknown) => JSON.stringify(v ?? null);

async function handleReturn(params: Record<string, string>, res: express.Response) {
  const back = (q: string) => res.redirect(303, `/admin/payments?${q}`);
  try {
    await ensureV2TestTable();
    const mtx = String(params.merchant_txn_id ?? params.merchantTxnId ?? "");
    const rows = (await db.execute(sql`SELECT id, sp_txn_id FROM sabpaisa_v2_tests WHERE merchant_txn_id = ${mtx} LIMIT 1`)) as unknown as Array<{ id: string; sp_txn_id: string | null }>;
    const row = rows[0];
    if (!row) return back("v2test=unknown");

    let cfg; try { cfg = v2Config(); } catch { cfg = null; }
    const sigOk = cfg ? verifyReturnSignature(cfg, params) : null;
    const spTxnId = params.transaction_id || row.sp_txn_id || null;
    const fromReturn = params.status ? String(params.status).toUpperCase() : null;

    // Never trust the browser redirect alone — confirm with SabPaisa.
    let enquiry: unknown = null;
    let confirmed: string | null = null;
    if (cfg) {
      try {
        const reply = await enquireV2(cfg, mtx, spTxnId);
        enquiry = { at: new Date().toISOString(), ...reply };
        confirmed = reply.ok ? statusOf(reply.body) : null;
      } catch (e) {
        enquiry = { at: new Date().toISOString(), error: e instanceof Error ? e.message : String(e) };
      }
    }

    await db.execute(sql`
      UPDATE sabpaisa_v2_tests SET
        return_params = ${json(params)}::jsonb,
        return_sig_ok = ${sigOk},
        sp_txn_id     = COALESCE(${spTxnId}, sp_txn_id),
        enquiry       = COALESCE(${enquiry ? json(enquiry) : null}::jsonb, enquiry),
        status        = COALESCE(${confirmed}, ${fromReturn}, status),
        updated_at    = now()
      WHERE id = ${row.id}::uuid`);
    return back(`v2test=${row.id}`);
  } catch (e) {
    console.error("[sabpaisa-v2] return failed:", e instanceof Error ? e.message : e);
    return back("v2test=error");
  }
}

sabpaisaV2PublicRouter.get("/return", (req, res) => {
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.query)) params[k] = Array.isArray(v) ? String(v[0]) : String(v ?? "");
  void handleReturn(params, res);
});

sabpaisaV2PublicRouter.post("/return", express.urlencoded({ extended: false, limit: "50kb" }), (req, res) => {
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...(req.query as any), ...(req.body ?? {}) })) params[k] = String(v ?? "");
  void handleReturn(params, res);
});

sabpaisaV2PublicRouter.post("/webhook", express.raw({ type: "*/*", limit: "200kb" }), async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
  try {
    let cfg; try { cfg = v2Config(); } catch { return res.status(503).json({ error: "not configured" }); }
    const check = verifyWebhookSignature(cfg, String(req.headers["x-sabpaisa-signature"] ?? ""), raw);
    let body: any = null; try { body = JSON.parse(raw); } catch { /* keep null */ }
    const d = body?.data ?? body ?? {};
    const mtx = String(d.merchant_txn_id ?? d.merchantTxnId ?? "");

    await ensureV2TestTable();
    const entry = {
      received_at: new Date().toISOString(),
      event: req.headers["x-sabpaisa-event"] ?? d.event ?? null,
      delivery_id: req.headers["x-sabpaisa-delivery-id"] ?? null,
      sig_ok: check.ok, sig_reason: check.reason ?? null,
      body: body ?? raw.slice(0, 2000),
    };
    if (mtx) {
      await db.execute(sql`
        UPDATE sabpaisa_v2_tests SET
          webhooks = (webhooks || ${json([entry])}::jsonb),
          status = CASE WHEN ${check.ok} THEN COALESCE(${d.status ? String(d.status).toUpperCase() : null}, status) ELSE status END,
          sp_txn_id = COALESCE(sp_txn_id, ${d.txn_id ?? d.txnId ?? null}),
          updated_at = now()
        WHERE merchant_txn_id = ${mtx}`);
    }
    if (!check.ok) return res.status(401).json({ error: "invalid signature" });
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error("[sabpaisa-v2] webhook failed:", e instanceof Error ? e.message : e);
    return res.status(500).json({ error: "webhook error" });
  }
});
