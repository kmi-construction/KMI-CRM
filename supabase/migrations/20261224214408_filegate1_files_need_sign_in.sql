-- FILEGATE1: stored files in KMI.Build need an active sign-in
-- Table: storage.objects (access rules only). No file is moved or changed.
-- Live since Dec 24, 2026. This is the copy for the record: it is already applied.
SET LOCAL lock_timeout = '5s';   -- give up rather than hold up the app

-- ap-invoices
ALTER POLICY ap_invoices_select ON storage.objects TO authenticated
  USING (bucket_id = 'ap-invoices' AND (SELECT public.kmi_is_active_user()));
ALTER POLICY ap_invoices_insert ON storage.objects TO authenticated
  WITH CHECK (bucket_id = 'ap-invoices' AND (SELECT public.kmi_is_active_user()));
ALTER POLICY ap_invoices_update ON storage.objects TO authenticated
  USING (bucket_id = 'ap-invoices' AND (SELECT public.kmi_is_active_user()))
  WITH CHECK (bucket_id = 'ap-invoices' AND (SELECT public.kmi_is_active_user()));
ALTER POLICY ap_invoices_delete ON storage.objects TO authenticated
  USING (bucket_id = 'ap-invoices' AND (SELECT public.kmi_is_active_user()));

-- kmi-project-files
ALTER POLICY kmi_project_files_select ON storage.objects TO authenticated
  USING (bucket_id = 'kmi-project-files' AND (SELECT public.kmi_is_active_user()));
ALTER POLICY kmi_project_files_insert ON storage.objects TO authenticated
  WITH CHECK (bucket_id = 'kmi-project-files' AND (SELECT public.kmi_is_active_user()));
ALTER POLICY kmi_project_files_update ON storage.objects TO authenticated
  USING (bucket_id = 'kmi-project-files' AND (SELECT public.kmi_is_active_user()))
  WITH CHECK (bucket_id = 'kmi-project-files' AND (SELECT public.kmi_is_active_user()));
ALTER POLICY kmi_project_files_delete ON storage.objects TO authenticated
  USING (bucket_id = 'kmi-project-files' AND (SELECT public.kmi_is_active_user()));

-- kmi-budget-pdfs
ALTER POLICY kmi_budget_pdfs_read ON storage.objects TO authenticated
  USING (bucket_id = 'kmi-budget-pdfs' AND (SELECT public.kmi_is_active_user()));
ALTER POLICY kmi_budget_pdfs_insert ON storage.objects TO authenticated
  WITH CHECK (bucket_id = 'kmi-budget-pdfs' AND (SELECT public.kmi_is_active_user()));
ALTER POLICY kmi_budget_pdfs_update ON storage.objects TO authenticated
  USING (bucket_id = 'kmi-budget-pdfs' AND (SELECT public.kmi_is_active_user()))
  WITH CHECK (bucket_id = 'kmi-budget-pdfs' AND (SELECT public.kmi_is_active_user()));
ALTER POLICY kmi_budget_pdfs_delete ON storage.objects TO authenticated
  USING (bucket_id = 'kmi-budget-pdfs' AND (SELECT public.kmi_is_active_user()));

-- kmi-product-library
ALTER POLICY kmi_product_library_select ON storage.objects TO authenticated
  USING (bucket_id = 'kmi-product-library' AND (SELECT public.kmi_is_active_user()));
ALTER POLICY kmi_product_library_insert ON storage.objects TO authenticated
  WITH CHECK (bucket_id = 'kmi-product-library' AND (SELECT public.kmi_is_active_user()));
ALTER POLICY kmi_product_library_update ON storage.objects TO authenticated
  USING (bucket_id = 'kmi-product-library' AND (SELECT public.kmi_is_active_user()));
ALTER POLICY kmi_product_library_delete ON storage.objects TO authenticated
  USING (bucket_id = 'kmi-product-library' AND (SELECT public.kmi_is_active_user()));

-- kmi-drawings (one rule covers all four actions; its old name, "anon_all", is kept)
ALTER POLICY kmi_drawings_anon_all ON storage.objects TO authenticated
  USING (bucket_id = 'kmi-drawings' AND (SELECT public.kmi_is_active_user()))
  WITH CHECK (bucket_id = 'kmi-drawings' AND (SELECT public.kmi_is_active_user()));

-- Final check. If any rule on these areas is still open, or one is missing,
-- this stops and nothing above is kept.
DO $$
DECLARE v_total int; v_open int;
BEGIN
  SELECT count(*),
         count(*) FILTER (WHERE roles <> '{authenticated}'
           OR COALESCE(qual, with_check) NOT LIKE '%kmi_is_active_user%'
           OR COALESCE(with_check, qual) NOT LIKE '%kmi_is_active_user%')
    INTO v_total, v_open
    FROM pg_policies
   WHERE schemaname = 'storage' AND tablename = 'objects'
     AND COALESCE(qual, with_check) ~
         '''(ap-invoices|kmi-project-files|kmi-budget-pdfs|kmi-product-library|kmi-drawings)''';
  IF v_total <> 17 OR v_open <> 0 THEN
    RAISE EXCEPTION 'FILEGATE1 stopped: expected 17 closed rules, found % rules with % still open', v_total, v_open;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies
              WHERE schemaname = 'storage' AND tablename = 'objects'
                AND roles && '{anon,public}'::name[]) THEN
    RAISE EXCEPTION 'FILEGATE1 stopped: another file rule still allows access without a sign-in';
  END IF;
END $$;
