// ═══════════════════════════════════════════════════════════════════════════
// supabase/functions/rental-weekly-report/index.ts
// Weekly Rental Review email — waits for payroll: Wednesday from 3 PM Central,
// Thursday 9 AM at the latest.
//
// WHAT IT SENDS
//   Email body: totals, then Needs attention (no payroll last week), period
//   ends in the next 7 days, period needs review, and new this week — a subset
//   of columns. Attachment: KMI_Rental_Review_<date>.xlsx with the same three
//   tabs and columns as the app's Export to Excel (Summary, Detail, Vendor
//   Totals). Data comes from kmi_rental_report_rows, the same view the
//   Rental Review page reads, so the email can never disagree with the app.
//   RENTCUT1 (Jan 2027): only the latest invoice for each rental, with a rental
//   end in the last 45 days. The view says which (list_status). The email counts
//   what was left off, and Rental Review can show it.
//
// WHO GETS WHAT (decided Oct 2026)
//   Admin and Accounting: every rental, including Shop / Overhead.
//   Project Managers and Superintendents: only rentals on jobs where they are
//   on the project's KMI team (kmi_projects.kmi_assignments).
//   Every recipient gets the email every week, even with nothing flagged.
//
// SCHEDULING (waits for payroll, decided Oct 2026)
//   pg_cron wakes this hourly on Wednesdays and Thursdays (UTC), at 10 past so
//   the on-the-hour Foundation sync has finished. In Chicago time:
//     Wed 3 PM onward  sends as soon as last week's payroll has landed in
//                      Foundation (kmi_rental_payroll_status().posted)
//     Thu 9 AM - noon  sends regardless, with a "payroll not posted" banner
//   If the payroll check itself fails, that counts as not known: it keeps
//   waiting, and Thursday's email goes out saying payroll couldn't be checked.
//   Payroll usually posts Tuesday or Wednesday; the hourly Foundation sync
//   brings it in within the hour.
//
// IDEMPOTENCY
//   The report rows are read first, then a send-log row is claimed for this
//   week (send_date = that week's Wednesday, unique for sent/partial). A second
//   wake-up, retry or double trigger finds the claim and stops. Losing one send
//   beats sending twice.
//
// MODES
//   (scheduled)                      cron, no body; sends only in the window
//   POST {"mode":"preview"}          signed-in user; sends that user's own
//                                    version to that user only; logged as preview
//   ?force=1                         send now regardless of day/hour and payroll
//                                    (on a Wed or Thu it counts as that week's send)
//   POST {"mode":"export"}           signed-in user; returns the full workbook (base64)
//                                    for the app's Export to Excel button
//   ?dry=1                           compose only; returns recipients/counts, sends nothing
//
// WHO MAY CALL (FNGATE1, Dec 2026)
//   Scheduled, ?force and ?dry: server jobs only (x-cron-secret header).
//   Preview and export: signed in, active, and a role that can open Rental
//   Review in the app. Everyone else is refused before anything is read.
//
// Deploy:  supabase functions deploy rental-weekly-report --no-verify-jwt
// Uses send-email for delivery (Email Log, test mode).
// ═══════════════════════════════════════════════════════════════════════════

import ExcelJS from "npm:exceljs@4.4.0";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const APP_URL      = siteAddress(Deno.env.get("KMI_APP_URL"));
const WAIT_FROM_DOW = 3, WAIT_FROM_HOUR = 15;  // Wednesday 3 PM Central: start checking for payroll
const BACKSTOP_DOW = 4, BACKSTOP_HOUR = 9;     // Thursday 9 AM Central: send regardless
const BACKSTOP_LAST_HOUR = 12;                 // ...retrying through noon if a wake-up was missed
const SECTION_MAX = 25;                        // rows per email section; the rest are in the attachment

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function json(b: unknown, s = 200) {
  return new Response(JSON.stringify(b, null, 2), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
}

// ── helpers ─────────────────────────────────────────────────────────────────
// RENTLINK1 (Dec 2026): the KMI_APP_URL setting once held its own name as well as
// the address, which broke the email's link. Use only the https address in it,
// without a page or trailing slash, and the live site when there is none.
function siteAddress(setting: string | undefined): string {
  const found = String(setting ?? "").match(/https:\/\/[a-z0-9.-]+(:\d+)?(\/[^\s"'<>?#]*)?/i);
  return found ? found[0].replace(/\/+$/, "") : "https://kmi.build";
}
async function rest(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const text = await r.text();
  if (!r.ok) { const e: any = new Error(`REST ${path.split("?")[0]} → ${r.status} ${text.slice(0, 300)}`); e.status = r.status; throw e; }
  return text ? JSON.parse(text) : null;
}
async function restAll(path: string) {
  const out: any[] = [];
  for (let from = 0; ; from += 1000) {
    const page = await rest(path, { headers: { Range: `${from}-${from + 999}`, "Range-Unit": "items" } });
    out.push(...(page || []));
    if (!page || page.length < 1000) break;
  }
  return out;
}

function chicagoNow() {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago", weekday: "short", hour: "numeric", hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
  });
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date())) p[part.type] = part.value;
  return {
    dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday),
    hour: parseInt(p.hour, 10) % 24,
    date: `${p.year}-${p.month}-${p.day}`,
  };
}
// posted: true / false, or null when the check failed or came back empty.
// A failed check must not stop the Thursday email, a preview or an export.
async function payrollStatus(): Promise<any> {
  try {
    const r = await rest("rpc/kmi_rental_payroll_status", { method: "POST", body: "{}" });
    if (r && r[0] && typeof r[0].posted === "boolean") return r[0];
    console.warn("[rental-weekly-report] payroll check returned nothing");
  } catch (e) {
    console.warn("[rental-weekly-report] payroll check failed:", e instanceof Error ? e.message : String(e));
  }
  return { posted: null };
}
function payrollNoteFor(st: any, wkLabel: string) {
  if (st.posted === true) return "";
  const wk = wkLabel || "last week";
  return st.posted === false
    ? `Payroll for ${wk} wasn\u2019t posted in Foundation yet \u2014 payroll columns may be incomplete.`
    : `Couldn\u2019t check whether payroll for ${wk} is posted in Foundation \u2014 payroll columns may be incomplete.`;
}
function addDays(iso: string, n: number) {
  const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}
