ALTER TABLE "poly_algorithm_controls" DISABLE ROW LEVEL SECURITY;
--> statement-breakpoint
UPDATE "poly_algorithm_controls"
SET "config" = (
  (("config"->'policy') - 'venue')
  || CASE
    WHEN jsonb_typeof("config"->'policy'->'risk') = 'object'
    THEN jsonb_build_object('risk', ("config"->'policy'->'risk') - 'canaryStartMs')
    ELSE '{}'::jsonb
  END
)
WHERE "config" ? 'policy' AND "config" ? 'seedVersion';
--> statement-breakpoint
ALTER TABLE "poly_algorithm_controls" ENABLE ROW LEVEL SECURITY;
