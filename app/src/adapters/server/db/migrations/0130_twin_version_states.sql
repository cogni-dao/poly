CREATE TABLE "poly_twin_version_states" (
	"billing_account_id" text NOT NULL,
	"environment" text NOT NULL,
	"algorithm_id" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"state" text NOT NULL,
	"reason" text,
	"source_revision" integer,
	"source_key" text,
	"source_policy_hash" text,
	"twin_revision" integer,
	"twin_key" text,
	"twin_policy_hash" text,
	CONSTRAINT "poly_twin_version_states_billing_account_id_environment_algorithm_id_started_at_pk" PRIMARY KEY("billing_account_id","environment","algorithm_id","started_at"),
	CONSTRAINT "poly_twin_version_states_state_check" CHECK ("poly_twin_version_states"."state" IN ('match','skew','unknown','source_off'))
);
--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" ADD COLUMN "planner_digest" text;
--> statement-breakpoint
ALTER TABLE "poly_twin_version_states" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "poly_twin_version_states" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "poly_twin_version_states_read" ON "poly_twin_version_states" FOR SELECT USING (
	billing_account_id IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
	OR agent_has_scope(billing_account_id, 'account:read')
);
