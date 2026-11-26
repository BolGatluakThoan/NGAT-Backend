ALTER TABLE student_accounts
  DROP CONSTRAINT student_accounts_role_check,
  ADD CONSTRAINT student_accounts_role_check
    CHECK (role IN ('student', 'admin', 'payment_reviewer')),
  ADD COLUMN access_status text NOT NULL DEFAULT 'free'
    CHECK (access_status IN ('free', 'pending_payment', 'paid')),
  ADD COLUMN access_expires_at timestamptz,
  ADD CONSTRAINT student_accounts_paid_expiry_check
    CHECK ((access_status = 'paid') = (access_expires_at IS NOT NULL));

CREATE TABLE payment_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled boolean NOT NULL DEFAULT false,
  amount numeric(12, 2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  currency text NOT NULL DEFAULT 'ETB' CHECK (currency ~ '^[A-Z]{3}$'),
  access_duration_days integer NOT NULL DEFAULT 30 CHECK (access_duration_days BETWEEN 1 AND 3650),
  details_visibility_minutes integer NOT NULL DEFAULT 5 CHECK (details_visibility_minutes BETWEEN 1 AND 1440),
  updated_by uuid REFERENCES student_accounts(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO payment_settings (id) VALUES (1);

CREATE TABLE payment_methods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  method_type text NOT NULL CHECK (method_type IN ('telebirr', 'mobile_banking', 'bank_transfer')),
  label text NOT NULL,
  institution_name text,
  account_holder text NOT NULL,
  recipient_value text NOT NULL,
  instructions text NOT NULL DEFAULT '',
  is_enabled boolean NOT NULL DEFAULT true,
  display_order integer NOT NULL DEFAULT 0 CHECK (display_order >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payment_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES student_accounts(id) ON DELETE CASCADE,
  method_id uuid NOT NULL REFERENCES payment_methods(id) ON DELETE RESTRICT,
  method_type text NOT NULL CHECK (method_type IN ('telebirr', 'mobile_banking', 'bank_transfer')),
  method_label text NOT NULL,
  institution_name text,
  account_holder text NOT NULL,
  recipient_value text NOT NULL,
  instructions text NOT NULL DEFAULT '',
  amount numeric(12, 2) NOT NULL CHECK (amount > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  access_duration_days integer NOT NULL CHECK (access_duration_days BETWEEN 1 AND 3650),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX payment_sessions_student_expiry_idx
  ON payment_sessions (student_id, expires_at DESC);

CREATE TABLE payment_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES student_accounts(id) ON DELETE CASCADE,
  payment_session_id uuid NOT NULL REFERENCES payment_sessions(id) ON DELETE RESTRICT,
  method_type text NOT NULL CHECK (method_type IN ('telebirr', 'mobile_banking', 'bank_transfer')),
  method_label text NOT NULL,
  institution_name text,
  amount numeric(12, 2) NOT NULL CHECK (amount > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  access_duration_days integer NOT NULL CHECK (access_duration_days BETWEEN 1 AND 3650),
  transaction_reference text NOT NULL,
  payer_identifier text,
  receipt_filename text,
  status text NOT NULL DEFAULT 'awaiting_receipt'
    CHECK (status IN ('awaiting_receipt', 'pending', 'approved', 'rejected', 'expired')),
  reviewer_id uuid REFERENCES student_accounts(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  rejection_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_submission_review_state_check CHECK (
    (status IN ('approved', 'rejected') AND reviewed_at IS NOT NULL AND reviewer_id IS NOT NULL)
    OR (status NOT IN ('approved', 'rejected') AND reviewed_at IS NULL AND reviewer_id IS NULL)
  )
);

CREATE UNIQUE INDEX payment_submissions_one_active_per_student_idx
  ON payment_submissions (student_id)
  WHERE status IN ('awaiting_receipt', 'pending');

CREATE INDEX payment_submissions_review_queue_idx
  ON payment_submissions (created_at DESC)
  WHERE status = 'pending';

CREATE INDEX payment_submissions_student_history_idx
  ON payment_submissions (student_id, created_at DESC);
