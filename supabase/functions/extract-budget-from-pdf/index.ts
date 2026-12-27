// ════════════════════════════════════════════════════════════════════════
// extract-budget-from-pdf — KMI Construction CRM
// ════════════════════════════════════════════════════════════════════════
// Receives a base64-encoded Bid Price Report PDF, sends it to Anthropic's
// Claude Sonnet 4.5 as a document attachment, and returns structured budget
// data (classifications, labor, equipment, misc breakdown, project notes,
// tax rate) for the client to map onto the 31-line budget template.
//
// Auth:    Caller must be signed in to KMI.Build with an active account
//          (FNGATE1, Dec 2026). The public key alone gets 401. Supabase does
//          not check it for us, because this is deployed --no-verify-jwt.
// Secret:  ANTHROPIC_API_KEY (set via `supabase secrets set ...`).
// Returns: { ok: true, data: { ... } } on success
//          { ok: false, error: "..." } on failure (always 200 to make the
//          client error-handling path uniform; HTTP status is reserved for
//          auth failures and platform-level errors)
// ════════════════════════════════════════════════════════════════════════

// deno-lint-ignore-file no-explicit-any
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_MODEL   = 'claude-sonnet-5-5';
const ANTHROPIC_VERSION = '2023-06-01';

// CORS so the browser-side app can call this from claude-on-pages domain
// (or anywhere your app is hosted). Access control is the sign-in check below;
// CORS is just to allow the request through.
const CORS_HEADERS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const EXTRACTION_PROMPT = `You are extracting structured budget data from a KMI Construction "Bid Price Report" PDF. These reports follow a consistent format produced by Tradesmen's On Screen 3D Estimator.

Your job is to read the PDF and return a single JSON object matching the schema below. Output ONLY the JSON — no markdown fences, no commentary, no preamble.

SCHEMA:
{
  "classifications": [
    {
      "code": "string (3-letter classification code, e.g. 'BRI', 'CMU', 'MOR')",
      "name": "string (classification description, e.g. 'BRICKS')",
      "qty":      number (Class Totals quantity),
      "unit":     "string (e.g. 'Pieces', 'SqFt', 'CbcFt', 'LinFt', 'Each')",
      "mat_cost": number (Class Totals material cost),
      "lay_cost": number (Class Totals labor/lay cost)
    }
  ],
  "labor": {
    "total_hours":      number (sum of estimated hours from "Totals by Labor ID"),
    "crew_labor_cost":  number (the "Crew Labor Cost" figure on the totals page, before OH/profit),
    "super_l":          number (Misc Sub-Total "Super. 6% (L)" line, or 0 if absent),
    "cleanup_l":        number (Misc Sub-Total "Clean-up 4% (L)" line, or 0 if absent),
    "wage_increase":    number (Misc Sub-Total "Wage Increase" line, or 0 if absent)
  },
  "equipment_total":  number (the "Equipment" cost on the totals page, before OH/profit),
  "misc_breakdown": {
    "mobilization":      number (or 0),
    "caulking":          number (or 0),
    "granite_pc":        number (the "Granite/PC" or "Granite/Precast" Misc line, or 0),
    "precast":           number (the standalone "Precast" Misc line, or 0),
    "misc_taxable_costs": number (the "Misc. Taxable Costs" line on the totals page — NOT the rolled-up "Material + Misc. Taxable Costs + Tax" subtotal. Usually 0 unless there's a genuinely uncategorized taxable material cost.)
  },
  "misc_other_items": [
    {
      "label":  "string (the literal label of the misc line, e.g. 'Joint Sealants', 'Firestopping', 'Demo & Shoring Eng')",
      "amount": number
    }
  ],
  "project_notes": {
    "granite_materials": number (parsed from Project Notes block at bottom of last page; 0 if absent),
    "precast_materials": number (same; 0 if absent),
    "contract_amount":   number (parsed from Project Notes "Contract Amount: $..." line; 0 if absent)
  },
  "tax_rate_percent": number (the tax rate shown on the totals page, e.g. 5.5, 5.9; 0 if absent),
  "total_square_feet": number (the "Total Square Feet" figure on the last page, or 0),
  "warning":           "string (e.g. 'PARTIAL REPORT' warning if present, otherwise empty string)"
}

EXTRACTION RULES:

1. Use Class Totals lines for the classifications array — NOT individual material sub-lines or per-wall breakdowns. One row per classification (BRI, CMU, MOR, GRO, REB, FLA, INR, ANC, WIR, SCA, CLE, PRE, ALW, AIR, GR, DEM, PA, and any other 2-3 letter classifications present).

2. For mat_cost and lay_cost, use the Class Totals row values, which already aggregate all sub-materials within that classification.

3. For "qty" use the Class Totals quantity. For "unit" use the unit shown on the Class Totals line (Pieces, SqFt, CbcFt, LinFt, Each, etc.).

4. For labor.total_hours, sum the "Estimated Hours" column from the "Totals by Labor ID" section (the bold/total row at the bottom).

5. For labor.crew_labor_cost, use the "Crew Labor Cost" line value on the Costs & Taxes summary page (the value before OH and profit are added — typically in the second column of that row).

6. For equipment_total, use the "Equipment" cost on the Costs & Taxes summary page (before OH/profit).

7. The Misc Sub-Total breakdown lists items like Mobilization, Super. 6% (L), Clean-up 4% (L), Wage Increase, Caulking, Granite/PC, Precast, Joint Sealants, Firestopping, etc. Extract the well-known ones into misc_breakdown by their label. ALL OTHER misc lines (anything not in the fixed misc_breakdown schema) go into misc_other_items as { label, amount } pairs. Do NOT include Super, Clean-up, or Wage Increase in misc_other_items — those go into the labor object.

8. CRITICAL on misc_taxable_costs: this is the standalone "Misc. Taxable Costs" line that appears at the very top of the Costs & Taxes summary, NEXT TO "Material Costs". It is NOT the rolled-up "Material + Misc. Taxable Costs + Tax" subtotal further down. On most PDFs this value is 0. Including the rolled-up subtotal here would cause a double-count downstream.

9. Project Notes: look at the bottom of the last page for "Granite Materials: $XXX", "Precast Materials: $XXX", "Contract Amount: $XXX" lines. Strip dollar signs and commas. If a value is absent, return 0.

10. tax_rate_percent: the value on the totals page like "Tax 5.500%" — return as a number (5.5, not 0.055).

11. If the report shows "Warning: PARTIAL REPORT" at the bottom, set warning to that text. Otherwise empty string.

12. If a number is not present, return 0 (never null). If a string is not present, return empty string "".

13. Return numbers as JSON numbers (no commas, no dollar signs, no quotes). Strip any "$" or "," before returning.

Return only the JSON object.`;

