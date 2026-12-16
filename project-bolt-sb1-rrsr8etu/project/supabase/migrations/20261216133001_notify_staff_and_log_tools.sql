/*
# Resident-to-staff notifications, log clearing, response-change notification

1. New Functions
- `bc_notify_staff(message)` — any authenticated user (typically a resident) sends one notification to all active admins and staff. Used for "new complaint" and "feedback received".
- `bc_clear_logins()` — admin-only; clears the sign-in audit log.

2. Modified Functions
- `bc_update_complaint` — now also notifies the resident when the response text changes (previously only status changes notified). `bc_respond_complaint` is dropped (merged into bc_update_complaint).

3. Security
- bc_notify_staff: EXECUTE to authenticated only; message content is the only input, recipients derived server-side.
- bc_clear_logins: EXECUTE to authenticated only; role checked inside (admin required).
*/

CREATE OR REPLACE FUNCTION bc_notify_staff(p_message text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF bc_my_role() IS NULL THEN RAISE EXCEPTION 'Sign in required.'; END IF;
  IF p_message IS NULL OR trim(p_message) = '' THEN RAISE EXCEPTION 'Message cannot be empty.'; END IF;
  INSERT INTO bc_notifications (user_id, message)
  SELECT id, p_message FROM bc_users WHERE role IN ('admin','staff') AND is_active;
END;
$$;

CREATE OR REPLACE FUNCTION bc_clear_logins()
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT bc_is_admin() THEN RAISE EXCEPTION 'Only administrators can clear the sign-in log.'; END IF;
  DELETE FROM bc_logins;
END;
$$;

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
  v_old_response text;
  v_resident uuid;
  v_code text;
BEGIN
  SELECT role INTO v_role FROM bc_users WHERE auth_user_id = auth.uid() AND is_active;
  IF v_role NOT IN ('admin','staff') THEN RAISE EXCEPTION 'Only barangay staff can manage complaints.'; END IF;

  SELECT status, resident_id, code, coalesce(response,'') INTO v_old_status, v_resident, v_code, v_old_response FROM bc_complaints WHERE id = p_complaint_id;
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

  IF coalesce(p_response, '') <> '' AND p_response IS DISTINCT FROM v_old_response THEN
    INSERT INTO bc_notifications (user_id, message)
    VALUES (v_resident, 'The barangay responded to ' || v_code || '.');
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS bc_respond_complaint(uuid, text);

REVOKE EXECUTE ON FUNCTION bc_notify_staff(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_notify_staff(text) TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_clear_logins() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_clear_logins() TO authenticated;
REVOKE EXECUTE ON FUNCTION bc_update_complaint(uuid,text,text,uuid,text,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION bc_update_complaint(uuid,text,text,uuid,text,text,text) TO authenticated;