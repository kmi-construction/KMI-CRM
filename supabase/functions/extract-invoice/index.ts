// ════════════════════════════════════════════════════════════════════
// KMI — Supabase Edge Function: extract-invoice
// Reads an AP invoice PDF and returns structured fields as JSON.
// Mirrors the request/response contract of extract-budget-from-pdf:
//   POST { pdf_base64: "<base64 PDF, no data: prefix>" }
//   →   { ok: true, data: {...} }   on success
//   →   { ok: false, error, detail } on failure
//
// Rental periods (MR1, Oct 2026):
//   Every read also returns rental_period_start / rental_period_end /
//   rental_unit_no / rental_period_found_at, guided by the per-vendor layout
//   notes on kmi_vendors (rental_period_hint, rental_unit_hint), plus
//   rental_period_check: "ok" or the reason the period failed the checks.
//
//   POST { reread_invoice_ids: ["ap-…", …] }   (max 5 per call, signed-in user)
//   → re-reads each stored PDF and writes ONLY the rental columns on
//     kmi_ap_invoices. Rows AP edited by hand (source = ap_entered) are skipped.
//   → { ok: true, results: [{ id, status, start, end, unit, check }] }
//
// Full re-read (APREREAD1, Dec 2026):
//   POST { read_stored_invoice_id: "ap-…" }   (signed-in user)
//   → full read of that invoice's stored PDF; returns { ok: true, data } in the
//     same shape as a normal read. Writes nothing: the app fills only the blank
//     fields and saves, so nothing a person typed is ever overwritten here.
//
// Who may call (FNGATE1, Dec 2026):
//   A normal read: anyone signed in with an active account, or a KMI server
//   function showing a server key (inbound-ap, the emailed-invoice intake).
//   The two re-reads open stored AP invoices with the server key, so they are
//   for Admin and Accounting only, the same roles the app shows them to.
//
// Deploy:
//   supabase functions deploy extract-invoice --no-verify-jwt
// Requires the existing secret:
//   supabase secrets set ANTHROPIC_API_KEY=sk-ant-...
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are injected automatically.
// ════════════════════════════════════════════════════════════════════

const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") || "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const MODEL = "claude-sonnet-5-5";
const REREAD_MAX = 5;
const DAY = 86400000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

const SYSTEM = `You are an accounts-payable data extractor for a masonry subcontractor.
Read the attached vendor invoice PDF and return ONLY a single JSON object — no prose,
no markdown, no code fences. Use this exact shape:

{
  "vendor_name": string,            // the company that ISSUED the invoice (see vendor rules)
  "invoice_no": string,
  "invoice_date": string,           // MM/DD/YYYY if determinable, else as printed
  "due_date": string,               // MM/DD/YYYY or "" if absent
  "terms": string,                  // e.g. "Net 30", or ""
  "po_no": string,                  // purchase order # if present, else ""
  "job_no": string,                 // job/project number if printed, else ""
  "subtotal": number,               // 0 if absent
  "sales_tax": number,              // 0 if absent
  "freight": number,                // freight/shipping/delivery; 0 if absent
  "total": number,                  // invoice grand total
  "line_items": [                   // each distinct charge line
    { "description": string, "amount": number }
  ],
  "rental_period_start": string,    // MM/DD/YYYY — first day of the billed rental period, else "" (see rental rules)
  "rental_period_end": string,      // MM/DD/YYYY — last day of the billed rental period, else ""
  "rental_unit_no": string,         // the vendor's unit / equipment / asset # for the rented item, else ""
  "rental_period_found_at": string, // a few words on WHERE you read the period, e.g. "top-right box 'Rental Period'", else ""
  "multiple_invoices_detected": boolean,  // true if the PDF appears to contain more than one invoice
  "warning": string                 // any caveat (illegible, scanned, ambiguous total), else ""
}

Vendor rules (IMPORTANT — these invoices are addressed to us):
- "vendor_name" is the SELLER / issuer of the invoice — the company you would pay.
  It appears in the letterhead/logo at the top, and in "remit payment to" instructions.
- The invoice is billed TO our company, "KMI Construction LLC" (New Berlin, WI).
  KMI is the buyer/bill-to — NEVER return "KMI Construction LLC" (or any KMI / 2880 S 171st St / New Berlin address) as the vendor_name.
- The bill-to/sold-to address block (often top-left) is NOT the vendor. If the only
  prominent name is in a logo, use the logo/letterhead company as the vendor.
- If you genuinely cannot tell who issued it, set vendor_name to "" and note it in "warning".

Rental rules (equipment, lift, crane and scaffold rental invoices):
- The rental period is the date range this invoice bills for. Vendors label it many ways:
  "Rental Period", "Billing Period", "Bill Period", "Period", "From / To", "From / Thru",
  "Dates of Service", "Start / End", "Billed Through" (an end date only), "Cycle".
- Return the range exactly as printed, converted to MM/DD/YYYY. If only an end date
  ("billed through") is printed, return it as rental_period_end and leave the start "".
- Do NOT use the invoice date, due date, delivery date or order date as the period.
- If several items have different periods, use the period of the largest rental charge.
- rental_unit_no is the vendor's identifier for the rented item (Unit #, Equipment #,
  Asset #, Serial #, Fleet #). Scaffold invoices often have none — use "".
- If the invoice is not a rental, or no period is printed, use "" for all rental fields.

Rules:
- Numbers must be plain numbers (no "$" or commas).
- Never invent values. If a field is not present, use "" for strings and 0 for numbers.
- "job_no" is the customer's job/project number when shown; do not confuse it with the PO number.
- If you cannot read the document at all, set "warning" and leave fields empty/0.`;

