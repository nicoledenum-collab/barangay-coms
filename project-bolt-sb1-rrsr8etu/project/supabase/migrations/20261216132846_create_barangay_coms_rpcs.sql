/*
# Admin and staff RPCs for Barangay Coms (retry; earlier applies failed on typos, same logical change)

1. New Functions (all SECURITY DEFINER, search_path pinned to public)
- `bc_is_admin()` — true when the caller is an active admin in bc_users.
- `bc_next_complaint_code()` — next BC-XXXX complaint code.
- `bc_create_user(full_name, username, password, role, address)` — admin creates accounts (auth.users + bc_users).
- `bc_set_user_active(user_id, active)` — admin toggles account active state; admin rows protected.
- `bc_add_category(name)` / `bc_rename_category(id, name)` / `bc_delete_category(id)` — admin category management.
- `bc_update_complaint(...)` — staff/admin update status/priority/assignee/response/resolution; writes history + resident notification on status change.
- `bc_respond_complaint(id, response)` — staff/admin response + resident notification.
- `bc_create_event(...)` / `bc_notify_event(id)` / `bc_delete_event(id)` — admin event management.
- `bc_update_settings(settings jsonb)` — admin upserts settings.
- `bc_log_event(event)` / `bc_log_failed_attempt(username)` — sign-in audit logging.

2. Security
- Privileged RPCs: REVOKE EXECUTE from PUBLIC/anon, GRANT to authenticated only.
- Role checks always derive from bc_users via auth.uid(), never from client input.

3. Notes
- bc_create_user writes auth.users + auth.identities directly (bcrypt password, email pre-confirmed) plus a matching bc_users row.
*/

-- Helper: is caller an admin?
CREATE OR REPLACE FUNCTION bc_is_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM bc_users WHERE auth_user_id = auth.uid() AND role = 'admin' AND is_active);
$$;

-- Helper: next complaint code BC-0001
CREATE OR REPLACE FUNCTION bc_next_complaint_code() RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT 'BC-' || lpad(((coalesce(nullif(regexp_replace(max(code), '\D', '', 'g'), '')::int, 0)) + 1)::text, 4, '0')
  FROM bc_complaints;
$$;

-- ============ ACCOUNTS ============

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
    id, user_id, provider_id, identity_data, last_sign_in_at, created_at, updated_at, email
  ) VALUES (
    gen_random_uuid(), v_auth_id, 'email',
    jsonb_build_object('sub', v_auth_id::text, 'email', v_email, 'email_verified', true),
    now(), now(), now(), v_email
  );

  INSERT INTO bc_users (auth_user_id, full_name, username, role, address, is_active)
  VALUES (v_auth_id, p_full_name, p_username, p_role, p_address, true)
  RETURNING id INTO v_uid;
  RETURN v_uid;
END;
$$;

CREATE OR REPLACE FUNCTION bc_set_user_active(p_user_id uuid, p_active boolean)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_role text;
BEGIN
  IF NOT bc_is_admin() THEN RAISE EXCEPTION 'Only administrators can change accounts.'; END IF;
  SELECT role INTO v_role FROM bc_users WHERE id = p_user_id;
  IF v_role IS NULL THEN RAISE EXCEPTION 'Account not found.'; END IF;
  IF v_role = 'admin' THEN RAISE EXCEPTION 'Administrator accounts cannot be deactivated.'; END IF;
  UPDATE bc_users SET is_active = p_active WHERE id = p_user_id;
END;
$$;

-- ============ CATEGORIES ============

