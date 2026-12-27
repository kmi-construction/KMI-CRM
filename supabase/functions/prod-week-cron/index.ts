// ═══════════════════════════════════════════════════════════════════════════
// supabase/functions/prod-week-cron/index.ts
// Weekly production reminder (Tuesday) and escalation (Wednesday 8 AM Central).
// Productivity P6 / MP4.
//
// SCHEDULING
//   pg_cron runs this hourly in UTC. Central time and the send window are
//   decided here, not in the schedule, so DST needs no maintenance —
//   America/Chicago is resolved at run time.
//
// IDEMPOTENCY
//   kmi_prod_week_claim_nudge() is the guard: the (week_start, kind) primary
//   key means only the caller whose INSERT landed gets true. Waking twice in
//   the same hour, or a retry after a partial failure, cannot double-send.
//
// WHAT IT DOES NOT DO
//   No earned-value math. Variance and MDU rates are computed by
//   _prodTrackingCompute() in the browser; duplicating them here would put
//   the same calculation in two languages. This function reports only what
//   the database knows on its own: entries present, hours logged, approval
//   state. The email links to the review screen for everything else.
//
// WHO MAY CALL (FNGATE1, Dec 2026)
//   Server jobs only, ?force and ?dry included. A scheduled job must send the
//   x-cron-secret header, as credential-alerts does. Everyone else gets 401.
// ═══════════════════════════════════════════════════════════════════════════

import { createClient } from "npm:@supabase/supabase-js@2.106.0";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const APP_URL      = Deno.env.get("KMI_APP_URL") ?? "https://kmi.build";

// Send windows, Central time. Tuesday nudge lands before the day starts;
// Wednesday escalation at 8 AM per decision D4.
const REMINDER_DOW = 2, REMINDER_HOUR = 7;
const ESCALATE_DOW = 3, ESCALATE_HOUR = 8;

type Row = {
  project_id: string; job_number: string; job_name: string;
  has_entries: boolean; hours: number; status: string;
  no_work: boolean; distributed: boolean;
};

// Wall-clock parts in Chicago, whatever the server's own zone is.
function chicagoNow() {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    weekday: "short", hour: "numeric", hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
  });
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date())) p[part.type] = part.value;
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday);
  return {
    dow,
    hour: parseInt(p.hour, 10) % 24,
    date: `${p.year}-${p.month}-${p.day}`,
  };
}

// Sunday of the last complete Sun–Sat week, relative to a Chicago date.
function prevWeekStart(isoDate: string) {
  const d = new Date(isoDate + "T12:00:00Z");
  const sunday = new Date(d);
  sunday.setUTCDate(d.getUTCDate() - d.getUTCDay() - 7);
  return sunday.toISOString().slice(0, 10);
}

