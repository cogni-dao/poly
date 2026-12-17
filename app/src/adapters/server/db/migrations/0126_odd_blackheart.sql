CREATE TABLE "poly_paper_experiments" (
	"billing_account_id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"connection_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"grant_authority" jsonb NOT NULL,
	"environment" text NOT NULL,
	"experiment_id" text NOT NULL,
	"arm" text NOT NULL,
	"stop_policy" text NOT NULL,
	"stop_at" timestamp with time zone NOT NULL,
	"reserved_action_key" text,
	"assignment_id" text,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_paper_experiments_environment_check" CHECK ("poly_paper_experiments"."environment" IN ('local', 'preview')),
	CONSTRAINT "poly_paper_experiments_policy_check" CHECK ("poly_paper_experiments"."stop_policy" IN ('first_order', 'continuous'))
);
--> statement-breakpoint
ALTER TABLE "poly_paper_experiments" ADD CONSTRAINT "poly_paper_experiments_billing_account_id_billing_accounts_id_fk" FOREIGN KEY ("billing_account_id") REFERENCES "public"."billing_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poly_paper_experiments" ADD CONSTRAINT "poly_paper_experiments_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "poly_paper_experiments_arm_unique" ON "poly_paper_experiments" USING btree ("environment","experiment_id","arm");--> statement-breakpoint
CREATE UNIQUE INDEX "poly_paper_experiments_connection_unique" ON "poly_paper_experiments" USING btree ("connection_id");
--> statement-breakpoint
ALTER TABLE poly_paper_experiments ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE poly_paper_experiments FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY paper_experiment_owner_read ON poly_paper_experiments FOR SELECT USING ((owner_user_id = current_setting('app.current_user_id', true) AND EXISTS (SELECT 1 FROM billing_accounts b WHERE b.id = poly_paper_experiments.billing_account_id AND b.owner_user_id = poly_paper_experiments.owner_user_id)) OR agent_has_scope(billing_account_id, 'account:read'));
--> statement-breakpoint
CREATE POLICY paper_experiment_owner_insert ON poly_paper_experiments FOR INSERT WITH CHECK (owner_user_id = current_setting('app.current_user_id', true) AND EXISTS (SELECT 1 FROM billing_accounts b WHERE b.id = poly_paper_experiments.billing_account_id AND b.owner_user_id = poly_paper_experiments.owner_user_id));
--> statement-breakpoint
CREATE FUNCTION poly_paper_experiment_enroll_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(NEW.billing_account_id));
  IF NOT EXISTS (SELECT 1 FROM billing_accounts WHERE id = NEW.billing_account_id AND owner_user_id = NEW.owner_user_id)
     OR (SELECT count(*) FROM poly_wallet_connections WHERE billing_account_id = NEW.billing_account_id AND revoked_at IS NULL) <> 1
     OR NOT EXISTS (SELECT 1 FROM poly_wallet_connections WHERE id = NEW.connection_id AND billing_account_id = NEW.billing_account_id AND created_by_user_id = NEW.owner_user_id AND kind = 'paper' AND revoked_at IS NULL)
  THEN RAISE EXCEPTION 'invalid paper experiment connection'; END IF;
  IF NOT EXISTS (SELECT 1 FROM poly_wallet_grants g WHERE g.id=NEW.grant_id
    AND g.billing_account_id=NEW.billing_account_id AND g.wallet_connection_id=NEW.connection_id
    AND g.created_by_user_id=NEW.owner_user_id AND g.revoked_at IS NULL
    AND g.expires_at=NEW.stop_at AND g.expires_at>now()
    AND g.per_order_usdc_cap>0 AND g.per_order_usdc_cap<=8 AND g.daily_usdc_cap>0 AND g.daily_usdc_cap<=10000
    AND g.scopes @> ARRAY['poly:trade:buy','poly:trade:sell']::text[]
    AND jsonb_build_object('perOrderUsdcCap',g.per_order_usdc_cap,'dailyUsdcCap',g.daily_usdc_cap,
      'hourlyFillsCap',g.hourly_fills_cap,'scopes',g.scopes)=NEW.grant_authority)
  THEN RAISE EXCEPTION 'invalid paper experiment grant'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER poly_paper_experiment_enroll_guard BEFORE INSERT ON poly_paper_experiments FOR EACH ROW EXECUTE FUNCTION poly_paper_experiment_enroll_guard();
--> statement-breakpoint
CREATE FUNCTION poly_paper_experiment_connection_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE enrolled_connection uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.billing_account_id IS DISTINCT FROM OLD.billing_account_id AND EXISTS (SELECT 1 FROM poly_paper_experiments WHERE billing_account_id = OLD.billing_account_id AND connection_id = OLD.id) THEN
    RAISE EXCEPTION 'paper experiment connection cannot move accounts';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(NEW.billing_account_id));
  SELECT connection_id INTO enrolled_connection FROM poly_paper_experiments WHERE billing_account_id = NEW.billing_account_id;
  IF enrolled_connection IS NOT NULL AND NEW.revoked_at IS NULL AND (NEW.id <> enrolled_connection OR NEW.kind <> 'paper') THEN
    RAISE EXCEPTION 'paper experiment forbids additional active connection';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER poly_paper_experiment_connection_guard BEFORE INSERT OR UPDATE OF billing_account_id, kind, revoked_at ON poly_wallet_connections FOR EACH ROW EXECUTE FUNCTION poly_paper_experiment_connection_guard();
--> statement-breakpoint
CREATE FUNCTION poly_paper_experiment_identity_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.billing_account_id, NEW.owner_user_id, NEW.connection_id, NEW.grant_id, NEW.grant_authority, NEW.environment, NEW.experiment_id, NEW.arm, NEW.stop_policy, NEW.stop_at, NEW.created_at)
    IS DISTINCT FROM (OLD.billing_account_id, OLD.owner_user_id, OLD.connection_id, OLD.grant_id, OLD.grant_authority, OLD.environment, OLD.experiment_id, OLD.arm, OLD.stop_policy, OLD.stop_at, OLD.created_at)
    OR (OLD.reserved_action_key IS NOT NULL AND NEW.reserved_action_key IS DISTINCT FROM OLD.reserved_action_key)
    OR (OLD.assignment_id IS NOT NULL AND NEW.assignment_id IS DISTINCT FROM OLD.assignment_id)
    OR (OLD.retired_at IS NOT NULL AND NEW.retired_at IS DISTINCT FROM OLD.retired_at)
  THEN RAISE EXCEPTION 'paper experiment identity is frozen'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER poly_paper_experiment_identity_guard BEFORE UPDATE ON poly_paper_experiments FOR EACH ROW EXECUTE FUNCTION poly_paper_experiment_identity_guard();

--> statement-breakpoint
CREATE POLICY paper_experiment_owner_update ON poly_paper_experiments FOR UPDATE USING (owner_user_id = current_setting('app.current_user_id', true) AND EXISTS (SELECT 1 FROM billing_accounts b WHERE b.id = poly_paper_experiments.billing_account_id AND b.owner_user_id = poly_paper_experiments.owner_user_id)) WITH CHECK (owner_user_id = current_setting('app.current_user_id', true) AND EXISTS (SELECT 1 FROM billing_accounts b WHERE b.id = poly_paper_experiments.billing_account_id AND b.owner_user_id = poly_paper_experiments.owner_user_id));
