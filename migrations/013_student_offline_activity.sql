CREATE TABLE student_lesson_activity (
  account_id uuid NOT NULL REFERENCES student_accounts(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  completed_at timestamptz,
  is_bookmarked boolean NOT NULL DEFAULT false,
  note text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, lesson_id),
  CONSTRAINT student_lesson_activity_note_length CHECK (char_length(note) <= 5000)
);

CREATE TABLE student_quiz_attempts (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES student_accounts(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  quiz_kind text NOT NULL CHECK (quiz_kind IN ('practice', 'mock')),
  answers jsonb NOT NULL,
  score integer NOT NULL CHECK (score >= 0),
  total_questions integer NOT NULL CHECK (total_questions > 0),
  answered_questions integer NOT NULL CHECK (answered_questions >= 0 AND answered_questions <= total_questions),
  elapsed_seconds integer NOT NULL CHECK (elapsed_seconds >= 0),
  submitted_at timestamptz NOT NULL,
  CONSTRAINT student_quiz_attempt_score CHECK (score <= total_questions)
);

CREATE INDEX student_quiz_attempts_account_submitted_idx
  ON student_quiz_attempts (account_id, submitted_at DESC);
