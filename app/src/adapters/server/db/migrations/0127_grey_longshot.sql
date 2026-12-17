CREATE TABLE "poly_maker_review_state" (
	"billing_account_id" text NOT NULL,
	"algorithm_id" text NOT NULL,
	"purpose" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"state" jsonb,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	"run_id" text NOT NULL,
	"acting_principal" text NOT NULL,
	"run_kind" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poly_maker_review_state_billing_account_id_algorithm_id_purpose_pk" PRIMARY KEY("billing_account_id","algorithm_id","purpose")
);
--> statement-breakpoint
ALTER TABLE "poly_maker_review_state" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "poly_maker_review_state" ADD CONSTRAINT "poly_maker_review_state_billing_account_id_billing_accounts_id_fk" FOREIGN KEY ("billing_account_id") REFERENCES "public"."billing_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poly_maker_review_state" ADD CONSTRAINT "poly_maker_review_state_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "poly_maker_review_insert" ON "poly_maker_review_state" AS PERMISSIVE FOR INSERT TO public WITH CHECK (current_setting('app.current_user_id', true) = '00000000-0000-4000-a000-0000000a0001' AND agent_has_scope("poly_maker_review_state"."billing_account_id", 'account:read'));--> statement-breakpoint
CREATE POLICY "poly_maker_review_select" ON "poly_maker_review_state" AS PERMISSIVE FOR SELECT TO public USING (("poly_maker_review_state"."billing_account_id" IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))) OR (current_setting('app.current_user_id', true) = '00000000-0000-4000-a000-0000000a0001' AND agent_has_scope("poly_maker_review_state"."billing_account_id", 'account:read')));--> statement-breakpoint
CREATE POLICY "poly_maker_review_update" ON "poly_maker_review_state" AS PERMISSIVE FOR UPDATE TO public USING (current_setting('app.current_user_id', true) = '00000000-0000-4000-a000-0000000a0001' AND agent_has_scope("poly_maker_review_state"."billing_account_id", 'account:read')) WITH CHECK (current_setting('app.current_user_id', true) = '00000000-0000-4000-a000-0000000a0001' AND agent_has_scope("poly_maker_review_state"."billing_account_id", 'account:read'));
--> statement-breakpoint
ALTER TABLE "poly_maker_review_state" FORCE ROW LEVEL SECURITY;
