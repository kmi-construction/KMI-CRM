// ═══════════════════════════════════════════════════════════════════════
// extract-drawing-sheets — Supabase Edge Function
// ═══════════════════════════════════════════════════════════════════════
// Takes title-block text for every page of an uploaded drawing set and
// returns one structured record per page: sheet number, title, discipline,
// revision, and a confidence rating.
//
// The client (index.html → _dwExtractPageText) has already isolated the
// right-hand strip and bottom band of each page, so what arrives here is
// mostly title-block content rather than whole sheets. That keeps the
// payload small enough to batch and stops room schedules and general-note
// blocks from being mistaken for titles.
//
// Deploy:
//   supabase functions deploy extract-drawing-sheets --no-verify-jwt
// Requires the existing ANTHROPIC_API_KEY secret. No new secrets.
//
// FNGATE1 (Dec 2026): the caller must be signed in to KMI.Build with an
// active account. The public key alone gets 401.
//
// Request:  { pages:    [ { page, width, height, text } ],
//             examples: [ { text, sheet_number, title, discipline } ]  (optional)
//
// `examples` carries pages the user already corrected in the review screen.
// They are the same GC's title block, so they teach the layout far better
// than the generic prompt does — this is the retry path for pages the first
// pass and the positional probe both failed on.
// Response: { ok: true, sheets: [ { page, sheet_number, title, discipline,
//                                  revision, confidence } ] }
// ═══════════════════════════════════════════════════════════════════════

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

// Batch size. Title-block text runs ~200-400 tokens a page, so 25 pages sits
// comfortably inside one request while keeping a 200-sheet set to 8 calls.
const BATCH = 25;
const MODEL = 'claude-sonnet-4-5';

const SYSTEM = `You extract title-block data from construction drawing sheets.

You receive text scraped from the title-block region of each page of a drawing set (usually the right-hand strip or bottom band). It is unordered fragments joined by " | ", so field labels and values may be separated or interleaved.

For each page return:
- sheet_number: the sheet identifier exactly as drawn, preserving its punctuation (A-101, S2.1, M-401A, T-001). This is NOT the page number and NOT the project number.
- title: the sheet title (FIRST FLOOR PLAN, EXTERIOR ELEVATIONS, MASONRY DETAILS). Convert SHOUTING to Title Case. If no title is present, return an empty string — never invent one.
- discipline: exactly one of General, Civil, Landscape, Structural, Architectural, Interiors, Mechanical, Electrical, Plumbing, Fire Protection, Shop Drawing, Other. Infer from the sheet number's leading letter when the block doesn't say.
- revision: the current revision number or letter if the block shows one (0, 1, 2, A, B). Empty string if absent.
- confidence: "high" when the sheet number is unambiguous and clearly labelled; "medium" when you inferred it from position or format; "low" when the text is garbled, the number is a guess, or nothing resembling a sheet number appears.

Critical rules:
- Never invent a sheet number. If you cannot find one, return an empty string and confidence "low". A blank flagged row is useful; a plausible wrong number is not — it silently stacks a revision onto the wrong sheet.
- Watch for OCR confusions in scanned sets: letter O vs zero, letter I/l vs one, S vs 5, B vs 8. If a number reads A-1O2 and the set contains A-101 and A-103, the intended value is almost certainly A-102 — return the corrected number but drop confidence to "medium".
- Return exactly one object per input page, in the same order, with the same page values you were given.

Return STRICT JSON only. No markdown, no code fences, no commentary. Shape:
{"sheets":[{"page":1,"sheet_number":"A-101","title":"First Floor Plan","discipline":"Architectural","revision":"2","confidence":"high"}]}`;