// ── date checks ─────────────────────────────────────────────────────
function mkDate(y: number, mo: number, d: number): Date | null {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? dt : null;
}
function parseUSDate(s: string): Date | null {
  const t = String(s || "").trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return mkDate(+m[1], +m[2], +m[3]);
  m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (m) return mkDate(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[1], +m[2]);
  return null;
}
function isoDate(dt: Date | null): string | null {
  return dt ? dt.toISOString().slice(0, 10) : null;
}

// "ok" when the period is usable; otherwise a short reason AP can act on.
// Both dates readable, start ≤ end, span ≤ 35 days, and the invoice date
// between 21 days before the start (advance billing) and 90 days after the
// end (late / catch-up billing).
const BILL_BEFORE_START_DAYS = 21, BILL_AFTER_END_DAYS = 90;
function rentalPeriodCheck(invDate: string, start: string, end: string): string {
  if (!start && !end) return "Period not found";
  const s = parseUSDate(start), e = parseUSDate(end), inv = parseUSDate(invDate);
  if (start && !s) return "Start date unreadable";
  if (end && !e) return "End date unreadable";
  if (!s) return "Start date missing";
  if (!e) return "End date missing";
  if (s > e) return "Start is after end";
  if ((e.getTime() - s.getTime()) / DAY > 35) return "Period longer than 35 days";
  if (inv && (inv.getTime() < s.getTime() - BILL_BEFORE_START_DAYS * DAY || inv.getTime() > e.getTime() + BILL_AFTER_END_DAYS * DAY)) {
    return "Invoice date far from period";
  }
  return "ok";
}

// ── normalize the model's JSON ──────────────────────────────────────
function num(v: unknown): number {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? "").replace(/[^0-9.\-]/g, ""));
  return isFinite(n) ? n : 0;
}
function normalize(data: any) {
  const out = {
    vendor_name: String(data.vendor_name || ""),
    invoice_no: String(data.invoice_no || ""),
    invoice_date: String(data.invoice_date || ""),
    due_date: String(data.due_date || ""),
    terms: String(data.terms || ""),
    po_no: String(data.po_no || ""),
    job_no: String(data.job_no || ""),
    subtotal: num(data.subtotal),
    sales_tax: num(data.sales_tax),
    freight: num(data.freight),
    total: num(data.total),
    line_items: Array.isArray(data.line_items)
      ? data.line_items.map((li: any) => ({ description: String(li?.description || ""), amount: num(li?.amount) }))
      : [],
    rental_period_start: String(data.rental_period_start || ""),
    rental_period_end: String(data.rental_period_end || ""),
    rental_unit_no: String(data.rental_unit_no || ""),
    rental_period_found_at: String(data.rental_period_found_at || ""),
    rental_period_check: "",
    multiple_invoices_detected: !!data.multiple_invoices_detected,
    warning: String(data.warning || ""),
  };
  out.rental_period_check = rentalPeriodCheck(out.invoice_date, out.rental_period_start, out.rental_period_end);
  return out;
}
type Extracted = ReturnType<typeof normalize>;
type ExtractResult =
  | { ok: true; data: Extracted }
  | { ok: false; error: string; detail?: string; status: number };