CREATE OR REPLACE FUNCTION bc_add_category(p_name text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT bc_is_admin() THEN RAISE EXCEPTION 'Only administrators can manage categories.'; END IF;
  INSERT INTO bc_categories (name) VALUES (p_name) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION bc_rename_category(p_id uuid, p_name text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT bc_is_admin() THEN RAISE EXCEPTION 'Only administrators can manage categories.'; END IF;
  UPDATE bc_categories SET name = p_name WHERE id = p_id;
END;
$$;

CREATE OR REPLACE FUNCTION bc_delete_category(p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT bc_is_admin() THEN RAISE EXCEPTION 'Only administrators can manage categories.'; END IF;
  IF EXISTS (SELECT 1 FROM bc_complaints WHERE category_id = p_id) THEN
    RAISE EXCEPTION 'This category has complaints, so it cannot be deleted.';
  END IF;
  DELETE FROM bc_categories WHERE id = p_id;
END;
$$;

-- ============ COMPLAINTS ============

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
  v_old_status text;
  v_resident uuid;
  v_code text;
BEGIN
  SELECT role INTO v_role FROM bc_users WHERE auth_user_id = auth.uid() AND is_active;
  IF v_role NOT IN ('admin','staff') THEN RAISE EXCEPTION 'Only barangay staff can manage complaints.'; END IF;

  SELECT status, resident_id, code INTO v_old_status, v_resident, v_code FROM bc_complaints WHERE id = p_complaint_id;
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
    VALUES (p_complaint_id, p_status, 'Status updated by ' || (SELECT full_name FROM bc_users WHERE auth_user_id = auth.uid()), auth.uid());
    INSERT INTO bc_notifications (user_id, message)
    VALUES (v_resident, 'Your complaint ' || v_code || ' is now ' || p_status || '.');
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION bc_respond_complaint(p_complaint_id uuid, p_response text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_role text; v_resident uuid; v_code text;
BEGIN
  SELECT role INTO v_role FROM bc_users WHERE auth_user_id = auth.uid() AND is_active;
  IF v_role NOT IN ('admin','staff') THEN RAISE EXCEPTION 'Only barangay staff can respond to complaints.'; END IF;
  IF p_response IS NULL OR trim(p_response) = '' THEN RAISE EXCEPTION 'Response cannot be empty.'; END IF;
  SELECT resident_id, code INTO v_resident, v_code FROM bc_complaints WHERE id = p_complaint_id;
  UPDATE bc_complaints SET response = p_response, updated_at = now() WHERE id = p_complaint_id;
  INSERT INTO bc_notifications (user_id, message)
  VALUES (v_resident, 'The barangay responded to ' || v_code || '.');
END;
$$;

-- ============ EVENTS ============

CREATE OR REPLACE FUNCTION bc_create_event(p_type text, p_title text, p_body text, p_event_date date, p_location text, p_notify boolean)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_id uuid;
BEGIN
  IF NOT bc_is_admin() THEN RAISE EXCEPTION 'Only administrators can post events.'; END IF;
  INSERT INTO bc_events (type, title, body, event_date, location, notified, created_by)
  VALUES (p_type, p_title, p_body, p_event_date, p_location, coalesce(p_notify, false), (SELECT id FROM bc_users WHERE auth_user_id = auth.uid()))
  RETURNING id INTO v_id;
  IF coalesce(p_notify, false) THEN
    INSERT INTO bc_notifications (user_id, message)
    SELECT u.id, CASE p_type WHEN 'event' THEN 'New event: ' ELSE 'New announcement: ' END || p_title
    FROM bc_users u WHERE u.role = 'resident' AND u.is_active;
  END IF;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION bc_notify_event(p_event_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_type text; v_title text;
BEGIN
  IF NOT bc_is_admin() THEN RAISE EXCEPTION 'Only administrators can notify residents.'; END IF;
  SELECT type, title INTO v_type, v_title FROM bc_events WHERE id = p_event_id;
  IF v_title IS NULL THEN RAISE EXCEPTION 'Event not found.'; END IF;
  UPDATE bc_events SET notified = true WHERE id = p_event_id;
  INSERT INTO bc_notifications (user_id, message)
  SELECT u.id, CASE v_type WHEN 'event' THEN 'New event: ' ELSE 'New announcement: ' END || v_title
  FROM bc_users u WHERE u.role = 'resident' AND u.is_active;
END;
$$;

CREATE OR REPLACE FUNCTION bc_delete_event(p_event_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT bc_is_admin() THEN RAISE EXCEPTION 'Only administrators can delete events.'; END IF;
  DELETE FROM bc_events WHERE id = p_event_id;
END;
$$;

-- ============ SETTINGS ============

CREATE OR REPLACE FUNCTION bc_update_settings(p_settings jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT bc_is_admin() THEN RAISE EXCEPTION 'Only administrators can change settings.'; END IF;
  INSERT INTO bc_settings (setting_key, setting_value)
  SELECT key, value #>> '{}' FROM jsonb_each(p_settings)
  ON CONFLICT (setting_key) DO UPDATE SET setting_value = excluded.setting_value;
END;
$$;

-- ============ SIGN-IN LOG ============

CREATE OR REPLACE FUNCTION bc_log_event(p_event text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_rec bc_users%ROWTYPE;
BEGIN
  IF p_event NOT IN ('Logged in','Logged out','Registered','Failed attempt') THEN RAISE EXCEPTION 'Invalid event.'; END IF;
  SELECT * INTO v_rec FROM bc_users WHERE auth_user_id = auth.uid();
  INSERT INTO bc_logins (user_id, username, full_name, role, event)
  VALUES (v_rec.id, v_rec.username, v_rec.full_name, v_rec.role, p_event);
END;
$$;

CREATE OR REPLACE FUNCTION bc_log_failed_attempt(p_username text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO bc_logins (user_id, username, full_name, role, event)
  VALUES (NULL, p_username, 'Unknown user', '', 'Failed attempt');
END;
$$;

-- ============ PERMISSIONS ============

REVOKE EXECUTE ON FUNCTION bc_create_user(text,text,text,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_create_user(text,text,text,text,text) TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_set_user_active(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_set_user_active(uuid, boolean) TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_add_category(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_add_category(text) TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_rename_category(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_rename_category(uuid, text) TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_delete_category(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_delete_category(uuid) TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_update_complaint(uuid,text,text,uuid,text,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_update_complaint(uuid,text,text,uuid,text,text,text) TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_respond_complaint(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_respond_complaint(uuid, text) TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_create_event(text,text,text,date,text,boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_create_event(text,text,text,date,text,boolean) TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_notify_event(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_notify_event(uuid) TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_delete_event(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_delete_event(uuid) TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_update_settings(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_update_settings(jsonb) TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_log_event(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_log_event(text) TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_log_failed_attempt(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_log_failed_attempt(text) TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_next_complaint_code() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_next_complaint_code() TO authenticated;