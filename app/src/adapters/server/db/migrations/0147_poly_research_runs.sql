CREATE TABLE "poly_research_runs" (
	"environment" text NOT NULL,
	"run_id" text NOT NULL,
	"status" text NOT NULL,
	"mode" text,
	"script_path" text,
	"script_sha256" text,
	"commit_sha" text,
	"label" text,
	"work_item_id" text,
	"vertical" text,
	"verdict" text,
	"args" jsonb,
	"started_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"duration_seconds" double precision,
	"exit_code" integer,
	"peak_rss_mb" double precision,
	"error_code" text,
	"message" text,
	"result_bytes" integer,
	"result_truncated" boolean DEFAULT false NOT NULL,
	"result_json" jsonb,
	"summary_json" jsonb,
	CONSTRAINT "poly_research_runs_pk" PRIMARY KEY("environment","run_id"),
	CONSTRAINT "poly_research_runs_status_check" CHECK ("poly_research_runs"."status" IN ('running','done','failed','stopped')),
	CONSTRAINT "poly_research_runs_mode_check" CHECK ("poly_research_runs"."mode" IS NULL OR "poly_research_runs"."mode" IN ('repo_script','inline_script')),
	CONSTRAINT "poly_research_runs_nonneg_finite_check" CHECK (("poly_research_runs"."duration_seconds" IS NULL OR ("poly_research_runs"."duration_seconds" >= 0 AND "poly_research_runs"."duration_seconds" < 'Infinity'::double precision)) AND ("poly_research_runs"."peak_rss_mb" IS NULL OR ("poly_research_runs"."peak_rss_mb" >= 0 AND "poly_research_runs"."peak_rss_mb" < 'Infinity'::double precision)) AND ("poly_research_runs"."result_bytes" IS NULL OR "poly_research_runs"."result_bytes" >= 0)),
	CONSTRAINT "poly_research_runs_args_check" CHECK ("poly_research_runs"."args" IS NULL OR (jsonb_typeof("poly_research_runs"."args") = 'array' AND octet_length("poly_research_runs"."args"::text) <= 8192)),
	CONSTRAINT "poly_research_runs_result_json_check" CHECK ("poly_research_runs"."result_json" IS NULL OR octet_length("poly_research_runs"."result_json"::text) <= 262144),
	CONSTRAINT "poly_research_runs_summary_json_check" CHECK ("poly_research_runs"."summary_json" IS NULL OR (jsonb_typeof("poly_research_runs"."summary_json") = 'object' AND octet_length("poly_research_runs"."summary_json"::text) <= 8192))
);
--> statement-breakpoint
ALTER TABLE "poly_research_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "poly_research_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "poly_research_runs_env_started_idx" ON "poly_research_runs" USING btree ("environment","started_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "poly_research_runs_env_running_idx" ON "poly_research_runs" USING btree ("environment","started_at") WHERE "poly_research_runs"."status" = 'running';--> statement-breakpoint
CREATE INDEX "poly_research_runs_env_work_item_idx" ON "poly_research_runs" USING btree ("environment","work_item_id","started_at" DESC NULLS LAST) WHERE "poly_research_runs"."work_item_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "poly_research_runs_env_label_idx" ON "poly_research_runs" USING btree ("environment","label","started_at" DESC NULLS LAST) WHERE "poly_research_runs"."label" IS NOT NULL;