// ── the read itself ─────────────────────────────────────────────────
async function extract(pdf_base64: string, hints: string): Promise<ExtractResult> {
  let resp: Response;
  try {
    resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 8000,   // APREREAD1b: was 2000; long line-item invoices were cut off mid-JSON
        system: SYSTEM + hints,
        messages: [{
          role: "user",
          content: [
            { type: "document", source: { type: "base64", media_type: "application/pdf", data: pdf_base64 } },
            { type: "text", text: "Extract this invoice as JSON per the schema." },
          ],
        }],
      }),
    });
  } catch (e) {
    return { ok: false, error: "Network error contacting Anthropic", detail: String(e), status: 502 };
  }

  const raw = await resp.json().catch(() => null);
  if (!resp.ok || !raw) {
    return { ok: false, error: "Anthropic API error", detail: JSON.stringify(raw).slice(0, 500), status: 502 };
  }

  // Concatenate text blocks, strip any accidental fences, parse JSON.
  let text = "";
  try {
    text = (raw.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
  } catch { /* ignore */ }
  const cleaned = String(text).trim().replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();

  let data: any;
  try {
    data = JSON.parse(cleaned);
  } catch {
    // last-ditch: pull the first {...} block
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) { try { data = JSON.parse(m[0]); } catch { /* ignore */ } }
  }
  if (!data || typeof data !== "object") {
    // APREREAD1b: say so plainly when the answer ran out of room.
    if (raw.stop_reason === "max_tokens") {
      return { ok: false, error: "Invoice too long for one read (answer was cut off)", detail: cleaned.slice(0, 200), status: 502 };
    }
    return { ok: false, error: "Could not parse extraction", detail: cleaned.slice(0, 500), status: 502 };
  }
  return { ok: true, data: normalize(data) };
}

// ── Supabase REST (service role) ────────────────────────────────────
function sbHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, ...extra };
}

