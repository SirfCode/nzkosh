CREATE TABLE IF NOT EXISTS "TE_expense_sets" (
  id text PRIMARY KEY,
  name text NOT NULL,
  name_key text NOT NULL UNIQUE,
  participants jsonb NOT NULL DEFAULT '["owner", "member2", "member3"]'::jsonb
);
ALTER TABLE "TE_expense_sets" ADD COLUMN IF NOT EXISTS participants jsonb NOT NULL DEFAULT '["owner", "member2", "member3"]'::jsonb;
CREATE TABLE IF NOT EXISTS "TE_ledger" (
  id text PRIMARY KEY,
  date date NOT NULL,
  created bigint NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  details jsonb NOT NULL,
  set_id text REFERENCES "TE_expense_sets"(id)
);
CREATE TABLE IF NOT EXISTS "TE_combined_settlements" (
  id text PRIMARY KEY,
  date date NOT NULL,
  created bigint NOT NULL,
  details jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS "TE_ledger_state" (
  id integer PRIMARY KEY CHECK (id = 1),
  revision bigint NOT NULL CHECK (revision >= 0),
  import_digest text
);
INSERT INTO "TE_ledger_state" (id, revision) VALUES (1, 0) ON CONFLICT (id) DO NOTHING;
CREATE TABLE IF NOT EXISTS "TE_transaction_requests" (
  id text PRIMARY KEY,
  target_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('create', 'edit', 'delete', 'combined')),
  base_revision bigint,
  before_data jsonb,
  after_data jsonb,
  submitted_at bigint NOT NULL,
  submitted_by text NOT NULL,
  submitted_subject text NOT NULL,
  decision text CHECK (decision IN ('approved', 'declined', 'withdrawn')),
  decided_at bigint,
  decided_by text,
  decided_subject text,
  CHECK ((decision IS NULL AND decided_at IS NULL AND decided_by IS NULL AND decided_subject IS NULL)
    OR (decision IS NOT NULL AND decided_at IS NOT NULL AND decided_by IS NOT NULL AND decided_subject IS NOT NULL
      AND ((decision = 'withdrawn') = (submitted_subject = decided_subject))))
);
CREATE UNIQUE INDEX IF NOT EXISTS "TE_one_pending_transaction_request"
  ON "TE_transaction_requests" (target_id) WHERE decision IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "TE_one_pending_combined_settlement"
  ON "TE_transaction_requests" (action) WHERE decision IS NULL AND action = 'combined';
