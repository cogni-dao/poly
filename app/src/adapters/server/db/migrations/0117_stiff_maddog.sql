CREATE INDEX IF NOT EXISTS "poly_copy_trade_fills_maker_unresolved_idx" ON "poly_copy_trade_fills" USING btree ("billing_account_id","mode") WHERE "poly_copy_trade_fills"."algorithm_id" = 'poly.market-maker.two-sided' AND ("poly_copy_trade_fills"."status" IN ('pending', 'open', 'partial', 'error') OR ("poly_copy_trade_fills"."status" = 'canceled' AND ("poly_copy_trade_fills"."attributes"->'final_order_observation'->>'status') IS DISTINCT FROM 'canceled'));
--> statement-breakpoint
CREATE POLICY "poly_algorithm_controls_insert" ON "poly_algorithm_controls" FOR INSERT WITH CHECK ((billing_account_id IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true)) OR (agent_has_scope(billing_account_id, 'account:read') AND agent_has_scope(billing_account_id, 'poly.account:write'))));
--> statement-breakpoint
UPDATE "poly_algorithm_controls"
SET "config" = (
  (("config"->'policy') - 'venue')
  || CASE
    WHEN jsonb_typeof("config"->'policy'->'risk') = 'object'
    THEN jsonb_build_object('risk', ("config"->'policy'->'risk') - 'canaryStartMs')
    ELSE '{}'::jsonb
  END
)
WHERE "config" ? 'policy' AND "config" ? 'seedVersion';
