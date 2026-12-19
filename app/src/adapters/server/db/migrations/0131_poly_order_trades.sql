CREATE TABLE "poly_order_trades" (
	"billing_account_id" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"venue_trade_id" text NOT NULL,
	"order_id" text NOT NULL,
	"condition_id" text,
	"token_id" text NOT NULL,
	"side" text NOT NULL,
	"price" numeric(20, 8) NOT NULL,
	"shares" numeric(20, 8) NOT NULL,
	"fee_rate_bps" numeric(12, 4),
	"fee_usdc" numeric(20, 8),
	"venue_fill_role" text NOT NULL,
	"match_time" timestamp with time zone NOT NULL,
	"tx_hash" text,
	"algorithm_id" text,
	"config_hash" text,
	"correlation_id" text,
	CONSTRAINT "poly_order_trades_billing_account_id_order_id_venue_trade_id_pk" PRIMARY KEY("billing_account_id","order_id","venue_trade_id")
);
--> statement-breakpoint
CREATE INDEX "poly_order_trades_account_time_idx" ON "poly_order_trades" USING btree ("billing_account_id","match_time","venue_trade_id","order_id");--> statement-breakpoint
ALTER TABLE "poly_order_trades" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "poly_order_trades" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "poly_order_trades_select" ON "poly_order_trades" AS PERMISSIVE FOR SELECT TO public USING (
	"billing_account_id" IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
	OR agent_has_scope("billing_account_id", 'account:read')
);--> statement-breakpoint
CREATE POLICY "poly_order_trades_insert" ON "poly_order_trades" AS PERMISSIVE FOR INSERT TO public WITH CHECK (
	"billing_account_id" IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
	AND "created_by_user_id" = current_setting('app.current_user_id', true)
);
