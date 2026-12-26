CREATE TABLE IF NOT EXISTS "TE_expense_sets" (
  id text PRIMARY KEY,
  name text NOT NULL,
  name_key text NOT NULL UNIQUE
);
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
