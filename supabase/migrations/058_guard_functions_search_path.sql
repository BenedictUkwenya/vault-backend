-- 058: Deleting a user who owns a business with a deal failed with
-- "Database error deleting user" (QA N-54, 25 Dec 2026).
--
-- Supabase Auth deletes the auth.users row as the supabase_auth_admin role, whose
-- search_path is only "auth". The cascade reaches deals, whose BEFORE DELETE trigger
-- guard_deal_client_writes() calls the unqualified is_client_role(), which then can't
-- be found, so the whole delete is rolled back. ON DELETE SET NULL columns that point
-- at profiles (comp_granted_by, for example) turn parts of the cascade into UPDATEs, which
-- hit the other guards the same way.
--
-- Pinning search_path makes these functions resolve the same way whoever fires them.
-- Behaviour is unchanged: during the cascade auth.role() is empty, so is_client_role()
-- is false and the guards let the server-side delete through, as they do for the API.

ALTER FUNCTION public.is_client_role() SET search_path = public;
ALTER FUNCTION public.guard_profile_privileged_columns() SET search_path = public;
ALTER FUNCTION public.guard_business_moderation_columns() SET search_path = public;
ALTER FUNCTION public.guard_deal_client_writes() SET search_path = public;
ALTER FUNCTION public.count_verified_redemption() SET search_path = public;
