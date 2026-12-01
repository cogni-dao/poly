CREATE TABLE "poly_research_comparison_snapshots" (
	"trader_wallet_id" uuid NOT NULL,
	"interval" text NOT NULL,
	"payload" jsonb NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"compute_ms" integer NOT NULL,
	CONSTRAINT "poly_research_comparison_snapshots_trader_wallet_id_interval_pk" PRIMARY KEY("trader_wallet_id","interval"),
	CONSTRAINT "poly_research_comparison_snapshots_interval_check" CHECK ("poly_research_comparison_snapshots"."interval" IN ('1D','1W','1M','1Y','YTD','ALL'))
);
--> statement-breakpoint
ALTER TABLE "poly_research_comparison_snapshots" ADD CONSTRAINT "poly_research_comparison_snapshots_trader_wallet_id_poly_trader_wallets_id_fk" FOREIGN KEY ("trader_wallet_id") REFERENCES "public"."poly_trader_wallets"("id") ON DELETE cascade ON UPDATE no action;
