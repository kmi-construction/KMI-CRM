-- PFC1b: signed-in users can no longer read or write password_hash / password_salt
-- on kmi_users.
--
-- Upkeep: a NEW column on kmi_users needs its own SELECT, INSERT and UPDATE grant
-- before the site can read or save it.
-- Live since Dec 24, 2026. This is the copy for the record: it is already applied.
SET LOCAL lock_timeout = '5s';
REVOKE SELECT, INSERT, UPDATE ON public.kmi_users FROM authenticated;
GRANT
  SELECT (id, first_name, last_name, email, phone, role, must_reset_password, status,
          updated_at, signature_image, foundation_pm_code, title, auth_user_id),
  INSERT (id, first_name, last_name, email, phone, role, must_reset_password, status,
          updated_at, signature_image, foundation_pm_code, title, auth_user_id),
  UPDATE (id, first_name, last_name, email, phone, role, must_reset_password, status,
          updated_at, signature_image, foundation_pm_code, title, auth_user_id)
  ON public.kmi_users TO authenticated;
