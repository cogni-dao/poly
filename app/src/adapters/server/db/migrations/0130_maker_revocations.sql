CREATE TABLE "poly_maker_revocations" (
	"billing_account_id" text NOT NULL,
	"environment" text NOT NULL,
	"algorithm_id" text NOT NULL,
	"writer_id" uuid,
	"pending" text[] NOT NULL,
	CONSTRAINT "poly_maker_revocations_billing_account_id_environment_algorithm_id_pk" PRIMARY KEY("billing_account_id","environment","algorithm_id")
);
--> statement-breakpoint
ALTER TABLE "poly_maker_revocations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "poly_maker_revocations" FORCE ROW LEVEL SECURITY;
