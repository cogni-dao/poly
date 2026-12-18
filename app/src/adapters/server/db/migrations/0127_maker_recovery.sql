-- An earlier candidate shipped these definitions on a different journal.
-- Preserve its rows. Reject incompatible controls or eligibility before serving.
CREATE TABLE IF NOT EXISTS "poly_maker_runtime_state" (
	"billing_account_id" text NOT NULL,
	"environment" text NOT NULL,
	"algorithm_id" text NOT NULL,
	"condition_id" text NOT NULL,
	"control_revision" integer NOT NULL,
	"config_hash" text NOT NULL,
	"planner_digest" text NOT NULL,
	"phase" text NOT NULL,
	"event_id" text,
	"event_slug" text,
	"sport_tag" text,
	"requires_live_period" boolean DEFAULT false NOT NULL,
	"start_ms" bigint,
	"end_ms" bigint,
	"tokens" jsonb,
	"armed_at_ms" bigint,
	"entered_at_ms" bigint,
	"spent_until_ms" bigint,
	"rank_strikes" integer DEFAULT 0 NOT NULL,
	"over_checks" integer DEFAULT 0 NOT NULL,
	"last_fill_at_by_token" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_maker_runtime_state_billing_account_id_environment_algorithm_id_condition_id_pk" PRIMARY KEY("billing_account_id","environment","algorithm_id","condition_id")
);
--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" ADD COLUMN IF NOT EXISTS "halt_reason" text;--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" ADD COLUMN IF NOT EXISTS "halt_night_start_ms" bigint;--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" ADD COLUMN IF NOT EXISTS "halt_revision" integer;--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" ADD COLUMN IF NOT EXISTS "halt_risk_start_ms" bigint;--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" ADD COLUMN IF NOT EXISTS "halt_loss_budget_usd" double precision;--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" ADD COLUMN IF NOT EXISTS "halt_night_loss_stop_usd" double precision;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "poly_maker_runtime_state_expires_at_idx" ON "poly_maker_runtime_state" USING btree ("expires_at");
--> statement-breakpoint
DO $$
DECLARE
  state regclass := 'poly_maker_runtime_state'::regclass;
BEGIN
  IF (SELECT array_agg(attname || ':' || atttypid::regtype::text ORDER BY attnum)
      FROM pg_attribute WHERE attrelid = state AND attnum > 0 AND NOT attisdropped)
    IS DISTINCT FROM ARRAY[
      'billing_account_id:text', 'environment:text', 'algorithm_id:text', 'condition_id:text',
      'control_revision:integer', 'config_hash:text', 'planner_digest:text', 'phase:text',
      'event_id:text', 'event_slug:text', 'sport_tag:text', 'requires_live_period:boolean',
      'start_ms:bigint', 'end_ms:bigint', 'tokens:jsonb', 'armed_at_ms:bigint',
      'entered_at_ms:bigint', 'spent_until_ms:bigint', 'rank_strikes:integer',
      'over_checks:integer', 'last_fill_at_by_token:jsonb',
      'expires_at:timestamp with time zone', 'updated_at:timestamp with time zone'
    ] OR EXISTS (
      SELECT 1 FROM pg_attribute a LEFT JOIN pg_attrdef d
        ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = state AND a.attnum > 0 AND NOT a.attisdropped AND (
        a.attnotnull <> (a.attname IN ('billing_account_id','environment','algorithm_id',
          'condition_id','control_revision','config_hash','planner_digest','phase',
          'requires_live_period','rank_strikes','over_checks','expires_at','updated_at'))
        OR pg_get_expr(d.adbin, d.adrelid) IS DISTINCT FROM CASE
          WHEN a.attname = 'requires_live_period' THEN 'false'
          WHEN a.attname IN ('rank_strikes','over_checks') THEN '0'
          WHEN a.attname = 'updated_at' THEN 'now()' END
      )
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conrelid = state AND contype = 'p'
        AND conkey = ARRAY[1,2,3,4]::smallint[]
    ) OR (SELECT count(*) FROM pg_attribute
      WHERE attrelid = 'poly_algorithm_observations'::regclass AND NOT attisdropped AND NOT attnotnull AND NOT atthasdef
        AND (attname, atttypid) IN (
          ('halt_reason', 'text'::regtype), ('halt_revision', 'integer'::regtype),
          ('halt_night_start_ms', 'bigint'::regtype), ('halt_risk_start_ms', 'bigint'::regtype),
          ('halt_loss_budget_usd', 'float8'::regtype), ('halt_night_loss_stop_usd', 'float8'::regtype)
        )) <> 6 THEN
    RAISE EXCEPTION 'incompatible maker recovery schema';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = state) THEN
    CREATE POLICY poly_maker_runtime_state_read ON poly_maker_runtime_state FOR SELECT USING (
      billing_account_id IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
      OR agent_has_scope(billing_account_id, 'account:read')
    );
  ELSIF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = state AND
      (polname <> 'poly_maker_runtime_state_read' OR polcmd <> 'r')) THEN
    RAISE EXCEPTION 'unexpected maker state policies';
  ELSE
    ALTER POLICY poly_maker_runtime_state_read ON poly_maker_runtime_state USING (
      billing_account_id IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))
      OR agent_has_scope(billing_account_id, 'account:read')
    );
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE poly_maker_runtime_state ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE poly_maker_runtime_state FORCE ROW LEVEL SECURITY;
