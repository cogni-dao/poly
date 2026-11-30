-- Forward from immutable main 0094; fresh creation only.
-- PR334's 0092 hash occurs in the native candidate receipt, but applied DDL
-- does not qualify the current defaults, constraints, indexes, RLS, policies,
-- ownership or ACLs. No historical adoption path is qualified here.
-- Refuse every existing/partial counter object BEFORE any DDL. An authorized
-- runtime qualification is required before any future historical-state support;
-- matching columns and primary keys alone never establish provenance or safety.
DO $$
BEGIN
  IF to_regclass('public.knowledge_cite_pairs') IS NOT NULL
    OR to_regclass('public.knowledge_read_daily') IS NOT NULL
    OR to_regclass('public.knowledge_cite_pairs_atom_id_work_item_id_pk') IS NOT NULL
    -- PostgreSQL truncates this generated 64-byte primary-key name to 63 bytes.
    OR to_regclass('public.knowledge_read_daily_day_atom_id_principal_id_principal_class_p') IS NOT NULL
    OR to_regtype('public.knowledge_cite_pairs') IS NOT NULL
    OR to_regtype('public.knowledge_read_daily') IS NOT NULL THEN
    RAISE EXCEPTION 'knowledge usage counter objects already exist; historical adoption is unqualified';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE "knowledge_cite_pairs" (
	"atom_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"first_item_revision" integer NOT NULL,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_cite_pairs_atom_id_work_item_id_pk" PRIMARY KEY("atom_id","work_item_id")
);
--> statement-breakpoint
ALTER TABLE "knowledge_cite_pairs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "knowledge_read_daily" (
	"day" date NOT NULL,
	"atom_id" text NOT NULL,
	"principal_id" text NOT NULL,
	"principal_class" text NOT NULL,
	"ok_count" integer DEFAULT 0 NOT NULL,
	"fail_count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_read_daily_day_atom_id_principal_id_principal_class_pk" PRIMARY KEY("day","atom_id","principal_id","principal_class"),
	CONSTRAINT "knowledge_read_daily_principal_class_check" CHECK ("knowledge_read_daily"."principal_class" IN ('internal_run', 'external_agent'))
);
--> statement-breakpoint
ALTER TABLE "knowledge_read_daily" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- FORCE RLS is not emitted by Drizzle; counters are service-role-only.
ALTER TABLE "knowledge_cite_pairs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "knowledge_read_daily" FORCE ROW LEVEL SECURITY;