function fmtDate(iso: unknown) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${+m[2]}/${+m[3]}/${m[1].slice(2)}` : "";
}
function dateObj(iso: unknown) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
}
function money(n: unknown) {
  const v = Number(n) || 0;
  const s = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v < 0 ? `($${s})` : `$${s}`;
}
function money0(n: unknown) {
  return "$" + Math.round(Number(n) || 0).toLocaleString("en-US");
}
function esc(s: unknown) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
function yn(b: unknown) { return b === null || b === undefined ? "n/a" : (b ? "Y" : "N"); }
function bytesToBase64(u8: Uint8Array) {
  let bin = ""; const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) bin += String.fromCharCode(...u8.subarray(i, i + CH));
  return btoa(bin);
}

// Same flags as the Rental Review page (_rrFlags).
function flags(r: any): string[] {
  const f: string[] = [];
  if (!r.vendor || r.vendor === "(vendor missing)") f.push("Vendor missing in AP");
  const st = String(r.ap_status || "").toLowerCase();
  if (st === "rejected") f.push("Rejected in AP");
  if (st === "pending") f.push("Pending approval");
  if (Number(r.amount) === 0) f.push("$0 invoice");
  if (Number(r.amount) < 0) f.push("Credit");
  if (r.board_status === "Not on board") f.push("Not on Equipment board");
  if (r.invoice_date_missing) f.push("No invoice date (received date used)");
  if (r.period_source === "needs_review") f.push("Period: " + (r.period_note || "needs review"));
  if (r.period_source === "missing") f.push("Period not read");
  if (r.list_status === "replaced") f.push("Newer invoice: " + (r.replaced_by || "yes"));
  if (r.list_status === "ended") f.push("Rental ended over 45 days ago");
  return f;
}
// RENTCUT1: an older invoice is one the view marks replaced or ended. Without the
// view's list_status column, every row counts as current.
const isOlder = (r: any) => r.list_status === "replaced" || r.list_status === "ended";
function olderNote(all: any[]): string {
  const shown = new Set(all.filter((r) => !isOlder(r)).map((r) => r.invoice_id));
  const off = all.filter((r) => !shown.has(r.invoice_id));
  const n = new Set(off.map((r) => r.invoice_id)).size;
  const e = new Set(off.filter((r) => r.list_status === "ended").map((r) => r.invoice_id)).size;
  if (!n) return "";
  return `${n} older invoice${n === 1 ? " is" : "s are"} left off` +
    (e ? `, ${e} of them for rentals that ended over 45 days ago with no newer invoice` : "") + ".";
}
const isReview = (r: any) => r.period_source === "needs_review" || r.period_source === "missing";
const sortRows = (a: any, b: any) =>
  (Number(a.job_no) || 0) - (Number(b.job_no) || 0) || String(a.rental_type).localeCompare(String(b.rental_type)) ||
  String(a.vendor).localeCompare(String(b.vendor)) || String(a.invoice_date).localeCompare(String(b.invoice_date));

function jobsOf(rows: any[]) {
  const m: Record<string, any> = {};
  for (const r of rows) {
    const k = r.job_no;
    if (!m[k]) m[k] = { job_no: k, project: r.project, n: 0, eq: 0, sc: 0, invs: {} as Record<string, 1>,
      pw: r.payroll_prev_week == null ? null : !!r.payroll_prev_week, cm: r.payroll_current_month == null ? null : !!r.payroll_current_month,
      last: r.last_payroll_date, status: r.project_status || "" };
    const j = m[k];
    if (!j.invs[r.invoice_id]) { j.invs[r.invoice_id] = 1; j.n++; }
    if (r.rental_type === "Scaffold") j.sc += Number(r.amount) || 0; else j.eq += Number(r.amount) || 0;
  }
  return Object.values(m).sort((a: any, b: any) => (Number(a.job_no) || 0) - (Number(b.job_no) || 0));
}
function vendorsOf(rows: any[]) {
  const m: Record<string, any> = {};
  for (const r of rows) {
    const k = r.vendor;
    if (!m[k]) m[k] = { vendor: k, type: r.rental_type, invs: {} as Record<string, 1>, jobs: {} as Record<string, 1>, total: 0, nopay: 0 };
    const v = m[k];
    v.invs[r.invoice_id] = 1; v.jobs[r.job_no] = 1; v.total += Number(r.amount) || 0;
    if (r.payroll_prev_week === false) v.nopay += Number(r.amount) || 0;
  }
  return Object.values(m).map((v: any) => ({ ...v, n: Object.keys(v.invs).length, nj: Object.keys(v.jobs).length }))
    .sort((a: any, b: any) => b.total - a.total);
}

// Styled Rental Review workbook (exceljs) — internal-report heading to match the
// KMI production packet: logo top-left, bold uppercase title, grey subtitle,
// week + "KMI Construction LLC · generated <date>" on the right, navy rule.

// Split into short lines so a copy of this file is easy to check. JPEG, 13468 characters.
const LOGO_B64 = [
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8L",
  "CwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUF",
  "BQcGBw4ICA4eFBEU",
  "Hh4e".repeat(16),
  "Hh7/wAARCAC3AZADASIAAhEBAxEB/8QAHQABAAICAwEB",
  "A".repeat(14),
  "gJBgcBBAUCA//EAFkQAAAFAgIDCAwICwUGBwEAAAABAgMEBQYHEQgSIQkxQVFhdZ",
  "SzExQYNzhWcXSBkbHRFRciMlVXldIWIzQ2QlRykpOhtDNDUoKyJCU1YmPBRFNlc3",
  "ai8fD/xAAUAQE",
  "A".repeat(21),
  "/8QAFBEB",
  "A".repeat(21),
  "P/aAAwDAQACEQMRAD8A3Jj9j9SMIq7TqTUqBUKkudFOQlcd5tBJIlmnI9bbnsGte",
  "7atbxLrfSmRg26Q98G2eaV9eYiiAnP3bVreJdb6UyHdtWt4l1vpTIgwACc/dtWt4",
  "l1vpTId21a3iXW+lMiDAAJz921a3iXW+lMh3bVreJdb6UyIMAAnP3bVreJdb6UyH",
  "dtWt4l1vpTIgwACc/dtWt4l1vpTId21a3iXW+lMiDAAJz921a3iXW+lMh3bVreJd",
  "b6UyIMAAnP3bVreJdb6UyHdtWt4l1vpTIgwACc/dtWt4l1vpTId21a3iXW+lMiDA",
  "AJz921a3iXW+lMh3bVreJdb6UyIMAAnP3bVreJdb6UyHdtWt4l1vpTIgwACc/dtW",
  "t4l1vpTId21a3iXW+lMiDAAJz921a3iXW+lMh3bVreJdb6UyIMAAnP3bVreJdb6U",
  "yHdtWt4l1vpTIgwACc/dtWt4l1vpTId21a3iXW+lMiDAAJz921a3iXW+lMh3bVre",
  "Jdb6UyIMAAnP3bVreJdb6UyHdtWt4l1vpTIgwACc/dtWt4l1vpTId21a3iXW+lMi",
  "DAAJz921a3iXW+lMh3bVreJdb6UyIMAAnP3bVreJdb6UyHdtWt4l1vpTIgwACc/d",
  "tWt4l1vpTId21a3iXW+lMiDAAJz921a3iXW+lMh3bVreJdb6UyIMAAnP3bVreJdb",
  "6UyHdtWt4l1vpTIgwACc/dtWt4l1vpTId21a3iXW+lMiDAAJz921a3iXW+lMjfuC",
  "+IEPEyxIt2QafIgMSHXWyZfWlSiNteqZ5p2bchU2LIdBLwdqR55M64wGjN0h74Ns",
  "80r68xFESu3SHvg2zzSvrzEUQAckWfF6xwJt7n9adq3BhfXJNetmiVZ9utqbQ7Ng",
  "NPrSnsDR6pGtJmRZmZ5cpgIS5HyesMj5PWLbPi0w4+r+0/saP8AcD4tMOPq/tP7G",
  "j/cAVJ5HyesMj5PWLbPi0w4+r+0/saP9wcKw0w5JJn8X9p730NH+4AqTMBtDSrp8",
  "ClaQF2U+lwYsCGzJbS1HjMpabQXYGzySlJERbTM9nGNXgAAAAOcj5PWNr6NeDdUx",
  "ZvBLBpdi2/CUldTmkW8nPMmkH/jURHlxFmZ72R2HQMKsNIUJmI1YNsKbZQTaTcpT",
  "K1mRFltUpJmZ8pgKmsj5PWGR8nrFtnxaYcfV/af2NH+4HxaYcfV/af2NH+4AqTyP",
  "k9YZHyesW2fFphx9X9p/Y0f7gfFphx9X9p/Y0f7gCpPI+T1gZZf/otYuq0sI7YoE",
  "yu1yzLPh0+G0brzq6PHyIi4C+RtM94i4TFdOOt/02+7sW/QLXo9u0SMZohRoUFph",
  "ak/43VISRqUfFvFvFwmYa8HOXk9Y4Fj+ivYlkVXAG06hVLNtydMeirN2RIpbLjiz",
  "J1ZZqUpJmezLfAVw5HyesMj5PWLbPi0w4+r+0/saP8AcD4tMOPq/tP7Gj/cAVJ5H",
  "yesMj5PWLbPi0w4+r+0/saP9wPi0w4+r+0/saP9wBUnkfJ6wMsuL1i2z4tMOPq/t",
  "P7Gj/cEctPbDS3KdhlTbltq3KXSnYFQJuT2jDbYJbTiTLNWoRZ5KSgiz/xGAg+AG",
  "AAAAA5ItnB6wyPk9YsywEwlsyn4P2yzWrMoEypOQG35Tsumsuum4stYyNSkmZ5Z5",
  "DOvi0w4+r+0/saP9wBUnkfJ6wyPk9Yts+LTDj6v7T+xo/3A+LTDj6v7T+xo/wBwB",
  "UnkfJ6wyPk9Yts+LTDj6v7T+xo/3A+LTDj6v7T+xo/3AFSZllxescCZe6EWtbFvW",
  "partAtujUlx6c8l1cGC2wpZEhORGaElmQhoADkiHA3xoMUekVzHJMGt0qBU4h0uQ",
  "vsEyOh5vWI0ZHqqIyzLjAaIyPk9YZHyesW1lhphzl3v7T+xo/3Bz8WmHH1f2n9jR",
  "/uAKk8j5PWGR8nrFtnxaYcfV/af2NH+4HxaYcfV/af2NH+4AqTMsv8A9HAlluhVt",
  "27b0i0U0CgUmkk8mT2XtGG2x2TI0Za2oRZ5coiaACyHQS8HakeeTOuMVvCyHQS8H",
  "akeeTOuMBozdIe+DbPNK+vMRRErt0h74Ns80r68xFEAE9Nzf701f5+V/TtCBYnpu",
  "b/emr/Pyv6doBKQAAAHC/mK8g5HC/mK8gCsHTA8JC8fOmuobGphtnTA8JC8fOmuo",
  "bGpgAZpg5hzXsTr1jW3Q29XWyXLlKTm3FZz+U4r/sXCeRco8WyLXrV5XPCty34ap",
  "dQmOajaC3i41KPgSRbTPiFm+AGFFHwnstukQtSTUXyJyoztXI5DnJxJLPIi94DIc",
  "MrIoWH1oQ7at+MTUWOn5SzL5byz+c4s+FRmMmAAAAAAHn3HWqXb1EmVqszGocCG0",
  "p195xWSUJIvbxFwmP0rVUp9FpUqq1WW1DhRWzdfedVqpQkt8zMVw6UGPNUxWraqb",
  "TDeg2nEczixTPJclRbzrvLxJ3k8p7QH4aTOOtYxYryosQ3oFrxHD7ThGeSnTL+9d",
  "y31HwFvJLlzM9MAAALQdEPwcrO80c65Yq+FoOiH4OVneaOdcsBtcAAAAAABgmkDb",
  "abswYuqh6ust2nrdaLhNxrJxOXpQRDOx8uESkGSiI0mW0j25kAprcSaVmlRGRlsM",
  "j4x8jMcarcVaeKtx0A8zTEnuJQeWWaDPWSfqUMOABkuFtuKu7EW37bSk1JqNQZYc",
  "y4GzUWufoTmYxoSM3P62yq+Nh1lws2qLBcf2lsNbn4pPp+UZ+gBYSw2lppDSCIko",
  "SSSIuAiLIfY",
  "A".repeat(8),
  "CJW6UfmfaHOD/VpEHBOPdKPzPtDnB/q0iDgAJC7n74QCOaZPtQI9CQu5++EAjmmT",
  "7UALEy3gAt4AAAABC3dKvymzP2JXtQIciY26VflNmfsSvagQ5ABZDoJeDtSPPJnX",
  "GK3hZDoJeDtSPPJnXGA0ZukPfBtnmlfXmIoiV26Q98G2eaV9eYiiACem5v8Aemr/",
  "AD8r+naECxPTc3+9NX+flf07QCUgAAAOF/MV5ByOF/MV5AFYOmB4SF4+dNdQ2NYU",
  "qBNqtSj06nRnZUuS4TbLLac1LUZ5ERENo6XiFOaSd4IQk1KVLaIiIszM+wNCTehj",
  "gEVpQWb+u+IX4QSUZ0+K4n8haUXzlf8AVUR/5S5TPIMz0U8EImFls/CNVQ1IuqoN",
  "l228RZlHQeR9gQfJwnwnyEN3gWwsiAAAAAB1qpUIVLp0io1GU1FiRmzdeedVqpbQ",
  "RZmZnxD7ny4sCE9NmyGo8ZhtTjrriiSlCCLM1GZ7xEQry0rNISZiPPdtu2nXYtqR",
  "3Ms9qVz1Efz18SOJPpPiAdLSmx9qGJ9VXRKIt6FacZz8U0Z5LmKLecc5OJPB5Roc",
  "cjgAAAABaDoh+DlZ3mjnXLFXwtB0Q/Bys7zRzrlgNrgAAAAe96RgmDFyHcFHrcdx",
  "w1vUatyqc4ajzUeqolkZ+hZF6AGdgAAIAbobbaqZivTq+hKSarEAiPIt9xk9VRny",
  "5KSIzCwHdDLYKqYQQ7haaI3qLUEKccy2ky6RoMv3zb9Qr/MBwJ6bnZbPaGHFWuZ1",
  "KeyVWd2JpWW0m2iyMv3j/kIGFvi1rR8tr8EsHLYoi2SafagNrkEX/mrLWWfrMBno",
  "AABmWeWZbQGv6tcprx1otoNqyJujyKk7ke/mrsaSP+ZjYAAAAAiVulH5n2hzg/1a",
  "RBwTj3Sj8z7Q5wf6tIg4ACQu5++EAjmmT7UCPQkLufvhAI5pk+1ACxMt4ALeAAAA",
  "AQt3Sr8psz9iV7UCHImNulX5TZn7Er2oEOQAWQ6CXg7UjzyZ1xit4WQ6CXg7Ujzy",
  "Z1xgNGbpD3wbZ5pX15iKIldukPfBtnmlfXmIogAnpub/AHpq/wA/K/p2hAsT03N/",
  "vTV/n5X9O0AlIAAADhZZpMi4hyACPNv4ENVnSRurE27oyVwWpzZ0eGssyeWllsjf",
  "V/ypMsklwmRme8WchiLIgAAAAAB8vOtssredWlttCTUtSjyJJFtMzMfQ4UklJNKi",
  "IyMsjIyAV8aWekNIv+W/aVpvOx7WZc1XXSzSuoKI98+EmyPeTw758QjeN66Y+E6s",
  "O8Ql1SmRTbt6tLU9F1U/IZd31s8mWeZcnkGig",
  "A".repeat(7),
  "BaDoh+DlZ3mjnXLFXwtB0Q/Bys7zRzrlgNrgAAOFb3pEYNF25ks6QuK1oOrPOTNO",
  "oMJz2EbatRz166PUJPq3vSK+LMuUrX05pMx17sUaVWn4T58aXSNJF+/qALCAHCd4",
  "cgMQxotxF24U3Nbym+yLl050mk8bqS12/wD7pSKmX21tOqbWnVUgzSouIy2GLlFb",
  "wql0gbZ/BHGG5aGltSGWpy1sa3C2s9ZJ/wAwHRwXtw7sxWtm3+x9kal1JlL5ZZ/i",
  "iUSnD/dJQtnaQltBISWRJLIi5CFf+562z8KYwybgcQfYqLAcWhWWzsrv4si8uqpR",
  "iwIAAB5d21iNb9sVSuzD1Y9PiOyXDzy+ShJqP2AI4YZ3K3c2nHeTzKjNmn09VOb2",
  "5kXYTJC8uQ1koxKMQH0BpsipY61ioy1m5IlQHnnVHwqUvMz9ZifAAAAAiVulH5n2",
  "hzg/1aRBwTj3Sj8z7Q5wf6tIg4ACQu5++EAjmmT7UCPQkLufvhAI5pk+1ACxMt4A",
  "LeAAAAAQt3Sr8psz9iV7UCHImNulX5TZn7Er2oEOQAWQ6CXg7UjzyZ1xit4WQ6CX",
  "g7UjzyZ1xgNGbpD3wbZ5pX15iKIldukPfBtnmlfXmIogAnpub/emr/Pyv6doQLE9",
  "Nzf701f5+V/TtAJS",
  "A".repeat(16),
  "DB8cMPafibh1UrYmajb7qOyQpCi/sJCdqF8eWew+MjMhVdcFIqFBrc2jVWMqNOhP",
  "KYkNK30LSeRkLiRDfT/woU40jE+jRszbJDFXQgtpp3m3suTYk/QYCF4AAAAAAC0H",
  "RD8HKzvNHOuWKvhaDoh+DlZ3mjnXLAbXAAAcK3vSKrMa5j1Ox9uSoR1ar0asrebP",
  "iUlRKL+ZC1NW96RVHpAHljXdp/8AqjvtAWhWHW2rjsyj11lxLiJ0Np/WTvZqSWt/",
  "PMe2NC6Cdx/DmA0OC4tJvUaU7CMs9upmS0mf75l6BvoAEC90VtztDEejXIglGmqQ",
  "DZcPLYS2TIi9Jkr+QnoI7af9tnWMEPhdpGs7Rag1IPIsz1Fn2Iy8mayP0APO3PK3",
  "Pg3Cmo3AsjJyrzzJOZfoMlql6DMzEmhhuCVtlaOFNt2+aUk5EgNk6ZFlm4ZayjP0",
  "mMyABozTguf8HsBapFafJuRV3G4KE/4kqPNwv3CMbzEJd0fuU3q3bdptOIUmOy5O",
  "eSR7UrUeonP/ACkZ+kBjG549+OdzU5/qIWAiv7c8e/HO5qc/1ELAQAAABErdKPzP",
  "tDnB/q0iDgnHulH5n2hzg/1aRBwAEhdz98IBHNMn2oEehIXc/fCARzTJ9qAFiZbw",
  "AW8AAAAAhbulX5TZn7Er2oEORMbdKvymzP2JXtQIcgAsh0EvB2pHnkzrjFbwsh0E",
  "vB2pHnkzrjAaM3SHvg2zzSvrzEURK7dIe+DbPNK+vMRRABPTc3+9NX+flf07QgWJ",
  "6bm/3pq/z8r+naASk",
  "A".repeat(7),
  "fDziGWluurShtCTUpSjyJJFvmZ8BD6UokpNSjIiIszMzEG9MXSIerT8vD+x52pSk",
  "GbVSqDC9soy32kGX92W8Z/pb29vhmV3aWsJrGuj0ShE0u0I8s49TmqSWtINXyddB",
  "n81tBmR5/pZHwZCWDLiHWkutrStCiJSVEeZGR7SMU157cxYroPYlLvXDP4Bqco3a",
  "vQNVhZrVmp2Of9mvbtMyyNJnyFxgJBAAAA6dbpkGs0iZSanHRJhTGFsSGV/NWhRZ",
  "KI/KRjuAAqmx7w4nYY4jVC3ZCXFQ9c3afIUX9tHUfyTz4TLePlIxgAss0vcKE4k4",
  "cuyabGSu4KOlUiCZJ+U6nLNbOf8AzEWz/myFaikqSo0qIyMjyMjLaRgOAAAAWg6I",
  "fg5Wd5o51yxV8LQdEPwcrO80c65YDa4AADhW96RVHpA9+q7udHfaLXFb3pFUekD3",
  "6ru50d9oDfW5v3Mce7rltJxfyJ0NE5ojPZrNK1VEXKZOZ/5eQTjFWui1cn4LY8Wt",
  "UVrUlh2X2o8RH85LxG2RH/mUk/QLSU7wDkdC4aPT6/R5FJqkdMiJIIicbPePIyMv",
  "5kQ74APlpCW20tpLJKSIi9A+gAAFXmljcf4TY93RMSolNRpXaLRkeZGlkux5lyGZ",
  "GfpFlN915m17LrNxSC1mqZBelKLPf1EGrL05CoidJemTHpchw3HnnFOOLUe1SjPM",
  "zASQ3PHvxzuanP8AUQsBFf2549+OdzU5/qIWAgAAACJW6UfmfaHOD/VpEHBOPdKP",
  "zPtDnB/q0iDgAJC7n74QCOaZPtQI9CQu5++EAjmmT7UALEy3gAt4AAAABC3dKvym",
  "zP2JXtQIciY26VflNmfsSvagQ5ABZDoJeDtSPPJnXGK3hZDoJeDtSPPJnXGA0Zuk",
  "PfBtnmlfXmIoiV26Q98G2eaV9eYiiACem5v96av8/K/p2hAsT03N/vTV/n5X9O0A",
  "lIAAAAZ5EZnwAOF/MV5AENNN7HioRp8zC61HX4RtkSK1ML5K16ySUTLZ8CdUyNSu",
  "HPLezzhoNsaYHhH3j5011DY1MADZWjXiK7hnivTK644oqY8falSQX6UdZlmf+UyS",
  "v/LkNajkjyPMBclEkNSozchhZONOoJaFEexSTLMj9Q/URz0E8SPwtw3Va9Qka9Ut",
  "8ktJ1j+U5GP5iuM9Xakz8gkY",
  "A".repeat(5),
  "r204sJys2+Du+jRdSiVxw1uJQnJMeTvrTyE",
  "raovSXALCRi+KdlUvEGxqnatWLJia0ZIdIs1MuFtQ4nlSe0BUeA9m9raqtn3XUra",
  "rTHYZ9PfUy6XAeR7FJ40mWRkfCRkPGABaDoh+DlZ3mjnXLFXwtB0Q/Bys7zRzrlg",
  "NrgAAOFb3pFUekD36ru50d9otcVvekVR6QPfqu7nR32gMKhvuxZbUlhZoeZWTjai",
  "3yUR5kfrIhbhhnXmbnsChV9hzsiJ0Fp3W5TSRH/MjFRRHkZHxCxTQJub4bwPRS3X",
  "yckUWY5G1eFLSslo9qvUAkGAAAAAANBad9ylQ8CJlPbdNuRWJTUNGXCkj11l6UpM",
  "vSK5BLPdG7nOVd1AtRmRrNQYqpb7fE44eST/AHC/mImAJL7nj3453NTn+ohYCK/t",
  "zx78c7mpz/UQsBAAAAESt0o/M+0OcH+rSIOCce6UfmfaHOD/AFaRBwAEhdz98IBH",
  "NMn2oEehIXc/fCARzTJ9qAFiZbwAW8AAAAAhbulX5TZn7Er2oEORMbdKvymzP2JX",
  "tQIcgAsh0EvB2pHnkzrjFbwsh0EvB2pHnkzrjAaM3SHvg2zzSvrzEURLLdHGHnsQ",
  "bZ7E04v/AHSv5qDP+/PiEVe0Zn6q/wDw1e4B1xPTc3+9NX+flf07Qgn2jM/VX/4a",
  "vcJ37nK06zhRXkutrQfw8o8lJMv/AA7XGAlCAAADhfzFeQcjhfzFeQBWDpgeEheP",
  "nTXUNjUw2/pdxZLmkbeK247q0nKayMkGZf2DfINUdozP1V/+Gr3AOuA7HaMz9Vf/",
  "AIavcHaMz9Vf/hq9wDOdH3EKVhpijSrjQ4soXZOwVFst5yMs8l5lw6uxRFxpIWow",
  "ZTE2GzLjOJdYeQTja0nmSkmWZGXoFOxQphHn2q//AA1e4T80EcRnbisNdlVY3E1O",
  "gpImDcIyN2KZ5JyzL9A/kn5SASTAAAAAAEUtPfCf4boKMR6LFzn0xvsdTShJZux+",
  "Bw+M0cJ/4fIIKHsMXJzIzEyK7FktIeYdQaHELSRpUkyyMjI98shWHpK4TzMMsS5l",
  "Lhxn3aLKPtmmOkk1filGfyDP/Ek808ZkRHwgNUC0HRD8HKzvNHOuWKx+0Zn6q/8A",
  "w1e4Wc6IyFN6OtnoWlSVFFczJRZGX45YDawAADhW96RVHpA9+q7udHfaLXFb3pFV",
  "OP0SUvGi7VJjPGR1R3IybVx+QBr4St3OO5Th37X7XcWSW6lATJbIz33GVEWX7rij",
  "9Ai12jM/VX/4avcNiaNtZl2jjhatZXHkJZKamO98gyLUeI2jM+QtfP0ALTAHCdpb",
  "ByAAAx/EivfgvYNeuEtq6dT3pDacszUtKDNKSLhMzyL0gK09KG5TurHO6KklxLjD",
  "cxURhST2G218hJ+ohrMdx+NOeeW6uNINS1GpRm2o8zM8+Ifn2jM/VX/4avcAkfue",
  "Pfjnc1Of6iFgIgFue8d9rGGcbrLqC+CnNqkGRfOLjE/QAAABErdKPzPtDnB/q0iD",
  "gnPukTLr1o2iTTS3DKe/nqpM/wC7TxCEHaMz9Vf/AIavcA64kLufvhAI5pk+1A0F",
  "2jM/VX/4avcJB6AcaQ1j8hTrDqE/BMks1IMi30ALDS3gAt4AAAABC3dKvymzP2JX",
  "tQIciZW6SMPPSrN7E045kiVnqoM8tqOIQ97Rmfqr/wDDV7gHXFkOgl4O1I88mdcY",
  "rm7Rmfqr/wDDV7hY3oLIW3o80lK0KSrtuZsURkf9sYDdcynQJi0rlwo0hSSySbrS",
  "VmRcW0h+HwFRfomB0ZHuHogA874Cov0TA6Mj3DtQ4cWG2puJGZjoUesaWmyQRnx7",
  "CH7g",
  "A".repeat(7),
  "DpSKRS5Dynn6bDdcWealrYQpR+UzIfn8BUX6JgdGR7h6IAPO+AqL9EwOjI9wfAVF",
  "+iYHRke4eiADzvgKi/RMDoyPcP2iUynRHTdiwYrDhllrNspSeXFmRDtg",
  "A".repeat(8),
  "OvMgw5pJKXFYkEg80k62leXkzIdgAHnfAVF+iYHRke4d6Oy1HZSyw0hptPzUISSS",
  "LyEQ+x16hNh0+KuVPlsRY6Nq3XnCQhPlM9hAOwA6tMqMCqRSlU2dGmxzPInY7qXE",
  "GflSZkO0ADou0akuuKcdpkJa1HmpSo6DMz5TyHzBrlFnTXYMKr0+TKaz7IwzJQtx",
  "GW/mkjzIegA874Cov0TA6Mj3DlNEoyVEoqVAIyPMjKMjZ/IfdMq1LqhPHTKlDmkw",
  "s23e130udjUW+lWqZ5HsPYfEPuJUqfLlyYkSfFfkRFEmS008lS2TMsyJZEeaTMuM",
  "B2iIiLItgDhakoQa1qJKUlmZmeREQ6VKrFJqxOnS6pCnE0rVc7WkId1D4j1TPI/K",
  "A7w+JDLUhpTL7SHW1bFJWklEfoMcSpDESM5JlPNsMNJNbjjiiSlCS3zMz2EXKPD/",
  "DezPG2gfaTP3gHf8AgOi/RMDoyPcHwFRfomB0ZHuH70uo0+qRCl0ydFmxzUaSdjv",
  "JcQZlvlmkzLMh1qvcFBo76GKtW6bAdcSa0Ikym2lKSR5GZEoyzLMB2YlNp8Rw3Is",
  "GKwsyyNTbKUnl5SIdodSlVSm1WOcml1CJOYJWr2SM8lxOfFmkzLMc1Oo0+lxe2qn",
  "OiwmNZKOyyHkto1jPIizUZFmZ7CAdoB+E6ZEgwnZs2UxGitJ13HnnCQhCeM1HsIu",
  "Ufcd5mRHbkR3UPMuoJbbiFEpK0mWZGRlsMjLhAfEyFEmJSmXFYkEk80k62S8vJmQ",
  "6vwFRfomB0ZHuH6VarUukMFIqtShwGTPVJyS+lpJnxZqMiHYiSY8uMiTEfafZcLN",
  "DjayUlRcZGWwwHT+AqL9EwOjI9w/aJTKdEd7NFgRWHMstZtlKTy4syIflWK5RaOb",
  "RVer0+nm7n2PtqShrXy38tYyzyzIdFu9LPccS23ddCWtSiSlKaiyZmZnkREWtvgP",
  "eAB4cq8LTiyHI0m56Iy82rVW25PaSpJ8RkasyMB7gD8ocmNMjNyokhqQw6nWbdaW",
  "S0qLjIy2GQS5MeJHXJlPtMMtlmtxxZJSkuMzPYQD4mQIU3V7biR5Gr83srSV5eTM",
  "h1vgKi/RMDoyPcP1pNVplWj9sUqow57JHkbkZ9Lqc+LNJmQ/eXIYiRnJMp9phhpJ",
  "rcccWSUoSW+Zmewi5QHT+AqL9EwOjI9w7kWNHiskzGYaYbIzMkNoJJbd/YQ/OBPg",
  "1CGibBmR5UVZZpeZdStCi4yUR5GOKXUafVIhS6ZOizY5qNJOx3UuIMyPIy1kmZZk",
  "ewwHa",
  "A".repeat(33),
  "DEd7npcfF3SYqVo183JFrWbT2HXqd2Q0typb5EpKlkXziJORZcnlEiDGhcKMqfpa",
  "YtQpCiS5Oj06XH1jyNaEt5Ky4yIzyAZlYWENCsS+p1ftObLpdLnRSafobajOJ2Uj",
  "/tkkZmaTy2ZFs2nx7PL0s7jqdAwmXGo0lcWoVufHpDL6M9ZvsyjJSiy4dUj9Y24N",
  "E6aKVN2Pas7VzZiXZAcdMj3k6ytoDGsZMI7YwwwqTfNkRFUy5bXNmV2+06vskwiW",
  "lLiXczPWJWZmYkVb1QKrW7TqqSdUpkZmQRcWulKv+41zpaSGmNHO8FrWWTkMkIyP",
  "5xqdRll6xmuHDK4+HduMOEZLbpcVKiPfI+xIzARZ0T6jItjF6tMyHsqZd9WqcNtO",
  "WRIlxHCWj95t1z1DamBGXdC41bCL/b4HB/0VDVtrUeZNwAvO4KQhSqva1+TK3C1d",
  "hq7CpHZE57+Rtm4NhaMlXg17GbFytU14nok5+mvtKLiUwo8vQeZegB6mmRUJcTD+",
  "iQlSpEOhVK4YcOuymVGlTUJSjNfyi+aRmSSM/Rwju0PBihW/fNt3jhlIi0KEw0pu",
  "oxmFKcZqUdSfknvmRqLYZKGwrunWlIcj2hcr9OdXXUOMsU+VkrttKSzWRJPfyIaW",
  "qFLnYEYh2mzbVUlyLIuarFS3qLKdNwoT7pfIcYUe1Kdm1PEWXDmQb/rFNg1ikyqV",
  "U4rUuFLaUzIYcLNLiFFkaTLiMjEYb9wpw5gaSuHFuxLOpLVKqMOoLmRUtHqPKQ3m",
  "g1FntMj2kJUlvDRWJvhcYU+YVTqzAbetG2KDaVGTR7bpUamQEuKcSxHTqoJSjzM8",
  "uUaOxpt2hXRpUYeUe4qZFqVPeo9QNxiQnNCjSSjTn5D2iRAjfjzRancGk9h9S6Rc",
  "k23JbtHnmifEQlbjeWZmRErZtLYYD9aJQaVhvpX0e3rLY+DqPcFCfkVCnMrM2UON",
  "GrUcSk/m56pfzHtab2XxDzNhH/vKDvl/wBch4eivSyK+LxdvWbPqeI9Kldoy5M1z",
  "Wzh77S2Sy+ShRese5pvd4eZzlB68gGRaTng6XhzSr2pGU4U5FhbaZEREXwJCIiL/",
  "wBhAxbSc8HS8eaFe1IynCgyPC20jIyMjokLL+AgBpGxbbpWN2K983Pesf4Wo9AqZ",
  "0Sj019SuwMm0X41w0FlrGZnmRnxnyZbXwnwzgYbyK0xQ6tUF0WoSEvxaW+vXagHq",
  "5KJszPPJR8HAREXBmeBaICyipxIoj/yJcO85q1pUfyjQvV1VGXEeRjfQDGL6sCzb",
  "2VEXdduwKwqHrFHOS2auxkoy1stvDkXqGgtFbDDD+twbunVS0qVKk028JjEN1xoz",
  "Uy22pBoQnbvJPeEo173pL2jRmh1/wADv7/5tUfagBvTIRgxww5sY9InDCMdrUw2q",
  "9MqKqqk2zylmlpJpNe3bkeZ+USfGisb/CSwU86qXUJAbooVKp1DpEWk0mGzDgxWy",
  "aYYaLJDaS3iIuIaMxaYTiPpD27hbUlvnbcCmrrVVituqQUxRmaGkLMtppI98uHMx",
  "IAt4aDbV2ppyGb5aiZtnE3HMz+epLuai9BEA866bco2DGNFh1ezYpUikXLNVRqrT",
  "mVmUd1S0/inCSZmSVErLaW+NpaQe3Ay+Nhf8Cl9UoYFpRGUi98IKe18uQd3Mv6nD",
  "qI2qP0DPtIHvGXxzHL6pQDT+hZUZVLsmdYdSWk3G6axXKdxqiS29Y/3V7PSMq0Hs",
  "u56o+REX+1zd7zhYweloXato4JYkNGoox0ePb9WP9Eo8lsuxLVyJdy9YzjQfLLR7",
  "pBcUyb/AFCwG8",
  "A".repeat(34),
  "asxZwxqtduynX3ZFwIt67aewcXszrXZI8tg1Z9idTwlnnt9xAAD5w1w5uuHejt84",
  "g3gdcrna5xYsaCg2IMVo9/VR+kZnwmMxxLs6l37ZVRtWsa6Ys1vV7I389pZHmlae",
  "UjIj/kAANSsYN4jV9VJoOIWIEGr2jSn23kxIsLsT83sWXY0vrPYZbNuWeY32htKG",
  "0toIkpTkRERbCIuAAAa5wSw7mWTbFw0etSYU4qvWpc8yYJWoTT2RaitYi25EefBt",
  "GP6NeDVQwnq12uyarDnQ6u+0qGhlKiUy2g3MkqzLLeWRbOIAAZLjbhsq/YFLl0ur",
  "Kolx0SV23SqilvW7EvLI0qLhQrZmXIQxm3sLr8rd60a5MVbwptYboLpv02n0yIbL",
  "JvGRkTzmeWaiz2ZAADdQ1zdtg1Ks43WZfTM2I3CoEaW0+wvW7K4byci1ciyyLhzM",
  "AAbGGu7lsKpVTHS1L9amxG4NFgSozrCtbsrinSMiNOzLIs+EwABzWsO33ca6PiNR",
  "qk3AW3EchVeObZn261l+L/zJPhPgIh7mKNlUzECyKha1WW42xMQWq6389lxJ5oWn",
  "lSZEYAA1JPwlxfuajtWfeOJlMk2qk0IkdpwDRNltI3kOLPZtyLPLfG+qbDj06nRq",
  "fEbJqPGZQy0gt5KEkRJL0ERAADUl74WXVGxBm35hddEKhVOqtIbq0OfHN6JLNBGS",
  "XDItpLIv/wC2mPewfw8q1qTKtcF03TLuO5KypJzHzzRHaSn5rbTe8ki49/e4gABs",
  "RRZl6RrvAqwajYFOuSPUpsSUurV+VVGzjkrJCHTLJJ6xF8ostuWwAAbFEfsQsMsZ",
  "rjxIpN2RLttBhNAkyHKO27BcNSEupJJk5kXyzyL17QABu61mq0xb0Fq4pUSVVkMk",
  "Ut6K2aGlucJpSe0iGE4xYay7uqFFue2q6q37soK1qp87sfZG1IWWS2nE8KFe/jAA",
  "HlWLhhdLmIUW/cTbnhV2rU1hbFKiwIxsxYhLLJbhEe01mWZenkGeYmUCRdWHlwW1",
  "Efajv1SnPRG3XSM0IUtBpIzy25bQABibmGC52jsxhhU5UZUpqiNwSlNko20PtoLU",
  "dLPbkSyI+PYO1o72FUsNsL4Fp1WdFnSozz61PRtbUUS3DUXziI88j2gAD//Z",
].join("");
const NAVY = "FF1E2448", GREY = "FF6B7080", ZEBRA = "FFFAFBFD", RED = "FF8A1F1F", GREEN = "FF2D5410";
const MONEY = '$#,##0.00;($#,##0.00);"-"', DFMT = "m/d/yyyy";

type SheetSpec = {
  name: string;               // tab name
  subtitle: string;           // grey line under the title
  head: string[];
  body: any[][];
  foot: any[] | null;
  widths: number[];
  moneyCols: number[];        // 0-based
  dateCols: number[];
  ynCols?: number[];          // Y/N/n/a coloured
  flagCol?: number;           // small red text
  idCols?: number[];          // job numbers etc.: left-aligned
};


async function buildStyledWorkbook(sheets: SheetSpec[], opts: { title: string; weekLabel: string; todayIso: string; source: string }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "KMI.Build"; wb.company = "KMI Construction LLC";
  const logoId = wb.addImage({ base64: LOGO_B64, extension: "jpeg" });
  const gen = (() => { const d = dateObj(opts.todayIso)!; return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`; })();
  const HEAD_ROW = 6;

  for (const s of sheets) {
    const n = s.head.length;
    const ws = wb.addWorksheet(s.name, {
      views: [{ state: "frozen", ySplit: HEAD_ROW, showGridLines: false }],
      pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 1 as any,
        margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.6, header: 0.3, footer: 0.3 }, printTitlesRow: `${HEAD_ROW}:${HEAD_ROW}` },
      headerFooter: { oddFooter: `&L&8KMI Construction LLC \u00b7 internal&C&8${opts.title} \u2014 ${s.name}&R&8Page &P of &N` },
    });
    ws.columns = s.widths.map((w) => ({ width: w }));

    // Title block: logo spans the first columns; text starts after ~130px.
    ws.addImage(logoId, { tl: { col: 0.1, row: 0.15 }, ext: { width: 104, height: 48 } });
    let px = 0, tc = 0;
    while (tc < n - 1 && px < 125) { px += (s.widths[tc] || 10) * 7 + 5; tc++; }
    const titleCol = tc + 1;                                   // 1-based
    ws.getRow(1).height = 24; ws.getRow(2).height = 16; ws.getRow(3).height = 14; ws.getRow(4).height = 6;
    const t = ws.getCell(1, titleCol); t.value = opts.title.toUpperCase(); t.font = { name: "Arial", size: 15, bold: true, color: { argb: "FF000000" } };
    t.alignment = { vertical: "middle" };
    const st = ws.getCell(2, titleCol); st.value = s.subtitle; st.font = { name: "Arial", size: 9, color: { argb: GREY } };
    const wk = ws.getCell(1, n); wk.value = `As of ${gen}`; wk.font = { name: "Arial", size: 10, bold: true }; wk.alignment = { horizontal: "right", vertical: "middle" };
    const co = ws.getCell(2, n); co.value = `KMI Construction LLC \u00b7 payroll week ${opts.weekLabel}`; co.font = { name: "Arial", size: 9, color: { argb: GREY } }; co.alignment = { horizontal: "right" };
    for (let c = 1; c <= n; c++) ws.getCell(3, c).border = { bottom: { style: "medium", color: { argb: NAVY } } };
    const src = ws.getCell(5, 1); src.value = opts.source; src.font = { name: "Arial", size: 8, italic: true, color: { argb: GREY } };

    // Column header
    const hr = ws.getRow(HEAD_ROW); hr.height = 30;
    s.head.forEach((h, i) => {
      const c = hr.getCell(i + 1); c.value = h;
      c.font = { name: "Arial", size: 9, bold: true, color: { argb: "FFFFFFFF" } };
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: NAVY } };
      c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
      c.border = { left: { style: "thin", color: { argb: "FF3A4478" } }, right: { style: "thin", color: { argb: "FF3A4478" } } };
    });

    // Body
    s.body.forEach((vals, ri) => {
      const row = ws.getRow(HEAD_ROW + 1 + ri);
      vals.forEach((v, ci) => {
        const c = row.getCell(ci + 1);
        c.value = v === "" ? null : v;
        c.font = { name: "Arial", size: 9 };
        c.border = { bottom: { style: "hair", color: { argb: "FFE2E4EA" } } };
        if (ri % 2) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: ZEBRA } };
        if (s.moneyCols.includes(ci)) c.numFmt = MONEY;
        if (s.dateCols.includes(ci) && v instanceof Date) { c.numFmt = DFMT; c.alignment = { horizontal: "center" }; }
        if (s.ynCols?.includes(ci)) {
          c.alignment = { horizontal: "center" };
          if (v === "N") c.font = { name: "Arial", size: 9, bold: true, color: { argb: RED } };
          else if (v === "Y") c.font = { name: "Arial", size: 9, bold: true, color: { argb: GREEN } };
          else c.font = { name: "Arial", size: 9, color: { argb: GREY } };
        }
        if (s.idCols?.includes(ci)) c.alignment = { horizontal: "left" };
        if (s.flagCol === ci && v) c.font = { name: "Arial", size: 8, color: { argb: "FFA32D2D" } };
      });
    });

    // Totals
    if (s.foot) {
      const row = ws.getRow(HEAD_ROW + 1 + s.body.length);
      for (let ci = 0; ci < n; ci++) {
        const v = s.foot[ci];
        const c = row.getCell(ci + 1);
        c.value = v === undefined || v === "" ? null : v;
        c.font = { name: "Arial", size: 9, bold: true };
        c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEEF1F8" } };
        c.border = { top: { style: "medium", color: { argb: NAVY } } };
        if (s.moneyCols.includes(ci)) c.numFmt = MONEY;
      }
    }
    ws.autoFilter = { from: { row: HEAD_ROW, column: 1 }, to: { row: HEAD_ROW + s.body.length, column: n } };
  }
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}

