// supabase/functions/send-email/index.ts
// MAILGATE1 (Dec 2026): checks who is calling before anything is sent.
//
//   1. KMI's own server jobs (T&M reminders, AP reminders, rental report,
//      production week, RFQ portal) identify themselves with a server key.
//      They may send as notifications@kmi.build or a KMI address, as before.
//   2. A person signed in to KMI.Build with an active kmi_users row. They may
//      send as notifications@kmi.build or as themselves, never as someone else.
//      The name on the email and the "sent by" in the Email Log come from
//      their kmi_users row, not from what the browser says.
//   3. Everyone else gets 401. The public key in the site's code is not enough.
//
// Deploy WITHOUT the platform's JWT check, because the server jobs do not send
// a user token:  supabase functions deploy send-email --no-verify-jwt
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2.106.0";

const ALLOWED_DOMAINS = ['kmi-construction.com', 'kmi.build'];
const SYSTEM_FROM = 'notifications@kmi.build';
const SYSTEM_NAME = 'KMI Construction';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

interface SendEmailRequest {
  to: string | string[];
  from?: string;
  fromName?: string;
  replyTo?: string;
  cc?: string | string[];
  bcc?: string | string[];
  subject: string;
  text?: string;
  html?: string;
  attachments?: Array<{ filename: string; content: string }>;
  sentBy?: number;        // server jobs only; for a person it comes from their sign-in
  sentByEmail?: string;   // same
  flowType: string;       // label for the Email Log
  relatedEntityType?: string;
  relatedEntityId?: string;
}

