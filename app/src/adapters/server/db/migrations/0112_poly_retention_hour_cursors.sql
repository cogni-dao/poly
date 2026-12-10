CREATE TABLE "poly_retention_hour_cursors" (
	"billing_account_id" text PRIMARY KEY NOT NULL,
	"hour_cursor" timestamp with time zone,
	"reset_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "poly_retention_hour_cursors" ADD CONSTRAINT "poly_retention_hour_cursors_billing_account_fk" FOREIGN KEY ("billing_account_id") REFERENCES "public"."billing_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poly_retention_hour_cursors" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "poly_retention_hour_cursors" FORCE ROW LEVEL SECURITY;