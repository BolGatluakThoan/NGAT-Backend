ALTER TABLE payment_submissions
  ADD COLUMN automated_review_status text NOT NULL DEFAULT 'not_checked'
    CHECK (automated_review_status IN ('not_checked', 'matched', 'uncertain')),
  ADD COLUMN automated_review_confidence numeric(5,2),
  ADD COLUMN automated_review_at timestamptz;
