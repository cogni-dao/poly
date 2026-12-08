ALTER TABLE "poly_copy_trade_fills" DROP CONSTRAINT "poly_copy_trade_fills_active_token_identity";--> statement-breakpoint
ALTER TABLE "poly_copy_trade_fills" ADD CONSTRAINT "poly_copy_trade_fills_active_token_identity" CHECK (
      NOT ("poly_copy_trade_fills"."status" IN ('pending','open','partial')
        AND ("poly_copy_trade_fills"."position_lifecycle" IS NULL OR "poly_copy_trade_fills"."position_lifecycle" IN ('unresolved','open','closing'))
        AND "poly_copy_trade_fills"."attributes"->>'closed_at' IS NULL
        AND COALESCE("poly_copy_trade_fills"."attributes"->>'position_gap_version', '') <> '3')
      OR COALESCE(jsonb_typeof("poly_copy_trade_fills"."attributes"->'token_id') = 'string'
        AND "poly_copy_trade_fills"."attributes"->>'token_id' ~ '^(0|[1-9][0-9]*)$', false)
      OR COALESCE("poly_copy_trade_fills"."mode" = 'paper'
        AND "poly_copy_trade_fills"."attributes"->'token_id' IS NULL
        AND (("poly_copy_trade_fills"."billing_account_id" = 'c99f63d8-312d-4ff0-b46d-0498d1889159' AND "poly_copy_trade_fills"."created_by_user_id" = 'bac2351c-89ae-404c-b8e8-d6079497eb19' AND "poly_copy_trade_fills"."attributes"->'release_qualification'->>'env' = 'candidate-a')
          OR ("poly_copy_trade_fills"."billing_account_id" = 'e7f20f68-b689-473c-bc74-2d46ee770f13' AND "poly_copy_trade_fills"."created_by_user_id" = '2cc7f250-62b6-45f7-b5c5-cf2022f2cc99' AND "poly_copy_trade_fills"."attributes"->'release_qualification'->>'env' = 'preview'))
        AND jsonb_typeof("poly_copy_trade_fills"."attributes"->'release_qualification') = 'object'
        AND "poly_copy_trade_fills"."attributes"->'release_qualification'->>'sourceSha' ~ '^[a-f0-9]{40}$'
        AND length("poly_copy_trade_fills"."attributes"->'release_qualification'->>'releaseId') > 0
        AND length("poly_copy_trade_fills"."attributes"->'release_qualification'->>'allocation') > 0
        AND length("poly_copy_trade_fills"."attributes"->'release_qualification'->>'attemptId') > 0
        AND "poly_copy_trade_fills"."attributes"->'release_qualification'->>'nodeId' = '4b06359a-a859-4399-888e-a8c7a6696f7e'
        AND "poly_copy_trade_fills"."attributes"->'release_qualification'->>'bundleDigest' ~ '@sha256:[a-f0-9]{64}$'
        AND jsonb_typeof("poly_copy_trade_fills"."attributes"->'release_qualification'->'services') = 'object'
        AND jsonb_typeof("poly_copy_trade_fills"."attributes"->'release_qualification'->'companionReadiness') = 'object'
        AND "poly_copy_trade_fills"."attributes"->'release_qualification'->'helper'->>'buildSha' ~ '^[a-f0-9]{40}$'
        AND length("poly_copy_trade_fills"."attributes"->'release_qualification'->'helper'->>'bootId') > 0
        AND "poly_copy_trade_fills"."attributes"->'release_qualification'->>'reservedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T', false)
    );