// ============================================================================
// rfq-portal — public vendor portal endpoint for the KMI RFQ module
// ----------------------------------------------------------------------------
// Vendors have NO login. This function is the only thing the public rfq.html
// page talks to. It runs server-side with the service-role key and scopes
// every read/write strictly to the invite token in the request body.
//
// Deploy with JWT verification DISABLED:
//     supabase functions deploy rfq-portal --no-verify-jwt
//
// Security notes:
//   * The service-role key lives only in this function's env, never in rfq.html.
//   * `get` returns only vendor-safe fields — cost code/class and internal
//     notes are stripped here as defense-in-depth.
//   * A token resolves to exactly one RFQ + one vendor; a vendor can never see
//     another vendor's pricing or any other RFQ.
// ============================================================================

import { createClient } from "npm:@supabase/supabase-js@2.106.0";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

const db = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false } });

// Reduce a scope line to the fields a vendor is allowed to see.
function publicLine(l: Record<string, unknown>) {
  return {
    lineId: l.lineId,
    type: l.type === "lump" ? "lump" : "unit",
    description: l.description || "",
    unit: l.unit || "",
    estQty: l.estQty ?? 0,
  };
}

async function findByToken(token: string) {
  // NOTE: pass the containment value as a JSON *string*. supabase-js formats a
  // JS array as a Postgres array literal ({...}), which is invalid JSON for a
  // jsonb column; a JSON string is sent verbatim as `cs.[{"token":"..."}]`.
  const { data, error } = await db
    .from("kmi_rfqs")
    .select("*")
    .contains("invites", JSON.stringify([{ token }]))
    .limit(1);
  if (error) throw error;
  const rfq = data && data[0];
  if (!rfq) return null;
  const invite = (rfq.invites || []).find((iv: Record<string, unknown>) => iv.token === token);
  if (!invite) return null;
  return { rfq, invite };
}

