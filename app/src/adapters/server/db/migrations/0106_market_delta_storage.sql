-- Poly 0106 (idempotent reconcile): bring an EARLIER shape of the market-delta tables to the final shape that 0105 creates (story.5031, task.1791071021; design atom `market-delta-contract`).
-- candidate-a ran an earlier 0101 (legs with a raw `payload` jsonb and per-leg settle columns) and an earlier 0102 under other tags. On that lane the tables already exist, so 0105 changed nothing and this migration does the work. On a fresh lane 0105 already made the final shape and every statement below does nothing. Every statement can run again.
-- The guarded DELETE removes only legs whose stored vendor row lacks a required input (it could never feed a row). Expected on candidate-a: 0 such legs; the count could not be queried from outside that lane.
-- The `payload_hash` of existing legs hashed the whole vendor row; the writer rewrites a leg whose hash differs on its next complete walk, so the old value is harmless.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "poly_market_delta_runs" ADD COLUMN IF NOT EXISTS "tombstoned_legs" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_market_delta_runs" ADD COLUMN IF NOT EXISTS "absent_legs" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_market_delta_runs" ADD COLUMN IF NOT EXISTS "dropped_legs" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_market_delta_runs" ADD COLUMN IF NOT EXISTS "resolution_disagreements" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_market_delta_runs" DROP CONSTRAINT IF EXISTS "poly_market_delta_runs_counts_check";--> statement-breakpoint
ALTER TABLE "poly_market_delta_runs" ADD CONSTRAINT "poly_market_delta_runs_counts_check" CHECK ("poly_market_delta_runs"."pages" >= 0 AND "poly_market_delta_runs"."requests" >= 0 AND "poly_market_delta_runs"."changed_legs" >= 0 AND "poly_market_delta_runs"."changed_rows" >= 0 AND "poly_market_delta_runs"."stuck_events" >= 0
        AND "poly_market_delta_runs"."tombstoned_legs" >= 0 AND "poly_market_delta_runs"."absent_legs" >= 0 AND "poly_market_delta_runs"."dropped_legs" >= 0
        AND "poly_market_delta_runs"."resolution_disagreements" >= 0);--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN IF NOT EXISTS "avg_price" double precision;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN IF NOT EXISTS "total_size" double precision;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN IF NOT EXISTS "current_size" double precision;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN IF NOT EXISTS "total_cost_usdc" double precision;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN IF NOT EXISTS "entry_fees_usdc" double precision;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN IF NOT EXISTS "realized_pnl" double precision;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN IF NOT EXISTS "percent_realized_pnl" double precision;--> statement-breakpoint
DO $$ BEGIN IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'poly_public_position_legs' AND column_name = 'payload') THEN EXECUTE 'DELETE FROM "poly_public_position_legs" WHERE "payload"->>''avg_price'' IS NULL OR "payload"->>''total_size'' IS NULL OR "payload"->>''current_size'' IS NULL OR "payload"->>''total_cost_usdc'' IS NULL OR "payload"->>''realized_pnl'' IS NULL'; EXECUTE 'UPDATE "poly_public_position_legs" SET "avg_price" = ("payload"->>''avg_price'')::double precision, "total_size" = ("payload"->>''total_size'')::double precision, "current_size" = ("payload"->>''current_size'')::double precision, "total_cost_usdc" = ("payload"->>''total_cost_usdc'')::double precision, "entry_fees_usdc" = ("payload"->>''entry_fees_usdc'')::double precision, "realized_pnl" = ("payload"->>''realized_pnl'')::double precision, "percent_realized_pnl" = ("payload"->>''percent_realized_pnl'')::double precision WHERE "avg_price" IS NULL'; END IF; END $$;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ALTER COLUMN "avg_price" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ALTER COLUMN "total_size" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ALTER COLUMN "current_size" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ALTER COLUMN "total_cost_usdc" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ALTER COLUMN "realized_pnl" SET NOT NULL;--> statement-breakpoint
DO $$ BEGIN IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'poly_public_position_legs' AND column_name = 'run_id') AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'poly_public_position_legs' AND column_name = 'last_seen_run_id') THEN ALTER TABLE "poly_public_position_legs" RENAME COLUMN "run_id" TO "last_seen_run_id"; END IF; END $$;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN IF NOT EXISTS "absent_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN IF NOT EXISTS "absent_runs" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" DROP CONSTRAINT IF EXISTS "poly_public_position_legs_settle_range";--> statement-breakpoint
DROP INDEX IF EXISTS "poly_public_position_legs_closed_time_idx";--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" DROP COLUMN IF EXISTS "payload";--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" DROP COLUMN IF EXISTS "settle_price";--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" DROP COLUMN IF EXISTS "closed_time";--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" DROP COLUMN IF EXISTS "event_closed";--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" DROP COLUMN IF EXISTS "event_closed_time";--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" DROP CONSTRAINT IF EXISTS "poly_public_position_legs_absent_check";--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD CONSTRAINT "poly_public_position_legs_absent_check" CHECK ("poly_public_position_legs"."absent_runs" >= 0 AND ("poly_public_position_legs"."absent_runs" = 0) = ("poly_public_position_legs"."absent_since" IS NULL));--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "poly_public_position_legs_condition_idx" ON "poly_public_position_legs" USING btree ("condition_id");--> statement-breakpoint
DROP INDEX IF EXISTS "poly_market_delta_rows_run_idx";--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "poly_market_delta_rows_market_idx" ON "poly_market_delta_rows" USING btree ("market","our_wallet","target_wallet");
