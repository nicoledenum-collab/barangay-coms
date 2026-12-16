/*
# Fix demo login tokens and RPC bugs

1. Fixes
- auth.users rows created directly by SQL can have NULL token columns, which makes GoTrue fail
  sign-in. Normalize them to empty strings for all @bc.local accounts.
- bc_create_user: search_path now includes `extensions` so crypt() and gen_salt() resolve
  on Supabase; also sets the token columns to empty strings.
- bc_update_complaint: changed_by now stores bc_users.id instead of auth.uid()
  (the column references bc_users.id).
- Complaint "submitted" history row is now written by a trigger, because residents are
  not allowed to insert into bc_complaint_history.

2. Security
- Unchanged: all functions stay SECURITY DEFINER with role checks derived from bc_users.
*/

-- ============ Demo / SQL-created users: normalize token columns ============

UPDATE auth.users SET
  confirmation_token         = coalesce(confirmation_token, ''),
  recovery_token             = coalesce(recovery_token, ''),
  email_change               = coalesce(email_change, ''),
  email_change_token_new     = coalesce(email_change_token_new, ''),
  email_change_token_current = coalesce(email_change_token_current, ''),
  phone_change               = coalesce(phone_change, ''),
  phone_change_token         = coalesce(phone_change_token, ''),
  reauthentication_token     = coalesce(reauthentication_token, '')
WHERE email LIKE '%@bc.local';

-- ============ bc_create_user ============

CREATE OR REPLACE FUNCTION bc_create_user(p_full_name text, p_username text, p_password text, p_role text, p_address text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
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
    created_at, updated_at,
    confirmation_token, recovery_token, email_change, email_change_token_new,
    email_change_token_current, phone_change, phone_change_token, reauthentication_token
  ) VALUES (
    '00000000-0000-0000-0000-000000000000', gen_random_uuid(), 'authenticated', 'authenticated',
    v_email, crypt(p_password, gen_salt('bf')),
    now(), '{"provider":"email","providers":["email"]}', '{}',
    now(), now(),
    '', '', '', '',
    '', '', '', ''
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

-- ============ bc_update_complaint (changed_by fix) ============

CREATE OR REPLACE FUNCTION bc_update_complaint(
  p_complaint_id uuid,
  p_status text,
  p_priority text,
  p_assigned_to uuid,
  p_response text,
  p_resolution text,
  p_resolution_photo text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_role text;
  v_me_id uuid;
  v_me_name text;
  v_old_status text;
  v_old_response text;
  v_resident uuid;
  v_code text;
BEGIN
  SELECT id, role, full_name INTO v_me_id, v_role, v_me_name
  FROM bc_users WHERE auth_user_id = auth.uid() AND is_active;
  IF v_role IS NULL OR v_role NOT IN ('admin','staff') THEN
    RAISE EXCEPTION 'Only barangay staff can manage complaints.';
  END IF;

  SELECT status, resident_id, code, coalesce(response,'')
    INTO v_old_status, v_resident, v_code, v_old_response
  FROM bc_complaints WHERE id = p_complaint_id;
  IF v_old_status IS NULL THEN RAISE EXCEPTION 'Complaint not found.'; END IF;

  IF p_status = 'Resolved' AND coalesce(p_resolution, '') = '' THEN
    RAISE EXCEPTION 'Add resolution details before marking as Resolved.';
  END IF;
  IF p_assigned_to IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM bc_users WHERE id = p_assigned_to AND role = 'staff' AND is_active) THEN
      RAISE EXCEPTION 'Complaints can only be assigned to active staff.';
    END IF;
  END IF;

  UPDATE bc_complaints SET
    status = p_status,
    priority = nullif(p_priority, ''),
    assigned_to = p_assigned_to,
    response = p_response,
    resolution = p_resolution,
    resolution_photo_url = coalesce(p_resolution_photo, resolution_photo_url),
    updated_at = now()
  WHERE id = p_complaint_id;

  IF p_status <> v_old_status THEN
    INSERT INTO bc_complaint_history (complaint_id, status, note, changed_by)
    VALUES (p_complaint_id, p_status, 'Status updated by ' || v_me_name, v_me_id);
    INSERT INTO bc_notifications (user_id, message)
    VALUES (v_resident, 'Your complaint ' || v_code || ' is now ' || p_status || '.');
  END IF;

  IF coalesce(p_response, '') <> '' AND p_response IS DISTINCT FROM v_old_response THEN
    INSERT INTO bc_notifications (user_id, message)
    VALUES (v_resident, 'The barangay responded to ' || v_code || '.');
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION bc_update_complaint(uuid,text,text,uuid,text,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_update_complaint(uuid,text,text,uuid,text,text,text) TO authenticated;

-- ============ History row on complaint submission ============

CREATE OR REPLACE FUNCTION bc_complaint_created_history() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO bc_complaint_history (complaint_id, status, note, changed_by)
  VALUES (NEW.id, 'Pending', 'Complaint submitted', NEW.resident_id);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_bc_complaint_created_history ON bc_complaints;
CREATE TRIGGER trg_bc_complaint_created_history
AFTER INSERT ON bc_complaints
FOR EACH ROW EXECUTE FUNCTION bc_complaint_created_history();
