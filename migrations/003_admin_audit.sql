CREATE TABLE admin_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES student_accounts(id) ON DELETE RESTRICT,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  changed_fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX admin_audit_events_actor_created_idx
  ON admin_audit_events (actor_id, created_at DESC);
CREATE INDEX admin_audit_events_entity_idx
  ON admin_audit_events (entity_type, entity_id, created_at DESC);
