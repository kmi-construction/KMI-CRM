// supabase/functions/ap-approval-reminders/index.ts
// Scheduled (daily via pg_cron). One email per person per day that lists every
// AP invoice that has been waiting on them for 7+ days, oldest first.
//
// APDAILY1 (Dec 2026): replaces one email per invoice. Unchanged: who gets what
// (the assigned approver, or Accounting and Admins when nobody is assigned), the
// 7-day wait before a first reminder, voided invoices skipped (APVOIDREM1).
// Changed: a waiting invoice is on the list every day until it is decided, where
// it used to get its own email about once a week.
//
// kmi_ap_daily_email holds one line per person per day, claimed before the email
// goes out, so a second run the same day sends nothing twice.
//
// Reuses the existing `send-email` function for delivery (no Resend key
// needed here). Uses the auto-injected SERVICE ROLE key for DB access.
//
// Deploy:  supabase functions deploy ap-approval-reminders --no-verify-jwt
// Needs:   the APDAILY1 migration first.
//
// FNGATE1 (Dec 2026): server jobs only. The scheduled job must send the
// x-cron-secret header; everyone else gets 401 and nothing is read or sent.
// ?check=1 answers whether the caller is let in, and does nothing else.
// ?preview=1 answers who would get what right now; it writes and sends nothing.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
// The page opens AP Approvals from this address once it knows the name;
// until then the address opens the person's usual first page.
const LINK      = "https://kmi.build/#ap-approvals";
const WAIT_DAYS = 7;
const DAY_MS    = 86400000;

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "content-type": "application/json" } });

const serverHeaders = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" };

