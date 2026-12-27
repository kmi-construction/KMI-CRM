-- ROLEGUARD1: only Admins can change who has what access in KMI.Build
-- Table: public.kmi_users.
--
-- For anyone who is not an active Admin, role, status, email, sign-in link,
-- password hash and id keep their stored value and the rest of the save goes
-- through. Adding or deleting a user is skipped. Attempts are logged in
-- kmi_auth_guard_log.
--
-- It puts the old value back instead of raising an error because the site saves
-- whole user rows, and an error would fail the entire save.
-- Live since Dec 24, 2026. This is the copy for the record: it is already applied.
SET LOCAL lock_timeout = '5s';   -- give up rather than hold up the app

CREATE OR REPLACE FUNCTION public.kmi_users_access_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_by      text;
  v_old     text[] := '{}';
  v_new     text[] := '{}';
BEGIN
  -- An active Admin may do anything.
  IF COALESCE(public.kmi_is_admin(), false)
     AND COALESCE(public.kmi_is_active_user(), false) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  v_by := COALESCE(public.kmi_current_user_id(), 'unknown');

  IF TG_OP = 'INSERT' THEN
    -- An upsert of an EXISTING user arrives here first and then becomes an
    -- UPDATE, which is checked below. Only a really new row stops here.
    IF EXISTS (SELECT 1 FROM public.kmi_users u WHERE u.id = NEW.id) THEN
      RETURN NEW;
    END IF;
    INSERT INTO public.kmi_auth_guard_log (user_id, email, event, old_value, attempted)
    VALUES (NEW.id::text, NEW.email, 'user_insert_blocked', NULL,
            'new user with role ' || COALESCE(NEW.role, '(none)') || ', by user ' || v_by);
    RETURN NULL;
  END IF;

  IF TG_OP = 'DELETE' THEN
    INSERT INTO public.kmi_auth_guard_log (user_id, email, event, old_value, attempted)
    VALUES (OLD.id::text, OLD.email, 'user_delete_blocked', OLD.role,
            'delete, by user ' || v_by);
    RETURN NULL;
  END IF;

  -- UPDATE. Note what was attempted (the site sends '' for an empty role or
  -- email and 'active' for an empty status, so those are not worth a log line).
  IF COALESCE(NEW.role, '') <> COALESCE(OLD.role, '') THEN
    v_old := v_old || ('role=' || COALESCE(OLD.role, ''));
    v_new := v_new || ('role=' || COALESCE(NEW.role, ''));
  END IF;
  IF COALESCE(NEW.status, 'active') <> COALESCE(OLD.status, 'active') THEN
    v_old := v_old || ('status=' || COALESCE(OLD.status, ''));
    v_new := v_new || ('status=' || COALESCE(NEW.status, ''));
  END IF;
  IF COALESCE(NEW.email, '') <> COALESCE(OLD.email, '') THEN
    v_old := v_old || ('email=' || COALESCE(OLD.email, ''));
    v_new := v_new || ('email=' || COALESCE(NEW.email, ''));
  END IF;
  IF OLD.auth_user_id IS NULL AND NEW.auth_user_id IS NOT NULL THEN
    -- Changing or blanking an existing link is already logged by
    -- kmi_users_protect_auth_link().
    v_old := v_old || 'auth_user_id=(none)'::text;
    v_new := v_new || ('auth_user_id=' || NEW.auth_user_id::text);
  END IF;
  IF NEW.password_hash IS DISTINCT FROM OLD.password_hash
     OR NEW.password_salt IS DISTINCT FROM OLD.password_salt THEN
    v_old := v_old || 'password=(not shown)'::text;
    v_new := v_new || 'password=(not shown)'::text;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id THEN
    v_old := v_old || ('id=' || OLD.id::text);
    v_new := v_new || ('id=' || COALESCE(NEW.id::text, ''));
  END IF;

  IF cardinality(v_new) > 0 THEN
    INSERT INTO public.kmi_auth_guard_log (user_id, email, event, old_value, attempted)
    VALUES (OLD.id::text, OLD.email, 'access_change_blocked',
            array_to_string(v_old, ', '),
            array_to_string(v_new, ', ') || ', by user ' || v_by);
  END IF;

  -- Put the stored values back. Everything else in the save is kept.
  NEW.id            := OLD.id;
  NEW.role          := OLD.role;
  NEW.status        := OLD.status;
  NEW.email         := OLD.email;
  NEW.auth_user_id  := OLD.auth_user_id;
  NEW.password_hash := OLD.password_hash;
  NEW.password_salt := OLD.password_salt;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.kmi_users_access_guard() FROM PUBLIC, anon, authenticated;

-- WHEN: skip the check for the server's own roles. Everyone who comes in through
-- the site is "authenticated", so they are always checked.
DROP TRIGGER IF EXISTS trg_kmi_users_access_guard ON public.kmi_users;
CREATE TRIGGER trg_kmi_users_access_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.kmi_users
  FOR EACH ROW
  WHEN (current_user NOT IN ('postgres', 'service_role', 'supabase_admin'))
  EXECUTE FUNCTION public.kmi_users_access_guard();