// Normalize a string | string[] | undefined input to a clean string[].
// Filters out empty strings and non-string entries defensively.
function toEmailArray(v: unknown): string[] {
  if (!v) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr
    .filter((s): s is string => typeof s === 'string')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// ── Who is calling? ──────────────────────────────────────────────────────
interface Person { id: number; email: string; name: string }
type Caller =
  | { kind: 'server' }
  | { kind: 'person'; person: Person }
  | { kind: 'refused'; status: number; error: string };

// The project has two working server keys: the newer secret key Supabase gives
// every function, and the older one saved as SERVICE_ROLE_KEY, which the T&M
// reminder job uses. Both must be accepted or those reminders stop.
function serverKeys(): string[] {
  const keys = [
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'),
    Deno.env.get('SERVICE_ROLE_KEY'),
  ];
  try {
    keys.push(...Object.values(JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}')) as string[]);
  } catch { /* not set or not JSON: the two above still work */ }
  const publicKey = Deno.env.get('SUPABASE_ANON_KEY');
  return keys.filter((k): k is string =>
    typeof k === 'string' && k.length >= 32 && k !== publicKey && !k.startsWith('sb_publishable_'));
}

// Compares without stopping at the first wrong character.
function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function whoIsCalling(req: Request, supabase: SupabaseClient): Promise<Caller> {
  const apikey = (req.headers.get('apikey') || '').trim();
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();

  if (serverKeys().some((k) => sameSecret(apikey, k) || sameSecret(bearer, k))) {
    return { kind: 'server' };
  }

  // A sign-in token has three parts. The public keys are refused here or by getUser.
  if (bearer.split('.').length !== 3) {
    return { kind: 'refused', status: 401, error: 'Sign in to KMI.Build to send email.' };
  }
  const { data, error } = await supabase.auth.getUser(bearer);
  if (error || !data?.user) {
    const st = Number((error as { status?: number } | null)?.status) || 0;
    if (error && (st === 0 || st >= 500 || st === 429) && error.name !== 'AuthSessionMissingError') {
      return { kind: 'refused', status: 503, error: 'Could not check your sign-in just now. The email was not sent. Try again in a minute.' };
    }
    return { kind: 'refused', status: 401, error: 'Your sign-in has expired. The email was not sent. Refresh the page, sign in again and resend.' };
  }

  // Same people as kmi_is_active_user() in the database lets in.
  const { data: row, error: rowErr } = await supabase
    .from('kmi_users')
    .select('id, email, first_name, last_name, status')
    .eq('auth_user_id', data.user.id)
    .maybeSingle();
  if (rowErr) {
    return { kind: 'refused', status: 503, error: 'Could not check your sign-in just now. The email was not sent. Try again in a minute.' };
  }
  if (!row || /^(inactive|disabled|deleted|archived)$/i.test(String(row.status ?? ''))) {
    return { kind: 'refused', status: 403, error: 'Your KMI.Build account is not active, so it cannot send email.' };
  }
  return {
    kind: 'person',
    person: {
      id: row.id,
      email: String(row.email || '').trim().toLowerCase(),
      name: cleanName([row.first_name, row.last_name].filter(Boolean).join(' ')),
    },
  };
}

// A display name must not be able to carry a second address or a new header.
function cleanName(v: unknown): string {
  return String(v ?? '').replace(/[<>",;:@\\\[\]\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
      { auth: { persistSession: false, autoRefreshToken: false } },
    );

    const caller = await whoIsCalling(req, supabase);
    if (caller.kind === 'refused') {
      console.warn(`[send-email] refused ${caller.status}: ${caller.error}`);
      return jsonResponse({ error: caller.error }, caller.status);
    }

    const body: SendEmailRequest = await req.json();

    // Normalize recipient fields to arrays up front. Everything downstream
    // (Resend payload, test-mode redirect, audit log) reads from these.
    const toArr  = toEmailArray(body.to);
    const ccArr  = toEmailArray(body.cc);
    const bccArr = toEmailArray(body.bcc);

    if (toArr.length === 0 || !body.subject || !body.flowType) {
      return jsonResponse({ error: 'Missing required fields: to, subject, flowType' }, 400);
    }

    // From: the system address unless the caller asks for another one.
    const fromAddress = String(body.from || SYSTEM_FROM).trim().toLowerCase();
    const fromParts = fromAddress.split('@');
    const fromDomain = fromParts[1] || '';

    if (fromParts.length !== 2 || !/^[a-z0-9._%+'-]+$/.test(fromParts[0]) || !ALLOWED_DOMAINS.includes(fromDomain)) {
      return jsonResponse({ error: `From domain "${fromDomain}" is not allowed` }, 400);
    }

    // Proposals must come from kmi-construction.com (send-as-user rule)
    if (body.flowType === 'proposal' && fromDomain !== 'kmi-construction.com') {
      return jsonResponse(
        { error: 'Proposals must be sent from a kmi-construction.com address' },
        400
      );
    }

    let fromName = cleanName(body.fromName) || SYSTEM_NAME;
    let replyTo: string | null = body.replyTo || null;
    let sentBy: number | null = body.sentBy || null;
    let sentByEmail: string | null = body.sentByEmail || null;

    if (caller.kind === 'person') {
      const me = caller.person;
      if (fromAddress !== SYSTEM_FROM && fromAddress !== me.email) {
        return jsonResponse({ error: 'You can only send email from your own address.' }, 403);
      }
      if (replyTo && String(replyTo).trim().toLowerCase() !== me.email) {
        return jsonResponse({ error: 'Replies can only go to your own address.' }, 403);
      }
      replyTo = replyTo ? me.email : null;
      // Name: their own, with the "(KMI Construction)" ending the T&M emails use.
      if (fromAddress === SYSTEM_FROM || !me.name) fromName = SYSTEM_NAME;
      else fromName = /\(KMI Construction\)$/.test(fromName) ? `${me.name} (KMI Construction)` : me.name;
      // The Email Log records the person who is signed in, whatever was sent.
      sentBy = me.id;
      sentByEmail = me.email || null;
    }

    // Look up test mode settings
    const { data: settings } = await supabase
      .from('kmi_settings')
      .select('key, value')
      .in('key', ['emailTestMode', 'emailTestRecipient']);

    let testMode = false;
    let testRecipient = '';
    if (settings) {
      const tm = settings.find((s) => s.key === 'emailTestMode');
      const tr = settings.find((s) => s.key === 'emailTestRecipient');
      testMode = tm?.value === true || tm?.value === 'true';
      testRecipient = typeof tr?.value === 'string' ? tr.value : '';
    }

    // Apply test mode redirect. Arrays collapse to the single test recipient;
    // intendedRecipient captures the full original list (joined for display).
    const intendedRecipient = toArr.join(', ');
    let actualToArr  = toArr;
    let actualCcArr  = ccArr;
    let actualBccArr = bccArr;
    let subjectPrefix = '';

    if (testMode && testRecipient) {
      actualToArr  = [testRecipient];
      actualCcArr  = [];
      actualBccArr = [];
      subjectPrefix = `[TEST → ${intendedRecipient}] `;
    }

    // Build Resend payload. Resend accepts to/cc/bcc as either a single
    // string or an array — we always send arrays for consistency.
    const resendPayload: Record<string, unknown> = {
      from: `${fromName} <${fromAddress}>`,
      to: actualToArr,
      subject: subjectPrefix + body.subject,
    };
    if (replyTo)             resendPayload.reply_to = replyTo;
    if (actualCcArr.length)  resendPayload.cc       = actualCcArr;
    if (actualBccArr.length) resendPayload.bcc      = actualBccArr;
    if (body.text)           resendPayload.text     = body.text;
    if (body.html)           resendPayload.html     = body.html;
    if (body.attachments?.length) resendPayload.attachments = body.attachments;

    const resendKey = Deno.env.get('RESEND_API_KEY');
    if (!resendKey) {
      return jsonResponse({ error: 'RESEND_API_KEY not configured' }, 500);
    }

    // Call Resend
    let status = 'queued';
    let errorMessage: string | null = null;
    let resendId: string | null = null;

    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(resendPayload),
      });
      const result = await resp.json();
      if (resp.ok) {
        status = testMode ? 'test_redirected' : 'sent';
        resendId = result.id || null;
      } else {
        status = 'failed';
        errorMessage = result.message || result.error?.message || 'Unknown Resend error';
      }
    } catch (err) {
      status = 'failed';
      errorMessage = err instanceof Error ? err.message : String(err);
    }

    // Audit log entry — written even on failure. The recipient/cc/bcc columns
    // are text, so multi-recipient sends get joined to a comma-separated list.
    const logEntry = {
      id: Date.now(),
      recipient: actualToArr.join(', '),
      cc:  actualCcArr.length  ? actualCcArr.join(', ')  : null,
      bcc: actualBccArr.length ? actualBccArr.join(', ') : null,
      from_address: fromAddress,
      from_name: fromName,
      reply_to: replyTo,
      subject: body.subject,
      body_preview: (body.text || body.html || '').substring(0, 500),
      has_attachment: !!body.attachments?.length,
      attachment_filename: body.attachments?.[0]?.filename || null,
      sent_by: sentBy,
      sent_by_email: sentByEmail,
      sent_at: new Date().toISOString(),
      status,
      error_message: errorMessage,
      resend_id: resendId,
      related_entity_type: body.relatedEntityType || null,
      related_entity_id: body.relatedEntityId || null,
      flow_type: body.flowType,
      test_mode: testMode,
      intended_recipient: testMode ? intendedRecipient : null,
    };

    const { error: logErr } = await supabase.from('kmi_email_log').insert(logEntry);
    if (logErr) console.error('Failed to write email log:', logErr.message);

    if (status === 'failed') {
      return jsonResponse({ error: errorMessage, status }, 500);
    }

    return jsonResponse({
      success: true,
      status,
      resendId,
      testMode,
      intendedRecipient: testMode ? intendedRecipient : null,
    });
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  });
}
