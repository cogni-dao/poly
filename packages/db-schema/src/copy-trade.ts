// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/db-schema/copy-trade`
 * Purpose: Schema for the Polymarket copy-trade prototype — tracked-wallet records (tenant-scoped),
 *          fills ledger, append-only decisions log.
 * Scope: Poly-local table definitions. Does not contain queries, RLS policies, or runtime logic.
 *        RLS policies live in the SQL migration alongside `ENABLE ROW LEVEL SECURITY`.
 * Invariants:
 *   - TENANT_SCOPED_ROWS: every row has `billing_account_id NOT NULL` (data column, FK → billing_accounts) +
 *     `created_by_user_id NOT NULL` (RLS key, FK → users). Mirrors the `connections` pattern from migration 0025.
 *   - FILL_ID_SHAPE_DECIDED: composite `<source>:<native_id>` per task.0315 P0.2, enforced by CHECK.
 *   - IDEMPOTENT_BY_CLIENT_ID: `client_order_id = clientOrderIdFor(billing_account_id, target_id, fill_id)` (pinned helper).
 *   - NO_PER_TARGET_ENABLED: `poly_copy_trade_targets` has no per-row enable flag. Operators add/remove rows.
 *   - NO_KILL_SWITCH (bug.0438): copy-trade has no per-tenant kill-switch table. Active target row +
 *     active wallet connection + active grant is the gate; explicit user opt-in (POST a target) is the
 *     only signal. Target rows own the mirror filter percentile and per-target max bet; grants still
 *     enforce downstream tenant authorization/caps.
 *   - FILLS_HAVE_REALIZED_COLUMNS (bug.5018): `poly_copy_trade_fills` carries first-class
 *     `price` / `shares` / `fees_usdc` columns alongside `mode`, populated on post-place
 *     UPDATE by `order-ledger.markOrderId`. NULL pre-fill or for legacy paper rows that
 *     pre-date bug.5018 (forward-only — no backfill). `WHERE price IS NOT NULL` discriminates
 *     post-fix rows; PnL/VWAP aggregations read column data, not JSONB.
 * Side-effects: none (schema definitions only)
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md, work/items/task.0318,
 *   poly-paper-trading-shortcomings (bug.5018 — S3/S4 closed)
 * @public
 */

import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	doublePrecision,
	index,
	integer,
	jsonb,
	numeric,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";

/**
 * Tracked Polymarket wallets the operator is mirroring. One row per (tenant, target_wallet)
 * — disabling is a soft-delete via `disabled_at`, never a hard DELETE (preserves attribution
 * history in the fills ledger).
 *
 * @public
 */
export const polyCopyTradeTargets = pgTable(
	"poly_copy_trade_targets",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		/** Tenant data column. FK → billing_accounts.id. */
		billingAccountId: text("billing_account_id").notNull(),
		/** RLS key column. Authenticated user that owns this tracking record. */
		createdByUserId: text("created_by_user_id").notNull(),
		/** 0x-prefixed 40-hex Polymarket EOA being followed. */
		targetWallet: text("target_wallet").notNull(),
		/** Target-wallet percentile floor for copy sizing. */
		mirrorFilterPercentile: integer("mirror_filter_percentile")
			.notNull()
			.default(75),
		/** Per-target mirror max. Accepted p100-size fills map to this notional. */
		mirrorMaxUsdcPerTrade: numeric("mirror_max_usdc_per_trade", {
			precision: 10,
			scale: 2,
		})
			.notNull()
			.default("5.00"),
		/**
		 * Per-target sizing-policy kind. `'auto'` (default) preserves legacy
		 * behavior: `buildSizingPolicy` infers `target_percentile_scaled` when a
		 * curated wallet snapshot exists, else `min_bet`. Explicit kinds let
		 * users/AI pin a target to a specific policy. The discriminated union
		 * lives in `SizingPolicySchema` (poly/app features/copy-trade/types.ts);
		 * adding a new variant means appending here AND there. See spec:
		 * poly-copy-trade-position-mirror (Phase 1).
		 */
		sizingPolicyKind: text("sizing_policy_kind").notNull().default("auto"),
		/** Legacy position_gap v1 range; v2 ignores it. */
		targetRangeMaxUsdc: numeric("target_range_max_usdc", {
			precision: 12,
			scale: 2,
		}),
		/** Legacy position_gap v1 allocation cap; v2 ignores it. */
		mirrorMaxAllocPerConditionUsdc: numeric(
			"mirror_max_alloc_per_condition_usdc",
			{
				precision: 10,
				scale: 2,
			},
		),
		/** Position-gap portfolio-scale budget. NULL uses full NAV for one eligible target. */
		mirrorCapitalBudgetUsdc: numeric("mirror_capital_budget_usdc", {
			precision: 12,
			scale: 2,
		}),
		/**
		 * story.5028 — optional entry-price floor (0..1 exclusive) for
		 * `target_percentile_scaled` sizing. NULL = off (legacy behavior). A BUY whose
		 * target fill price is below this skips `below_entry_price_floor`.
		 */
		minEntryPrice: numeric("min_entry_price", { precision: 5, scale: 4 }),
		/** task.5014 — cold-start fence; defines "first post-activation fill" for the baseline snapshot in `poly_copy_target_condition_baseline`. */
		mirrorActivatedAt: timestamp("mirror_activated_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		/** Soft-delete tombstone. NULL = active. */
		disabledAt: timestamp("disabled_at", { withTimezone: true }),
	},
	(table) => [
		check(
			"poly_copy_trade_targets_wallet_shape",
			sql`${table.targetWallet} ~ '^0x[a-fA-F0-9]{40}$'`,
		),
		check(
			"poly_copy_trade_targets_filter_percentile_range",
			sql`${table.mirrorFilterPercentile} >= 50 AND ${table.mirrorFilterPercentile} <= 99`,
		),
		check(
			"poly_copy_trade_targets_max_bet_positive",
			sql`${table.mirrorMaxUsdcPerTrade} > 0`,
		),
		check(
			"poly_copy_trade_targets_sizing_policy_kind_check",
			sql`${table.sizingPolicyKind} IN ('auto','min_bet','target_percentile_scaled','position_gap','mirror_fill_exact')`,
		),
		check(
			"poly_copy_trade_targets_range_max_positive",
			sql`${table.targetRangeMaxUsdc} IS NULL OR ${table.targetRangeMaxUsdc} > 0`,
		),
		check(
			"poly_copy_trade_targets_alloc_per_condition_positive",
			sql`${table.mirrorMaxAllocPerConditionUsdc} IS NULL OR ${table.mirrorMaxAllocPerConditionUsdc} > 0`,
		),
		check(
			"poly_copy_trade_targets_capital_budget_positive",
			sql`${table.mirrorCapitalBudgetUsdc} IS NULL OR ${table.mirrorCapitalBudgetUsdc} > 0`,
		),
		check(
			"poly_copy_trade_targets_min_entry_price_range",
			sql`${table.minEntryPrice} IS NULL OR (${table.minEntryPrice} > 0 AND ${table.minEntryPrice} < 1)`,
		),
		// One active row per (tenant, wallet). Soft-deleted rows allowed to coexist
		// so a previously-disabled wallet can be re-added without violating uniqueness.
		uniqueIndex("poly_copy_trade_targets_billing_wallet_active_idx")
			.on(table.billingAccountId, table.targetWallet)
			.where(sql`${table.disabledAt} IS NULL`),
		index("poly_copy_trade_targets_billing_account_idx").on(
			table.billingAccountId,
		),
	],
);

