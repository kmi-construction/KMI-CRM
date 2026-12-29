-- APDAILY1: one AP approval email per person per day.
-- Used by the server function ap-approval-reminders.
-- Live since Dec 29, 2026. This is the copy for the record: it is already applied.
--
-- The table is the guard against a second email: one line per person per day,
-- written before the email goes out. No line, no email.
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.kmi_ap_daily_email (
  day         date        NOT NULL,             -- Central time
  recipient   text        NOT NULL,             -- lower-case address
  state       text        NOT NULL DEFAULT 'sending'
              CHECK (state IN ('sending','sent','failed','unknown')),
  invoice_ids text[]      NOT NULL DEFAULT '{}',
  total       numeric     NOT NULL DEFAULT 0,
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day, recipient)
);
COMMENT ON TABLE public.kmi_ap_daily_email IS
  'APDAILY1: who got the daily AP approval email, on which day, with which invoices. unknown = no clear answer from the mail step, so it is not sent again that day.';

ALTER TABLE public.kmi_ap_daily_email ENABLE ROW LEVEL SECURITY;   -- no rules: only the server reaches it
REVOKE ALL ON public.kmi_ap_daily_email FROM PUBLIC, anon, authenticated;

-- True for exactly one caller per person per day. A send that clearly failed can
-- be claimed again the same day; one that went out, or may have, can't.
CREATE FUNCTION public.kmi_ap_daily_email_claim(p_day date, p_recipient text, p_invoice_ids text[], p_total numeric)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $fn$
BEGIN
  INSERT INTO public.kmi_ap_daily_email AS d (day, recipient, invoice_ids, total)
  VALUES (p_day, lower(trim(p_recipient)), p_invoice_ids, p_total)
  ON CONFLICT (day, recipient) DO UPDATE
     SET state = 'sending', invoice_ids = excluded.invoice_ids, total = excluded.total,
         last_error = NULL, updated_at = now()
   WHERE d.state = 'failed';
  RETURN FOUND;
END;
$fn$;

-- Records how it went. On a sent email it also stamps the invoices as reminded,
-- as the old reminder did, so going back to the old one starts no flood.
CREATE FUNCTION public.kmi_ap_daily_email_finish(p_day date, p_recipient text, p_state text, p_error text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $fn$
DECLARE
  v_ids text[];
BEGIN
  UPDATE public.kmi_ap_daily_email
     SET state = p_state, last_error = left(p_error, 500), updated_at = now()
   WHERE day = p_day AND recipient = lower(trim(p_recipient)) AND state = 'sending'
   RETURNING invoice_ids INTO v_ids;
  IF FOUND AND p_state = 'sent' THEN
    UPDATE public.kmi_ap_invoices SET last_reminder_at = now()
     WHERE id = ANY (v_ids) AND status = 'pending';
  END IF;
END;
$fn$;

REVOKE ALL ON FUNCTION public.kmi_ap_daily_email_claim(date, text, text[], numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.kmi_ap_daily_email_finish(date, text, text, text)     FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.kmi_ap_daily_email_claim(date, text, text[], numeric) TO service_role;
GRANT EXECUTE ON FUNCTION public.kmi_ap_daily_email_finish(date, text, text, text)     TO service_role;
