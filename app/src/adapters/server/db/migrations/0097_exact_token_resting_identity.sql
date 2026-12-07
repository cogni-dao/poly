-- bug.5054: unknown active mirror token identity aborts migration; reconcile from recorded intent.
-- Fixed paper release-qualification fixtures have no exchange token; COALESCE retains their old slot.
-- Install the replacement before dropping the old guard. Never cancel orders to force rollback.
ALTER TABLE "poly_copy_trade_fills" ADD CONSTRAINT "poly_copy_trade_fills_active_token_identity" CHECK (
      NOT ("poly_copy_trade_fills"."status" IN ('pending','open','partial')
        AND ("poly_copy_trade_fills"."position_lifecycle" IS NULL OR "poly_copy_trade_fills"."position_lifecycle" IN ('unresolved','open','closing'))
        AND "poly_copy_trade_fills"."attributes"->>'closed_at' IS NULL
        AND COALESCE("poly_copy_trade_fills"."attributes"->>'position_gap_version', '') <> '3'
        AND "poly_copy_trade_fills"."attributes"->'release_qualification' IS NULL)
      OR COALESCE(jsonb_typeof("poly_copy_trade_fills"."attributes"->'token_id') = 'string'
        AND length(btrim("poly_copy_trade_fills"."attributes"->>'token_id')) > 0, false)
    );--> statement-breakpoint
CREATE UNIQUE INDEX "poly_copy_trade_fills_one_open_per_market_token" ON "poly_copy_trade_fills" USING btree ("billing_account_id","target_id","market_id",COALESCE("attributes"->>'token_id', '')) WHERE "poly_copy_trade_fills"."status" IN ('pending','open','partial')
          AND ("poly_copy_trade_fills"."position_lifecycle" IS NULL OR "poly_copy_trade_fills"."position_lifecycle" IN ('unresolved','open','closing'))
          AND "poly_copy_trade_fills"."attributes"->>'closed_at' IS NULL
          AND COALESCE("poly_copy_trade_fills"."attributes"->>'position_gap_version', '') <> '3';--> statement-breakpoint
DROP INDEX "poly_copy_trade_fills_one_open_per_market";
