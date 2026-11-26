CREATE TABLE contact_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  email text,
  phone text,
  message text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT contact_messages_contact_required CHECK (email IS NOT NULL OR phone IS NOT NULL)
);

CREATE INDEX contact_messages_created_idx ON contact_messages (created_at DESC);