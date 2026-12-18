-- Poly 0128 (EXPAND): paper metric publication (task.1791071148, design atom paper-metric-publication).
-- The owner of a paper-only account publishes it; `node-ai` may then read that account's PAPER fills and decisions, and nothing else.
-- Adds one table, its guards, one SECURITY INVOKER predicate and two permissive node-ai SELECT policies. Drops and narrows nothing.
-- LOCKS: CREATE POLICY on poly_copy_trade_{fills,decisions} takes ACCESS EXCLUSIVE until commit. `lock_timeout` fails a blocked migrate fast
--   while the old release keeps serving (as 0093).
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "poly_paper_metric_publications" (
	"billing_account_id" text PRIMARY KEY NOT NULL,
	"publication_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"owner_user_id" text NOT NULL,
	"reader_user_id" text NOT NULL,
	"environment" text NOT NULL,
	"alias" text NOT NULL,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	"unpublished_at" timestamp with time zone,
	CONSTRAINT "poly_paper_metric_publications_environment_check" CHECK ("poly_paper_metric_publications"."environment" IN ('local', 'candidate-a', 'preview')),
	CONSTRAINT "poly_paper_metric_publications_alias_check" CHECK ("poly_paper_metric_publications"."alias" ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
	CONSTRAINT "poly_paper_metric_publications_reader_check" CHECK ("poly_paper_metric_publications"."reader_user_id" = '00000000-0000-4000-a000-0000000a0001')
);
--> statement-breakpoint
ALTER TABLE "poly_paper_metric_publications" ADD CONSTRAINT "poly_paper_metric_publications_billing_account_id_billing_accounts_id_fk" FOREIGN KEY ("billing_account_id") REFERENCES "public"."billing_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poly_paper_metric_publications" ADD CONSTRAINT "poly_paper_metric_publications_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poly_paper_metric_publications" ADD CONSTRAINT "poly_paper_metric_publications_reader_user_id_users_id_fk" FOREIGN KEY ("reader_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "poly_paper_metric_publications_publication_unique" ON "poly_paper_metric_publications" USING btree ("publication_id");--> statement-breakpoint
CREATE UNIQUE INDEX "poly_paper_metric_publications_alias_unique" ON "poly_paper_metric_publications" USING btree ("environment","alias");--> statement-breakpoint
ALTER TABLE poly_paper_metric_publications ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE poly_paper_metric_publications FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- SELECT: the owner, an account:read holder, and the named reader while the row is live. INSERT and UPDATE: the owner only. No DELETE policy.
CREATE POLICY paper_metric_publication_owner_read ON poly_paper_metric_publications FOR SELECT USING (owner_user_id = current_setting('app.current_user_id', true) AND EXISTS (SELECT 1 FROM billing_accounts b WHERE b.id = poly_paper_metric_publications.billing_account_id AND b.owner_user_id = poly_paper_metric_publications.owner_user_id));--> statement-breakpoint
CREATE POLICY paper_metric_publication_delegated_read ON poly_paper_metric_publications FOR SELECT USING (agent_has_scope(billing_account_id, 'account:read'));--> statement-breakpoint
CREATE POLICY paper_metric_publication_reader_read ON poly_paper_metric_publications FOR SELECT USING (reader_user_id = current_setting('app.current_user_id', true) AND unpublished_at IS NULL);--> statement-breakpoint
CREATE POLICY paper_metric_publication_owner_insert ON poly_paper_metric_publications FOR INSERT WITH CHECK (owner_user_id = current_setting('app.current_user_id', true) AND EXISTS (SELECT 1 FROM billing_accounts b WHERE b.id = poly_paper_metric_publications.billing_account_id AND b.owner_user_id = poly_paper_metric_publications.owner_user_id));--> statement-breakpoint
CREATE POLICY paper_metric_publication_owner_update ON poly_paper_metric_publications FOR UPDATE USING (owner_user_id = current_setting('app.current_user_id', true) AND EXISTS (SELECT 1 FROM billing_accounts b WHERE b.id = poly_paper_metric_publications.billing_account_id AND b.owner_user_id = poly_paper_metric_publications.owner_user_id)) WITH CHECK (owner_user_id = current_setting('app.current_user_id', true) AND EXISTS (SELECT 1 FROM billing_accounts b WHERE b.id = poly_paper_metric_publications.billing_account_id AND b.owner_user_id = poly_paper_metric_publications.owner_user_id));--> statement-breakpoint
-- Publish guard: same advisory key as the enrollment and connection guards. Every connection the account ever had is paper, and exactly one is active.
CREATE FUNCTION poly_paper_metric_publication_publish_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(NEW.billing_account_id));
  IF NOT EXISTS (SELECT 1 FROM billing_accounts WHERE id = NEW.billing_account_id AND owner_user_id = NEW.owner_user_id)
     OR (SELECT count(*) FROM poly_wallet_connections WHERE billing_account_id = NEW.billing_account_id AND revoked_at IS NULL) <> 1
     OR EXISTS (SELECT 1 FROM poly_wallet_connections WHERE billing_account_id = NEW.billing_account_id AND kind <> 'paper')
  THEN RAISE EXCEPTION 'publication_not_paper_only'; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER poly_paper_metric_publication_publish_guard BEFORE INSERT ON poly_paper_metric_publications FOR EACH ROW EXECUTE FUNCTION poly_paper_metric_publication_publish_guard();--> statement-breakpoint
-- Identity guard: only unpublished_at changes, once, from NULL. Unpublish is final.
CREATE FUNCTION poly_paper_metric_publication_identity_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.billing_account_id, NEW.publication_id, NEW.owner_user_id, NEW.reader_user_id, NEW.environment, NEW.alias, NEW.published_at)
    IS DISTINCT FROM (OLD.billing_account_id, OLD.publication_id, OLD.owner_user_id, OLD.reader_user_id, OLD.environment, OLD.alias, OLD.published_at)
    OR OLD.unpublished_at IS NOT NULL OR NEW.unpublished_at IS NULL
  THEN RAISE EXCEPTION 'paper metric publication is frozen'; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER poly_paper_metric_publication_identity_guard BEFORE UPDATE ON poly_paper_metric_publications FOR EACH ROW EXECUTE FUNCTION poly_paper_metric_publication_identity_guard();--> statement-breakpoint