// ── Excel: same tabs and columns as the app's Rental Review export ─────────
async function buildWorkbook(rows: any[], jobNotes: Record<string, string>, todayIso: string, wkLabel: string, scopeLabel: string, payrollNote = "", older = "") {
  const source = (payrollNote ? payrollNote.toUpperCase() + "  " : "") + "Source: KMI.Build AP module (rental classes 5/60/9/7 + rental GL accounts, invoices dated last 60 days, not voided) + Foundation payroll sync. Payroll week " + wkLabel + "." + (older ? " " + older : "");
  const jobs = jobsOf(rows);
  const pT = jobs.reduce((a: number[], j: any) => { a[0] += j.n; a[1] += j.eq; a[2] += j.sc; return a; }, [0, 0, 0]);
  const dRows = rows.slice().sort(sortRows);
  const dSum = dRows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const vs = vendorsOf(rows);
  const vT = vs.reduce((a: number[], v: any) => { a[0] += v.n; a[1] += v.total; a[2] += v.nopay; return a; }, [0, 0, 0]);
  const sheets: SheetSpec[] = [
    { name: "Summary", subtitle: `Equipment & scaffold on rent by project \u2014 ${scopeLabel}`,
      head: ["Job #", "Project", "Invoices", "Equipment $", "Scaffold $", "Total $", "Payroll Prev Week", "Payroll Current Month", "Last Payroll Date", "Review Flag", "Project Status", "Notes / Next Step"],
      body: jobs.map((j: any) => {
        const flag = (j.pw === false && j.cm === false) ? "No payroll \u2014 review" : (j.pw === false ? "No payroll last week" : "");
        return [Number(j.job_no) || j.job_no || "Shop / Overhead", j.project, j.n, j.eq, j.sc, j.eq + j.sc, yn(j.pw), yn(j.cm),
          j.pw === null ? "n/a" : (j.last ? dateObj(j.last) : "None (120 days)"), flag, j.status || "", jobNotes[j.job_no] || ""];
      }),
      foot: ["TOTAL", "", pT[0], pT[1], pT[2], pT[1] + pT[2]], widths: [15, 38, 9, 13, 13, 14, 10, 10, 13, 22, 20, 38],
      moneyCols: [3, 4, 5], dateCols: [8], ynCols: [6, 7], flagCol: 9, idCols: [0] },
    { name: "Detail", subtitle: `Invoice detail \u2014 ${scopeLabel}`,
      head: ["Vendor", "Job #", "Project", "Type", "Cost Class", "Eq #", "Eq Description", "Invoice #", "Invoice Date", "Rental Start", "Rental End", "Days on Rent", "New This Week", "Amount", "AP Status", "Payroll Prev Week", "Payroll Current Month", "Project Status", "Action", "Flags", "Notes"],
      body: dRows.map((r) => [r.vendor, Number(r.job_no) || r.job_no || "Shop", r.project, r.rental_type, r.cost_class, r.eq_no || "", r.eq_desc || "", r.invoice_no,
        dateObj(r.invoice_date), dateObj(r.rental_start) || "", dateObj(r.rental_end) || "", r.days_on_rent != null ? r.days_on_rent : "",
        r._new ? "Y" : "", Number(r.amount) || 0, r.ap_status || "", yn(r.payroll_prev_week), yn(r.payroll_current_month),
        r.project_status || "", r.action || "", flags(r).join("; "), r.notes || ""]),
      foot: ["TOTAL", "", "", "", "", "", "", dRows.length + " rows", "", "", "", "", "", dSum],
      widths: [30, 9, 32, 11, 18, 10, 14, 15, 11, 11, 11, 9, 8, 13, 10, 10, 10, 18, 15, 36, 30],
      moneyCols: [13], dateCols: [8, 9, 10], ynCols: [15, 16], flagCol: 19, idCols: [1, 7] },
    { name: "Vendor Totals", subtitle: `Rental dollars by vendor \u2014 ${scopeLabel}`,
      head: ["Vendor", "Type", "Invoices", "# of Jobs", "Total $", "Amount on No-Payroll Jobs"],
      body: vs.map((v: any) => [v.vendor, v.type, v.n, v.nj, v.total, v.nopay]),
      foot: ["TOTAL", "", vT[0], "", vT[1], vT[2]], widths: [38, 14, 10, 10, 15, 22], moneyCols: [4, 5], dateCols: [] },
  ];
  return await buildStyledWorkbook(sheets, { title: "Rental Review", weekLabel: wkLabel, todayIso, source });
}

