-- Forward from main 0094. Candidate may already have PR334's counter tables;
-- preserve their rows and fail closed if that historical shape is incompatible.
DO $$
DECLARE actual text[];
BEGIN
  IF to_regclass('public.knowledge_cite_pairs') IS NOT NULL THEN
    SELECT array_agg(attname || ':' || format_type(atttypid, atttypmod) || ':' || attnotnull::text ORDER BY attnum)
      INTO actual FROM pg_attribute WHERE attrelid = 'public.knowledge_cite_pairs'::regclass AND attnum > 0 AND NOT attisdropped;
    IF actual IS DISTINCT FROM ARRAY['atom_id:text:true','work_item_id:text:true','first_item_revision:integer:true','first_at:timestamp with time zone:true'] THEN
      RAISE EXCEPTION 'knowledge_cite_pairs historical shape is incompatible';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.knowledge_cite_pairs'::regclass AND contype = 'p' AND pg_get_constraintdef(oid) = 'PRIMARY KEY (atom_id, work_item_id)') THEN
      RAISE EXCEPTION 'knowledge_cite_pairs historical primary key is incompatible';
    END IF;
  END IF;
  IF to_regclass('public.knowledge_read_daily') IS NOT NULL THEN
    SELECT array_agg(attname || ':' || format_type(atttypid, atttypmod) || ':' || attnotnull::text ORDER BY attnum)
      INTO actual FROM pg_attribute WHERE attrelid = 'public.knowledge_read_daily'::regclass AND attnum > 0 AND NOT attisdropped;
    IF actual IS DISTINCT FROM ARRAY['day:date:true','atom_id:text:true','principal_id:text:true','principal_class:text:true','ok_count:integer:true','fail_count:integer:true','updated_at:timestamp with time zone:true'] THEN
      RAISE EXCEPTION 'knowledge_read_daily historical shape is incompatible';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.knowledge_read_daily'::regclass AND contype = 'p' AND pg_get_constraintdef(oid) = 'PRIMARY KEY (day, atom_id, principal_id, principal_class)') THEN
      RAISE EXCEPTION 'knowledge_read_daily historical primary key is incompatible';
    END IF;
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "knowledge_cite_pairs" (
	"atom_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"first_item_revision" integer NOT NULL,
	"first_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_cite_pairs_atom_id_work_item_id_pk" PRIMARY KEY("atom_id","work_item_id")
);
--> statement-breakpoint
ALTER TABLE "knowledge_cite_pairs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "knowledge_read_daily" (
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
