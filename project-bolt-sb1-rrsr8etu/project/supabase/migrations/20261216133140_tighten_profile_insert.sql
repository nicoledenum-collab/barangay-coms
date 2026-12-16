/*
# Tighten profile creation to residents only

1. Security changes
- bc_users INSERT policy now requires role = 'resident'. Promotion to staff/admin only happens through the admin-only bc_create_user function, never through direct client inserts.
- Revoke the default blanket anon/authenticated write grants that would allow direct writes to bc_categories and bc_logins (both are managed exclusively through SECURITY DEFINER functions; their RLS policies already deny, this makes the grants match too).

2. Notes
- No data changes. Policies dropped and recreated idempotently.
*/

DROP POLICY IF EXISTS "profiles insert own" ON bc_users;
CREATE POLICY "profiles insert own" ON bc_users FOR INSERT
TO authenticated WITH CHECK (auth_user_id = auth.uid() AND role = 'resident');

REVOKE INSERT, UPDATE, DELETE ON bc_categories FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON bc_logins FROM anon, authenticated;