// ── Email body ──────────────────────────────────────────────────────────────
function buildEmail(rows: any[], scopeLabel: string, todayIso: string, wkLabel: string, fileName: string, payrollNote = "", older = "") {
  const in7 = addDays(todayIso, 7);
  let total = 0, npAmt = 0; const invs: Record<string, 1> = {}, jobs: Record<string, 1> = {}, npJobs: Record<string, 1> = {};
  for (const r of rows) {
    total += Number(r.amount) || 0; invs[r.invoice_id] = 1; jobs[r.job_no] = 1;
    if (r.payroll_prev_week === false) { npAmt += Number(r.amount) || 0; npJobs[r.job_no] = 1; }
  }
  const nopay  = rows.filter((r) => r.payroll_prev_week === false).sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0));
  const ending = rows.filter((r) => r.rental_end && r.rental_end >= todayIso && r.rental_end <= in7).sort((a, b) => String(a.rental_end).localeCompare(String(b.rental_end)));
  const review = rows.filter(isReview).sort(sortRows);
  const fresh  = rows.filter((r) => r._new).sort(sortRows);
  const newAmt = fresh.reduce((s, r) => s + (Number(r.amount) || 0), 0);

  const th = (t: string, right = false) => `<th style="padding:6px 5px;text-align:${right ? "right" : "left"};font-weight:700">${t}</th>`;
  const td = (v: string, extra = "") => `<td style="padding:6px 5px;vertical-align:top;${extra}">${v}</td>`;
  function table(list: any[]) {
    const shown = list.slice(0, SECTION_MAX);
    const body = shown.map((r) =>
      `<tr style="border-top:1px solid #eee">` +
      td(esc(r.vendor)) + td(esc(r.job_no || "Shop")) + td(esc(r.project)) + td(esc(r.eq_no || "\u2014")) +
      td(esc(fmtDate(r.rental_start) || "\u2014"), "white-space:nowrap") + td(esc(fmtDate(r.rental_end) || "\u2014"), "white-space:nowrap") +
      td(r.days_on_rent != null ? String(r.days_on_rent) : "\u2014") + td(esc(money(r.amount)), "text-align:right;white-space:nowrap") +
      td(yn(r.payroll_prev_week), "text-align:center;font-weight:700;color:" + (r.payroll_prev_week === false ? "#8a1f1f" : "#2d5410")) +
      td(yn(r.payroll_current_month), "text-align:center;font-weight:700;color:" + (r.payroll_current_month === false ? "#8a1f1f" : "#2d5410")) +
      td(esc(r.project_status || r.action || "\u2014")) + `</tr>`).join("");
    return `<table style="border-collapse:collapse;width:100%;font-size:11px">` +
      `<thead><tr style="background:#1E2448;color:#fff">${th("Vendor")}${th("Job #")}${th("Project")}${th("Eq #")}${th("Start")}${th("End")}${th("Days")}${th("Amount", true)}${th("PR Wk")}${th("PR Mo")}${th("Status")}</tr></thead>` +
      `<tbody>${body}</tbody></table>` +
      (list.length > shown.length ? `<div style="font-size:11px;color:#555;padding:6px 0 0">+ ${list.length - shown.length} more in the attached file.</div>` : "");
  }
  function section(title: string, color: string, note: string, list: any[], emptyText: string) {
    return `<div style="padding:18px 22px 6px"><div style="font-size:13px;font-weight:700;color:${color};text-transform:uppercase;letter-spacing:.5px">${title} (${list.length})</div>` +
      (note ? `<div style="font-size:11px;color:#555;margin-top:2px">${note}</div>` : "") + `</div>` +
      `<div style="padding:0 22px">${list.length ? table(list) : `<div style="font-size:12px;color:#555;padding:4px 0">${emptyText}</div>`}</div>`;
  }
  const card = (label: string, val: string, note: string, color: string, last = false) =>
    `<td style="padding:12px 14px;${last ? "" : "border-right:1px solid #e5e7ee;"}vertical-align:top"><div style="font-size:10px;color:#555;text-transform:uppercase;letter-spacing:.5px">${label}</div>` +
    `<div style="font-size:19px;font-weight:700;margin-top:4px;color:${color}">${val}</div><div style="font-size:10px;color:#555">${note}</div></td>`;

  const html =
    `<div style="background:#eef0f4;padding:20px 0;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">` +
    `<div style="max-width:680px;margin:0 auto;background:#fff;border:1px solid #dde0e8">` +
    `<div style="background:#1E2448;padding:16px 22px"><div style="font-size:18px;font-weight:700;color:#fff">Rental Review</div>` +
    `<div style="font-size:12px;color:#C4C9DF;margin-top:3px">${esc(fmtDate(todayIso))} \u00b7 payroll week ${esc(wkLabel)} \u00b7 ${esc(scopeLabel)}</div></div>` +
    `<table style="width:100%;border-collapse:collapse;border-bottom:1px solid #e5e7ee"><tr>` +
      card("On rent", money0(total), `${Object.keys(invs).length} inv \u00b7 ${Object.keys(jobs).length} jobs`, "#1a1a1a") +
      card("No payroll last wk", money0(npAmt), `${Object.keys(npJobs).length} jobs`, "#A32D2D") +
      card("Ends \u2264 7 days", String(ending.length), "call off or renew", "#7a5f1f") +
      card("New this week", String(fresh.length), money0(newAmt), "#1a1a1a", true) +
    `</tr></table>` +
    (payrollNote ? `<div style="margin:14px 22px 0;background:#FFF3D6;border:1px solid #E8C66A;color:#6b4e00;padding:10px 12px;font-size:12px;font-weight:700">${esc(payrollNote)}</div>` : "") +
    section("Needs attention \u2014 no payroll last week", "#A32D2D", `Rentals billing to jobs with no payroll posted ${esc(wkLabel)}.`, nopay, "None \u2014 every job with rentals had payroll last week.") +
    section("Rental period ends in the next 7 days", "#7a5f1f", "", ending, "Nothing ending in the next 7 days.") +
    section("Rental period needs review", "#3A4478", "Couldn\u2019t be read from the invoice, or failed the date checks. AP to confirm.", review, "None.") +
    section("New this week", "#1E2448", "", fresh, "No new rental invoices since the last report.") +
    `<div style="margin:22px 22px 0;background:#f4f5f8;border:1px solid #dde0e8;padding:12px 14px;font-size:12px;line-height:1.6">` +
      `<b>Attached:</b> ${esc(fileName)} \u2014 By Project, Detail (all ${rows.length} rows, every column), Vendor Totals<br>` +
      (older ? `${esc(older)} Rental Review can show them.<br>` : "") +
      `<a href="${APP_URL}/#rental-review" style="color:#2A3260">Open Rental Review in KMI.Build</a> to set Project Status and Action \u2014 they carry into next week\u2019s report.</div>` +
    `<div style="padding:16px 22px 22px;font-size:10.5px;color:#555;line-height:1.6">Amount is the rental portion of each invoice only. Rental periods are read from each vendor\u2019s invoice. PR Wk / PR Mo = payroll posted in Foundation for that job last week / this month (n/a for Shop / Overhead). Voided invoices excluded; credits show as negatives.<br>Sent automatically each week from KMI.Build: Wednesday afternoon once payroll posts, Thursday 9 AM at the latest.</div>` +
    `</div></div>`;

  const line = (r: any) => `  - ${r.vendor} | ${r.job_no || "Shop"} ${r.project} | ${fmtDate(r.rental_start) || "?"}-${fmtDate(r.rental_end) || "?"} | ${money(r.amount)}`;
  const text = [
    `Rental Review \u2014 ${fmtDate(todayIso)} (${scopeLabel})`,
    ...(payrollNote ? ["", "*** " + payrollNote + " ***"] : []),
    `On rent: ${money0(total)} (${Object.keys(invs).length} invoices, ${Object.keys(jobs).length} jobs). No payroll last week: ${money0(npAmt)} on ${Object.keys(npJobs).length} jobs.`,
    "", `NO PAYROLL LAST WEEK (${nopay.length})`, ...nopay.slice(0, SECTION_MAX).map(line),
    "", `ENDS IN 7 DAYS (${ending.length})`, ...ending.slice(0, SECTION_MAX).map(line),
    "", `PERIOD NEEDS REVIEW (${review.length})`, ...review.slice(0, SECTION_MAX).map(line),
    "", `NEW THIS WEEK (${fresh.length})`, ...fresh.slice(0, SECTION_MAX).map(line),
    "", `Full detail is in the attached ${fileName}.`, ...(older ? [`${older} Rental Review can show them.`] : []), `Rental Review: ${APP_URL}/#rental-review`,
  ].join("\n");

  return { html, text, counts: { rows: rows.length, total: Math.round(total * 100) / 100, nopay: nopay.length, ending: ending.length, review: review.length, fresh: fresh.length } };
}