async function rest(path: string, body?: unknown) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: serverHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`REST ${path.split("?")[0]} → ${r.status} ${(await r.text()).slice(0, 300)}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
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

// ── The list ────────────────────────────────────────────────────────────────
interface Item { id: string; vendor: string; invoiceNo: string; job: string; cents: number; days: number }
interface Person { email: string; mine: Item[]; unassigned: Item[]; newer: number }

const cents = (n: unknown) => { const v = Math.round(Number(n) * 100); return Number.isFinite(v) ? v : 0; };
const sum = (items: Item[]) => items.reduce((t, i) => t + i.cents, 0);
function money(c: number) {
  const s = "$" + (Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return c < 0 ? "-" + s : s;
}
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const oneLine = (v: unknown) => String(v ?? "").replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Nice-to-have wording only: if these reads fail, the email still goes out with the job number.
async function jobLabels(invoices: any[]): Promise<Record<string, string>> {
  const names: Record<string, string> = {}, jobsOf: Record<string, Set<string>> = {};
  try {
    for (const p of await rest("kmi_projects?select=number,name")) names[oneLine(p.number)] = oneLine(p.name);
    for (let i = 0; i < invoices.length; i += 100) {
      const ids = invoices.slice(i, i + 100).map((v) => `"${v.id}"`).join(",");
      for (const l of await rest(`kmi_ap_invoice_lines?select=invoice_id,job_no&invoice_id=in.(${encodeURIComponent(ids)})`)) {
        if (oneLine(l.job_no)) (jobsOf[l.invoice_id] ??= new Set()).add(oneLine(l.job_no));
      }
    }
  } catch (e) { console.warn("[ap-approval-reminders] job names:", String(e)); }
  const out: Record<string, string> = {};
  for (const inv of invoices) {
    const no = oneLine(inv.job_no);
    const others = [...(jobsOf[inv.id] ?? [])].filter((j) => j !== no).length;
    out[inv.id] = !no ? "Overhead"
      : `Job ${no}${names[no] ? " " + names[no] : ""}${others ? ` and ${plural(others, "other job", "other jobs")}` : ""}`;
  }
  return out;
}

async function buildLists(now: number): Promise<{ people: Person[]; skippedVoided: number; nobody: number }> {
  const fetched = await rest(
    "kmi_ap_invoices?select=id,vendor_name,foundation_vendor_no,invoice_no,total,job_no,approver_id,queued_at,voided_at" +
    "&status=eq.pending&queued_at=not.is.null&order=queued_at.asc,id.asc");
  // APVOIDREM1: drop voided invoices (voided_at is text; empty string = not voided).
  const waiting = fetched.filter((inv: any) => !String(inv.voided_at || "").trim());
  const due = waiting.filter((inv: any) => now - Date.parse(inv.queued_at) >= WAIT_DAYS * DAY_MS);
  const skippedVoided = fetched.length - waiting.length;
  if (!due.length) return { people: [], skippedVoided, nobody: 0 };

  const users = await rest("kmi_users?select=id,email,role,status");
  const emailOf: Record<string, string> = {};
  const accounting = new Set<string>();
  for (const u of users) {
    const email = oneLine(u.email).toLowerCase();
    if (!email) continue;
    emailOf[String(u.id)] = email;
    const role = String(u.role || "").toLowerCase();
    if ((u.status || "active") === "active" && (role.includes("account") || role.includes("admin"))) accounting.add(email);
  }

  const jobs = await jobLabels(due);
  const people = new Map<string, Person>();
  const person = (email: string) => {
    if (!people.has(email)) people.set(email, { email, mine: [], unassigned: [], newer: 0 });
    return people.get(email)!;
  };
  let nobody = 0;
  for (const inv of due) {
    const item: Item = {
      id: String(inv.id),
      vendor: oneLine(inv.vendor_name) || oneLine(inv.foundation_vendor_no) || "(vendor)",
      invoiceNo: oneLine(inv.invoice_no) || "(no number)",
      job: jobs[inv.id],
      cents: cents(inv.total),
      days: Math.floor((now - Date.parse(inv.queued_at)) / DAY_MS),
    };
    // Assigned approver, else Accounting.
    const approver = inv.approver_id ? emailOf[String(inv.approver_id)] : "";
    if (approver) person(approver).mine.push(item);
    else {
      for (const email of accounting) person(email).unassigned.push(item);
      if (!accounting.size) nobody++;
    }
  }
  for (const inv of waiting) {
    if (now - Date.parse(inv.queued_at) >= WAIT_DAYS * DAY_MS || !inv.approver_id) continue;
    const p = people.get(emailOf[String(inv.approver_id)] || "");
    if (p) p.newer++;
  }
  return { people: [...people.values()], skippedVoided, nobody };
}

// ── The email ───────────────────────────────────────────────────────────────
function compose(p: Person): { subject: string; text: string; html: string } {
  const mine = p.mine.length, un = p.unassigned.length;
  const headMine = `${plural(mine, "AP invoice is", "AP invoices are")} waiting for your approval`;
  const headUn   = `${plural(un, "AP invoice has", "AP invoices have")} no approver assigned`;
  const subject = mine
    ? `${plural(mine, "AP invoice", "AP invoices")} waiting for your approval, ${money(sum(p.mine))}`
    : `${headUn}, ${money(sum(p.unassigned))}`;
  const newer = p.newer
    ? `${plural(p.newer, "newer invoice is", "newer invoices are")} also waiting on you, in for less than ${WAIT_DAYS} days and not listed here.` : "";
  const foot = `KMI.build sends this list each morning while an invoice has waited ${WAIT_DAYS} days or more.`;

  const text: string[] = [], html: string[] = [];
  const F = "font-family:Arial,Helvetica,sans-serif;";
  const button = `<a href="${LINK}" style="display:block;background:#1f3a5f;color:#ffffff;text-decoration:none;text-align:center;font-size:17px;font-weight:bold;padding:14px 16px;border-radius:6px">Open KMI.build</a>` +
    `<div style="font-size:14px;color:#555555;text-align:center;padding:6px 0 0">Then open AP Approvals. It needs a computer: KMI.build doesn't show that page on phones yet.</div>`;

  const section = (head: string, items: Item[]) => {
    text.push(`${head}.`, `Total: ${money(sum(items))}`, `Open KMI.build on a computer, then AP Approvals: ${LINK}`, "");
    html.push(`<div style="font-size:20px;line-height:1.3;font-weight:bold;padding:0 0 4px">${esc(head)}</div>`,
      `<div style="font-size:17px;padding:0 0 14px">Total: <b>${money(sum(items))}</b></div>`,
      button, `<div style="font-size:14px;color:#555555;padding:20px 0 4px">Oldest first</div>`,
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">`);
    items.forEach((i, n) => {
      const amount = money(i.cents) + (i.cents < 0 ? " credit" : "");
      const wait = `Waiting ${plural(i.days, "day", "days")}`;
      text.push(`${n + 1}. ${i.vendor}, ${amount}`, `   Invoice ${i.invoiceNo}`, `   ${i.job}`, `   ${wait}`, "");
      html.push(`<tr><td style="${F}border-top:1px solid #dddddd;padding:11px 8px 11px 0;font-size:15px;line-height:1.4;vertical-align:top;word-break:break-word">` +
        `<b>${esc(i.vendor)}</b><br>Invoice ${esc(i.invoiceNo)}<br><span style="color:#555555">${esc(i.job)}<br>${wait}</span></td>` +
        `<td align="right" style="${F}border-top:1px solid #dddddd;padding:11px 0;font-size:15px;line-height:1.4;vertical-align:top;white-space:nowrap"><b>${amount.replace(" credit", "</b><br>credit<b>")}</b></td></tr>`);
    });
    html.push(`</table>`);
  };
  if (mine) section(headMine, p.mine);
  if (mine && newer) { text.push(newer, ""); html.push(`<div style="font-size:15px;line-height:1.4;border-top:1px solid #dddddd;padding:12px 0">${newer}</div>`); }
  if (un) { if (mine) html.push(`<div style="height:28px"></div>`); section(headUn, p.unassigned); }
  text.push(foot);
  html.push(`<div style="font-size:13px;color:#777777;line-height:1.4;border-top:1px solid #dddddd;padding:14px 0 0">${foot}</div>`);
  return {
    subject, text: text.join("\n"),
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>` +
      `<body style="margin:0;padding:0;background:#ffffff"><div style="${F}max-width:560px;margin:0 auto;padding:18px 16px;color:#1a1a1a">${html.join("")}</div></body></html>`,
  };
}

// Sent, clearly refused, or no clear answer (which may still have gone out).
async function send(p: Person): Promise<{ state: "sent" | "failed" | "unknown"; error: string | null }> {
  try {
    const r = await fetch(`${SUPABASE_URL}/functions/v1/send-email`, {
      method: "POST",
      // MAILGATE1: send-email only takes server jobs that show the server key.
      headers: serverHeaders,
      signal: AbortSignal.timeout(30000),
      body: JSON.stringify({ to: p.email, ...compose(p), flowType: "ap_reminder", relatedEntityType: "ap_invoice_list" }),
    });
    const b = await r.json().catch(() => null);
    if (r.ok) return { state: "sent", error: null };
    const refused = b?.status === "failed" || (r.status >= 400 && r.status < 500);
    return { state: refused ? "failed" : "unknown", error: `send-email ${r.status}: ${oneLine(b?.error).slice(0, 200)}` };
  } catch (e) { return { state: "unknown", error: String(e) }; }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (!isServerJob(req)) {
    console.warn("[ap-approval-reminders] refused: not a server job");
    return json({ ok: false, error: "Not allowed." }, 401);
  }
  const params = new URL(req.url).searchParams;
  if (params.get("check") === "1") return json({ ok: true, check: true });
  try {
    const now = Date.now();
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(now);   // 2026-12-30
    const { people, skippedVoided, nobody } = await buildLists(now);

    if (params.get("preview") === "1") {
      return json({ ok: true, preview: true, day, skippedVoided, nobody, people: people.map((p) => ({
        to: p.email, subject: compose(p).subject, newer: p.newer,
        mine: p.mine.map((i) => i.id), unassigned: p.unassigned.map((i) => i.id) })) });
    }

    let emailed = 0, alreadyToday = 0;
    const errors: string[] = [];
    for (const p of people) {
      // One person's trouble never stops the next.
      try {
        const items = [...p.mine, ...p.unassigned];
        const mineToSend = await rest("rpc/kmi_ap_daily_email_claim", {
          p_day: day, p_recipient: p.email, p_invoice_ids: items.map((i) => i.id), p_total: sum(items) / 100 });
        if (mineToSend !== true) { alreadyToday++; continue; }
        const { state, error } = await send(p);
        if (state === "sent") emailed++; else errors.push(`${p.email}: ${state}, ${error}`);
        await rest("rpc/kmi_ap_daily_email_finish", { p_day: day, p_recipient: p.email, p_state: state, p_error: error });
      } catch (e) { errors.push(`${p.email}: ${String(e)}`); }
    }
    if (errors.length) console.error("[ap-approval-reminders]", errors.join(" | "));
    return json({ ok: errors.length === 0, day, people: people.length, emailed, alreadyToday, skippedVoided, nobody, errors });
  } catch (e) {
    console.error("[ap-approval-reminders]", e);
    return json({ ok: false, error: String(e) }, 500);
  }
});