function isClosed(rfq: Record<string, unknown>): boolean {
  if (rfq.status === "closed" || rfq.status === "awarded") return true;
  if (!rfq.due_date) return false;
  const due = new Date(String(rfq.due_date) + "T23:59:59");
  return Date.now() > due.getTime();
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ success: false, error: "Method not allowed" }, 405);

  let payload: Record<string, unknown>;
  try { payload = await req.json(); } catch { return json({ success: false, error: "Bad request" }, 400); }

  const action = String(payload?.action || "");
  const token = String(payload?.token || "");
  if (!token) return json({ success: false, error: "Missing token" }, 400);

  let found;
  try { found = await findByToken(token); }
  catch (e) { return json({ success: false, error: "Lookup failed: " + (e as Error).message }, 500); }
  if (!found) return json({ success: false, error: "This quote link is invalid or has been removed." }, 404);

  const { rfq, invite } = found;

  // ── GET: return the RFQ scope + any prior response for revision ──────────
  if (action === "get") {
    // Best-effort: mark the invite viewed the first time it's opened.
    if (invite.status === "invited") {
      const invites = (rfq.invites || []).map((iv: Record<string, unknown>) =>
        iv.token === token ? { ...iv, status: "viewed", viewedAt: new Date().toISOString() } : iv
      );
      await db.from("kmi_rfqs").update({ invites }).eq("id", rfq.id);
    }

    let vendorName = "";
    if (invite.vendorId) {
      const { data: v } = await db.from("kmi_vendors").select("name").eq("id", invite.vendorId).limit(1);
      vendorName = (v && v[0] && v[0].name) || "";
    }

    let priorResponse = null;
    const { data: resp } = await db
      .from("kmi_rfq_responses")
      .select("*")
      .eq("rfq_id", rfq.id)
      .eq("vendor_id", invite.vendorId)
      .limit(1);
    if (resp && resp[0]) {
      const pr = resp[0];
      priorResponse = {
        linePrices: pr.line_prices || [],
        leadTimeDays: pr.lead_time_days,
        validThrough: pr.valid_through || "",
        vendorNotes: pr.vendor_notes || "",
        status: pr.status || "draft",
        submittedAt: pr.submitted_at || "",
      };
    }

    return json({
      success: true,
      closed: isClosed(rfq),
      rfq: {
        title: rfq.title || "",
        dueDate: rfq.due_date || "",
        docsUrl: rfq.docs_url || "",
        vendorName,
        lines: (rfq.scope_lines || []).map(publicLine),
      },
      priorResponse,
    });
  }

  // ── SUBMIT: upsert the vendor's pricing, mark the invite responded ───────
  if (action === "submit") {
    if (isClosed(rfq)) {
      return json({ success: false, error: "This RFQ is closed and no longer accepting quotes." }, 403);
    }
    const r = (payload?.response || {}) as Record<string, unknown>;

    const { data: existingRows } = await db
      .from("kmi_rfq_responses")
      .select("*")
      .eq("rfq_id", rfq.id)
      .eq("vendor_id", invite.vendorId)
      .limit(1);
    const existing = existingRows && existingRows[0];
    const nowIso = new Date().toISOString();

    const ltd = r.leadTimeDays;
    const row = {
      id: existing ? existing.id : Date.now(),
      rfq_id: rfq.id,
      vendor_id: invite.vendorId,
      token,
      status: "submitted",
      line_prices: Array.isArray(r.linePrices) ? r.linePrices : [],
      lead_time_days: (ltd === "" || ltd === null || ltd === undefined) ? null : Number(ltd),
      valid_through: r.validThrough || "",
      vendor_notes: r.vendorNotes || "",
      revision_count: existing ? (existing.revision_count || 0) + 1 : 0,
      submitted_at: nowIso,
    };

    const { error: upErr } = await db.from("kmi_rfq_responses").upsert(row);
    if (upErr) return json({ success: false, error: "Could not save your quote: " + upErr.message }, 500);

    const invites = (rfq.invites || []).map((iv: Record<string, unknown>) =>
      iv.token === token ? { ...iv, status: "responded", respondedAt: nowIso } : iv
    );
    await db.from("kmi_rfqs").update({ invites }).eq("id", rfq.id);

    // Best-effort: notify the assigned estimator that a quote arrived.
    // Wrapped so a notification failure never blocks the vendor's submission.
    try {
      const notifyTo = rfq.notify_email;
      if (notifyTo) {
        const { count } = await db
          .from("kmi_rfq_responses")
          .select("id", { count: "exact", head: true })
          .eq("rfq_id", rfq.id)
          .eq("status", "submitted");
        const total = Array.isArray(rfq.invites) ? rfq.invites.length : 0;
        let vendorName = "a vendor";
        if (invite.vendorId) {
          const { data: v } = await db.from("kmi_vendors").select("name").eq("id", invite.vendorId).limit(1);
          if (v && v[0] && v[0].name) vendorName = v[0].name;
        }
        // MAILGATE1: send-email only takes server jobs that show the server key.
        // The vendor never chooses the recipient or the wording.
        const subj = "Quote received \u2014 " + (rfq.title || "RFQ") + " (" + (count || 0) + " of " + total + " in)";
        const text = vendorName + " submitted a quote for " + (rfq.title || "this RFQ") + ". " +
          (count || 0) + " of " + total + " invited vendors have now responded. " +
          "Open the RFQ in the KMI portal to compare bids.";
        await fetch(SUPABASE_URL + "/functions/v1/send-email", {
          method: "POST",
          headers: { "Content-Type": "application/json", "apikey": SERVICE_ROLE, "Authorization": "Bearer " + SERVICE_ROLE },
          body: JSON.stringify({
            to: notifyTo,
            subject: subj,
            text: text,
            flowType: "rfq_response_received",
            relatedEntityType: "rfq",
            relatedEntityId: String(rfq.id),
          }),
        });
      }
    } catch (_e) { /* best-effort notification; never blocks submission */ }

    return json({ success: true });
  }

  return json({ success: false, error: "Unknown action" }, 400);
});
