-- Poly 0097 (EXPAND): the saved inputs and results of the one market-delta calculator (story.5031 S1, task.1791071019; design atom `market-delta-contract`). Three new tables, no data change, no drop.
--   poly_public_position_legs  public Data API v2 legs of both wallets + Gamma settle price/closedTime. Public data, no RLS (same family as poly_trader_*).
--   poly_market_delta_rows     one row per finished market per (our wallet, target wallet, calculator version). Private (which target a tenant copies): ENABLE + FORCE RLS, the existing
--                              `tenant_isolation` owner policy, plus the add-only FOR SELECT policy `poly_market_delta_rows_delegated_select` on the live predicate
--                              `agent_has_scope(billing_account_id, 'account:read')` of 0093 (agent_account_grants.sql). No principal seed: the metric grant goes to `node-ai` (0092).
--   poly_market_delta_runs     one run per wallet walk. Internal, no tenant column, no RLS.
-- FORCE row level security is added by hand: drizzle-kit emits ENABLE only. The service-role writer (BYPASSRLS) is unaffected; the app role sees only owned or delegated rows.
CREATE TABLE "poly_market_delta_rows" (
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
CREATE TABLE "poly_market_delta_runs" (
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
	CONSTRAINT "poly_market_delta_runs_wallet_shape" CHECK ("poly_market_delta_runs"."wallet_address" ~ '^0x[0-9a-f]{40}$'),
	CONSTRAINT "poly_market_delta_runs_counts_check" CHECK ("poly_market_delta_runs"."pages" >= 0 AND "poly_market_delta_runs"."requests" >= 0 AND "poly_market_delta_runs"."changed_legs" >= 0 AND "poly_market_delta_runs"."changed_rows" >= 0 AND "poly_market_delta_runs"."stuck_events" >= 0),
	CONSTRAINT "poly_market_delta_runs_window_check" CHECK ("poly_market_delta_runs"."window_end" >= "poly_market_delta_runs"."window_start")
);
--> statement-breakpoint
CREATE TABLE "poly_public_position_legs" (
	"wallet_address" text NOT NULL,
	"condition_id" text NOT NULL,
	"token_id" text NOT NULL,
	"status" text NOT NULL,
	"event_slug" text,
	"last_event_at" timestamp with time zone,
	"payload" jsonb NOT NULL,
	"payload_hash" text NOT NULL,
	"settle_price" numeric(20, 10),
	"closed_time" timestamp with time zone,
	"event_closed" boolean,
	"event_closed_time" timestamp with time zone,
	"run_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_public_position_legs_wallet_address_condition_id_token_id_status_pk" PRIMARY KEY("wallet_address","condition_id","token_id","status"),
	CONSTRAINT "poly_public_position_legs_wallet_shape" CHECK ("poly_public_position_legs"."wallet_address" ~ '^0x[0-9a-f]{40}$'),
	CONSTRAINT "poly_public_position_legs_condition_lower" CHECK ("poly_public_position_legs"."condition_id" = lower("poly_public_position_legs"."condition_id")),
	CONSTRAINT "poly_public_position_legs_status_check" CHECK ("poly_public_position_legs"."status" IN ('CLOSED','REDEEMABLE')),
	CONSTRAINT "poly_public_position_legs_settle_range" CHECK ("poly_public_position_legs"."settle_price" IS NULL OR ("poly_public_position_legs"."settle_price" >= 0 AND "poly_public_position_legs"."settle_price" <= 1))
);
--> statement-breakpoint
ALTER TABLE "poly_market_delta_rows" ADD CONSTRAINT "poly_market_delta_rows_billing_account_id_billing_accounts_id_fk" FOREIGN KEY ("billing_account_id") REFERENCES "public"."billing_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "poly_market_delta_rows_account_finished_idx" ON "poly_market_delta_rows" USING btree ("billing_account_id","target_wallet","finished_at" DESC NULLS LAST,"market");--> statement-breakpoint
CREATE INDEX "poly_market_delta_rows_account_abs_gap_idx" ON "poly_market_delta_rows" USING btree ("billing_account_id","target_wallet","abs_gap_pct" DESC NULLS LAST,"market");--> statement-breakpoint
CREATE INDEX "poly_market_delta_rows_run_idx" ON "poly_market_delta_rows" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "poly_market_delta_runs_wallet_complete_idx" ON "poly_market_delta_runs" USING btree ("wallet_address","complete","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "poly_public_position_legs_wallet_status_event_idx" ON "poly_public_position_legs" USING btree ("wallet_address","status","last_event_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "poly_public_position_legs_wallet_market_idx" ON "poly_public_position_legs" USING btree ("wallet_address","event_slug");--> statement-breakpoint
CREATE INDEX "poly_public_position_legs_closed_time_idx" ON "poly_public_position_legs" USING btree ("closed_time");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "poly_market_delta_rows" AS PERMISSIVE FOR ALL TO public USING (EXISTS (
      SELECT 1 FROM "billing_accounts" ba
      WHERE ba."id" = "poly_market_delta_rows"."billing_account_id"
        AND ba."owner_user_id" = current_setting('app.current_user_id', true)
    )) WITH CHECK (EXISTS (
      SELECT 1 FROM "billing_accounts" ba
      WHERE ba."id" = "poly_market_delta_rows"."billing_account_id"
        AND ba."owner_user_id" = current_setting('app.current_user_id', true)
    ));--> statement-breakpoint
CREATE POLICY "poly_market_delta_rows_delegated_select" ON "poly_market_delta_rows" AS PERMISSIVE FOR SELECT TO public USING (agent_has_scope("poly_market_delta_rows"."billing_account_id", 'account:read'));