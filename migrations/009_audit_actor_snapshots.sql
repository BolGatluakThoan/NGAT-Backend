ALTER TABLE admin_audit_events
  ADD COLUMN actor_name text;

UPDATE admin_audit_events events
SET actor_name = accounts.display_name
FROM student_accounts accounts
WHERE accounts.id = events.actor_id;

ALTER TABLE admin_audit_events
  ALTER COLUMN actor_id DROP NOT NULL,
  ALTER COLUMN actor_name SET NOT NULL;

ALTER TABLE admin_audit_events
  DROP CONSTRAINT admin_audit_events_actor_id_fkey,
  ADD CONSTRAINT admin_audit_events_actor_id_fkey
    FOREIGN KEY (actor_id) REFERENCES student_accounts(id) ON DELETE SET NULL;