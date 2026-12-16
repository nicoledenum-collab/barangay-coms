/*
# Fix identity creation in bc_create_user

1. Modified Functions
- `bc_create_user`: the auth.identities insert now uses the user's id as provider_id (matching the (provider_id, provider) unique constraint), omits the generated email column, and sets the required provider column.

2. Security
- Unchanged: admin-only, SECURITY DEFINER, execute granted to authenticated.
*/

CREATE OR REPLACE FUNCTION bc_create_user(p_full_name text, p_username text, p_password text, p_role text, p_address text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_auth_id uuid;
  v_uid uuid;
  v_email text;
BEGIN
  IF NOT bc_is_admin() THEN RAISE EXCEPTION 'Only administrators can add accounts.'; END IF;
  IF p_role NOT IN ('admin','staff','resident') THEN RAISE EXCEPTION 'Invalid role.'; END IF;
  IF length(p_password) < 6 THEN RAISE EXCEPTION 'Password must be at least 6 characters.'; END IF;
  IF EXISTS (SELECT 1 FROM bc_users WHERE lower(username) = lower(p_username)) THEN
    RAISE EXCEPTION 'That username is taken.';
  END IF;

  v_email := lower(p_username) || '@bc.local';
  INSERT INTO auth.users (
    instance_id, id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
    created_at, updated_at, confirmation_token, recovery_token
  ) VALUES (
    '00000000-0000-0000-0000-000000000000', gen_random_uuid(), 'authenticated', 'authenticated',
    v_email, crypt(p_password, gen_salt('bf')),
    now(), '{"provider":"email","providers":["email"]}', '{}',
    now(), now(), '', ''
  )
  RETURNING id INTO v_auth_id;

  INSERT INTO auth.identities (
    provider_id, provider, user_id, identity_data, last_sign_in_at, created_at, updated_at
  ) VALUES (
    v_auth_id::text, 'email', v_auth_id,
    jsonb_build_object('sub', v_auth_id::text, 'email', v_email, 'email_verified', true),
    now(), now(), now()
  );

  INSERT INTO bc_users (auth_user_id, full_name, username, role, address, is_active)
  VALUES (v_auth_id, p_full_name, p_username, p_role, p_address, true)
  RETURNING id INTO v_uid;
  RETURN v_uid;
END;
$$;

REVOKE EXECUTE ON FUNCTION bc_create_user(text,text,text,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_create_user(text,text,text,text,text) TO authenticated;