// ── FNGATE1 (Dec 2026): who is calling? ─────────────────────────────────────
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

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...CORS, 'Content-Type': 'application/json' }
    });

  try {
    const who = await signedInPerson(req);
    if (!who.ok) {
      console.warn(`[extract-drawing-sheets] refused ${who.status}: ${who.error}`);
      return json({ ok: false, error: who.error }, who.status);
    }

    const apiKey = Deno.env.get('ANTHROPIC_API_KEY');
    if (!apiKey) return json({ ok: false, error: 'ANTHROPIC_API_KEY not configured' }, 500);

    let body: any;
    try { body = await req.json(); }
    catch { return json({ ok: false, error: 'Body must be JSON' }, 400); }

    const pages = Array.isArray(body?.pages) ? body.pages : null;
    if (!pages || !pages.length) return json({ ok: false, error: 'No pages supplied' }, 400);
    if (pages.length > 600) return json({ ok: false, error: 'Set exceeds 600 pages' }, 400);

    // Cap examples: four is plenty to establish a layout, and they are
    // prepended to every batch, so an unbounded list would multiply cost.
    const examples = (Array.isArray(body?.examples) ? body.examples : [])
      .slice(0, 4)
      .map((e: any) => ({
        text: String(e?.text || '').slice(0, 900),
        sheet_number: String(e?.sheet_number || ''),
        title: String(e?.title || ''),
        discipline: String(e?.discipline || '')
      }))
      .filter((e: any) => e.text && e.sheet_number);

    const sheets: any[] = [];

    for (let start = 0; start < pages.length; start += BATCH) {
      const batch = pages.slice(start, start + BATCH);

      const payload = batch.map((p: any) => ({
        page: p.page,
        text: String(p.text || '').slice(0, 1600)
      }));

      // Worked examples go first: same set, same title block, already
      // verified by a human. They pin down the layout before the model sees
      // the pages it previously failed on.
      let userMsg = '';
      if (examples.length) {
        userMsg +=
          'These pages are from the same drawing set, and a human has already confirmed ' +
          'the correct values for them. The title block is laid out the same way on every ' +
          'page of this set — use these to work out where the fields sit.\n\n' +
          JSON.stringify(examples) + '\n\n';
      }
      userMsg +=
        'Now extract title-block data for these ' + payload.length + ' pages.\n\n' +
        JSON.stringify(payload);

      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: 8000,
          system: SYSTEM,
          messages: [{ role: 'user', content: userMsg }]
        })
      });

      if (!resp.ok) {
        const detail = await resp.text();
        return json({
          ok: false,
          error: 'Anthropic API error on pages ' + batch[0].page + '-' + batch[batch.length - 1].page,
          detail: detail.slice(0, 400)
        }, 502);
      }

      const data = await resp.json();
      let text = (data?.content || [])
        .filter((b: any) => b.type === 'text')
        .map((b: any) => b.text)
        .join('')
        .trim();

      // Strip fences defensively — the system prompt forbids them, but a
      // single stray fence should not fail a 200-sheet upload.
      text = text.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();

      let parsed: any;
      try { parsed = JSON.parse(text); }
      catch {
        return json({
          ok: false,
          error: 'Model returned unparseable JSON on pages ' + batch[0].page + '-' + batch[batch.length - 1].page,
          detail: text.slice(0, 400)
        }, 502);
      }

      const got = Array.isArray(parsed?.sheets) ? parsed.sheets : [];
      const byPage = new Map<number, any>();
      got.forEach((s: any) => byPage.set(Number(s.page), s));

      // Never let a short or reordered model response silently drop pages —
      // a missing page would vanish from the review grid entirely. Fill any
      // gap with a flagged placeholder so it surfaces for manual entry.
      for (const p of batch) {
        const s = byPage.get(Number(p.page));
        sheets.push({
          page: p.page,
          sheet_number: s ? String(s.sheet_number || '').trim() : '',
          title: s ? String(s.title || '').trim() : '',
          discipline: s ? String(s.discipline || '').trim() : '',
          revision: s ? String(s.revision ?? '').trim() : '',
          confidence: s ? (['high', 'medium', 'low'].includes(s.confidence) ? s.confidence : 'low') : 'low'
        });
      }
    }

    return json({ ok: true, sheets, count: sheets.length });

  } catch (e) {
    return json({
      ok: false,
      error: 'Unhandled error',
      detail: (e instanceof Error ? e.message : String(e)).slice(0, 400)
    }, 500);
  }
});