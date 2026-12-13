-- task.1791071063: register poly.late-settle in both lineage CHECK lists.
-- The new lists are a strict superset of the old ones, so every existing row already
-- satisfies them: NOT VALID skips the full-table re-scan under ACCESS EXCLUSIVE
-- (poly_copy_trade_decisions is the largest append-only ledger) and still checks new rows.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "poly_copy_trade_decisions" DROP CONSTRAINT "poly_copy_trade_decisions_algorithm_lineage_valid";--> statement-breakpoint
ALTER TABLE "poly_copy_trade_fills" DROP CONSTRAINT "poly_copy_trade_fills_algorithm_lineage_valid";--> statement-breakpoint
ALTER TABLE "poly_copy_trade_decisions" ADD CONSTRAINT "poly_copy_trade_decisions_algorithm_lineage_valid" CHECK ("poly_copy_trade_decisions"."algorithm_id" IS NULL OR (
        "poly_copy_trade_decisions"."algorithm_id" IN (
          'poly.copy-mirror.min-bet',
          'poly.copy-mirror.target-percentile',
          'poly.copy-mirror.target-percentile-scaled',
          'poly.copy-mirror.fill-exact',
          'poly.copy-mirror.position-gap',
          'poly.market-maker.two-sided',
          'poly.late-settle'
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
          'poly.late-settle'
        ) AND
        "poly_copy_trade_fills"."algorithm_version_id" ~ '^sha256:[a-f0-9]{64}$' AND
        "poly_copy_trade_fills"."config_hash" ~ '^sha256:[a-f0-9]{64}$' AND
        "poly_copy_trade_fills"."input_snapshot_id" ~ '^sha256:[a-f0-9]{64}$'
      )) NOT VALID;
