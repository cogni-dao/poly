-- Relevant candidate DDL at 7c2b869be, before main installed its own 0127.
CREATE TABLE "poly_maker_runtime_state" (
	"billing_account_id" text NOT NULL,
	"environment" text NOT NULL,
	"algorithm_id" text NOT NULL,
	"condition_id" text NOT NULL,
	"control_revision" integer NOT NULL,
	"config_hash" text NOT NULL,
	"planner_digest" text NOT NULL,
	"phase" text NOT NULL,
	"event_id" text,
	"event_slug" text,
	"sport_tag" text,
	"requires_live_period" boolean DEFAULT false NOT NULL,
	"start_ms" bigint,
	"end_ms" bigint,
	"tokens" jsonb,
	"armed_at_ms" bigint,
	"entered_at_ms" bigint,
	"spent_until_ms" bigint,
	"rank_strikes" integer DEFAULT 0 NOT NULL,
	"over_checks" integer DEFAULT 0 NOT NULL,
	"last_fill_at_by_token" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_maker_runtime_state_billing_account_id_environment_algorithm_id_condition_id_pk" PRIMARY KEY("billing_account_id","environment","algorithm_id","condition_id")
);
--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" ADD COLUMN IF NOT EXISTS "halt_reason" text;--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" ADD COLUMN IF NOT EXISTS "halt_night_start_ms" bigint;--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" ADD COLUMN IF NOT EXISTS "halt_revision" integer;--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" ADD COLUMN IF NOT EXISTS "halt_risk_start_ms" bigint;--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" ADD COLUMN IF NOT EXISTS "halt_loss_budget_usd" double precision;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "poly_maker_runtime_state_expires_at_idx" ON "poly_maker_runtime_state" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "poly_maker_runtime_state" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "poly_maker_runtime_state" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "poly_maker_runtime_state_read" ON "poly_maker_runtime_state" FOR SELECT USING (
	billing_account_id IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
	OR agent_has_scope(billing_account_id, 'account:read')
);
ALTER TABLE "poly_algorithm_observations" ADD COLUMN "halt_night_loss_stop_usd" double precision;