function fmtRange(startIso: string) {
  const a = new Date(startIso + "T12:00:00Z");
  const b = new Date(a); b.setUTCDate(a.getUTCDate() + 6);
  const o: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", timeZone: "UTC" };
  return `${a.toLocaleDateString("en-US", o)} \u2013 ${b.toLocaleDateString("en-US", o)}`;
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

Deno.serve(async (req) => {
  if (!isServerJob(req)) {
    console.warn("[prod-week-cron] refused: not a server job");
    return json({ error: "Not allowed." }, 401);
  }
  const sb = createClient(SUPABASE_URL, SERVICE_KEY);
  const url = new URL(req.url);
  const force = url.searchParams.get("force");        // 'reminder' | 'escalation', for testing
  const dry   = url.searchParams.get("dry") === "1";  // compose but do not send or claim

  const now = chicagoNow();
  let kind: "reminder" | "escalation" | null = null;
  if (force === "reminder" || force === "escalation") kind = force;
  else if (now.dow === REMINDER_DOW && now.hour === REMINDER_HOUR) kind = "reminder";
  else if (now.dow === ESCALATE_DOW && now.hour === ESCALATE_HOUR) kind = "escalation";

  if (!kind) {
    return json({ skipped: "outside send window", central: now });
  }

  const weekStart = prevWeekStart(now.date);
  const label = fmtRange(weekStart);

  // ── week state ───────────────────────────────────────────────────────────
  const { data, error } = await sb.rpc("kmi_prod_week_status", { p_week_start: weekStart });
  if (error) return json({ error: `status rpc failed: ${error.message}` }, 500);
  const rows = (data ?? []) as Row[];
  if (!rows.length) return json({ skipped: "no active jobs tracking production", weekStart });

  const open     = rows.filter((r) => r.status !== "approved");
  const blocked  = open.filter((r) => !r.has_entries);
  const ready    = open.filter((r) => r.has_entries);
  const approved = rows.filter((r) => r.status === "approved");
  const sentOut  = rows.some((r) => r.distributed);

  // Nothing to chase, and on Wednesday nothing to escalate.
  if (!open.length && sentOut) {
    return json({ skipped: "week already approved and distributed", weekStart });
  }
  if (!open.length && kind === "reminder") {
    return json({ skipped: "every job already approved", weekStart });
  }

  // ── recipients: Admins ───────────────────────────────────────────────────
  const { data: users, error: uErr } = await sb
    .from("kmi_users")
    .select("id, first_name, last_name, email, role, status")
    .neq("status", "inactive");
  if (uErr) return json({ error: `user lookup failed: ${uErr.message}` }, 500);

  const admins = (users ?? []).filter(
    (u: any) => /admin/i.test(String(u.role ?? "")) && u.email && String(u.email).includes("@"),
  );
  if (!admins.length) return json({ error: "no active Admin with an email address" }, 500);

  // ── body ─────────────────────────────────────────────────────────────────
  const line = (r: Row) =>
    `  · ${r.job_number} ${r.job_name}` +
    (!r.has_entries ? "   — NOTHING ENTERED" : `   ${Number(r.hours).toLocaleString()} hrs`);

  const urgent = kind === "escalation";
  const subject = urgent
    ? `ESCALATION: production for ${label} is still unapproved`
    : `Production review due — week of ${label}`;

  const parts: string[] = [];
  parts.push(
    urgent
      ? `The production packet for ${label} has not gone out. ${open.length} of ${rows.length} jobs are still unapproved.`
      : `Production for ${label} is ready for review. ${open.length} of ${rows.length} jobs still need approval.`,
  );
  parts.push("");

  if (blocked.length) {
    parts.push(`NOTHING ENTERED (${blocked.length}) — these cannot be approved until someone`);
    parts.push(`says whether the crew missed their entries or the job stood down:`);
    parts.push(...blocked.map(line));
    parts.push("");
  }
  if (ready.length) {
    parts.push(`AWAITING APPROVAL (${ready.length}):`);
    parts.push(...ready.map(line));
    parts.push("");
  }
  if (approved.length) {
    parts.push(`Already approved: ${approved.length} job${approved.length === 1 ? "" : "s"}.`);
    parts.push("");
  }
  if (urgent) {
    parts.push(
      "The packet can still be sent. Jobs left unapproved ship stamped UNAPPROVED " +
      "rather than holding up everyone else's report.",
    );
    parts.push("");
  }
  parts.push(`Review and approve: ${APP_URL}/#prod-review`);
  parts.push("");
  parts.push("Rate and variance figures are on the review screen; this message only");
  parts.push("reports what was entered and what has been approved.");
  parts.push("");
  parts.push("KMI Construction LLC");
  const body = parts.join("\n");

  if (dry) return json({ dryRun: true, kind, weekStart, subject, body, admins: admins.map((a: any) => a.email) });

  // ── claim before sending ─────────────────────────────────────────────────
  // Claiming first means a crash mid-send cannot produce a second full round
  // of emails on the next wake-up. Losing one nudge beats sending it twice.
  const { data: claimed, error: cErr } = await sb.rpc("kmi_prod_week_claim_nudge", {
    p_week_start: weekStart,
    p_kind: kind,
    p_recipients: admins.length,
    p_detail: `${open.length} open / ${rows.length} jobs`,
  });
  if (cErr) return json({ error: `claim failed: ${cErr.message}` }, 500);
  if (!claimed) return json({ skipped: "already sent", kind, weekStart });

  // ── send ─────────────────────────────────────────────────────────────────
  let sent = 0;
  const failed: string[] = [];
  for (const a of admins) {
    try {
      const resp = await fetch(`${SUPABASE_URL}/functions/v1/send-email`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: SERVICE_KEY,
          Authorization: `Bearer ${SERVICE_KEY}`,
        },
        body: JSON.stringify({
          to: a.email,
          subject,
          text: body,
          flowType: kind === "escalation" ? "prod_week_escalation" : "prod_week_reminder",
          relatedEntityType: "prod_week",
          relatedEntityId: weekStart,
        }),
      });
      if (resp.ok) sent++;
      else failed.push(`${a.email} (${resp.status})`);
    } catch (e) {
      failed.push(`${a.email} (${e instanceof Error ? e.message : "threw"})`);
    }
  }

  return json({ kind, weekStart, jobs: rows.length, open: open.length, blocked: blocked.length, sent, failed });
});

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}