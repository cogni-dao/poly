-- Poly 0110 (story.5037, task.1791071047): converge every database onto the grant-only `poly.account:write` schema of 0109.
-- Why: 0109 was edited in place after one flight. candidate-a applied the FIRST 0109 (hash 84868167…), which added
--   `poly_copy_trade_targets.agent_lease_expires_at` and `created_via_grant_id` and delegated INSERT/UPDATE policies with a $5 ceiling,
--   a sizing-kind list, an own-rows rule and a lease. drizzle skips an applied tag, so the edited 0109 never reached that database.
--   A fresh database runs the edited 0109. This migration is idempotent and leaves BOTH states identical:
--   1. Drop every story.5037 delegated policy by name (IF EXISTS), then the two old-only columns (IF EXISTS). The old policies reference
--      those columns, so the policies go first.
--   2. Re-assert the audit table, its indexes, append-only triggers and revokes, and row-level security (IF NOT EXISTS / DROP+CREATE).
--   3. Re-create the grant-only policies exactly as the edited 0109 declares them.
-- LOCKS: ACCESS EXCLUSIVE on billing_accounts, poly_copy_trade_targets, poly_copy_target_condition_baseline and poly_copy_setup_audit
--   until commit. `lock_timeout` fails a blocked migrate fast while the old release keeps serving.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DROP POLICY IF EXISTS "poly_copy_setup_audit_delegated_insert" ON "poly_copy_setup_audit";--> statement-breakpoint
DROP POLICY IF EXISTS "poly_copy_setup_audit_select" ON "poly_copy_setup_audit";--> statement-breakpoint
DROP POLICY IF EXISTS "poly_account_write_delegated_select" ON "billing_accounts";--> statement-breakpoint
DROP POLICY IF EXISTS "poly_copy_trade_targets_delegated_insert" ON "poly_copy_trade_targets";--> statement-breakpoint
DROP POLICY IF EXISTS "poly_copy_trade_targets_delegated_update" ON "poly_copy_trade_targets";--> statement-breakpoint
DROP POLICY IF EXISTS "poly_copy_target_condition_baseline_delegated_select" ON "poly_copy_target_condition_baseline";--> statement-breakpoint
DROP POLICY IF EXISTS "poly_copy_target_condition_baseline_delegated_delete" ON "poly_copy_target_condition_baseline";--> statement-breakpoint
ALTER TABLE "poly_copy_trade_targets" DROP COLUMN IF EXISTS "agent_lease_expires_at";--> statement-breakpoint
ALTER TABLE "poly_copy_trade_targets" DROP COLUMN IF EXISTS "created_via_grant_id";--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "poly_copy_setup_audit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"billing_account_id" text NOT NULL,
	"principal_user_id" text NOT NULL,
	"grant_id" uuid NOT NULL,
	"target_id" uuid NOT NULL,
	"target_wallet" text NOT NULL,
	"action" text NOT NULL,
	"outcome" text NOT NULL,
	"before" jsonb,
	"after" jsonb NOT NULL,
	"config_hash" text NOT NULL,
	"params_hash" text NOT NULL,
	"idempotency_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_copy_setup_audit_action_check" CHECK ("poly_copy_setup_audit"."action" IN ('set','disable')),
	CONSTRAINT "poly_copy_setup_audit_outcome_check" CHECK ("poly_copy_setup_audit"."outcome" IN ('created','updated','disabled')),
	CONSTRAINT "poly_copy_setup_audit_change_has_before" CHECK ("poly_copy_setup_audit"."outcome" = 'created' OR "poly_copy_setup_audit"."before" IS NOT NULL)
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "poly_copy_setup_audit_idempotency_idx" ON "poly_copy_setup_audit" USING btree ("billing_account_id","principal_user_id","idempotency_key") WHERE "poly_copy_setup_audit"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "poly_copy_setup_audit_account_created_idx" ON "poly_copy_setup_audit" USING btree ("billing_account_id","created_at");--> statement-breakpoint
DROP TRIGGER IF EXISTS "poly_copy_setup_audit_append_only" ON "poly_copy_setup_audit";--> statement-breakpoint
CREATE TRIGGER "poly_copy_setup_audit_append_only"
  BEFORE UPDATE OR DELETE ON "poly_copy_setup_audit"
  FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation();--> statement-breakpoint
DROP TRIGGER IF EXISTS "poly_copy_setup_audit_no_truncate" ON "poly_copy_setup_audit";--> statement-breakpoint
CREATE TRIGGER "poly_copy_setup_audit_no_truncate"
  BEFORE TRUNCATE ON "poly_copy_setup_audit"
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_reject_mutation();--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "poly_copy_setup_audit" FROM PUBLIC;--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "poly_copy_setup_audit" FROM CURRENT_USER;--> statement-breakpoint
DO $poly0110_revoke$
DECLARE
  grantee_name text;
