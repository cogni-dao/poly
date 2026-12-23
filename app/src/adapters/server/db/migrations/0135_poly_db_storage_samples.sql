CREATE TABLE "poly_db_storage_samples" (
	"sampled_at" timestamp with time zone PRIMARY KEY NOT NULL,
	"database" text NOT NULL,
	"database_bytes" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "poly_db_storage_samples" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "poly_db_storage_samples" FORCE ROW LEVEL SECURITY;