interface ExtractRequest {
  pdf_base64: string;
  project_id: number | string;
}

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

serve(async (req: Request) => {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ ok: false, error: 'Method not allowed' }, 405);
  }

  // ── Auth ──────────────────────────────────────────────────────────────
  // Before the body is read, so a stranger costs nothing.
  const who = await signedInPerson(req);
  if (!who.ok) {
    console.warn(`[extract-budget-from-pdf] refused ${who.status}: ${who.error}`);
    return jsonResponse({ ok: false, error: who.error }, who.status);
  }

  // ── Parse body ────────────────────────────────────────────────────────
  let body: ExtractRequest;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400);
  }
  if (!body.pdf_base64 || typeof body.pdf_base64 !== 'string') {
    return jsonResponse({ ok: false, error: 'pdf_base64 is required' }, 400);
  }
  if (!body.project_id) {
    return jsonResponse({ ok: false, error: 'project_id is required' }, 400);
  }
  // Strip data URL prefix if the client included one (e.g. "data:application/pdf;base64,...")
  let b64 = body.pdf_base64;
  const commaIdx = b64.indexOf(',');
  if (b64.startsWith('data:') && commaIdx !== -1) {
    b64 = b64.slice(commaIdx + 1);
  }
  // Sanity-check size: 15 MB raw → ~20 MB base64. Reject anything larger.
  if (b64.length > 20 * 1024 * 1024) {
    return jsonResponse({ ok: false, error: 'PDF too large (>15 MB raw)' }, 413);
  }

  // ── Call Anthropic ────────────────────────────────────────────────────
  const apiKey = Deno.env.get('ANTHROPIC_API_KEY');
  if (!apiKey) {
    return jsonResponse({ ok: false, error: 'Server misconfigured: ANTHROPIC_API_KEY not set' }, 500);
  }
  const anthropicBody = {
    model:       ANTHROPIC_MODEL,
    max_tokens:  4096,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } },
          { type: 'text',     text: EXTRACTION_PROMPT }
        ]
      }
    ]
  };

  let anthropicResp: Response;
  try {
    anthropicResp = await fetch(ANTHROPIC_API_URL, {
      method: 'POST',
      headers: {
        'content-type':       'application/json',
        'x-api-key':          apiKey,
        'anthropic-version':  ANTHROPIC_VERSION
      },
      body: JSON.stringify(anthropicBody)
    });
  } catch (e) {
    return jsonResponse({ ok: false, error: 'Anthropic API request failed: ' + (e as Error).message }, 502);
  }
  if (!anthropicResp.ok) {
    const errText = await anthropicResp.text();
    console.error('Anthropic non-200:', anthropicResp.status, errText.slice(0, 500));
    return jsonResponse({
      ok: false,
      error: 'Anthropic API returned ' + anthropicResp.status,
      detail: errText.slice(0, 500)
    });
  }

  const anthropicJson = await anthropicResp.json();
  // Stitch together all text content blocks (model could in principle return
  // multiple, though for this prompt it'll be one).
  const textBlocks = (anthropicJson.content || [])
    .filter((b: any) => b && b.type === 'text')
    .map((b: any) => b.text || '');
  let textOut = textBlocks.join('\n').trim();
  if (!textOut) {
    return jsonResponse({ ok: false, error: 'Anthropic returned no text content' });
  }
  // Defensive: strip markdown code fences if the model added them despite instructions.
  textOut = textOut.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();

  let extracted: any;
  try {
    extracted = JSON.parse(textOut);
  } catch (e) {
    console.error('JSON parse failed. Raw text (first 1000 chars):', textOut.slice(0, 1000));
    return jsonResponse({
      ok: false,
      error: 'Model returned malformed JSON — please retry. If this persists, the PDF may not match the Bid Price Report format.',
      detail: textOut.slice(0, 500)
    });
  }

  // ── Normalize / validate the shape ────────────────────────────────────
  const safe = {
    classifications:   Array.isArray(extracted.classifications) ? extracted.classifications.map((c: any) => ({
      code:      String(c.code || '').toUpperCase().trim(),
      name:      String(c.name || ''),
      qty:       num(c.qty),
      unit:      String(c.unit || ''),
      mat_cost:  num(c.mat_cost),
      lay_cost:  num(c.lay_cost)
    })) : [],
    labor: {
      total_hours:      num(extracted.labor?.total_hours),
      crew_labor_cost:  num(extracted.labor?.crew_labor_cost),
      super_l:          num(extracted.labor?.super_l),
      cleanup_l:        num(extracted.labor?.cleanup_l),
      wage_increase:    num(extracted.labor?.wage_increase)
    },
    equipment_total:    num(extracted.equipment_total),
    misc_breakdown: {
      mobilization:        num(extracted.misc_breakdown?.mobilization),
      caulking:            num(extracted.misc_breakdown?.caulking),
      granite_pc:          num(extracted.misc_breakdown?.granite_pc),
      precast:             num(extracted.misc_breakdown?.precast),
      // misc_taxable_costs replaces the previous (incorrect) misc_materials
      // that was the rolled-up "Material + Misc. Taxable Costs + Tax" subtotal,
      // which caused double-counting downstream. This is the standalone
      // "Misc. Taxable Costs" line, usually 0.
      misc_taxable_costs:  num(extracted.misc_breakdown?.misc_taxable_costs)
    },
    misc_other_items: Array.isArray(extracted.misc_other_items) ? extracted.misc_other_items.map((m: any) => ({
      label:  String(m.label || '').trim(),
      amount: num(m.amount)
    })).filter((m: any) => m.label && m.amount !== 0) : [],
    project_notes: {
      granite_materials: num(extracted.project_notes?.granite_materials),
      precast_materials: num(extracted.project_notes?.precast_materials),
      contract_amount:   num(extracted.project_notes?.contract_amount)
    },
    tax_rate_percent:   num(extracted.tax_rate_percent),
    total_square_feet:  num(extracted.total_square_feet),
    warning:            String(extracted.warning || '')
  };

  return jsonResponse({
    ok: true,
    data: safe,
    usage: anthropicJson.usage || null
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'content-type': 'application/json' }
  });
}

function num(v: unknown): number {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  if (typeof v === 'string') {
    const cleaned = v.replace(/[$,\s]/g, '');
    const n = parseFloat(cleaned);
    return isFinite(n) ? n : 0;
  }
  return 0;
}