-- Connection guard (0126) extended: while a live publication exists, the account keeps exactly its one active paper connection.
-- No new connection, no kind change, no revoke or revival, no move into or out of the account.
CREATE OR REPLACE FUNCTION poly_paper_experiment_connection_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE enrolled_connection uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.billing_account_id IS DISTINCT FROM OLD.billing_account_id AND EXISTS (SELECT 1 FROM poly_paper_experiments WHERE billing_account_id = OLD.billing_account_id AND connection_id = OLD.id) THEN
    RAISE EXCEPTION 'paper experiment connection cannot move accounts';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.billing_account_id IS DISTINCT FROM OLD.billing_account_id THEN
    PERFORM pg_advisory_xact_lock(hashtext(OLD.billing_account_id));
    IF EXISTS (SELECT 1 FROM poly_paper_metric_publications WHERE billing_account_id = OLD.billing_account_id AND unpublished_at IS NULL) THEN
      RAISE EXCEPTION 'paper metric publication freezes connections';
    END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(NEW.billing_account_id));
  IF EXISTS (SELECT 1 FROM poly_paper_metric_publications WHERE billing_account_id = NEW.billing_account_id AND unpublished_at IS NULL)
     AND (TG_OP = 'INSERT' OR NEW.billing_account_id IS DISTINCT FROM OLD.billing_account_id OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
  THEN RAISE EXCEPTION 'paper metric publication freezes connections'; END IF;
  SELECT connection_id INTO enrolled_connection FROM poly_paper_experiments WHERE billing_account_id = NEW.billing_account_id;
  IF enrolled_connection IS NOT NULL AND NEW.revoked_at IS NULL AND (NEW.id <> enrolled_connection OR NEW.kind <> 'paper') THEN
    RAISE EXCEPTION 'paper experiment forbids additional active connection';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
-- The ONE live predicate for a publication, shared by authorize() and the node-ai SELECT policies. SECURITY INVOKER: it sees only the
-- publication rows the caller may see, so only the named reader of a live publication gets true.
CREATE OR REPLACE FUNCTION poly_paper_metrics_readable(p_account_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.poly_paper_metric_publications p
    WHERE p.billing_account_id = p_account_id
      AND p.reader_user_id = current_setting('app.current_user_id', true)
      AND p.unpublished_at IS NULL
  )
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION poly_paper_metrics_readable(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION poly_paper_metrics_readable(text) TO CURRENT_USER;--> statement-breakpoint
-- node-ai sees only PAPER rows of published accounts. Existing owner and delegated policies are unchanged.
CREATE POLICY poly_copy_trade_fills_paper_metrics_select ON poly_copy_trade_fills AS PERMISSIVE FOR SELECT TO public USING (current_setting('app.current_user_id', true) = '00000000-0000-4000-a000-0000000a0001' AND mode = 'paper' AND poly_paper_metrics_readable(billing_account_id));--> statement-breakpoint
CREATE POLICY poly_copy_trade_decisions_paper_metrics_select ON poly_copy_trade_decisions AS PERMISSIVE FOR SELECT TO public USING (current_setting('app.current_user_id', true) = '00000000-0000-4000-a000-0000000a0001' AND mode = 'paper' AND poly_paper_metrics_readable(billing_account_id));
