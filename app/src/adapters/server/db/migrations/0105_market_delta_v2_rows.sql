-- Poly 0105 (EXPAND, idempotent): the saved inputs and results of the one market-delta calculator (story.5031, task.1791071019; design atom `market-delta-contract`). Creates the FINAL shape of four tables, each statement guarded so it can run again.
--   poly_public_position_legs  the ONE public resolved-book fact table (CLOSED + REDEEMABLE Data API v2 legs): typed calculator inputs, a hash, an absence tombstone. No raw payload. Class: fact. No RLS.
--   poly_market_resolutions    the ONE per-condition Gamma payout truth for the delta calculator; legs join it on condition_id. Class: fact. No RLS.
--   poly_market_delta_rows     one row per finished market per (our wallet, target wallet, calculator version). Class: read model. ENABLE + FORCE RLS, the `tenant_isolation` owner policy and the add-only FOR SELECT policy `poly_market_delta_rows_delegated_select` on the live predicate `agent_has_scope(billing_account_id, 'account:read')` of 0093.
--   poly_market_delta_runs     one run per wallet walk. Class: lineage (14 days). Internal, no RLS.
-- Why every statement is idempotent: candidate-a already ran an earlier shape of this work under other tags (an earlier 0101 and 0102). On that lane the tables exist, so these CREATEs do nothing and 0106 reconciles the shape. A fresh lane gets the final shape here and 0106 does nothing.
-- FORCE row level security is added by hand: drizzle-kit emits ENABLE only. The service-role writer (BYPASSRLS) is unaffected.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "poly_market_delta_rows" (
	"our_wallet" text NOT NULL,
	"target_wallet" text NOT NULL,
	"market" text NOT NULL,
	"calculator_version" integer NOT NULL,
	"billing_account_id" text NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	"our_legs" integer NOT NULL,
	"our_cost_usdc" numeric(20, 8) NOT NULL,
	"our_pnl_usdc" numeric(20, 8) NOT NULL,
	"our_return_pct" numeric(24, 8),
	"our_fees_usdc" numeric(20, 8) NOT NULL,
	"target_legs" integer NOT NULL,
	"target_cost_usdc" numeric(20, 8) NOT NULL,
	"target_pnl_usdc" numeric(20, 8) NOT NULL,
	"target_return_pct" numeric(24, 8),
	"target_fees_usdc" numeric(20, 8) NOT NULL,
	"entered" boolean NOT NULL,
	"signed_gap_pct" numeric(24, 8),
	"abs_gap_pct" numeric(24, 8),
	"row_hash" text NOT NULL,
	"run_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_market_delta_rows_our_wallet_target_wallet_market_calculator_version_pk" PRIMARY KEY("our_wallet","target_wallet","market","calculator_version"),
	CONSTRAINT "poly_market_delta_rows_wallet_shape" CHECK ("poly_market_delta_rows"."our_wallet" ~ '^0x[0-9a-f]{40}$' AND "poly_market_delta_rows"."target_wallet" ~ '^0x[0-9a-f]{40}$'),
	CONSTRAINT "poly_market_delta_rows_nonnegative_check" CHECK ("poly_market_delta_rows"."our_legs" >= 0 AND "poly_market_delta_rows"."target_legs" >= 0
        AND "poly_market_delta_rows"."our_cost_usdc" >= 0 AND "poly_market_delta_rows"."target_cost_usdc" >= 0
        AND "poly_market_delta_rows"."our_fees_usdc" >= 0 AND "poly_market_delta_rows"."target_fees_usdc" >= 0),
	CONSTRAINT "poly_market_delta_rows_target_present" CHECK ("poly_market_delta_rows"."target_legs" > 0 AND "poly_market_delta_rows"."target_cost_usdc" > 0 AND "poly_market_delta_rows"."target_return_pct" IS NOT NULL),
	CONSTRAINT "poly_market_delta_rows_entered_check" CHECK ("poly_market_delta_rows"."entered" = ("poly_market_delta_rows"."our_cost_usdc" > 0)),
	CONSTRAINT "poly_market_delta_rows_gap_check" CHECK (("poly_market_delta_rows"."entered" AND "poly_market_delta_rows"."our_return_pct" IS NOT NULL AND "poly_market_delta_rows"."signed_gap_pct" IS NOT NULL AND "poly_market_delta_rows"."abs_gap_pct" = abs("poly_market_delta_rows"."signed_gap_pct"))
        OR (NOT "poly_market_delta_rows"."entered" AND "poly_market_delta_rows"."our_return_pct" IS NULL AND "poly_market_delta_rows"."signed_gap_pct" IS NULL AND "poly_market_delta_rows"."abs_gap_pct" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "poly_market_delta_rows" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "poly_market_delta_rows" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "poly_market_delta_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_address" text NOT NULL,
	"calculator_version" integer NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"window_end" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"complete" boolean DEFAULT false NOT NULL,
	"reason" text,
	"pages" integer DEFAULT 0 NOT NULL,
	"requests" integer DEFAULT 0 NOT NULL,
	"changed_legs" integer DEFAULT 0 NOT NULL,
	"changed_rows" integer DEFAULT 0 NOT NULL,
	"stuck_events" integer DEFAULT 0 NOT NULL,
	"tombstoned_legs" integer DEFAULT 0 NOT NULL,
	"absent_legs" integer DEFAULT 0 NOT NULL,
	"dropped_legs" integer DEFAULT 0 NOT NULL,
	"resolution_disagreements" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "poly_market_delta_runs_wallet_shape" CHECK ("poly_market_delta_runs"."wallet_address" ~ '^0x[0-9a-f]{40}$'),
	CONSTRAINT "poly_market_delta_runs_counts_check" CHECK ("poly_market_delta_runs"."pages" >= 0 AND "poly_market_delta_runs"."requests" >= 0 AND "poly_market_delta_runs"."changed_legs" >= 0 AND "poly_market_delta_runs"."changed_rows" >= 0 AND "poly_market_delta_runs"."stuck_events" >= 0
        AND "poly_market_delta_runs"."tombstoned_legs" >= 0 AND "poly_market_delta_runs"."absent_legs" >= 0 AND "poly_market_delta_runs"."dropped_legs" >= 0
        AND "poly_market_delta_runs"."resolution_disagreements" >= 0),
	CONSTRAINT "poly_market_delta_runs_window_check" CHECK ("poly_market_delta_runs"."window_end" >= "poly_market_delta_runs"."window_start")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "poly_market_resolutions" (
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
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "poly_public_position_legs" (
	"wallet_address" text NOT NULL,
	"condition_id" text NOT NULL,
	"token_id" text NOT NULL,
	"status" text NOT NULL,
	"event_slug" text,
	"last_event_at" timestamp with time zone,
	"avg_price" double precision NOT NULL,
	"total_size" double precision NOT NULL,
	"current_size" double precision NOT NULL,
	"total_cost_usdc" double precision NOT NULL,
	"entry_fees_usdc" double precision,
	"realized_pnl" double precision NOT NULL,
	"percent_realized_pnl" double precision,
	"payload_hash" text NOT NULL,
	"last_seen_run_id" uuid NOT NULL,
	"absent_since" timestamp with time zone,
	"absent_runs" smallint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_public_position_legs_wallet_address_condition_id_token_id_status_pk" PRIMARY KEY("wallet_address","condition_id","token_id","status"),
	CONSTRAINT "poly_public_position_legs_wallet_shape" CHECK ("poly_public_position_legs"."wallet_address" ~ '^0x[0-9a-f]{40}$'),
	CONSTRAINT "poly_public_position_legs_condition_lower" CHECK ("poly_public_position_legs"."condition_id" = lower("poly_public_position_legs"."condition_id")),
	CONSTRAINT "poly_public_position_legs_status_check" CHECK ("poly_public_position_legs"."status" IN ('CLOSED','REDEEMABLE')),
	CONSTRAINT "poly_public_position_legs_absent_check" CHECK ("poly_public_position_legs"."absent_runs" >= 0 AND ("poly_public_position_legs"."absent_runs" = 0) = ("poly_public_position_legs"."absent_since" IS NULL))
);
--> statement-breakpoint
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'poly_market_delta_rows_billing_account_id_billing_accounts_id_fk' AND conrelid = '"poly_market_delta_rows"'::regclass) THEN ALTER TABLE "poly_market_delta_rows" ADD CONSTRAINT "poly_market_delta_rows_billing_account_id_billing_accounts_id_fk" FOREIGN KEY ("billing_account_id") REFERENCES "public"."billing_accounts"("id") ON DELETE cascade ON UPDATE no action; END IF; END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "poly_market_delta_rows_account_finished_idx" ON "poly_market_delta_rows" USING btree ("billing_account_id","target_wallet","finished_at" DESC NULLS LAST,"market");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "poly_market_delta_rows_account_abs_gap_idx" ON "poly_market_delta_rows" USING btree ("billing_account_id","target_wallet","abs_gap_pct" DESC NULLS LAST,"market");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "poly_market_delta_rows_market_idx" ON "poly_market_delta_rows" USING btree ("market","our_wallet","target_wallet");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "poly_market_delta_runs_wallet_complete_idx" ON "poly_market_delta_runs" USING btree ("wallet_address","complete","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "poly_market_resolutions_event_closed_time_idx" ON "poly_market_resolutions" USING btree ("event_closed_time");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "poly_public_position_legs_wallet_status_event_idx" ON "poly_public_position_legs" USING btree ("wallet_address","status","last_event_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "poly_public_position_legs_wallet_market_idx" ON "poly_public_position_legs" USING btree ("wallet_address","event_slug");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "poly_public_position_legs_condition_idx" ON "poly_public_position_legs" USING btree ("condition_id");--> statement-breakpoint
DROP POLICY IF EXISTS "tenant_isolation" ON "poly_market_delta_rows";--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "poly_market_delta_rows" AS PERMISSIVE FOR ALL TO public USING (EXISTS (
      SELECT 1 FROM "billing_accounts" ba
      WHERE ba."id" = "poly_market_delta_rows"."billing_account_id"
        AND ba."owner_user_id" = current_setting('app.current_user_id', true)
    )) WITH CHECK (EXISTS (
      SELECT 1 FROM "billing_accounts" ba
      WHERE ba."id" = "poly_market_delta_rows"."billing_account_id"
        AND ba."owner_user_id" = current_setting('app.current_user_id', true)
    ));--> statement-breakpoint
DROP POLICY IF EXISTS "poly_market_delta_rows_delegated_select" ON "poly_market_delta_rows";--> statement-breakpoint
CREATE POLICY "poly_market_delta_rows_delegated_select" ON "poly_market_delta_rows" AS PERMISSIVE FOR SELECT TO public USING (agent_has_scope("poly_market_delta_rows"."billing_account_id", 'account:read'));