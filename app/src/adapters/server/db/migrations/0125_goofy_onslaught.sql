CREATE INDEX IF NOT EXISTS "poly_copy_trade_fills_fee_provenance_missing_idx" ON "poly_copy_trade_fills" USING btree ("billing_account_id","observed_at" DESC NULLS FIRST,"client_order_id" DESC NULLS FIRST) WHERE "poly_copy_trade_fills"."mode" = 'live'
          AND "poly_copy_trade_fills"."order_id" IS NOT NULL
          AND "poly_copy_trade_fills"."shares" > 0
          AND COALESCE("poly_copy_trade_fills"."fees_usdc", 0) <= 0
          AND COALESCE("poly_copy_trade_fills"."attributes"->>'post_only', '') <> 'true'
          AND COALESCE("poly_copy_trade_fills"."attributes"->>'fee_provenance_exhausted', '') <> 'true'
          AND (COALESCE("poly_copy_trade_fills"."attributes"->>'fee_provenance_source', '') <> 'clob_associated_trades'
            OR COALESCE("poly_copy_trade_fills"."attributes"->>'venue_fill_role', '') NOT IN ('maker', 'taker', 'mixed'));