-- story.5078: register poly.macro-parity in both lineage CHECK lists and add its partial unresolved index.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "poly_copy_trade_decisions" DROP CONSTRAINT "poly_copy_trade_decisions_algorithm_lineage_valid";--> statement-breakpoint
ALTER TABLE "poly_copy_trade_fills" DROP CONSTRAINT "poly_copy_trade_fills_algorithm_lineage_valid";--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "poly_copy_trade_fills_macro_parity_unresolved_idx" ON "poly_copy_trade_fills" USING btree ("billing_account_id","mode") WHERE "poly_copy_trade_fills"."algorithm_id" = 'poly.macro-parity' AND ("poly_copy_trade_fills"."status" IN ('pending', 'open', 'partial', 'error') OR ("poly_copy_trade_fills"."status" = 'canceled' AND ("poly_copy_trade_fills"."attributes"->'final_order_observation'->>'status') IS DISTINCT FROM 'canceled'));--> statement-breakpoint
ALTER TABLE "poly_copy_trade_decisions" ADD CONSTRAINT "poly_copy_trade_decisions_algorithm_lineage_valid" CHECK ("poly_copy_trade_decisions"."algorithm_id" IS NULL OR (
        "poly_copy_trade_decisions"."algorithm_id" IN (
          'poly.copy-mirror.min-bet',
          'poly.copy-mirror.target-percentile',
          'poly.copy-mirror.target-percentile-scaled',
          'poly.copy-mirror.fill-exact',
          'poly.copy-mirror.position-gap',
          'poly.market-maker.two-sided',
          'poly.late-settle',
          'poly.rewards-maker',
          'poly.metar-lock',
          'poly.weather-parity',
          'poly.macro-parity'
        ) AND
        "poly_copy_trade_decisions"."algorithm_version_id" ~ '^sha256:[a-f0-9]{64}$' AND
        "poly_copy_trade_decisions"."config_hash" ~ '^sha256:[a-f0-9]{64}$' AND
        "poly_copy_trade_decisions"."input_snapshot_id" ~ '^sha256:[a-f0-9]{64}$'
      )) NOT VALID;--> statement-breakpoint
ALTER TABLE "poly_copy_trade_fills" ADD CONSTRAINT "poly_copy_trade_fills_algorithm_lineage_valid" CHECK ("poly_copy_trade_fills"."algorithm_id" IS NULL OR (
        "poly_copy_trade_fills"."algorithm_id" IN (
          'poly.copy-mirror.min-bet',
          'poly.copy-mirror.target-percentile',
          'poly.copy-mirror.target-percentile-scaled',
          'poly.copy-mirror.fill-exact',
          'poly.copy-mirror.position-gap',
          'poly.market-maker.two-sided',
          'poly.late-settle',
          'poly.rewards-maker',
          'poly.metar-lock',
          'poly.weather-parity',
          'poly.macro-parity'
        ) AND
        "poly_copy_trade_fills"."algorithm_version_id" ~ '^sha256:[a-f0-9]{64}$' AND
        "poly_copy_trade_fills"."config_hash" ~ '^sha256:[a-f0-9]{64}$' AND
        "poly_copy_trade_fills"."input_snapshot_id" ~ '^sha256:[a-f0-9]{64}$'
      )) NOT VALID;