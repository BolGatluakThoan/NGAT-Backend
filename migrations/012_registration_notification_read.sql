ALTER TABLE student_accounts
  ADD COLUMN registration_notification_read_at timestamptz;

UPDATE student_accounts
SET registration_notification_read_at = now();

CREATE INDEX student_accounts_unread_registration_notification_idx
  ON student_accounts (created_at DESC)
  WHERE role = 'student' AND registration_notification_read_at IS NULL;
