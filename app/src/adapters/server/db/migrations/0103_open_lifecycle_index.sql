CREATE INDEX IF NOT EXISTS "poly_copy_trade_fills_open_lifecycle_idx" ON "poly_copy_trade_fills" USING btree ("billing_account_id","target_id","fill_id") WHERE (("poly_copy_trade_fills"."position_lifecycle" IS NULL AND ("poly_copy_trade_fills"."status" IN ('filled', 'partial')
            OR CASE
              WHEN "poly_copy_trade_fills"."attributes"->>'filled_size_usdc' ~ '^[0-9]+(\.[0-9]+)?$'
                THEN ("poly_copy_trade_fills"."attributes"->>'filled_size_usdc')::numeric
              ELSE 0
            END > 0))
          OR "poly_copy_trade_fills"."position_lifecycle" IN ('unresolved', 'open', 'closing', 'resolving'))
          AND "poly_copy_trade_fills"."attributes"->>'closed_at' IS NULL;