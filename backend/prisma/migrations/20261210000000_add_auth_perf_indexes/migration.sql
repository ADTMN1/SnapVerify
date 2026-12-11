-- Additive production-readiness migration: auth/session indexes + lastUsedAt.
--
-- PRODUCTION APPLICATION (do not apply automatically):
--   CREATE INDEX CONCURRENTLY cannot run inside a transaction block, and
--   `prisma migrate deploy` wraps migrations in a transaction. Therefore in
--   production apply this file's statements DIRECTLY with psql in autocommit
--   mode (no BEGIN/COMMIT wrapper), then record it as applied:
--       psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migration.sql
--       npx prisma migrate resolve --applied 20261210000000_add_auth_perf_indexes
--   Every statement below is additive and idempotent (IF NOT EXISTS / guarded
--   backfill), so re-running after a partial failure is safe. No rows are
--   dropped or rewritten destructively; existing users, sessions,
--   subscriptions and OTP records are preserved.
--
-- Local/dev note: if you must run this through `prisma migrate deploy`
-- against a disposable database, remove the CONCURRENTLY keyword locally;
-- do not commit that variant.

-- 1. Session activity timestamp used by refresh-token pruning.
--    Nullable first so existing rows can be backfilled from createdAt before
--    the column is constrained and given its default.
ALTER TABLE "refresh_tokens" ADD COLUMN IF NOT EXISTS "lastUsedAt" TIMESTAMP(3);

UPDATE "refresh_tokens" SET "lastUsedAt" = "createdAt" WHERE "lastUsedAt" IS NULL;

ALTER TABLE "refresh_tokens" ALTER COLUMN "lastUsedAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "refresh_tokens" ALTER COLUMN "lastUsedAt" SET NOT NULL;

-- 2. Indexes (built without locking writes; safe on populated tables).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "refresh_tokens_userId_idx"
  ON "refresh_tokens"("userId");

CREATE INDEX CONCURRENTLY IF NOT EXISTS "subscriptions_organizationId_idx"
  ON "subscriptions"("organizationId");

CREATE INDEX CONCURRENTLY IF NOT EXISTS "verification_logs_organizationId_createdAt_idx"
  ON "verification_logs"("organizationId", "createdAt");

CREATE INDEX CONCURRENTLY IF NOT EXISTS "activity_logs_organizationId_createdAt_idx"
  ON "activity_logs"("organizationId", "createdAt");
