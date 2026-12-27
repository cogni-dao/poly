CREATE TABLE "poly_account_settlement_commands" (
	"billing_account_id" text NOT NULL,
	"environment" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"revision_after" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_id" text NOT NULL,
	"grant_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_account_settlement_commands_pk" PRIMARY KEY("billing_account_id","environment","idempotency_key"),
	CONSTRAINT "poly_account_settlement_commands_revision_after_check" CHECK ("poly_account_settlement_commands"."revision_after" >= 0),
	CONSTRAINT "poly_account_settlement_commands_actor_kind_check" CHECK ("poly_account_settlement_commands"."actor_kind" IN ('user', 'agent'))
);
--> statement-breakpoint
ALTER TABLE "poly_account_settlement_commands" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "poly_account_settlement_controls" (
	"billing_account_id" text NOT NULL,
	"environment" text NOT NULL,
	"merge_mode" text DEFAULT 'off' NOT NULL,
	"merge_allow_pm_v2" boolean DEFAULT true NOT NULL,
	"merge_min_shares" integer DEFAULT 5 NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"updated_by_actor_kind" text NOT NULL,
	"updated_by_actor_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_account_settlement_controls_pk" PRIMARY KEY("billing_account_id","environment"),
	CONSTRAINT "poly_account_settlement_controls_merge_mode_check" CHECK ("poly_account_settlement_controls"."merge_mode" IN ('off', 'dry_run', 'live')),
	CONSTRAINT "poly_account_settlement_controls_min_shares_check" CHECK ("poly_account_settlement_controls"."merge_min_shares" >= 1),
	CONSTRAINT "poly_account_settlement_controls_revision_check" CHECK ("poly_account_settlement_controls"."revision" >= 0),
	CONSTRAINT "poly_account_settlement_controls_actor_kind_check" CHECK ("poly_account_settlement_controls"."updated_by_actor_kind" IN ('user', 'agent'))
);
--> statement-breakpoint
ALTER TABLE "poly_account_settlement_controls" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "poly_account_settlement_controls" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "poly_account_settlement_controls_read" ON "poly_account_settlement_controls" FOR SELECT USING (
	"billing_account_id" IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
	OR agent_has_scope("billing_account_id", 'account:read')
);--> statement-breakpoint
CREATE POLICY "poly_account_settlement_controls_insert" ON "poly_account_settlement_controls" FOR INSERT WITH CHECK (
	"billing_account_id" IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
	OR (agent_has_scope("billing_account_id", 'account:read') AND agent_has_scope("billing_account_id", 'poly.account:write'))
);--> statement-breakpoint
CREATE POLICY "poly_account_settlement_controls_update" ON "poly_account_settlement_controls" FOR UPDATE USING (
	"billing_account_id" IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
	OR (agent_has_scope("billing_account_id", 'account:read') AND agent_has_scope("billing_account_id", 'poly.account:write'))
) WITH CHECK (
	"billing_account_id" IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
	OR (agent_has_scope("billing_account_id", 'account:read') AND agent_has_scope("billing_account_id", 'poly.account:write'))
);--> statement-breakpoint
ALTER TABLE "poly_account_settlement_commands" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "poly_account_settlement_commands_read" ON "poly_account_settlement_commands" FOR SELECT USING (
	"billing_account_id" IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
	OR agent_has_scope("billing_account_id", 'account:read')
);--> statement-breakpoint
CREATE POLICY "poly_account_settlement_commands_insert" ON "poly_account_settlement_commands" FOR INSERT WITH CHECK (
	(
		"billing_account_id" IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
		OR (agent_has_scope("billing_account_id", 'account:read') AND agent_has_scope("billing_account_id", 'poly.account:write'))
	)
	AND "actor_id" = current_setting('app.current_user_id', true)
);--> statement-breakpoint
CREATE TRIGGER "poly_account_settlement_commands_append_only" BEFORE UPDATE OR DELETE ON "poly_account_settlement_commands" FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation();--> statement-breakpoint
CREATE TRIGGER "poly_account_settlement_commands_no_truncate" BEFORE TRUNCATE ON "poly_account_settlement_commands" FOR EACH STATEMENT EXECUTE FUNCTION ledger_reject_mutation();--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "poly_account_settlement_commands" FROM PUBLIC;