// Per-vendor layout notes, appended to the prompt. A failure here only
// means the read runs without notes — it never blocks extraction.
async function loadRentalHints(): Promise<string> {
  if (!SUPABASE_URL || !SERVICE_KEY) return "";
  try {
    const r = await fetch(
      `${SUPABASE_URL}/rest/v1/kmi_vendors?select=name,rental_period_hint,rental_unit_hint` +
        `&or=(rental_period_hint.not.is.null,rental_unit_hint.not.is.null)`,
      { headers: sbHeaders() },
    );
    if (!r.ok) return "";
    const rows = (await r.json()) as Array<{ name: string; rental_period_hint: string | null; rental_unit_hint: string | null }>;
    const lines = rows
      .map((v) => {
        const parts: string[] = [];
        const ph = (v.rental_period_hint || "").trim();
        const uh = (v.rental_unit_hint || "").trim();
        if (ph) parts.push(`period: ${ph}`);
        if (uh) parts.push(`unit #: ${uh}`);
        return v.name && parts.length ? `- ${v.name.trim()} — ${parts.join("; ")}` : "";
      })
      .filter(Boolean);
    if (!lines.length) return "";
    return "\n\nKnown rental vendor layouts (use the entry matching this invoice's vendor; " +
      "it tells you WHERE that vendor prints the rental period and unit #):\n" + lines.join("\n");
  } catch {
    return "";
  }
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

// Another KMI function (the emailed-invoice intake) shows a server key.
function isServerJob(req: Request): boolean {
  const apikey = (req.headers.get("apikey") || "").trim();
  const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  return serverKeys().some((k) => sameSecret(apikey, k) || sameSecret(bearer, k));
}

// A person must be signed in to KMI.Build with an active kmi_users row. The
// public key in the site's code is not enough. Same people as
// kmi_is_active_user() in the database lets in.
interface Person { id: number; email: string; role: string }
type SignIn = { ok: true; person: Person } | { ok: false; status: number; error: string };

async function signedInPerson(req: Request): Promise<SignIn> {
  const no = (status: number, error: string): SignIn => ({ ok: false, status, error });
  const cannotCheck = "Could not check your sign-in just now. Try again in a minute.";
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  // A sign-in token has three parts. The public keys are refused here or by the sign-in service.
  if (token.split(".").length !== 3) return no(401, "Sign in to KMI.Build first.");
  const url = Deno.env.get("SUPABASE_URL") || "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  try {
    const a = await fetch(`${url}/auth/v1/user`, { headers: { apikey: key, Authorization: `Bearer ${token}` } });
    if (!a.ok) {
      await a.body?.cancel();
      if (a.status >= 500 || a.status === 429) return no(503, cannotCheck);
      return no(401, "Your sign-in has expired. Refresh the page, sign in again and retry.");
    }
    const authId = String((await a.json())?.id || "");
    if (!authId) return no(401, "Your sign-in has expired. Refresh the page, sign in again and retry.");
    const q = await fetch(
      `${url}/rest/v1/kmi_users?select=id,email,role,status&auth_user_id=eq.${encodeURIComponent(authId)}&limit=1`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
    );
    if (!q.ok) { await q.body?.cancel(); return no(503, cannotCheck); }
    const row = (await q.json())?.[0];
    if (!row || /^(inactive|disabled|deleted|archived)$/i.test(String(row.status ?? ""))) {
      return no(403, "Your KMI.Build account is not active.");
    }
    return { ok: true, person: { id: row.id, email: String(row.email || "").trim(), role: String(row.role || "") } };
  } catch {
    return no(503, cannotCheck);
  }
}

// Matches 'ap-invoices' in the app's permission table.
const AP_ROLES = ["Admin", "Accounting"];
function mayReread(person: Person | null): Response | null {
  if (!person) return json({ ok: false, error: "Sign in required" }, 401);
  if (!AP_ROLES.includes(person.role)) return json({ ok: false, error: "Only Admin and Accounting can re-read AP invoices." }, 403);
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode(...bytes.subarray(i, i + CH));
  return btoa(bin);
}

async function rereadOne(id: string, hints: string): Promise<Record<string, unknown>> {
  const q = await fetch(
    `${SUPABASE_URL}/rest/v1/kmi_ap_invoices?id=eq.${encodeURIComponent(id)}` +
      `&select=id,pdf_path,invoice_date,rental_period_source`,
    { headers: sbHeaders() },
  );
  const rows = q.ok ? await q.json() : [];
  const inv = rows && rows[0];
  if (!inv) return { id, status: "not_found" };
  if (inv.rental_period_source === "ap_entered") return { id, status: "skipped_ap_entered" };
  if (!inv.pdf_path) return { id, status: "no_pdf" };

  const f = await fetch(`${SUPABASE_URL}/storage/v1/object/ap-invoices/${inv.pdf_path}`, { headers: sbHeaders() });
  if (!f.ok) return { id, status: "pdf_download_failed", detail: `storage ${f.status}` };
  const b64 = bytesToBase64(new Uint8Array(await f.arrayBuffer()));

  const ex = await extract(b64, hints);
  if (!ex.ok) return { id, status: "read_failed", detail: ex.error };
  const d = ex.data;
  // Judge the period against the invoice date AP has on file (it may have
  // been corrected by hand), falling back to the date just read.
  const check = rentalPeriodCheck(inv.invoice_date || d.invoice_date, d.rental_period_start, d.rental_period_end);
  const start = isoDate(parseUSDate(d.rental_period_start));
  const end = isoDate(parseUSDate(d.rental_period_end));
  const patch = {
    rental_period_start: start,
    rental_period_end: end,
    rental_unit_no: d.rental_unit_no || null,
    rental_period_source: check === "ok" ? "extracted" : "needs_review",
    rental_period_note: check === "ok" ? (d.rental_period_found_at || null) : check,
  };
  // The filter repeats the ap_entered guard, so a hand edit made while this
  // read was running is never overwritten.
  const w = await fetch(
    `${SUPABASE_URL}/rest/v1/kmi_ap_invoices?id=eq.${encodeURIComponent(id)}` +
      `&or=(rental_period_source.is.null,rental_period_source.neq.ap_entered)`,
    {
      method: "PATCH",
      headers: sbHeaders({ "Content-Type": "application/json", Prefer: "return=minimal" }),
      body: JSON.stringify(patch),
    },
  );
  if (!w.ok) return { id, status: "write_failed", detail: `db ${w.status}` };
  return { id, status: "updated", start, end, unit: d.rental_unit_no, check };
}

