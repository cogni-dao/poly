CREATE TABLE "poly_merge_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"billing_account_id" text NOT NULL,
	"funder_address" text NOT NULL,
	"condition_id" text NOT NULL,
	"yes_position_id" text NOT NULL,
	"no_position_id" text NOT NULL,
	"protocol" text NOT NULL,
	"flavor" text NOT NULL,
	"collateral_token" text NOT NULL,
	"merge_amount_atomic" text NOT NULL,
	"expected_usdc_atomic" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"tx_hashes" text[] DEFAULT ARRAY[]::text[] NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"error_class" text,
	"last_error" text,
	"gas_usd_est" text,
	"receipt_burn_observed" boolean,
	"submitted_at_block" bigint,
	"dry_run" boolean DEFAULT true NOT NULL,
	"enqueued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp with time zone,
	"confirmed_at" timestamp with time zone,
	"abandoned_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_merge_jobs_funder_lower_check" CHECK ("poly_merge_jobs"."funder_address" ~ '^0x[a-f0-9]{40}$'),
	CONSTRAINT "poly_merge_jobs_condition_lower_check" CHECK ("poly_merge_jobs"."condition_id" ~ '^0x[a-f0-9]{64}$'),
	CONSTRAINT "poly_merge_jobs_collateral_lower_check" CHECK ("poly_merge_jobs"."collateral_token" ~ '^0x[a-f0-9]{40}$'),
	CONSTRAINT "poly_merge_jobs_protocol_check" CHECK ("poly_merge_jobs"."protocol" IN ('ctf', 'pm_v2')),
	CONSTRAINT "poly_merge_jobs_flavor_check" CHECK ("poly_merge_jobs"."flavor" IN ('ctf-standard', 'ctf-neg-risk', 'pm-v2-router')),
	CONSTRAINT "poly_merge_jobs_amount_atomic_check" CHECK ("poly_merge_jobs"."merge_amount_atomic" ~ '^[1-9][0-9]*$'),
	CONSTRAINT "poly_merge_jobs_expected_usdc_atomic_check" CHECK ("poly_merge_jobs"."expected_usdc_atomic" ~ '^[1-9][0-9]*$'),
	CONSTRAINT "poly_merge_jobs_status_check" CHECK ("poly_merge_jobs"."status" IN ('pending', 'claimed', 'submitted', 'confirmed', 'failed_transient', 'abandoned', 'skipped')),
	CONSTRAINT "poly_merge_jobs_attempt_count_check" CHECK ("poly_merge_jobs"."attempt_count" >= 0),
	CONSTRAINT "poly_merge_jobs_error_class_check" CHECK ("poly_merge_jobs"."error_class" IS NULL OR "poly_merge_jobs"."error_class" IN ('transient_exhausted', 'malformed'))
);
--> statement-breakpoint
ALTER TABLE "poly_merge_jobs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "poly_merge_jobs_active_funder_cond_uq" ON "poly_merge_jobs" USING btree ("funder_address","condition_id") WHERE "poly_merge_jobs"."status" IN ('pending', 'claimed', 'submitted', 'failed_transient');--> statement-breakpoint
CREATE INDEX "poly_merge_jobs_pending_idx" ON "poly_merge_jobs" USING btree ("enqueued_at") WHERE "poly_merge_jobs"."status" IN ('pending', 'failed_transient');--> statement-breakpoint
CREATE INDEX "poly_merge_jobs_submitted_finality_idx" ON "poly_merge_jobs" USING btree ("funder_address","submitted_at_block") WHERE "poly_merge_jobs"."status" = 'submitted';--> statement-breakpoint
CREATE INDEX "poly_merge_jobs_account_status_confirmed_idx" ON "poly_merge_jobs" USING btree ("billing_account_id","status","confirmed_at");--> statement-breakpoint
ALTER TABLE "poly_merge_jobs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "poly_merge_jobs_select" ON "poly_merge_jobs" AS PERMISSIVE FOR SELECT TO public USING (
	"billing_account_id" IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
	OR agent_has_scope("billing_account_id", 'account:read')
);