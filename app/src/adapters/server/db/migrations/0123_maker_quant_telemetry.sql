CREATE TABLE "poly_maker_quant_telemetry" (
	"billing_account_id" text NOT NULL,
	"environment" text NOT NULL,
	"algorithm_id" text NOT NULL,
	"cancel_build_sha" text,
	"cancel_sample_count" integer,
	"cancel_censored_count" integer,
	"cancel_p50_ms" double precision,
	"cancel_p95_ms" double precision,
	"cancel_observed_at" timestamp with time zone,
	"markout_breach_night_start_ms" bigint,
	"markout_breach_build_sha" text,
	"markout_breach_reason" text,
	"markout_breach_observed_at" timestamp with time zone,
	CONSTRAINT "poly_maker_quant_telemetry_billing_account_id_environment_algorithm_id_pk" PRIMARY KEY("billing_account_id","environment","algorithm_id")
);
--> statement-breakpoint
ALTER TABLE "poly_maker_quant_telemetry" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "poly_maker_quant_telemetry" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "poly_maker_quant_telemetry_read" ON "poly_maker_quant_telemetry" FOR SELECT USING (
	billing_account_id IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
	OR agent_has_scope(billing_account_id, 'account:read')
);
