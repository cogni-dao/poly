-- Poly 0109 (story.5037, task.1791071047): an approved agent may create and tune its OWN leased copy targets on an account it holds grants for.
-- Design: https://poly.cognidao.org/knowledge/copy-setup-write-capability. The app check is `authorizeAccountWrite()`; these policies are the backstop and use the
--   same live predicate, `agent_has_scope(account, scope)` (migration 0093), so the app check and row-level security cannot disagree.
-- What it adds:
--   1. `poly_copy_trade_targets.created_via_grant_id` (the `poly.account:write` agent_roles row that created the target; NULL = owner-created) and
--      `agent_lease_expires_at` (NULL = no lease; the mirror enumerator skips a row past it). Nullable, no default, no rewrite.
--   2. The append-only audit `poly_copy_setup_audit`: INSERT and SELECT only. UPDATE, DELETE and TRUNCATE are revoked from every grantee and a trigger raises on
--      each (the trigger also binds the table owner). A change must carry `before` (CHECK), so a missing `before` aborts the write.
--   3. Delegated INSERT and UPDATE policies on `poly_copy_trade_targets`. Both need BOTH scopes (`poly.account:write` and `account:read`). WITH CHECK pins
--      `created_by_user_id` to the account owner, `mirror_max_usdc_per_trade <= 5`, a ceiling-bounded sizing kind (`auto`, `min_bet`,
--      `target_percentile_scaled`; `mirror_fill_exact` copies the target's fill size and `position_gap` sizes from a capital budget, so neither is bounded by
--      the $5 ceiling), a creating grant that is the caller's own write grant on this account, and a lease of at most 7200 s. UPDATE's USING admits only rows created through one of the caller's own grants (agent_roles shows a connection only its own rows),
--      so owner-created targets stay read-only to agents. The owner policy `tenant_isolation` is unchanged.
--   4. A delegated SELECT policy on `billing_accounts` for a holder of both scopes: the WITH CHECK above must read the account owner, and the account row is
--      otherwise invisible to a delegate (FORCE row-level security). Permissive policies OR together; the owner policy is unchanged.
-- LOCKS: CREATE POLICY takes ACCESS EXCLUSIVE on billing_accounts and poly_copy_trade_targets until commit. `lock_timeout` fails a blocked migrate fast while the old
--   release keeps serving.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "poly_copy_trade_targets" ADD COLUMN "created_via_grant_id" uuid;--> statement-breakpoint
ALTER TABLE "poly_copy_trade_targets" ADD COLUMN "agent_lease_expires_at" timestamp with time zone;--> statement-breakpoint
CREATE TABLE "poly_copy_setup_audit" (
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
CREATE UNIQUE INDEX "poly_copy_setup_audit_idempotency_idx" ON "poly_copy_setup_audit" USING btree ("billing_account_id","principal_user_id","idempotency_key") WHERE "poly_copy_setup_audit"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "poly_copy_setup_audit_account_created_idx" ON "poly_copy_setup_audit" USING btree ("billing_account_id","created_at");--> statement-breakpoint
-- Append-only: the shared reject function `ledger_reject_mutation()` (migration 0011) on UPDATE and DELETE, and on TRUNCATE (statement level).
CREATE TRIGGER "poly_copy_setup_audit_append_only"
  BEFORE UPDATE OR DELETE ON "poly_copy_setup_audit"
  FOR EACH ROW EXECUTE FUNCTION ledger_reject_mutation();--> statement-breakpoint
CREATE TRIGGER "poly_copy_setup_audit_no_truncate"
  BEFORE TRUNCATE ON "poly_copy_setup_audit"
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_reject_mutation();--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "poly_copy_setup_audit" FROM PUBLIC;--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "poly_copy_setup_audit" FROM CURRENT_USER;--> statement-breakpoint
DO $poly0109_revoke$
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
$poly0109_revoke$;--> statement-breakpoint
ALTER TABLE "poly_copy_setup_audit" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "poly_copy_setup_audit" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- An agent writes an audit row only as itself, for an account it holds the write scope on, naming its own write grant on that account.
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
-- The account owner reads every audit row of its account; an agent reads its own rows (idempotent replay, read-back).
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
  AND "poly_copy_trade_targets"."mirror_max_usdc_per_trade" <= 5
  AND "poly_copy_trade_targets"."sizing_policy_kind" IN ('auto','min_bet','target_percentile_scaled')
  AND EXISTS (
    SELECT 1 FROM agent_roles r
    WHERE r.id = "poly_copy_trade_targets"."created_via_grant_id"
      AND r.scope = 'poly.account:write'
      AND r.account_id = "poly_copy_trade_targets"."billing_account_id"
  )
  AND "poly_copy_trade_targets"."agent_lease_expires_at" IS NOT NULL
  AND "poly_copy_trade_targets"."agent_lease_expires_at" <= now() + interval '7200 seconds'
);--> statement-breakpoint
CREATE POLICY "poly_copy_trade_targets_delegated_update" ON "poly_copy_trade_targets" AS PERMISSIVE FOR UPDATE TO public USING (
  agent_has_scope("poly_copy_trade_targets"."billing_account_id", 'poly.account:write')
  AND agent_has_scope("poly_copy_trade_targets"."billing_account_id", 'account:read')
  AND EXISTS (SELECT 1 FROM agent_roles r WHERE r.id = "poly_copy_trade_targets"."created_via_grant_id")
) WITH CHECK (
  agent_has_scope("poly_copy_trade_targets"."billing_account_id", 'poly.account:write')
  AND agent_has_scope("poly_copy_trade_targets"."billing_account_id", 'account:read')
  AND "poly_copy_trade_targets"."created_by_user_id" = (
    SELECT ba.owner_user_id FROM billing_accounts ba WHERE ba.id = "poly_copy_trade_targets"."billing_account_id"
  )
  AND "poly_copy_trade_targets"."mirror_max_usdc_per_trade" <= 5
  AND "poly_copy_trade_targets"."sizing_policy_kind" IN ('auto','min_bet','target_percentile_scaled')
  AND EXISTS (
    SELECT 1 FROM agent_roles r
    WHERE r.id = "poly_copy_trade_targets"."created_via_grant_id"
      AND r.scope = 'poly.account:write'
      AND r.account_id = "poly_copy_trade_targets"."billing_account_id"
  )
  AND "poly_copy_trade_targets"."agent_lease_expires_at" IS NOT NULL
  AND "poly_copy_trade_targets"."agent_lease_expires_at" <= now() + interval '7200 seconds'
);
