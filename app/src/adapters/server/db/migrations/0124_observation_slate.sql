ALTER TABLE "poly_algorithm_observations" ADD COLUMN IF NOT EXISTS "slate" jsonb;--> statement-breakpoint
ALTER TABLE "poly_algorithm_observations" ADD COLUMN IF NOT EXISTS "slate_digest" text;