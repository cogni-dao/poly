CREATE TABLE "poly_wallet_rewards_payouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"billing_account_id" text NOT NULL,
	"wallet_address" text NOT NULL,
	"payout_key" text NOT NULL,
	"transaction_hash" text NOT NULL,
	"log_index" integer,
	"external_id" text,
	"condition_id" text NOT NULL,
	"paid_at" timestamp with time zone NOT NULL,
	"usdc_atomic" bigint NOT NULL,
	"source_payload" jsonb NOT NULL,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_wallet_rewards_payouts_wallet_lower_check" CHECK ("poly_wallet_rewards_payouts"."wallet_address" ~ '^0x[0-9a-f]{40}$'),
	CONSTRAINT "poly_wallet_rewards_payouts_usdc_atomic_nonneg_check" CHECK ("poly_wallet_rewards_payouts"."usdc_atomic" >= 0),
	CONSTRAINT "poly_wallet_rewards_payouts_log_index_nonneg_check" CHECK ("poly_wallet_rewards_payouts"."log_index" IS NULL OR "poly_wallet_rewards_payouts"."log_index" >= 0)
);
--> statement-breakpoint
ALTER TABLE "poly_wallet_rewards_payouts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "poly_wallet_rewards_sync_state" (
	"billing_account_id" text NOT NULL,
	"wallet_address" text NOT NULL,
	"synced_from" timestamp with time zone,
	"synced_through" timestamp with time zone,
	"last_cursor" text,
	"last_run_status" text NOT NULL,
	"last_complete_at" timestamp with time zone,
	"source_complete" boolean NOT NULL,
	"rows_scanned" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_wallet_rewards_sync_state_pk" PRIMARY KEY("billing_account_id","wallet_address"),
	CONSTRAINT "poly_wallet_rewards_sync_state_wallet_lower_check" CHECK ("poly_wallet_rewards_sync_state"."wallet_address" ~ '^0x[0-9a-f]{40}$'),
	CONSTRAINT "poly_wallet_rewards_sync_state_status_check" CHECK ("poly_wallet_rewards_sync_state"."last_run_status" IN ('complete','truncated','failed')),
	CONSTRAINT "poly_wallet_rewards_sync_state_rows_scanned_check" CHECK ("poly_wallet_rewards_sync_state"."rows_scanned" >= 0),
	CONSTRAINT "poly_wallet_rewards_sync_state_window_check" CHECK ("poly_wallet_rewards_sync_state"."synced_from" IS NULL OR "poly_wallet_rewards_sync_state"."synced_through" IS NULL OR "poly_wallet_rewards_sync_state"."synced_through" >= "poly_wallet_rewards_sync_state"."synced_from")
);
--> statement-breakpoint
ALTER TABLE "poly_wallet_rewards_sync_state" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "poly_wallet_rewards_payouts_account_wallet_key_idx" ON "poly_wallet_rewards_payouts" USING btree ("billing_account_id","wallet_address","payout_key");--> statement-breakpoint
CREATE INDEX "poly_wallet_rewards_payouts_account_wallet_paid_idx" ON "poly_wallet_rewards_payouts" USING btree ("billing_account_id","wallet_address","paid_at");--> statement-breakpoint
ALTER TABLE "poly_wallet_rewards_payouts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "poly_wallet_rewards_payouts_read" ON "poly_wallet_rewards_payouts" FOR SELECT USING (
	billing_account_id IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
	OR agent_has_scope(billing_account_id, 'account:read')
);--> statement-breakpoint
ALTER TABLE "poly_wallet_rewards_sync_state" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "poly_wallet_rewards_sync_state_read" ON "poly_wallet_rewards_sync_state" FOR SELECT USING (
	billing_account_id IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
	OR agent_has_scope(billing_account_id, 'account:read')
);