/**
 * story.5037 — append-only audit of every delegated copy-setup write (`poly.account.copy-setup-apply.v1`): who changed what (principal,
 * grant), on which account and target, the action, the row before and the answer after, and the policy hash. A record, not a gate.
 * INSERT and SELECT only: migration 0109 revokes UPDATE, DELETE and TRUNCATE and a trigger raises on each. RLS is declared in that migration.
 *
 * A change (anything but a create) must carry `before` (CHECK): a missing `before` aborts the write.
 *
 * @public
 */
export const polyCopySetupAudit = pgTable(
	"poly_copy_setup_audit",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		billingAccountId: text("billing_account_id").notNull(),
		/** The acting principal (the agent). */
		principalUserId: text("principal_user_id").notNull(),
		/** The `poly.account:write` grant that authorized the write. */
		grantId: uuid("grant_id").notNull(),
		/** `poly_copy_trade_targets.id` of the row written. */
		targetId: uuid("target_id").notNull(),
		targetWallet: text("target_wallet").notNull(),
		action: text("action").notNull(),
		outcome: text("outcome").notNull(),
		before: jsonb("before"),
		after: jsonb("after").notNull(),
		configHash: text("config_hash").notNull(),
		paramsHash: text("params_hash").notNull(),
		idempotencyKey: text("idempotency_key"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(table) => [
		check(
			"poly_copy_setup_audit_action_check",
			sql`${table.action} IN ('set','disable')`,
		),
		check(
			"poly_copy_setup_audit_outcome_check",
			sql`${table.outcome} IN ('created','updated','disabled')`,
		),
		check(
			"poly_copy_setup_audit_change_has_before",
			sql`${table.outcome} = 'created' OR ${table.before} IS NOT NULL`,
		),
		uniqueIndex("poly_copy_setup_audit_idempotency_idx")
			.on(table.billingAccountId, table.principalUserId, table.idempotencyKey)
			.where(sql`${table.idempotencyKey} IS NOT NULL`),
		index("poly_copy_setup_audit_account_created_idx").on(
			table.billingAccountId,
			table.createdAt,
		),
	],
);

/**
 * Content-addressed, immutable algorithm inputs. Runtime writes are insert-only.
 *
 * Data class: lineage. Position-gap hashes `nowMs` into `canonical_input`, so
 * every 30s reconcile writes a new multi-MB row (bug.5540: 89.5 GB of 105 GB).
 * A snapshot is kept forever only while a position-gap run, any
 * `poly_copy_trade_fills` row, or a non-`skipped` (placed/error) `poly_copy_trade_decisions`
 * row references it; an unreferenced snapshot expires after 48 hours. The leader
 * job `position-gap-lineage-retention` owns the delete (task.1791071028).
 */
export const polyAlgorithmInputSnapshots = pgTable(
	"poly_algorithm_input_snapshots",
	{
		billingAccountId: text("billing_account_id").notNull(),
		inputSnapshotId: text("input_snapshot_id").notNull(),
		createdByUserId: text("created_by_user_id").notNull(),
		algorithmId: text("algorithm_id").notNull(),
		inputContractVersion: text("input_contract_version").notNull(),
		canonicalInput: jsonb("canonical_input").notNull(),
		quality: jsonb("quality").$type<Record<string, unknown>>().notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(table) => [
		primaryKey({ columns: [table.billingAccountId, table.inputSnapshotId] }),
		index("poly_algorithm_input_snapshots_created_idx").on(
			table.billingAccountId,
			table.createdAt.desc(),
		),
		check(
			"poly_algorithm_input_snapshots_id_valid",
			sql`${table.inputSnapshotId} ~ '^sha256:[a-f0-9]{64}$'`,
		),
	],
);

/**
 * Per-account replay-sample hour cursor of the lineage retention job (bug.5125).
 *
 * Data class: state. One row per billing account that holds input snapshots, about 100 bytes;
 * kept while the account exists (a few rows in total, so no retention path). The leader job
 * `position-gap-lineage-retention` is the only reader and writer: it upserts the row in the
 * same transaction as each hour batch, so a restart or deploy resumes from `hour_cursor`
 * instead of re-reading 90 days of kept sample hours. `hour_cursor` NULL means the oldest
 * hour. The cursor resets once a day, measured from `reset_at`. Like the snapshots, the
 * migration (0112) adds the `billing_account_id` FK → billing_accounts ON DELETE CASCADE.
 * Service-role only: RLS is enabled and forced with no policy, so app-role SQL is denied.
 */
export const polyRetentionHourCursors = pgTable("poly_retention_hour_cursors", {
	billingAccountId: text("billing_account_id").primaryKey(),
	hourCursor: timestamp("hour_cursor", { withTimezone: true }),
	resetAt: timestamp("reset_at", { withTimezone: true }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true })
		.notNull()
		.defaultNow(),
}).enableRLS();

/**
 * Observed fills from tracked target wallets + their mirror placement state.
 * Composite PK `(billing_account_id, target_id, fill_id)` is the per-tenant dedupe gate.
 * `target_id` is `uuidv5(target_wallet)` — deterministic and SHARED across tenants —
 * so N tenants mirroring the same wallet's same fill each get their own row.
 *
 * `client_order_id` is deterministic from `(billing_account_id, target_id, fill_id)`
 * per IDEMPOTENT_BY_CLIENT_ID — see `clientOrderIdFor` in `@cogni/poly-market-provider`.
 */
export const polyCopyTradeFills = pgTable(
	"poly_copy_trade_fills",
	{
		/** Tenant data column. */
		billingAccountId: text("billing_account_id").notNull(),
		/** RLS key column. */
		createdByUserId: text("created_by_user_id").notNull(),
		/** P1: synthetic UUID per env target wallet. P2+: target row id. */
		targetId: uuid("target_id").notNull(),
		/** Composite `"<source>:<native_id>"` per FILL_ID_SHAPE_DECIDED. */
		fillId: text("fill_id").notNull(),
		/**
		 * Polymarket conditionId of the market this fill belongs to. Promoted from
		 * `attributes->>'market_id'` to a real column in task.5001 so the partial
		 * unique index `(billing_account_id, target_id, market_id) WHERE status IN
		 * (pending,open,partial)` can enforce DEDUPE_AT_DB — exactly one resting
		 * mirror order per (tenant, target, market). Backfilled from the existing
		 * `attributes` JSONB at migration time.
		 */
		marketId: text("market_id").notNull(),
		/** ISO timestamp the fill was observed (match-time for WS, settlement-time for DA). */
		observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
		/** Deterministic from `(billing_account_id, target_id, fill_id)` — see IDEMPOTENT_BY_CLIENT_ID. */
		clientOrderId: text("client_order_id").notNull(),
		/** Platform-assigned order id. Non-null iff the mirror order was placed. */
		orderId: text("order_id"),
		/** Canonical OrderStatus: pending | open | filled | partial | canceled | error. */
		status: text("status").notNull(),
		/**
		 * Position lifecycle for rows that have or had wallet exposure. NULL means
		 * the order row has not produced position exposure yet.
		 */
		positionLifecycle: text("position_lifecycle"),
		/** Provenance + mirror amount + raw normalized fill for debugging. */
		attributes: jsonb("attributes").$type<Record<string, unknown>>(),
		/**
		 * Timestamp of the last reconciler tick that received a typed CLOB response
		 * (found OR not_found) for this row. NULL until the reconciler first checks
		 * this order. Written by `markSynced` — never by the placement path.
		 */
		syncedAt: timestamp("synced_at", { withTimezone: true }),
		/**
		 * Execution mode of the order that produced this fill. Stamped at write
		 * time by `order-ledger.ts::insertPending` from the row's own billing
		 * account — its `poly_wallet_connections.kind`. Answers exactly one
		 * question correctly: "where did this order execute?" Paper rows
		 * participate in cap accounting (CAP_COUNTS_REALIZED_ON_CANCEL)
		 * identically to live rows; the paper sidecar populates
		 * `filled_size_usdc` correctly.
		 * See MODE_STAMPED_FROM_ACCOUNT (order-ledger.ts) + pair invariant
		 * VENUE_RESOLVED_FROM_ACCOUNT (poly-trade-executor.ts).
		 */
		mode: text("mode").notNull().default("live"),
		/** Immutable algorithm identity promoted from runtime metadata. NULL only on legacy rows. */
		algorithmId: text("algorithm_id"),
		algorithmVersionId: text("algorithm_version_id"),
		configHash: text("config_hash"),
		inputSnapshotId: text("input_snapshot_id"),
		assignmentId: text("assignment_id"),
		correlationId: text("correlation_id"),
		/**
		 * Realized fill VWAP (USDC / shares). Populated on post-place UPDATE
		 * once a fill is observed; NULL for pre-fill rows. Same precision as
		 * `poly_trader_fills.price`. Post-fix paper rows are discriminated by
		 * `price IS NOT NULL` — see bug.5018 discontinuity note (forward-only,
		 * no backfill of legacy paper rows that pre-date the realized-fill wire).
		 */
		price: numeric("price", { precision: 18, scale: 8 }),
		/**
		 * Realized shares filled (cumulative across matched levels). Same
		 * precision as `poly_trader_fills.shares`. NULL until fill observed.
		 */
		shares: numeric("shares", { precision: 20, scale: 8 }),
		/**
		 * Realized fees in USDC at fill time. Often 0 on prod Polymarket; the
		 * paper-trader sidecar populates this from its fee model. NULL until
		 * fill observed.
		 */
		feesUsdc: numeric("fees_usdc", { precision: 20, scale: 8 }),
		/**
		 * Leakproof-searchable MD5 digest of the normalized condition_id, maintained
		 * by `poly_copy_trade_fills_pnl_digest_trg` and backfilled by `service_poly`
		 * (task.1791071044). Nullable metadata-only addition (no table rewrite).
		 */
		pnlConditionDigest: text("pnl_condition_digest"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(table) => [
		primaryKey({
			columns: [table.billingAccountId, table.targetId, table.fillId],
		}),
		// Dashboard card query: `SELECT ... ORDER BY observed_at DESC LIMIT 50`.
		index("poly_copy_trade_fills_observed_at_idx").on(table.observedAt),
		// task.1791071044 — APP/FORCE-RLS-compatible completeness probe over maintained digest.
		index("poly_copy_trade_fills_pnl_completeness_idx")
			.on(
				table.billingAccountId,
				table.algorithmId,
				table.pnlConditionDigest,
				table.observedAt,
			)
			.where(
				sql`${table.shares} > 0 OR ${table.status} IN ('filled', 'partial')`,
			),
		// task.1791071044 — O(1) empty-check partial index for unbackfilled NULL digests.
		index("poly_copy_trade_fills_pnl_digest_null_idx")
			.on(table.billingAccountId, table.targetId, table.fillId)
			.where(sql`${table.pnlConditionDigest} IS NULL`),
		// `client_order_id` is unique-by-construction across all rows (deterministic
		// from the PK pair); index lets the executor detect repeat submits.
		index("poly_copy_trade_fills_client_order_id_idx").on(table.clientOrderId),
		// Supports fast "oldest unsynced" queries for the sync-health endpoint.
		index("idx_poly_copy_trade_fills_synced_at").on(table.syncedAt),
		// bug.5052: tenant-scoped latest realized identity; preserve full terminal history.
		index("poly_copy_trade_fills_hydration_identity_idx")
			.on(
				table.billingAccountId,
				table.targetId,
				sql`lower(COALESCE(NULLIF(${table.attributes}->>'condition_id', ''), NULLIF(regexp_replace(${table.marketId}, '^prediction-market:polymarket:', ''), '')))`,
				sql`NULLIF(${table.attributes}->>'token_id', '')`,
				table.observedAt.desc(),
				table.updatedAt.desc(),
				table.clientOrderId.desc(),
			)
			.where(sql`${table.orderId} IS NOT NULL AND ${table.mode} = 'live'
        AND (COALESCE(${table.attributes}->>'position_gap_version', '') <> '3'
          OR ${table.attributes}->>'realized_fill_source' IN ('clob_associated_trades', 'data_api_activity_position'))
        AND (COALESCE(${table.shares}, 0) > 0 OR ${table.status} = 'filled'
          OR (COALESCE(${table.attributes}->>'filled_size_usdc', '') ~ '^[0-9]+(\\.[0-9]+)?$'
            AND (${table.attributes}->>'filled_size_usdc')::numeric > 0))`),
		// task.1791071028: lineage retention probe — "does any fill reference this
		// input snapshot". Built CONCURRENTLY by the 0101 sidecar manifest.
		index("poly_copy_trade_fills_input_snapshot_idx")
			.on(table.billingAccountId, table.inputSnapshotId)
			.where(sql`${table.inputSnapshotId} IS NOT NULL`),
		// Tenant-scoped queries.
		index("poly_copy_trade_fills_billing_account_idx").on(
			table.billingAccountId,
		),
		// Tenant recent-orders reads (`listRecent` / `listTenantPositions`):
		// `WHERE billing_account_id = ? ORDER BY observed_at DESC LIMIT n`.
		index("poly_copy_trade_fills_billing_observed_idx").on(
			table.billingAccountId,
			table.observedAt.desc(),
		),
		index("poly_copy_trade_fills_correlation_idx").on(
			table.billingAccountId,
			table.correlationId,
		),
		// Reconciler cross-tenant scan (`listOpenOrPending`, every 60s):
		// `WHERE status IN ('pending','open') AND created_at < … ORDER BY created_at`.
		index("poly_copy_trade_fills_status_created_idx").on(
			table.status,
			table.createdAt,
		),
		// task.1791071091: indexed orphan recovery & ledger scan for market-maker rows.
		index("poly_copy_trade_fills_maker_unresolved_idx")
			.on(table.billingAccountId, table.mode)
			.where(
				sql`${table.algorithmId} = 'poly.market-maker.two-sided' AND (${table.status} IN ('pending', 'open', 'partial', 'error') OR (${table.status} = 'canceled' AND (${table.attributes}->'final_order_observation'->>'status') IS DISTINCT FROM 'canceled'))`,
			),
		// task.1791071339: indexed orphan recovery & ledger scan for rewards-maker rows.
		index("poly_copy_trade_fills_rewards_unresolved_idx")
			.on(table.billingAccountId, table.mode)
			.where(
				sql`${table.algorithmId} = 'poly.rewards-maker' AND (${table.status} IN ('pending', 'open', 'partial', 'error') OR (${table.status} = 'canceled' AND (${table.attributes}->'final_order_observation'->>'status') IS DISTINCT FROM 'canceled'))`,
			),
		// story.5073: indexed orphan recovery & ledger scan for metar-lock rows.
		index("poly_copy_trade_fills_metar_lock_unresolved_idx")
			.on(table.billingAccountId, table.mode)
			.where(
				sql`${table.algorithmId} = 'poly.metar-lock' AND (${table.status} IN ('pending', 'open', 'partial', 'error') OR (${table.status} = 'canceled' AND (${table.attributes}->'final_order_observation'->>'status') IS DISTINCT FROM 'canceled'))`,
			),
		// story.5077: indexed orphan recovery & ledger scan for weather-parity rows.
		index("poly_copy_trade_fills_weather_parity_unresolved_idx")
			.on(table.billingAccountId, table.mode)
			.where(
				sql`${table.algorithmId} = 'poly.weather-parity' AND (${table.status} IN ('pending', 'open', 'partial', 'error') OR (${table.status} = 'canceled' AND (${table.attributes}->'final_order_observation'->>'status') IS DISTINCT FROM 'canceled'))`,
			),
		// story.5078: indexed orphan recovery & ledger scan for macro-parity rows.
		index("poly_copy_trade_fills_macro_parity_unresolved_idx")
			.on(table.billingAccountId, table.mode)
			.where(
				sql`${table.algorithmId} = 'poly.macro-parity' AND (${table.status} IN ('pending', 'open', 'partial', 'error') OR (${table.status} = 'canceled' AND (${table.attributes}->'final_order_observation'->>'status') IS DISTINCT FROM 'canceled'))`,
			),
		// Executor-bug canary — Polymarket order ids are unique by construction, so
		// two fills ever carrying the same `order_id` indicates the mirror path
		// double-submitted. Partial index skips the (common) null rows.
		uniqueIndex("poly_copy_trade_fills_order_id_unique")
			.on(table.orderId)
			.where(sql`${table.orderId} IS NOT NULL`),
		// DEDUPE_AT_DB (task.5001/task.5006) — exactly one active resting mirror
		// order per (tenant, target, market, exact token). A row whose `position_lifecycle` is
		// past the active order phases or whose legacy `attributes.closed_at` is
		// present is position history, not an active resting slot. The mirror pipeline's
		// application-level `hasOpenForMarket` gate is fast-path optimization;
		// this partial unique index is the correctness backstop. Insert path
		// catches PG 23505 and converts to skip/already_resting.
		check(
			"poly_copy_trade_fills_active_token_identity",
			sql`
      NOT (${table.status} IN ('pending','open','partial')
        AND (${table.positionLifecycle} IS NULL OR ${table.positionLifecycle} IN ('unresolved','open','closing'))
        AND ${table.attributes}->>'closed_at' IS NULL
        AND COALESCE(${table.attributes}->>'position_gap_version', '') <> '3')
      OR COALESCE(jsonb_typeof(${table.attributes}->'token_id') = 'string'
        AND ${table.attributes}->>'token_id' ~ '^(0|[1-9][0-9]*)$', false)
      OR COALESCE(${table.mode} = 'paper'
        AND ${table.attributes}->'token_id' IS NULL
        AND ((${table.billingAccountId} = 'c99f63d8-312d-4ff0-b46d-0498d1889159' AND ${table.createdByUserId} = 'bac2351c-89ae-404c-b8e8-d6079497eb19' AND ${table.attributes}->'release_qualification'->>'env' = 'candidate-a')
          OR (${table.billingAccountId} = 'e7f20f68-b689-473c-bc74-2d46ee770f13' AND ${table.createdByUserId} = '2cc7f250-62b6-45f7-b5c5-cf2022f2cc99' AND ${table.attributes}->'release_qualification'->>'env' = 'preview'))
        AND jsonb_typeof(${table.attributes}->'release_qualification') = 'object'
        AND ${table.attributes}->'release_qualification'->>'sourceSha' ~ '^[a-f0-9]{40}$'
        AND length(${table.attributes}->'release_qualification'->>'releaseId') > 0
        AND length(${table.attributes}->'release_qualification'->>'allocation') > 0
        AND length(${table.attributes}->'release_qualification'->>'attemptId') > 0
        AND ${table.attributes}->'release_qualification'->>'nodeId' = '4b06359a-a859-4399-888e-a8c7a6696f7e'
        AND ${table.attributes}->'release_qualification'->>'bundleDigest' ~ '@sha256:[a-f0-9]{64}$'
        AND jsonb_typeof(${table.attributes}->'release_qualification'->'services') = 'object'
        AND jsonb_typeof(${table.attributes}->'release_qualification'->'companionReadiness') = 'object'
        AND ${table.attributes}->'release_qualification'->'helper'->>'buildSha' ~ '^[a-f0-9]{40}$'
        AND length(${table.attributes}->'release_qualification'->'helper'->>'bootId') > 0
        AND ${table.attributes}->'release_qualification'->>'reservedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T', false)
    `,
		),
		uniqueIndex("poly_copy_trade_fills_one_open_per_market_token")
			.on(
				table.billingAccountId,
				table.targetId,
				table.marketId,
				sql`COALESCE(${table.attributes}->>'token_id', '')`,
			)
			.where(
				sql`${table.status} IN ('pending','open','partial')
          AND (${table.positionLifecycle} IS NULL OR ${table.positionLifecycle} IN ('unresolved','open','closing'))
          AND ${table.attributes}->>'closed_at' IS NULL
          AND COALESCE(${table.attributes}->>'position_gap_version', '') <> '3'`,
			),
		// Position-gap v3 permits independent price/quantity cohorts on one
		// market while retaining one active order per cohort.
		uniqueIndex("poly_copy_trade_fills_v3_one_open_per_cohort")
			.on(
				table.billingAccountId,
				table.targetId,
				sql`(${table.attributes}->>'position_gap_cohort_key')`,
			)
			.where(
				sql`${table.attributes}->>'position_gap_version' = '3'
          AND ${table.attributes}->>'position_gap_cohort_key' IS NOT NULL
          AND ${table.status} IN ('pending','open','partial')
          AND (${table.positionLifecycle} IS NULL OR ${table.positionLifecycle} IN ('unresolved','open','closing'))
          AND ${table.attributes}->>'closed_at' IS NULL`,
			),
		// task.1791071054 — version 0 quotes one level, so the market-token index
		// above already keeps one open quote per (tenant, market target, token).
		// A multi-level version adds a per-(token, quote_level) index and excludes
		// poly.market-maker.two-sided from that index in the same migration.
		index("poly_copy_trade_fills_position_lifecycle_idx").on(
			table.billingAccountId,
			table.positionLifecycle,
		),
		// bug.5098: the market-outcome writer scans only OPEN-lifecycle fills across
		// tenants (held selection and the bounded lifecycle UPDATE). This partial
		// index holds exactly those rows, so the scan cost follows the open
		// population, not the ledger history. The predicate must stay textually
		// identical to OPEN_FILL in market-outcome-service.ts for the planner to use it.
		index("poly_copy_trade_fills_open_lifecycle_idx")
			.on(table.billingAccountId, table.targetId, table.fillId)
			.where(
				sql`((${table.positionLifecycle} IS NULL AND (${table.status} IN ('filled', 'partial')
            OR CASE
              WHEN ${table.attributes}->>'filled_size_usdc' ~ '^[0-9]+(\\.[0-9]+)?$'
                THEN (${table.attributes}->>'filled_size_usdc')::numeric
              ELSE 0
            END > 0))
          OR ${table.positionLifecycle} IN ('unresolved', 'open', 'closing', 'resolving'))
          AND ${table.attributes}->>'closed_at' IS NULL`,
			),
		// bug.5018 — PnL/VWAP aggregation key. Mode is included so paper vs
		// live rows don't interleave on the scan.
		index("poly_copy_trade_fills_pnl_idx").on(
			table.billingAccountId,
			table.targetId,
			table.marketId,
			table.mode,
			table.status,
		),
		// story.5003 — bounded evidence tape: account + market + mode seek,
		// followed by deterministic newest-first keyset pagination.
		index("poly_copy_trade_fills_investigation_idx").on(
			table.billingAccountId,
			table.marketId,
			table.mode,
			table.observedAt.desc(),
			table.targetId.desc(),
			table.fillId.desc(),
		),
		// task.1791071090 — open-order count + locked USDC aggregate in readOrderSummary
		// seeks only open/pending/partial rows instead of settled ledger history.
		index("poly_copy_trade_fills_account_open_orders_idx")
			.on(table.billingAccountId)
			.where(
				sql`${table.status} IN ('pending', 'open', 'partial') AND (${table.positionLifecycle} IS NULL OR ${table.positionLifecycle} IN ('unresolved', 'open', 'closing'))`,
			),
		// bug.5162 — partial index for live fills missing fee provenance; empty in steady state.
		// Built CONCURRENTLY via 0125_hydration-indexes.json; keep textually identical in
		// packages/poly-db-schema/src/copy-trade.ts and missingLiveFillFeeProvenance in
		// app/src/shared/db/order-ledger-predicates.ts.
		index("poly_copy_trade_fills_fee_provenance_missing_idx")
			.on(
				table.billingAccountId,
				table.observedAt.desc().nullsFirst(),
				table.clientOrderId.desc().nullsFirst(),
			)
			.where(
				sql`${table.mode} = 'live'
          AND ${table.orderId} IS NOT NULL
          AND ${table.shares} > 0
          AND COALESCE(${table.feesUsdc}, 0) <= 0
          AND COALESCE(${table.attributes}->>'post_only', '') <> 'true'
          AND COALESCE(${table.attributes}->>'fee_provenance_exhausted', '') <> 'true'
          AND (COALESCE(${table.attributes}->>'fee_provenance_source', '') <> 'clob_associated_trades'
            OR COALESCE(${table.attributes}->>'venue_fill_role', '') NOT IN ('maker', 'taker', 'mixed'))`,
			),
		// bug.5377 — guard exposure-window & SELL/merge lot scans read only filled rows
		// (shares > 0), skipping ~95% zero-fill canceled/expired maker quotes.
		// Built CONCURRENTLY via 0145_hydration-indexes.json; keep textually identical in
		// packages/poly-db-schema/src/copy-trade.ts.
		index("poly_copy_trade_fills_exposure_window_idx")
			.on(table.billingAccountId, table.algorithmId, table.createdAt)
			.where(sql`${table.shares} > 0`),
		// fill_id format is owned by per-source helpers in @cogni/poly-market-provider.
		// Dedupe is enforced by the partial unique index on (target_id, fill_id).
		check(
			"poly_copy_trade_fills_status_check",
			sql`${table.status} IN ('pending','open','filled','partial','canceled','error')`,
		),
		check(
			"poly_copy_trade_fills_position_lifecycle_check",
			sql`${table.positionLifecycle} IS NULL OR ${table.positionLifecycle} IN (
        'unresolved', 'open', 'closing', 'closed', 'resolving',
        'winner', 'redeem_pending', 'redeemed', 'loser', 'dust', 'abandoned'
      )`,
		),
		check(
			"poly_copy_trade_fills_mode_check",
			sql`${table.mode} IN ('live','paper')`,
		),
		check(
			"poly_copy_trade_fills_algorithm_lineage_complete",
			sql`(
        ${table.algorithmId} IS NULL AND ${table.algorithmVersionId} IS NULL AND
        ${table.configHash} IS NULL AND ${table.inputSnapshotId} IS NULL AND
        ${table.assignmentId} IS NULL AND ${table.correlationId} IS NULL
      ) OR (
        ${table.algorithmId} IS NOT NULL AND ${table.algorithmVersionId} IS NOT NULL AND
        ${table.configHash} IS NOT NULL AND ${table.inputSnapshotId} IS NOT NULL AND
        ${table.assignmentId} IS NOT NULL AND ${table.correlationId} IS NOT NULL
      )`,
		),
		check(
			"poly_copy_trade_fills_algorithm_lineage_valid",
			sql`${table.algorithmId} IS NULL OR (
        ${table.algorithmId} IN (
          'poly.copy-mirror.min-bet',
          'poly.copy-mirror.target-percentile',
          'poly.copy-mirror.target-percentile-scaled',
          'poly.copy-mirror.fill-exact',
          'poly.copy-mirror.position-gap',
          'poly.market-maker.two-sided',
          'poly.late-settle',
          'poly.rewards-maker',
          'poly.metar-lock',
          'poly.weather-parity',
          'poly.macro-parity'
        ) AND
        ${table.algorithmVersionId} ~ '^sha256:[a-f0-9]{64}$' AND
        ${table.configHash} ~ '^sha256:[a-f0-9]{64}$' AND
        ${table.inputSnapshotId} ~ '^sha256:[a-f0-9]{64}$'
      )`,
		),
	],
);

/**
 * Append-only log of every `decide()` outcome — `place`, `skip`, or `error`.
 * Tenant-scoped. Rows are never updated or deleted from application code.
 *
 * Data class (poly-database-expert): Fact series. Retention and size (task.1791071201):
 * `placed` and `error` rows are kept (they explain money moved and pin input snapshots), and so
 * are copy-side `skipped` rows (about 2 MB/day). The maker's `skipped` rows (refusals, frame
 * cancels, unchanged plans; algorithm `poly.market-maker.two-sided`) are about 25k rows/day and
 * most of this table's 185 MB/day growth. PROPOSED, not yet deleting: the maker's `skipped` rows
 * older than 14 days expire, unless the row's input snapshot still exists (a replay sample or a
 * pinned snapshot) or it is the account's newest budget row. A maker market whose only evidence
 * is `skipped` rows older than 14 days reads as not found once that delete ships (the dry run
 * reports the eligible rows first; deletion needs its own approval).
 */
export const polyCopyTradeDecisions = pgTable(
	"poly_copy_trade_decisions",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		/** Tenant data column. */
		billingAccountId: text("billing_account_id").notNull(),
		/** RLS key column. */
		createdByUserId: text("created_by_user_id").notNull(),
		targetId: uuid("target_id").notNull(),
		fillId: text("fill_id").notNull(),
		/** 'placed' | 'skipped' | 'error' — mirrors the `decide()` return branch. */
		outcome: text("outcome").notNull(),
		/** Null for `placed`; holds the skip-reason or error class otherwise. */
		reason: text("reason"),
		/** Full MirrorIntent snapshot (or the OrderIntent if one was built). */
		intent: jsonb("intent").$type<Record<string, unknown>>().notNull(),
		/** Non-null iff an order was placed; carries OrderReceipt shape. */
		receipt: jsonb("receipt").$type<Record<string, unknown>>(),
		decidedAt: timestamp("decided_at", { withTimezone: true }).notNull(),
		/**
		 * Execution mode of the decision. Stamped at write time by
		 * `order-ledger.ts::recordDecision` from the deciding account's
		 * `poly_wallet_connections.kind`.
		 * MODE_STAMPED_FROM_ACCOUNT — replaces the legacy advisory chain
		 * `targets.mode → intent.attributes.mode → JSONB blob` which never
		 * reached this column. Defaulted to `'live'` for legacy pre-cutover
		 * rows; task.5003 ships NO retroactive backfill because the only
		 * candidate join key (`intent->>'mode' = 'paper'`) cannot distinguish
		 * "actually executed on paper sidecar" from "PROD-era target manually
		 * flipped to paper while the executor still routed live" — mislabeling
		 * real-money trades as paper is worse than the analytics gap.
		 */
		mode: text("mode").notNull().default("live"),
		/** Immutable algorithm identity promoted from runtime metadata. NULL only on legacy rows. */
		algorithmId: text("algorithm_id"),
		algorithmVersionId: text("algorithm_version_id"),
		configHash: text("config_hash"),
		inputSnapshotId: text("input_snapshot_id"),
		assignmentId: text("assignment_id"),
		correlationId: text("correlation_id"),
	},
	(table) => [
		index("poly_copy_trade_decisions_decided_at_idx").on(table.decidedAt),
		index("poly_copy_trade_decisions_target_fill_idx").on(
			table.targetId,
			table.fillId,
		),
		index("poly_copy_trade_decisions_billing_account_idx").on(
			table.billingAccountId,
		),
		index("poly_copy_trade_decisions_correlation_idx").on(
			table.billingAccountId,
			table.correlationId,
		),
		index("poly_copy_trade_decisions_budget_observation_idx")
			.on(table.billingAccountId, table.decidedAt.desc())
			.where(
				sql`${table.intent}->>'effective_mirror_capital_budget_usdc' IS NOT NULL`,
			),
		// story.5003 — decisions predate a first-class market_id column; this
		// expression index keeps one-market evidence reads account-bounded.
		index("poly_copy_trade_decisions_investigation_idx").on(
			table.billingAccountId,
			sql`(${table.intent}->>'market_id')`,
			table.mode,
			table.decidedAt.desc(),
			table.id.desc(),
		),
		// task.1791071028: lineage retention probe — "does any placed or errored
		// decision reference this input snapshot". Partial on the probe's exact
		// predicate (outcome <> 'skipped'; the check constraint leaves placed and
		// error), so the bulk of skipped decisions are not indexed.
		index("poly_copy_trade_decisions_input_snapshot_idx")
			.on(table.billingAccountId, table.inputSnapshotId)
			.where(
				sql`${table.inputSnapshotId} IS NOT NULL AND ${table.outcome} <> 'skipped'`,
			),
		// task.1791071033: the replay-sample key probe: "which target does this
		// input snapshot belong to", for skipped decisions too (the partial index
		// above excludes them). Built CONCURRENTLY by the sidecar manifest of its own migration.
		index("poly_copy_trade_decisions_snapshot_target_idx")
			.on(table.billingAccountId, table.inputSnapshotId)
			.where(sql`${table.inputSnapshotId} IS NOT NULL`),
		// task.1791071201: the retention job's selection of the maker's skipped rows by age, built CONCURRENTLY
		// by the sidecar manifest of its own migration. Holds only maker skipped rows, so it stays small.
		index("poly_copy_trade_decisions_maker_skipped_idx")
			.on(table.decidedAt)
			.where(
				sql`${table.outcome} = 'skipped' AND ${table.algorithmId} = 'poly.market-maker.two-sided'`,
			),
		// bug.5075: mode-keyed recent-attempts keyset index, built CONCURRENTLY via 0119_hydration-indexes.json.
		index("poly_copy_trade_decisions_account_mode_tape_idx").on(
			table.billingAccountId,
			table.mode,
			table.decidedAt.desc().nullsFirst(),
			table.id.desc().nullsFirst(),
		),
		// task.1791071090 — algorithm-filtered recent attempts seek (e.g. Maker
		// Activity filtering poly.market-maker.two-sided on heavy copy accounts).
		index("poly_copy_trade_decisions_account_algorithm_tape_idx")
			.on(
				table.billingAccountId,
				table.algorithmId,
				table.decidedAt.desc().nullsFirst(),
				table.id.desc().nullsFirst(),
			)
			.where(sql`${table.algorithmId} IS NOT NULL`),
		check(
			"poly_copy_trade_decisions_outcome_check",
			sql`${table.outcome} IN ('placed','skipped','error')`,
		),
		check(
			"poly_copy_trade_decisions_mode_check",
			sql`${table.mode} IN ('live','paper')`,
		),
		check(
			"poly_copy_trade_decisions_algorithm_lineage_complete",
			sql`(
        ${table.algorithmId} IS NULL AND ${table.algorithmVersionId} IS NULL AND
        ${table.configHash} IS NULL AND ${table.inputSnapshotId} IS NULL AND
        ${table.assignmentId} IS NULL AND ${table.correlationId} IS NULL
      ) OR (
        ${table.algorithmId} IS NOT NULL AND ${table.algorithmVersionId} IS NOT NULL AND
        ${table.configHash} IS NOT NULL AND ${table.inputSnapshotId} IS NOT NULL AND
        ${table.assignmentId} IS NOT NULL AND ${table.correlationId} IS NOT NULL
      )`,
		),
		check(
			"poly_copy_trade_decisions_algorithm_lineage_valid",
			sql`${table.algorithmId} IS NULL OR (
        ${table.algorithmId} IN (
          'poly.copy-mirror.min-bet',
          'poly.copy-mirror.target-percentile',
          'poly.copy-mirror.target-percentile-scaled',
          'poly.copy-mirror.fill-exact',
          'poly.copy-mirror.position-gap',
          'poly.market-maker.two-sided',
          'poly.late-settle',
          'poly.rewards-maker',
          'poly.metar-lock',
          'poly.weather-parity',
          'poly.macro-parity'
        ) AND
        ${table.algorithmVersionId} ~ '^sha256:[a-f0-9]{64}$' AND
        ${table.configHash} ~ '^sha256:[a-f0-9]{64}$' AND
        ${table.inputSnapshotId} ~ '^sha256:[a-f0-9]{64}$'
      )`,
		),
	],
);

/**
 * task.5014 — per-(billing_account, target, condition) baseline snapshot of
 * target's cumulative position USDC at first post-activation observation.
 * Insert-once via `ON CONFLICT DO NOTHING`. Read by `applyPositionGapSizing`.
 * See range-relative-mirror-2026-05-26.
 *
 * @public
 */
export const polyCopyTargetConditionBaseline = pgTable(
	"poly_copy_target_condition_baseline",
	{
		billingAccountId: text("billing_account_id").notNull(),
		targetId: uuid("target_id").notNull(),
		conditionId: text("condition_id").notNull(),
		baselineTargetPositionUsdc: numeric("baseline_target_position_usdc", {
			precision: 12,
			scale: 2,
		}).notNull(),
		capturedAt: timestamp("captured_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		capturedAtFillId: text("captured_at_fill_id").notNull(),
	},
	(table) => [
		primaryKey({
			columns: [table.billingAccountId, table.targetId, table.conditionId],
		}),
		check(
			"poly_copy_target_condition_baseline_usdc_non_negative",
			sql`${table.baselineTargetPositionUsdc} >= 0`,
		),
	],
);

export type PolyCopyTradeTarget = typeof polyCopyTradeTargets.$inferSelect;
export type PolyAlgorithmInputSnapshot =
	typeof polyAlgorithmInputSnapshots.$inferSelect;
export type NewPolyAlgorithmInputSnapshot =
	typeof polyAlgorithmInputSnapshots.$inferInsert;
export type NewPolyCopyTradeTarget = typeof polyCopyTradeTargets.$inferInsert;
export type PolyCopyTradeFill = typeof polyCopyTradeFills.$inferSelect;
export type NewPolyCopyTradeFill = typeof polyCopyTradeFills.$inferInsert;
export type PolyCopyTradeDecision = typeof polyCopyTradeDecisions.$inferSelect;
export type NewPolyCopyTradeDecision =
	typeof polyCopyTradeDecisions.$inferInsert;
export type PolyCopyTargetConditionBaseline =
	typeof polyCopyTargetConditionBaseline.$inferSelect;
export type NewPolyCopyTargetConditionBaseline =
	typeof polyCopyTargetConditionBaseline.$inferInsert;

/** Durable account-scoped maker assignment control. */
export const polyAlgorithmControls = pgTable(
	"poly_algorithm_controls",
	{
		billingAccountId: text("billing_account_id").notNull(),
		environment: text("environment").notNull(),
		algorithmId: text("algorithm_id").notNull(),
		desiredEnabled: integer("desired_enabled").notNull().default(0),
		revision: integer("revision").notNull().default(1),
		/**
		 * bug.5306: the revision of the last enable, written only by the
		 * `poly_algorithm_controls_enabled_revision` trigger (null while Off). Readers
		 * use coalesce(enabled_revision, revision).
		 */
		enabledRevision: integer("enabled_revision"),
		config: jsonb("config").notNull(),
		riskStart: timestamp("risk_start", { withTimezone: true }).notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [
		primaryKey({ columns: [t.billingAccountId, t.environment, t.algorithmId] }),
	],
);

/** Last leader observation, overwritten rather than appended on heartbeat. */
export const polyAlgorithmObservations = pgTable(
	"poly_algorithm_observations",
	{
		billingAccountId: text("billing_account_id").notNull(),
		environment: text("environment").notNull(),
		algorithmId: text("algorithm_id").notNull(),
		observedRevision: integer("observed_revision").notNull(),
		leaderEpoch: integer("leader_epoch").notNull(),
		buildSha: text("build_sha").notNull(),
		/**
		 * task.1791071152: the planner digest of the code this leader runs. Null on rows
		 * written by older builds; readers treat null as an unknown version, never a match.
		 */
		plannerDigest: text("planner_digest"),
		stopStatus: text("stop_status").notNull(),
		observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
		slate: jsonb("slate").$type<Record<string, unknown>>(),
		slateDigest: text("slate_digest"),
		haltReason: text("halt_reason"),
		haltNightStartMs: bigint("halt_night_start_ms", { mode: "number" }),
		haltRevision: integer("halt_revision"),
		haltRiskStartMs: bigint("halt_risk_start_ms", { mode: "number" }),
		haltLossBudgetUsd: doublePrecision("halt_loss_budget_usd"),
		haltNightLossStopUsd: doublePrecision("halt_night_loss_stop_usd"),
	},
	(t) => [
		primaryKey({ columns: [t.billingAccountId, t.environment, t.algorithmId] }),
	],
);

/** Append-only actor audit and idempotent command receipt. */
export const polyAlgorithmCommands = pgTable(
	"poly_algorithm_commands",
	{
		billingAccountId: text("billing_account_id").notNull(),
		environment: text("environment").notNull(),
		algorithmId: text("algorithm_id").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		actorId: text("actor_id").notNull(),
		grantId: text("grant_id"),
		request: jsonb("request").notNull(),
		result: jsonb("result").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [
		primaryKey({
			columns: [
				t.billingAccountId,
				t.environment,
				t.algorithmId,
				t.idempotencyKey,
			],
		}),
	],
);

/**
 * Data class: State (poly-database-expert rule 1).
 * One row per `(billing_account_id, environment, algorithm_id)` holding the
 * latest cancel-latency summary and sticky night markout-breach state for the
 * production maker review loop (`story.5043`).
 * Retention: overwritten in place by two disjoint `serviceDb` writers (never
 * appended); bounded by active maker accounts (~tens of rows, ~1 KB/row), kept
 * indefinitely as current state. SELECT RLS grants owner and `account:read`.
 */
export const polyMakerQuantTelemetry = pgTable(
	"poly_maker_quant_telemetry",
	{
		billingAccountId: text("billing_account_id").notNull(),
		environment: text("environment").notNull(),
		algorithmId: text("algorithm_id").notNull(),
		cancelBuildSha: text("cancel_build_sha"),
		cancelSampleCount: integer("cancel_sample_count"),
		cancelCensoredCount: integer("cancel_censored_count"),
		cancelP50Ms: doublePrecision("cancel_p50_ms"),
		cancelP95Ms: doublePrecision("cancel_p95_ms"),
		cancelObservedAt: timestamp("cancel_observed_at", { withTimezone: true }),
		markoutBreachNightStartMs: bigint("markout_breach_night_start_ms", {
			mode: "number",
		}),
		markoutBreachBuildSha: text("markout_breach_build_sha"),
		markoutBreachReason: text("markout_breach_reason"),
		markoutBreachObservedAt: timestamp("markout_breach_observed_at", {
			withTimezone: true,
		}),
	},
	(t) => [
		primaryKey({
			columns: [t.billingAccountId, t.environment, t.algorithmId],
		}),
	],
);

/**
 * Data class: State journal (poly-database-expert rule 1), task.1791071152.
 * The twin follower's version state for one paper twin: one row per state change
 * (`match`, `skew`, `unknown`, `source_off`). While a state holds, the follower
 * refreshes `last_seen_at` every 120 s (coverage 210 s). `poly.twin-version-skew@1` folds these
 * rows into hours of skew.
 * Retention: the follower deletes rows whose `last_seen_at` is older than 37 days.
 * Writer: the job leader's service pool only. SELECT RLS: owner and `account:read`.
 */
export const polyTwinVersionStates = pgTable(
	"poly_twin_version_states",
	{
		billingAccountId: text("billing_account_id").notNull(),
		environment: text("environment").notNull(),
		algorithmId: text("algorithm_id").notNull(),
		startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
		lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
		state: text("state").notNull(),
		reason: text("reason"),
		sourceRevision: integer("source_revision"),
		sourceKey: text("source_key"),
		sourcePolicyHash: text("source_policy_hash"),
		twinRevision: integer("twin_revision"),
		twinKey: text("twin_key"),
		twinPolicyHash: text("twin_policy_hash"),
	},
	(t) => [
		primaryKey({
			columns: [t.billingAccountId, t.environment, t.algorithmId, t.startedAt],
		}),
		check(
			"poly_twin_version_states_state_check",
			sql`${t.state} IN ('match','skew','unknown','source_off')`,
		),
	],
);

export type PolyMakerQuantTelemetry =
	typeof polyMakerQuantTelemetry.$inferSelect;
export type NewPolyMakerQuantTelemetry =
	typeof polyMakerQuantTelemetry.$inferInsert;

/**
 * Maker state, keyed by control and condition. One row per current or
 * recently spent witness. Expire in batches via the leader's control loop.
 * RLS allows only the owner and readers with account:read.
 */
export const polyMakerRuntimeState = pgTable(
	"poly_maker_runtime_state",
	{
		billingAccountId: text("billing_account_id").notNull(),
		environment: text("environment").notNull(),
		algorithmId: text("algorithm_id").notNull(),
		conditionId: text("condition_id").notNull(),
		controlRevision: integer("control_revision").notNull(),
		configHash: text("config_hash").notNull(),
		plannerDigest: text("planner_digest").notNull(),
		phase: text("phase").notNull(),
		eventId: text("event_id"),
		eventSlug: text("event_slug"),
		sportTag: text("sport_tag"),
		requiresLivePeriod: boolean("requires_live_period")
			.notNull()
			.default(false),
		startMs: bigint("start_ms", { mode: "number" }),
		endMs: bigint("end_ms", { mode: "number" }),
		tokens:
			jsonb("tokens").$type<Array<{ tokenId: string; outcome: string }>>(),
		armedAtMs: bigint("armed_at_ms", { mode: "number" }),
		enteredAtMs: bigint("entered_at_ms", { mode: "number" }),
		spentUntilMs: bigint("spent_until_ms", { mode: "number" }),
		rankStrikes: integer("rank_strikes").notNull().default(0),
		overChecks: integer("over_checks").notNull().default(0),
		lastFillAtByToken: jsonb("last_fill_at_by_token").$type<
			Record<string, number>
		>(),
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(t) => [
		primaryKey({
			columns: [
				t.billingAccountId,
				t.environment,
				t.algorithmId,
				t.conditionId,
			],
		}),
		index("poly_maker_runtime_state_expires_at_idx").on(t.expiresAt),
	],
);

/**
 * Data class: Ledger (poly-database-expert rule 1), task.1791071157.
 * One row per own CLOB execution of one order: `(billing_account_id,
 * order_id, venue_trade_id)`. Written forward-only by `OrderLedger.updateStatus`
 * in the same transaction as the cumulative fill, all-or-none per order (the
 * stored shares must sum to the ledger `shares`). Read through
 * `poly.account.own-trades.v1` (`account:read`).
 * Retention: kept indefinitely; ~340 B/row incl. index, ~5k maker trades/day
 * is ~1.7 MB/day (well under the 1 GB/day line in rule 2).
 * RLS: ENABLE + FORCE; owner and `account:read` SELECT, owner INSERT. The
 * reconcilers write through serviceDb, so the INSERT policy is a backstop.
 * `fee_usdc` is NULL unless it reconciles to the ledger `fees_usdc`; unknown
 * is never zero. Lineage columns are copied from the ledger row.
 */
export const polyOrderTrades = pgTable(
	"poly_order_trades",
	{
		billingAccountId: text("billing_account_id").notNull(),
		createdByUserId: text("created_by_user_id").notNull(),
		venueTradeId: text("venue_trade_id").notNull(),
		orderId: text("order_id").notNull(),
		conditionId: text("condition_id"),
		tokenId: text("token_id").notNull(),
		side: text("side").notNull(),
		price: numeric("price", { precision: 20, scale: 8 }).notNull(),
		shares: numeric("shares", { precision: 20, scale: 8 }).notNull(),
		feeRateBps: numeric("fee_rate_bps", { precision: 12, scale: 4 }),
		feeUsdc: numeric("fee_usdc", { precision: 20, scale: 8 }),
		venueFillRole: text("venue_fill_role").notNull(),
		matchTime: timestamp("match_time", { withTimezone: true }).notNull(),
		txHash: text("tx_hash"),
		algorithmId: text("algorithm_id"),
		configHash: text("config_hash"),
		correlationId: text("correlation_id"),
	},
	(t) => [
		// (account, order, trade): the per-order completeness and unrecorded
		// probes in the own-trades read seek this prefix instead of scanning
		// the account's whole history.
		primaryKey({
			columns: [t.billingAccountId, t.orderId, t.venueTradeId],
		}),
		// Serves the read's keyset `(match_time, venue_trade_id, order_id)` in full.
		index("poly_order_trades_account_time_idx").on(
			t.billingAccountId,
			t.matchTime,
			t.venueTradeId,
			t.orderId,
		),
	],
);

export type PolyOrderTrade = typeof polyOrderTrades.$inferSelect;
export type NewPolyOrderTrade = typeof polyOrderTrades.$inferInsert;
