CREATE TABLE "poly_backtest_runs" (
	"environment" text NOT NULL,
	"run_id" text NOT NULL,
	"replay_engine" text NOT NULL,
	"status" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"duration_seconds" integer,
	"total_markets" integer,
	"settled_markets" integer,
	"arm_count" integer,
	"account_faults" integer,
	"read_errors" integer,
	"tape_gaps" integer,
	"state_lost_events" integer,
	"feed_gap_unknown_events" integer,
	"error_code" text,
	"commit_sha" text,
	"manifest_sha256" text,
	"patch_sha256" text,
	CONSTRAINT "poly_backtest_runs_pk" PRIMARY KEY("environment","run_id"),
	CONSTRAINT "poly_backtest_runs_replay_engine_check" CHECK ("poly_backtest_runs"."replay_engine" IN ('legacy','catalog')),
	CONSTRAINT "poly_backtest_runs_status_check" CHECK ("poly_backtest_runs"."status" IN ('running','done','failed','stopped')),
	CONSTRAINT "poly_backtest_runs_nonneg_counts_check" CHECK (("poly_backtest_runs"."duration_seconds" IS NULL OR "poly_backtest_runs"."duration_seconds" >= 0) AND ("poly_backtest_runs"."total_markets" IS NULL OR "poly_backtest_runs"."total_markets" >= 0) AND ("poly_backtest_runs"."settled_markets" IS NULL OR "poly_backtest_runs"."settled_markets" >= 0) AND ("poly_backtest_runs"."arm_count" IS NULL OR "poly_backtest_runs"."arm_count" >= 0) AND ("poly_backtest_runs"."account_faults" IS NULL OR "poly_backtest_runs"."account_faults" >= 0) AND ("poly_backtest_runs"."read_errors" IS NULL OR "poly_backtest_runs"."read_errors" >= 0) AND ("poly_backtest_runs"."tape_gaps" IS NULL OR "poly_backtest_runs"."tape_gaps" >= 0) AND ("poly_backtest_runs"."state_lost_events" IS NULL OR "poly_backtest_runs"."state_lost_events" >= 0) AND ("poly_backtest_runs"."feed_gap_unknown_events" IS NULL OR "poly_backtest_runs"."feed_gap_unknown_events" >= 0))
);
--> statement-breakpoint
ALTER TABLE "poly_backtest_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "poly_backtest_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "poly_backtest_runs_env_completed_idx" ON "poly_backtest_runs" USING btree ("environment","completed_at" DESC NULLS LAST) WHERE "poly_backtest_runs"."completed_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "poly_backtest_runs_env_running_idx" ON "poly_backtest_runs" USING btree ("environment","started_at") WHERE "poly_backtest_runs"."status" = 'running';