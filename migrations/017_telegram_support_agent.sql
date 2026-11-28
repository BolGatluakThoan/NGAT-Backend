CREATE TABLE telegram_support_chats (
  chat_id text PRIMARY KEY,
  history jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_message_at timestamptz,
  context_revision integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE telegram_support_updates (
  update_id bigint PRIMARY KEY,
  processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX telegram_support_chats_updated_at_idx
  ON telegram_support_chats (updated_at);

CREATE INDEX telegram_support_updates_processed_at_idx
  ON telegram_support_updates (processed_at);
