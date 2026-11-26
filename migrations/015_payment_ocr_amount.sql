ALTER TABLE payment_submissions
  DROP CONSTRAINT payment_submissions_automated_review_status_check,
  ADD CONSTRAINT payment_submissions_automated_review_status_check
    CHECK (automated_review_status IN ('not_checked', 'matched', 'partial', 'uncertain')),
  ADD COLUMN ocr_detected_amount numeric(12, 2)
    CHECK (ocr_detected_amount IS NULL OR ocr_detected_amount > 0);