// APREREAD1: full read of an invoice's stored PDF (no database write).
async function readStored(id: string, hints: string): Promise<ExtractResult> {
  const q = await fetch(
    `${SUPABASE_URL}/rest/v1/kmi_ap_invoices?id=eq.${encodeURIComponent(id)}&select=id,pdf_path`,
    { headers: sbHeaders() },
  );
  const rows = q.ok ? await q.json() : [];
  const inv = rows && rows[0];
  if (!inv) return { ok: false, error: "Invoice not found", status: 404 };
  if (!inv.pdf_path) return { ok: false, error: "No stored PDF for this invoice", status: 400 };
  const f = await fetch(`${SUPABASE_URL}/storage/v1/object/ap-invoices/${inv.pdf_path}`, { headers: sbHeaders() });
  if (!f.ok) return { ok: false, error: "Could not download the stored PDF", detail: `storage ${f.status}`, status: 502 };
  return await extract(bytesToBase64(new Uint8Array(await f.arrayBuffer())), hints);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);
  if (!ANTHROPIC_API_KEY) return json({ ok: false, error: "ANTHROPIC_API_KEY not configured" }, 500);

  let person: Person | null = null;
  if (!isServerJob(req)) {
    const who = await signedInPerson(req);
    if (!who.ok) {
      console.warn(`[extract-invoice] refused ${who.status}: ${who.error}`);
      return json({ ok: false, error: who.error }, who.status);
    }
    person = who.person;
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON body" }, 400);
  }

  // ── full re-read of a stored PDF (APREREAD1) ──
  if (typeof body?.read_stored_invoice_id === "string" && body.read_stored_invoice_id) {
    if (!SUPABASE_URL || !SERVICE_KEY) return json({ ok: false, error: "Service role not available" }, 500);
    const refused = mayReread(person);
    if (refused) return refused;
    const ex = await readStored(String(body.read_stored_invoice_id), await loadRentalHints());
    if (!ex.ok) return json({ ok: false, error: ex.error, detail: ex.detail }, ex.status);
    return json({ ok: true, data: ex.data });
  }

  // ── re-read mode ──
  if (Array.isArray(body?.reread_invoice_ids)) {
    if (!SUPABASE_URL || !SERVICE_KEY) return json({ ok: false, error: "Service role not available" }, 500);
    const refused = mayReread(person);
    if (refused) return refused;
    const ids: string[] = body.reread_invoice_ids.map((x: unknown) => String(x || "")).filter(Boolean);
    if (!ids.length) return json({ ok: false, error: "No invoice ids" }, 400);
    if (ids.length > REREAD_MAX) return json({ ok: false, error: `At most ${REREAD_MAX} invoices per call` }, 400);
    const hints = await loadRentalHints();
    const results: Record<string, unknown>[] = [];
    for (const id of ids) {
      try { results.push(await rereadOne(id, hints)); }
      catch (e) { results.push({ id, status: "error", detail: String(e).slice(0, 200) }); }
    }
    return json({ ok: true, results });
  }

  // ── normal read (in-app upload and inbound-ap) ──
  const pdf_base64 = body?.pdf_base64 || "";
  if (!pdf_base64) return json({ ok: false, error: "Missing pdf_base64" }, 400);
  const ex = await extract(pdf_base64, await loadRentalHints());
  if (!ex.ok) return json({ ok: false, error: ex.error, detail: ex.detail }, ex.status);
  return json({ ok: true, data: ex.data });
});