// ── recipients & scope ──────────────────────────────────────────────────────
const isOffice = (role: string) => /admin|account/i.test(role);
const isField  = (role: string) => /project manager|superintendent/i.test(role);

function scopeFor(user: any, rows: any[], projects: any[]) {
  const role = String(user.role || "");
  if (isOffice(role)) return { rows, label: "all jobs" };
  const mine = new Set(projects
    .filter((p) => Array.isArray(p.kmi_assignments) && p.kmi_assignments.some((a: any) => String(a?.userId) === String(user.id)))
    .map((p) => String(p.id)));
  return { rows: rows.filter((r) => r.project_id && mine.has(String(r.project_id))), label: "your jobs" };
}

async function sendMail(to: string, subject: string, html: string, text: string, fileName: string, b64: string, relatedId: string) {
  const r = await fetch(`${SUPABASE_URL}/functions/v1/send-email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
    body: JSON.stringify({ to, subject, html, text, attachments: [{ filename: fileName, content: b64 }],
      flowType: "rental_weekly", relatedEntityType: "rental_report", relatedEntityId: relatedId }),
  });
  return r.ok ? null : `${r.status} ${(await r.text()).slice(0, 200)}`;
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

// Matches 'rental-review' in the app's permission table.
const RENTAL_ROLES = ["Admin", "Project Manager", "Project Coordinator", "Accounting", "Superintendent"];

// ── main ────────────────────────────────────────────────────────────────────
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let person: Person | null = null;
  if (!isServerJob(req)) {
    const who = await signedInPerson(req);
    if (!who.ok) {
      console.warn(`[rental-weekly-report] refused ${who.status}: ${who.error}`);
      return json({ ok: false, error: who.error }, who.status);
    }
    if (!RENTAL_ROLES.includes(who.person.role)) {
      return json({ ok: false, error: "Your KMI.Build role does not include Rental Review." }, 403);
    }
    person = who.person;
  }
  const url = new URL(req.url);
  const dry = url.searchParams.get("dry") === "1";
  const force = url.searchParams.get("force") === "1";
  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }
  const preview = body?.mode === "preview";
  const exportMode = body?.mode === "export";
  const now = chicagoNow();
  if (person && !preview && !exportMode) {
    return json({ ok: false, error: "Only the weekly job can send this report to everyone." }, 403);
  }

  try {
    let previewEmail: string | null = null;
    if (exportMode) {
      // The app's Export to Excel: the full report (what the page shows) for anyone who can open the page.
      if (!person) return json({ ok: false, error: "Sign in required" }, 401);
      const everyX = await restAll("kmi_rental_report_rows?select=*");
      const withOlder = body?.older === true;                       // the page is showing older invoices too
      const rowsX = withOlder ? everyX : everyX.filter((r) => !isOlder(r));
      for (const r of rowsX) r._new = !!r.new_this_week;
      const notesX = await rest("kmi_rental_actions?select=rental_key,notes&rental_key=like.job:*");
      const jn: Record<string, string> = {};
      for (const n of notesX || []) jn[String(n.rental_key).slice(4)] = n.notes || "";
      const wk = everyX.length ? `${fmtDate(everyX[0].payroll_week_start)} \u2013 ${fmtDate(everyX[0].payroll_week_end)}` : "";
      const x = await buildWorkbook(rowsX, jn, now.date, wk, "all jobs", payrollNoteFor(await payrollStatus(), wk),
        withOlder ? "Older invoices included." : olderNote(everyX));
      return json({ ok: true, fileName: `KMI_Rental_Review_${now.date}.xlsx`, base64: bytesToBase64(x), rows: rowsX.length });
    }
    if (preview) {
      if (!person) return json({ ok: false, error: "Sign in required" }, 401);
      previewEmail = person.email.toLowerCase();
    }
    const scheduled = !preview && !force && !dry;
    const inWait = (now.dow === WAIT_FROM_DOW && now.hour >= WAIT_FROM_HOUR) ||
                   (now.dow === BACKSTOP_DOW && now.hour < BACKSTOP_HOUR);        // Wed 3 PM to Thu 9 AM
    const atBackstop = now.dow === BACKSTOP_DOW && now.hour >= BACKSTOP_HOUR && now.hour <= BACKSTOP_LAST_HOUR;
    if (scheduled && !inWait && !atBackstop) {
      return json({ skipped: "outside send window", central: now });
    }
    // One send per week, keyed to that week's Wednesday (Wed or Thu delivery).
    const weekKey = now.dow === 4 ? addDays(now.date, -1) : now.date;

    // Read the report first: the claim below moves "last send", and "new this week" is measured from it.
    const sends = await rest(`kmi_rental_report_sends?select=send_date,window_end,status&status=in.(sent,partial)&order=window_end.desc&limit=1`);
    if (scheduled && sends && sends[0] && sends[0].send_date === weekKey) {
      return json({ skipped: "already sent this week", week: weekKey });          // the claim below is still the lock
    }
    const pay = await payrollStatus();
    if (scheduled && !atBackstop && pay.posted !== true) {
      return json({ skipped: pay.posted === false ? "waiting for last week's payroll" : "payroll check failed; trying again next hour", central: now, payroll: pay });
    }
    const windowStart = sends && sends[0] ? sends[0].window_end : new Date(Date.now() - 7 * 86400000).toISOString();
    const windowEnd = new Date().toISOString();

    const every = await restAll("kmi_rental_report_rows?select=*");
    const rows = every.filter((r) => !isOlder(r));
    for (const r of rows) r._new = !!r.new_this_week;
    const notes = await rest("kmi_rental_actions?select=rental_key,notes&rental_key=like.job:*");
    const jobNotes: Record<string, string> = {};
    for (const n of notes || []) jobNotes[String(n.rental_key).slice(4)] = n.notes || "";
    const projects = await restAll("kmi_projects?select=id,number,kmi_assignments");
    const users = await rest("kmi_users?select=id,first_name,last_name,email,role,status");

    const wkLabel = every.length ? `${fmtDate(every[0].payroll_week_start)} \u2013 ${fmtDate(every[0].payroll_week_end)}` : "";
    const payrollNote = payrollNoteFor(pay, wkLabel);
    const fileName = `KMI_Rental_Review_${now.date}.xlsx`;

    let recipients = (users || []).filter((u: any) =>
      (u.status || "active") !== "inactive" && u.email && String(u.email).includes("@") &&
      (isOffice(String(u.role || "")) || isField(String(u.role || ""))));
    if (preview) {
      // Their own row, so a preview can never fall back to somebody else's view.
      recipients = (users || []).filter((u: any) => String(u.id) === String(person!.id) && u.email);
    }
    if (!recipients.length) return json({ ok: false, error: "No active Admin, Accounting, Project Manager or Superintendent with an email address." }, 500);

    const plan: any[] = recipients.map((u: any) => {
      const sc = scopeFor(u, rows, projects);
      return { user: u, rows: sc.rows, label: sc.label, older: olderNote(scopeFor(u, every, projects).rows) };
    });

    if (dry) {
      return json({ dryRun: true, central: now, payroll: pay, windowStart, rows: rows.length,
        recipients: plan.map((p: any) => ({ email: p.user.email, role: p.user.role, scope: p.label, rows: p.rows.length, older: p.older,
          total: Math.round(p.rows.reduce((s: number, r: any) => s + (Number(r.amount) || 0), 0) * 100) / 100 })) });
    }

    // ── claim (scheduled / forced sends only) ──
    let claimId: number | null = null;
    if (!preview) {
      try {
        const ins = await rest("kmi_rental_report_sends", {
          method: "POST", headers: { Prefer: "return=representation" },
          body: JSON.stringify({ send_date: weekKey, window_start: windowStart, window_end: windowEnd, status: "partial",
            recipients: plan.length, row_count: rows.length,
            total_amount: Math.round(rows.reduce((s: number, r: any) => s + (Number(r.amount) || 0), 0) * 100) / 100,
            created_by: "cron" }),
        });
        claimId = ins && ins[0] ? ins[0].id : null;
      } catch (e: any) {
        if (e.status === 409) return json({ skipped: "already sent this week", week: weekKey });
        throw e;
      }
    }

    // ── compose & send, one email per recipient (each with their own scope) ──
    let sent = 0; const failed: string[] = []; const detail: any[] = [];
    for (const p of plan) {
      const mail = buildEmail(p.rows, p.label, now.date, wkLabel, fileName, payrollNote, p.older);
      const xlsx = await buildWorkbook(p.rows, jobNotes, now.date, wkLabel, p.label, payrollNote, p.older);
      const subject = (preview ? "[Preview] " : "") +
        `Rental Review \u2014 ${fmtDate(now.date)} \u00b7 ${money0(mail.counts.total)} on rent` +
        (mail.counts.nopay ? ` \u00b7 ${mail.counts.nopay} with no payroll` : "");
      const err = await sendMail(p.user.email, subject, mail.html, mail.text, fileName, bytesToBase64(xlsx), now.date);
      if (err) failed.push(`${p.user.email}: ${err}`); else sent++;
      detail.push({ email: p.user.email, scope: p.label, rows: mail.counts.rows });
    }

    if (preview) {
      await rest("kmi_rental_report_sends", { method: "POST", body: JSON.stringify({
        send_date: now.date, window_start: windowStart, window_end: windowStart, status: "preview", recipients: sent,
        row_count: rows.length, error: failed.join("; ") || null, created_by: previewEmail }) }).catch(() => null);
    } else if (claimId != null) {
      await rest(`kmi_rental_report_sends?id=eq.${claimId}`, { method: "PATCH", body: JSON.stringify({
        status: failed.length === 0 ? "sent" : (sent ? "partial" : "failed"), recipients: sent, error: failed.join("; ") || null }) });
    }

    return json({ ok: failed.length === 0, preview, date: now.date, payrollPosted: pay.posted, sent, failed, detail });
  } catch (e) {
    return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
