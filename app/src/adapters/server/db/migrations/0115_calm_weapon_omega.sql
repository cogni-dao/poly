CREATE TABLE "poly_algorithm_commands" (
	"billing_account_id" text NOT NULL,
	"environment" text NOT NULL,
	"algorithm_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"actor_id" text NOT NULL,
	"grant_id" text,
	"request" jsonb NOT NULL,
	"result" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_algorithm_commands_billing_account_id_environment_algorithm_id_idempotency_key_pk" PRIMARY KEY("billing_account_id","environment","algorithm_id","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "poly_algorithm_controls" (
	"billing_account_id" text NOT NULL,
	"environment" text NOT NULL,
	"algorithm_id" text NOT NULL,
	"desired_enabled" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"config" jsonb NOT NULL,
	"risk_start" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_algorithm_controls_billing_account_id_environment_algorithm_id_pk" PRIMARY KEY("billing_account_id","environment","algorithm_id")
);
--> statement-breakpoint
CREATE TABLE "poly_algorithm_observations" (
	"billing_account_id" text NOT NULL,
	"environment" text NOT NULL,
	"algorithm_id" text NOT NULL,
	"observed_revision" integer NOT NULL,
	"stop_status" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "poly_algorithm_observations_billing_account_id_environment_algorithm_id_pk" PRIMARY KEY("billing_account_id","environment","algorithm_id")
);

--> statement-breakpoint
ALTER TABLE "poly_algorithm_controls" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "poly_algorithm_controls" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "poly_algorithm_controls_read" ON "poly_algorithm_controls" FOR SELECT USING (
 billing_account_id IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
 OR agent_has_scope(billing_account_id, 'account:read')
);

--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "poly_algorithm_observations_read" ON "poly_algorithm_observations" FOR SELECT USING (
 billing_account_id IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
 OR agent_has_scope(billing_account_id, 'account:read')
);

--> statement-breakpoint
ALTER TABLE "poly_algorithm_commands" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "poly_algorithm_commands" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "poly_algorithm_commands_read" ON "poly_algorithm_commands" FOR SELECT USING (
 billing_account_id IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
 OR agent_has_scope(billing_account_id, 'account:read')
);
--> statement-breakpoint
CREATE POLICY "poly_algorithm_controls_write" ON "poly_algorithm_controls" FOR UPDATE USING ((billing_account_id IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true)) OR (agent_has_scope(billing_account_id, 'account:read') AND agent_has_scope(billing_account_id, 'poly.account:write')))) WITH CHECK ((billing_account_id IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true)) OR (agent_has_scope(billing_account_id, 'account:read') AND agent_has_scope(billing_account_id, 'poly.account:write'))));
--> statement-breakpoint
CREATE POLICY "poly_algorithm_commands_write" ON "poly_algorithm_commands" FOR INSERT WITH CHECK ((billing_account_id IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true)) OR (agent_has_scope(billing_account_id, 'account:read') AND agent_has_scope(billing_account_id, 'poly.account:write'))) AND actor_id = current_setting('app.current_user_id', true));
--> statement-breakpoint
CREATE TRIGGER "poly_algorithm_commands_append_only" BEFORE UPDATE OR DELETE ON "poly_algorithm_commands" FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER "poly_algorithm_commands_no_truncate" BEFORE TRUNCATE ON "poly_algorithm_commands" FOR EACH STATEMENT EXECUTE FUNCTION ledger_reject_mutation();
--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "poly_algorithm_commands" FROM PUBLIC;
