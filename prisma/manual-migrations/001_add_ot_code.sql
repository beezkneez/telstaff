-- 001 — Add `code` to OTWPCache so it can hold OTWP and OTNP side by side.
--
-- RUN THIS ONCE against the Railway database BEFORE deploying the matching schema
-- change, and before running scripts/backfill-ot.mjs.
--
--   psql "$DATABASE_URL" -f prisma/manual-migrations/001_add_ot_code.sql
--
-- WHY MANUAL: this project deploys with `prisma db push --accept-data-loss` (see the
-- "start" script in package.json), which reshapes constraints on every Railway boot.
-- Doing this step explicitly and idempotently first means `db push` finds the schema
-- already correct and becomes a no-op, instead of us trusting a --accept-data-loss run
-- to rewrite a unique index on a table holding months of scraped history.
--
-- SAFETY: no data is lost. Existing rows are all OTWP, so backfilling code='OTWP' keeps
-- every row unique under the new key — (date, platoon, shift) was already unique, so
-- (date, platoon, shift, 'OTWP') is too. Idempotent: safe to run more than once.

BEGIN;

-- 1. Add the column with a default so existing rows become explicit OTWP rows.
ALTER TABLE "OTWPCache"
  ADD COLUMN IF NOT EXISTS "code" TEXT NOT NULL DEFAULT 'OTWP';

-- 2. Swap the unique constraint to include the code.
--    Prisma names @@unique indexes "<Table>_<col>_<col>_key".
DROP INDEX IF EXISTS "OTWPCache_date_platoon_shift_key";

CREATE UNIQUE INDEX IF NOT EXISTS "OTWPCache_date_platoon_shift_code_key"
  ON "OTWPCache" ("date", "platoon", "shift", "code");

-- 3. Index for the per-code YTD queries the analytics tab will run.
CREATE INDEX IF NOT EXISTS "OTWPCache_code_date_idx"
  ON "OTWPCache" ("code", "date");

COMMIT;

-- Verify:
--   SELECT code, count(*), min(date), max(date) FROM "OTWPCache" GROUP BY code;
-- Before the backfill this should show exactly one row: OTWP.