BEGIN
  -- Default privileges hand the new table to the service and read-only roles too; revoke the mutating privileges from every grantee, by name.
  FOR grantee_name IN
    SELECT DISTINCT g.grantee FROM information_schema.role_table_grants g
    WHERE g.table_schema = 'public' AND g.table_name = 'poly_copy_setup_audit'
      AND g.privilege_type IN ('UPDATE', 'DELETE', 'TRUNCATE') AND g.grantee <> 'PUBLIC'
  LOOP
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON public.poly_copy_setup_audit FROM %I', grantee_name);
  END LOOP;
END
$poly0110_revoke$;--> statement-breakpoint
ALTER TABLE "poly_copy_setup_audit" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "poly_copy_setup_audit" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "poly_copy_setup_audit_delegated_insert" ON "poly_copy_setup_audit" AS PERMISSIVE FOR INSERT TO public WITH CHECK (
  "poly_copy_setup_audit"."principal_user_id" = current_setting('app.current_user_id', true)
  AND agent_has_scope("poly_copy_setup_audit"."billing_account_id", 'poly.account:write')
  AND EXISTS (
    SELECT 1 FROM agent_roles r
    WHERE r.id = "poly_copy_setup_audit"."grant_id"
      AND r.scope = 'poly.account:write'
      AND r.account_id = "poly_copy_setup_audit"."billing_account_id"
  )
);--> statement-breakpoint
CREATE POLICY "poly_copy_setup_audit_select" ON "poly_copy_setup_audit" AS PERMISSIVE FOR SELECT TO public USING (
  "poly_copy_setup_audit"."principal_user_id" = current_setting('app.current_user_id', true)
  OR "poly_copy_setup_audit"."billing_account_id" IN (
    SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true)
  )
);--> statement-breakpoint
CREATE POLICY "poly_account_write_delegated_select" ON "billing_accounts" AS PERMISSIVE FOR SELECT TO public USING (
  agent_has_scope("billing_accounts"."id", 'poly.account:write') AND agent_has_scope("billing_accounts"."id", 'account:read')
);--> statement-breakpoint
CREATE POLICY "poly_copy_trade_targets_delegated_insert" ON "poly_copy_trade_targets" AS PERMISSIVE FOR INSERT TO public WITH CHECK (
  agent_has_scope("poly_copy_trade_targets"."billing_account_id", 'poly.account:write')
  AND agent_has_scope("poly_copy_trade_targets"."billing_account_id", 'account:read')
  AND "poly_copy_trade_targets"."created_by_user_id" = (
    SELECT ba.owner_user_id FROM billing_accounts ba WHERE ba.id = "poly_copy_trade_targets"."billing_account_id"
  )
);--> statement-breakpoint
CREATE POLICY "poly_copy_trade_targets_delegated_update" ON "poly_copy_trade_targets" AS PERMISSIVE FOR UPDATE TO public USING (
  agent_has_scope("poly_copy_trade_targets"."billing_account_id", 'poly.account:write')
  AND agent_has_scope("poly_copy_trade_targets"."billing_account_id", 'account:read')
) WITH CHECK (
  agent_has_scope("poly_copy_trade_targets"."billing_account_id", 'poly.account:write')
  AND agent_has_scope("poly_copy_trade_targets"."billing_account_id", 'account:read')
  AND "poly_copy_trade_targets"."created_by_user_id" = (
    SELECT ba.owner_user_id FROM billing_accounts ba WHERE ba.id = "poly_copy_trade_targets"."billing_account_id"
  )
);--> statement-breakpoint
CREATE POLICY "poly_copy_target_condition_baseline_delegated_select" ON "poly_copy_target_condition_baseline" AS PERMISSIVE FOR SELECT TO public USING (
  agent_has_scope("poly_copy_target_condition_baseline"."billing_account_id", 'poly.account:write')
  AND agent_has_scope("poly_copy_target_condition_baseline"."billing_account_id", 'account:read')
);--> statement-breakpoint
CREATE POLICY "poly_copy_target_condition_baseline_delegated_delete" ON "poly_copy_target_condition_baseline" AS PERMISSIVE FOR DELETE TO public USING (
  agent_has_scope("poly_copy_target_condition_baseline"."billing_account_id", 'poly.account:write')
  AND agent_has_scope("poly_copy_target_condition_baseline"."billing_account_id", 'account:read')
);
