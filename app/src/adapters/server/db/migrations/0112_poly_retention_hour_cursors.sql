CREATE TABLE "poly_retention_hour_cursors" (
	"billing_account_id" text PRIMARY KEY NOT NULL,
	"hour_cursor" timestamp with time zone,
	"reset_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "poly_retention_hour_cursors" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "poly_retention_hour_cursors" FORCE ROW LEVEL SECURITY;