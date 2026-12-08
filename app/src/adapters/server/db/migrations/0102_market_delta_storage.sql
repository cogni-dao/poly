-- Poly 0102 (EXPAND, ALTER only apart from one new table): the storage shape of the market-delta tables, rev 8 of the design atom `market-delta-contract` (story.5031, task.1791071021).
-- Migration 0101 stays byte-for-byte as it was applied on candidate-a (build f450704b). A lane that ran 0101 applies only this migration; a lane that never ran it applies 0101 and then this one.
--   poly_public_position_legs   drop the raw `payload` jsonb for typed calculator inputs (backfilled from the payload), add the absence tombstone, drop the per-leg resolution columns (moved to poly_market_resolutions).
--   poly_market_resolutions     new: the ONE per-condition Gamma payout truth, joined by condition_id. Class: fact. No RLS.
--   poly_market_delta_runs      add the tombstone and resolution-disagreement counters.
--   poly_market_delta_rows      swap the unused run index for the market index of by-reference retention.
-- The DELETE below removes only legs whose stored vendor row lacks a required input (it could never feed a row). Expected on candidate-a: 0 such legs. The count could not be queried from outside that lane before this migration.
-- The `payload_hash` of existing legs hashed the whole vendor row; the writer rewrites a leg whose hash differs on its next complete walk, so the old value is harmless.
ALTER TABLE "poly_market_delta_runs" ADD COLUMN "tombstoned_legs" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_market_delta_runs" ADD COLUMN "absent_legs" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_market_delta_runs" ADD COLUMN "dropped_legs" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_market_delta_runs" ADD COLUMN "resolution_disagreements" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_market_delta_runs" DROP CONSTRAINT "poly_market_delta_runs_counts_check";--> statement-breakpoint
ALTER TABLE "poly_market_delta_runs" ADD CONSTRAINT "poly_market_delta_runs_counts_check" CHECK ("poly_market_delta_runs"."pages" >= 0 AND "poly_market_delta_runs"."requests" >= 0 AND "poly_market_delta_runs"."changed_legs" >= 0 AND "poly_market_delta_runs"."changed_rows" >= 0 AND "poly_market_delta_runs"."stuck_events" >= 0
        AND "poly_market_delta_runs"."tombstoned_legs" >= 0 AND "poly_market_delta_runs"."absent_legs" >= 0 AND "poly_market_delta_runs"."dropped_legs" >= 0
        AND "poly_market_delta_runs"."resolution_disagreements" >= 0);--> statement-breakpoint
CREATE TABLE "poly_market_resolutions" (
	"condition_id" text PRIMARY KEY NOT NULL,
	"event_slug" text,
	"event_id" text,
	"title" text,
	"token_ids" text[] NOT NULL,
	"outcomes" text[],
	"payouts" double precision[] NOT NULL,
	"closed_time" timestamp with time zone NOT NULL,
	"event_closed" boolean,
	"event_closed_time" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_market_resolutions_condition_lower" CHECK ("poly_market_resolutions"."condition_id" = lower("poly_market_resolutions"."condition_id")),
	CONSTRAINT "poly_market_resolutions_payouts_check" CHECK (cardinality("poly_market_resolutions"."token_ids") >= 1
        AND cardinality("poly_market_resolutions"."token_ids") = cardinality("poly_market_resolutions"."payouts")
        AND ("poly_market_resolutions"."outcomes" IS NULL OR cardinality("poly_market_resolutions"."outcomes") = cardinality("poly_market_resolutions"."token_ids"))
        AND 0 <= ALL ("poly_market_resolutions"."payouts") AND 1 >= ALL ("poly_market_resolutions"."payouts"))
);--> statement-breakpoint
CREATE INDEX "poly_market_resolutions_event_closed_time_idx" ON "poly_market_resolutions" USING btree ("event_closed_time");--> statement-breakpoint
DELETE FROM "poly_public_position_legs" WHERE "payload"->>'avg_price' IS NULL OR "payload"->>'total_size' IS NULL OR "payload"->>'current_size' IS NULL OR "payload"->>'total_cost_usdc' IS NULL OR "payload"->>'realized_pnl' IS NULL;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN "avg_price" double precision;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN "total_size" double precision;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN "current_size" double precision;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN "total_cost_usdc" double precision;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN "entry_fees_usdc" double precision;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN "realized_pnl" double precision;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN "percent_realized_pnl" double precision;--> statement-breakpoint
UPDATE "poly_public_position_legs" SET "avg_price" = ("payload"->>'avg_price')::double precision, "total_size" = ("payload"->>'total_size')::double precision, "current_size" = ("payload"->>'current_size')::double precision, "total_cost_usdc" = ("payload"->>'total_cost_usdc')::double precision, "entry_fees_usdc" = ("payload"->>'entry_fees_usdc')::double precision, "realized_pnl" = ("payload"->>'realized_pnl')::double precision, "percent_realized_pnl" = ("payload"->>'percent_realized_pnl')::double precision;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ALTER COLUMN "avg_price" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ALTER COLUMN "total_size" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ALTER COLUMN "current_size" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ALTER COLUMN "total_cost_usdc" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ALTER COLUMN "realized_pnl" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" RENAME COLUMN "run_id" TO "last_seen_run_id";--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN "absent_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD COLUMN "absent_runs" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" DROP CONSTRAINT "poly_public_position_legs_settle_range";--> statement-breakpoint
DROP INDEX "poly_public_position_legs_closed_time_idx";--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" DROP COLUMN "payload";--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" DROP COLUMN "settle_price";--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" DROP COLUMN "closed_time";--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" DROP COLUMN "event_closed";--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" DROP COLUMN "event_closed_time";--> statement-breakpoint
ALTER TABLE "poly_public_position_legs" ADD CONSTRAINT "poly_public_position_legs_absent_check" CHECK ("poly_public_position_legs"."absent_runs" >= 0 AND ("poly_public_position_legs"."absent_runs" = 0) = ("poly_public_position_legs"."absent_since" IS NULL));--> statement-breakpoint
CREATE INDEX "poly_public_position_legs_condition_idx" ON "poly_public_position_legs" USING btree ("condition_id");--> statement-breakpoint
DROP INDEX "poly_market_delta_rows_run_idx";--> statement-breakpoint
CREATE INDEX "poly_market_delta_rows_market_idx" ON "poly_market_delta_rows" USING btree ("market","our_wallet","target_wallet");
