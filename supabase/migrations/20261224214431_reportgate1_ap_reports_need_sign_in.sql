-- REPORTGATE1: the seven database reports and the vendor function need a sign-in
-- The reports are read only, and follow the rules of the tables they read.
-- Live since Dec 24, 2026. This is the copy for the record: it is already applied.
SET LOCAL lock_timeout = '5s';   -- give up rather than hold up the app

-- 1. Follow the rules of the tables underneath
ALTER VIEW public.kmi_ap_invoice_payments    SET (security_invoker = true);
ALTER VIEW public.kmi_ap_duplicate_payments  SET (security_invoker = true);
ALTER VIEW public.kmi_schedule_variance      SET (security_invoker = true);
ALTER VIEW public.kmi_schedule_hint_verdicts SET (security_invoker = true);
ALTER VIEW public.kmi_sessions_active        SET (security_invoker = true);
ALTER VIEW public.est_project_catalog        SET (security_invoker = true);
ALTER VIEW public.est_section_layer_resolved SET (security_invoker = true);

-- 2. No access without a sign-in, and read only with one
REVOKE ALL ON
  public.kmi_ap_invoice_payments, public.kmi_ap_duplicate_payments,
  public.kmi_schedule_variance, public.kmi_schedule_hint_verdicts,
  public.kmi_sessions_active,
  public.est_project_catalog, public.est_section_layer_resolved
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON
  public.kmi_ap_invoice_payments, public.kmi_ap_duplicate_payments,
  public.kmi_schedule_variance, public.kmi_schedule_hint_verdicts,
  public.kmi_sessions_active,
  public.est_project_catalog, public.est_section_layer_resolved
  TO authenticated;

-- 3. The vendor function: only the Foundation sync and the server
REVOKE ALL ON FUNCTION public.kmi_upsert_foundation_vendor(text, text, text)
  FROM PUBLIC, anon, authenticated;

-- Final check. If anything is still open, this stops and nothing above is kept.
DO $$
DECLARE v_open text;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO v_open
    FROM pg_class c
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','f')
     AND has_table_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE, DELETE');
  IF v_open IS NOT NULL THEN
    RAISE EXCEPTION 'REPORTGATE1 stopped: still open without a sign-in: %', v_open;
  END IF;
  IF has_function_privilege('anon', 'public.kmi_upsert_foundation_vendor(text,text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'REPORTGATE1 stopped: the vendor function is still open';
  END IF;
END $$;
