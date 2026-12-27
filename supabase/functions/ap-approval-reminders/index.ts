// supabase/functions/ap-approval-reminders/index.ts
// Scheduled (daily via pg_cron) reminder for AP invoices sitting in the
// approval queue. Emails the assigned approver — or Accounting, if the
// invoice is unassigned — once it's been Pending for 7+ days, then again
// weekly until it's approved or rejected.
//
// APVOIDREM1 (2026-11-23): voided invoices are skipped. A void is stored in
// voided_at (status stays 'pending'), so the status filter alone kept
// reminding on voided rows.
//
// Reuses the existing `send-email` function for delivery (no Resend key
// needed here). Uses the auto-injected SERVICE ROLE key for DB access.
//
// Deploy:  supabase functions deploy ap-approval-reminders --no-verify-jwt
// Schedule: see ap-approval-reminders-cron.sql
//
// FNGATE1 (Dec 2026): server jobs only. The scheduled job must send the
// x-cron-secret header; everyone else gets 401 and nothing is read or sent.
// ?check=1 answers whether the caller is let in, and does nothing else.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "content-type": "application/json" } });

function money(n: unknown){ const v = Number(n)||0; return "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

async function rest(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...(init.headers || {}),
    },
  });
  if (!r.ok) throw new Error(`REST ${path} → ${r.status} ${await r.text()}`);
  return r.json();
}

async function sendOne(to: string, subject: string, text: string, invoiceId: string) {
  const r = await fetch(`${SUPABASE_URL}/functions/v1/send-email`, {
    method: "POST",
    // MAILGATE1: send-email only takes server jobs that show the server key.
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ to, subject, text, flowType: "ap_reminder", relatedEntityType: "ap_invoice", relatedEntityId: invoiceId }),
  });
  return r.ok;
}

// ── FNGATE1 (Dec 2026): who is calling? ─────────────────────────────────────
// The project has two working server keys: the newer secret key Supabase gives
// every function, and the older one saved as SERVICE_ROLE_KEY.
function serverKeys(): string[] {
  const keys = [Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"), Deno.env.get("SERVICE_ROLE_KEY")];
  try {
    keys.push(...Object.values(JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}")) as string[]);
  } catch { /* not set or not JSON: the two above still work */ }
  const publicKey = Deno.env.get("SUPABASE_ANON_KEY");
  return keys.filter((k): k is string =>
    typeof k === "string" && k.length >= 32 && k !== publicKey && !k.startsWith("sb_publishable_"));
}

// Compares without stopping at the first wrong character.
function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// A scheduled job shows CRON_SECRET (the database keeps the same value in its
// vault as kmi_cron_secret). Another KMI function shows a server key.
function isServerJob(req: Request): boolean {
  const cronSecret = Deno.env.get("CRON_SECRET") || "";
  if (cronSecret && sameSecret(req.headers.get("x-cron-secret") || "", cronSecret)) return true;
  const apikey = (req.headers.get("apikey") || "").trim();
  const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  return serverKeys().some((k) => sameSecret(apikey, k) || sameSecret(bearer, k));
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (!isServerJob(req)) {
    console.warn("[ap-approval-reminders] refused: not a server job");
    return json({ ok: false, error: "Not allowed." }, 401);
  }
  if (new URL(req.url).searchParams.get("check") === "1") return json({ ok: true, check: true });
  try {
    const now = Date.now();
    const cutoff = new Date(now - 7 * 86400000).toISOString();

    // Pending, queued 7+ days ago, and either never reminded or last reminded 7+ days ago.
    const q =
      `kmi_ap_invoices?select=id,vendor_name,foundation_vendor_no,invoice_no,total,job_no,approver_id,queued_at,last_reminder_at,voided_at` +
      `&status=eq.pending&queued_at=lte.${encodeURIComponent(cutoff)}` +
      `&or=(last_reminder_at.is.null,last_reminder_at.lte.${encodeURIComponent(cutoff)})`;
    const fetched = await rest(q);
    // APVOIDREM1: drop voided invoices (voided_at is text; empty string = not voided).
    const invoices = fetched.filter((inv: any) => !String(inv.voided_at || "").trim());
    const skippedVoided = fetched.length - invoices.length;

    if (!invoices.length) return json({ ok: true, reminded: 0, skippedVoided, message: "Nothing overdue." });

    // Look up approver + accounting emails once.
    const users = await rest(`kmi_users?select=id,first_name,last_name,email,role,status`);
    const byId: Record<string, any> = {};
    const accounting: any[] = [];
    for (const u of users) {
      byId[String(u.id)] = u;
      const role = String(u.role || "").toLowerCase();
      if ((u.status || "active") === "active" && u.email && (role.includes("account") || role.includes("admin"))) accounting.push(u);
    }

    let reminded = 0;
    const errors: string[] = [];
    for (const inv of invoices) {
      const days = Math.floor((now - new Date(inv.queued_at).getTime()) / 86400000);
      const vendor = inv.vendor_name || inv.foundation_vendor_no || "(vendor)";
      const subject = `Reminder: AP invoice awaiting your approval — ${vendor} ${inv.invoice_no || ""}`;
      const body =
        `An AP invoice has been waiting for approval for ${days} days.\n\n` +
        `Vendor: ${vendor}\n` +
        `Invoice #: ${inv.invoice_no || ""}\n` +
        `Amount: ${money(inv.total)}\n` +
        `Job: ${inv.job_no || "(overhead)"}\n\n` +
        `Please review it in the AP Approvals queue: ${"https://kmi.build"}\n`;

      // Recipients: assigned approver, else Accounting.
      let recipients: string[] = [];
      if (inv.approver_id && byId[String(inv.approver_id)]?.email) {
        recipients = [byId[String(inv.approver_id)].email];
      } else {
        recipients = accounting.map((u) => u.email);
      }
      recipients = [...new Set(recipients.filter(Boolean))];
      if (!recipients.length) continue;

      let sentAny = false;
      for (const to of recipients) {
        try { if (await sendOne(to, subject, body, String(inv.id))) sentAny = true; }
        catch (e) { errors.push(`${inv.id}->${to}: ${String(e)}`); }
      }
      if (sentAny) {
        await rest(`kmi_ap_invoices?id=eq.${encodeURIComponent(inv.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ last_reminder_at: new Date().toISOString() }),
        });
        reminded++;
      }
    }

    return json({ ok: true, reminded, total: invoices.length, skippedVoided, errors });
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
});
