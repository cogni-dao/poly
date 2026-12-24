CREATE TABLE "poly_twin_replay_orders" (
	"billing_account_id" text NOT NULL,
	"order_id" text NOT NULL,
	"engine_version" text NOT NULL,
	"source" text NOT NULL,
	"state" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"condition_id" text NOT NULL,
	"token_id" text NOT NULL,
	"side" text NOT NULL,
	"limit_price" double precision NOT NULL,
	"size_shares" double precision NOT NULL,
	"placed_ms" bigint,
	"cancel_ms" bigint,
	"algorithm_id" text,
	"planner_digest" text,
	"config_hash" text,
	"tape_id" text,
	"tape_gap_free" boolean DEFAULT false NOT NULL,
	"live_filled_shares" double precision,
	"live_fill_count" integer,
	"live_fee_usdc" double precision,
	"live_markout_30s" double precision,
	"twin_filled_shares_queue_on" double precision,
	"twin_filled_shares_queue_off" double precision,
	"twin_fill_count_queue_on" integer,
	"twin_fee_queue_on" double precision,
	"twin_markout_30s_queue_on" double precision,
	"order_class" text NOT NULL,
	"exclusion_reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_twin_replay_orders_pk" PRIMARY KEY("billing_account_id","order_id","engine_version"),
	CONSTRAINT "poly_twin_replay_orders_source_check" CHECK ("poly_twin_replay_orders"."source" IN ('live','paper')),
	CONSTRAINT "poly_twin_replay_orders_state_check" CHECK ("poly_twin_replay_orders"."state" IN ('pending','final')),
	CONSTRAINT "poly_twin_replay_orders_side_check" CHECK ("poly_twin_replay_orders"."side" IN ('BUY','SELL')),
	CONSTRAINT "poly_twin_replay_orders_exclusion_reason_check" CHECK ("poly_twin_replay_orders"."exclusion_reason" IS NULL OR "poly_twin_replay_orders"."exclusion_reason" IN ('no_tape','tape_gap','no_receipt_times','cancel_unanchored','open_at_end','fill_incomplete','version_unjournaled'))
);
--> statement-breakpoint
ALTER TABLE "poly_twin_replay_orders" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "poly_twin_replay_orders" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "poly_twin_replay_orders_account_src_ver_obs_idx" ON "poly_twin_replay_orders" USING btree ("billing_account_id","source","engine_version","observed_at","order_id");--> statement-breakpoint
CREATE INDEX "poly_twin_replay_orders_observed_at_idx" ON "poly_twin_replay_orders" USING btree ("observed_at");--> statement-breakpoint
ALTER TABLE "poly_twin_replay_orders" SET (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 5000);
