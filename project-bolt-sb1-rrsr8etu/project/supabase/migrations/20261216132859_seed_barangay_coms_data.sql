/*
# Seed Barangay Coms starter data

1. Purpose
- Insert the barangay settings, the six complaint categories, and the two sample events matching the original demo data.
- No user accounts are seeded here: accounts live in auth.users and cannot be created in a migration. The first person to register becomes... nobody special — see note below on the bootstrap admin.

2. Tables touched
- bc_settings: barangay_name, contact, office_hours.
- bc_categories: Noise; Garbage and Sanitation; Road and Streetlights; Peace and Order; Water and Drainage; Neighbor Dispute.
- bc_events: two sample rows (clean-up drive event + holiday office hours announcement).

3. Security
- No policy changes. Rows are readable through the existing SELECT policies.
- Idempotent: ON CONFLICT DO NOTHING on unique keys so re-running never duplicates.
*/

INSERT INTO bc_settings (setting_key, setting_value) VALUES
  ('barangay_name', 'Barangay San Isidro'),
  ('contact', '0917 000 0000'),
  ('office_hours', 'Mon to Fri, 8:00 AM to 5:00 PM')
ON CONFLICT (setting_key) DO NOTHING;

INSERT INTO bc_categories (name) VALUES
  ('Noise'), ('Garbage and Sanitation'), ('Road and Streetlights'),
  ('Peace and Order'), ('Water and Drainage'), ('Neighbor Dispute')
ON CONFLICT (name) DO NOTHING;

INSERT INTO bc_events (type, title, body, event_date, location, notified)
SELECT 'event', 'Barangay Clean-Up Drive', 'Bring gloves and a trash bag. Meet at the barangay hall.', current_date + 7, 'Barangay Hall', true
WHERE NOT EXISTS (SELECT 1 FROM bc_events WHERE title = 'Barangay Clean-Up Drive');

INSERT INTO bc_events (type, title, body, event_date, location, notified)
SELECT 'announcement', 'Office hours during the holidays', 'The barangay hall will close at noon on December 24 and 31.', NULL, NULL, true
WHERE NOT EXISTS (SELECT 1 FROM bc_events WHERE title = 'Office hours during the holidays');