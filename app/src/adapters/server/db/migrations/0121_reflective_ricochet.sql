SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "poly_copy_trade_fills" ADD COLUMN "pnl_condition_digest" text;--> statement-breakpoint
CREATE OR REPLACE FUNCTION poly_copy_trade_fills_pnl_digest_fn()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.market_id IS NOT DISTINCT FROM NEW.market_id
     AND NULLIF(OLD.attributes->>'condition_id', '') IS NOT DISTINCT FROM NULLIF(NEW.attributes->>'condition_id', '')
     AND NEW.pnl_condition_digest IS NOT NULL
     AND NEW.pnl_condition_digest IS NOT DISTINCT FROM OLD.pnl_condition_digest THEN
    RETURN NEW;
  END IF;
  NEW.pnl_condition_digest := md5(lower(COALESCE(
    NULLIF(NEW.attributes->>'condition_id', ''),
    regexp_replace(NEW.market_id, '^prediction-market:polymarket:', '')
  )));
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "poly_copy_trade_fills_pnl_digest_trg"
  BEFORE INSERT OR UPDATE OF "market_id", "attributes", "pnl_condition_digest" ON "poly_copy_trade_fills"
  FOR EACH ROW EXECUTE FUNCTION poly_copy_trade_fills_pnl_digest_fn();
