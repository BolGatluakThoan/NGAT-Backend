ALTER TABLE subjects
  ADD COLUMN source_key text;

CREATE UNIQUE INDEX subjects_source_key_unique_idx
  ON subjects (source_key)
  WHERE source_key IS NOT NULL;

ALTER TABLE lessons
  ADD COLUMN source_key text,
  ADD COLUMN parent_id uuid;

ALTER TABLE lessons
  ADD CONSTRAINT lessons_id_subject_unique UNIQUE (id, subject_id),
  ADD CONSTRAINT lessons_parent_same_subject_fk
    FOREIGN KEY (parent_id, subject_id)
    REFERENCES lessons (id, subject_id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT lessons_parent_not_self CHECK (parent_id IS NULL OR parent_id <> id);

CREATE UNIQUE INDEX lessons_source_key_unique_idx
  ON lessons (source_key)
  WHERE source_key IS NOT NULL;

CREATE INDEX lessons_parent_order_idx
  ON lessons (subject_id, parent_id, display_order, title)
  WHERE is_published;
