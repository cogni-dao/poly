// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/db-schema/market-delta`
 * Purpose: Saved inputs and results of the one market-delta calculator (`summarizeMarketDeltaV2`):
 *   the public Data API v2 legs of both wallets, one row per finished market and
 *   copy pair, and one run row per wallet walk (story.5031, design atom `market-delta-contract`).
 * Scope: Schema only. The hourly writer (S2) and the account read capability (S3) live in the app.
 * Invariants:
 *   - PUBLIC_LEGS_HAVE_NO_RLS: `poly_public_position_legs` holds public market data of
 *     any wallet, in the same family as `poly_trader_*`. Only the writer and the S3
 *     capability read it.
 *   - ROWS_ARE_PRIVATE: which target a tenant copies is private, so `poly_market_delta_rows`
 *     is ENABLE + FORCE RLS: the `tenant_isolation` owner policy plus an add-only FOR SELECT
 *     delegated policy on the live predicate `agent_has_scope(.., 'account:read')`
 *     (migration 0093). FORCE is added by hand in the migration; drizzle-kit does not emit it.
 *   - ROWS_KEEP_BOTH_GAPS: `signed_gap_pct` is kept only for diagnosis; `abs_gap_pct` is the
 *     measure. A market we did not enter has `entered = false` and no gap.
 *   - UNKNOWN_IS_NULL: a return of a side without cost is NULL, never 0.
 *   - RUNS_ARE_INTERNAL: `poly_market_delta_runs` carries no tenant; one run is one wallet walk.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-delta-contract, work/items/task.1791071019
 * @public
 */

import { sql } from "drizzle-orm";
import {
	type AnyPgColumn,
	boolean,
	check,
	index,
	integer,
	jsonb,
	numeric,
	pgPolicy,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uuid,
} from "drizzle-orm/pg-core";

import { billingAccounts } from "./refs";

/** The `tenant_isolation` owner predicate of the poly tables (billing-account ownership). */
function ownsAccount(column: AnyPgColumn) {
	return sql`EXISTS (
      SELECT 1 FROM "billing_accounts" ba
      WHERE ba."id" = ${column}
        AND ba."owner_user_id" = current_setting('app.current_user_id', true)
    )`;
}

/**
 * The latest Data API v2 position row of each wallet leg (condition x token x status), its raw
 * payload and hash, and the Gamma settle price and `closedTime` of its condition. Public data.
 */
export const polyPublicPositionLegs = pgTable(
	"poly_public_position_legs",
	{
		/** Lowercased proxy wallet. */
		walletAddress: text("wallet_address").notNull(),
		/** As returned by the Data API, lowercased (V2 ids are padded); never rebuilt. */
		conditionId: text("condition_id").notNull(),
		tokenId: text("token_id").notNull(),
		/** `CLOSED` or `REDEEMABLE`: the two statuses of a resolved book. */
		status: text("status").notNull(),
		/** The market key (fidelity unit); null falls back to the condition id. */
		eventSlug: text("event_slug"),
		/** The row's own `last_event_at`; selects the leg for a refresh window. */
		lastEventAt: timestamp("last_event_at", { withTimezone: true }),
		/** The raw Data API v2 row. */
		payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
		/** Hash of the canonical payload; an unchanged hash skips the write. */
		payloadHash: text("payload_hash").notNull(),
		/** Gamma final `outcomePrices` payout per share of this token; null until resolved. */
		settlePrice: numeric("settle_price", { precision: 20, scale: 10 }),
		/** Gamma `closedTime` of the condition; null until closed. */
		closedTime: timestamp("closed_time", { withTimezone: true }),
		/** Gamma `events[0].closed` of the condition's event; null until Gamma has been asked. */
		eventClosed: boolean("event_closed"),
		/** Gamma event `closedTime`; null while the event is open or not asked. */
		eventClosedTime: timestamp("event_closed_time", { withTimezone: true }),
		/** The wallet walk that last read this leg (`poly_market_delta_runs.id`). */
		runId: uuid("run_id").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(table) => [
		primaryKey({
			columns: [
				table.walletAddress,
				table.conditionId,
				table.tokenId,
				table.status,
			],
		}),
		/** A complete walk of one status and window removes the legs it no longer returns. */
		index("poly_public_position_legs_wallet_status_event_idx").on(
			table.walletAddress,
			table.status,
			table.lastEventAt.desc(),
		),
		/** The legs of one market of one wallet. */
		index("poly_public_position_legs_wallet_market_idx").on(
			table.walletAddress,
			table.eventSlug,
		),
		/** Retention: legs older than 35 days after their market closed. */
		index("poly_public_position_legs_closed_time_idx").on(table.closedTime),
		check(
			"poly_public_position_legs_wallet_shape",
			sql`${table.walletAddress} ~ '^0x[0-9a-f]{40}$'`,
		),
		check(
			"poly_public_position_legs_condition_lower",
			sql`${table.conditionId} = lower(${table.conditionId})`,
		),
		check(
			"poly_public_position_legs_status_check",
			sql`${table.status} IN ('CLOSED','REDEEMABLE')`,
		),
		check(
			"poly_public_position_legs_settle_range",
			sql`${table.settlePrice} IS NULL OR (${table.settlePrice} >= 0 AND ${table.settlePrice} <= 1)`,
		),
	],
);

/** One wallet walk of the hourly writer. Internal; service role writes it. */
export const polyMarketDeltaRuns = pgTable(
	"poly_market_delta_runs",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		walletAddress: text("wallet_address").notNull(),
		/** Calculator version this run computed rows for. */
		calculatorVersion: integer("calculator_version").notNull(),
		/** The oldest and newest `last_event_at` the walk asked for. */
		windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
		windowEnd: timestamp("window_end", { withTimezone: true }).notNull(),
		startedAt: timestamp("started_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		/** Null while the walk runs. */
		endedAt: timestamp("ended_at", { withTimezone: true }),
		/** True only for a walk that read every page of every status and window. */
		complete: boolean("complete").notNull().default(false),
		/** Why a walk is incomplete: page cap, 429 cooldown, bad row, no resolution. */
		reason: text("reason"),
		pages: integer("pages").notNull().default(0),
		requests: integer("requests").notNull().default(0),
		changedLegs: integer("changed_legs").notNull().default(0),
		changedRows: integer("changed_rows").notNull().default(0),
		/** Markets that finished by the 24 h stuck-event fallback in this run. */
		stuckEvents: integer("stuck_events").notNull().default(0),
	},
	(table) => [
		/** Run freshness: the newest complete run of a wallet. */
		index("poly_market_delta_runs_wallet_complete_idx").on(
			table.walletAddress,
			table.complete,
			table.startedAt.desc(),
		),
		check(
			"poly_market_delta_runs_wallet_shape",
			sql`${table.walletAddress} ~ '^0x[0-9a-f]{40}$'`,
		),
		check(
			"poly_market_delta_runs_counts_check",
			sql`${table.pages} >= 0 AND ${table.requests} >= 0 AND ${table.changedLegs} >= 0 AND ${table.changedRows} >= 0 AND ${table.stuckEvents} >= 0`,
		),
		check(
			"poly_market_delta_runs_window_check",
			sql`${table.windowEnd} >= ${table.windowStart}`,
		),
	],
);

/**
 * One row per finished market of one (our wallet, target wallet) pair and calculator
 * version: cost, P&L, return and fees of each side, and the gap.
 */
export const polyMarketDeltaRows = pgTable(
	"poly_market_delta_rows",
	{
		ourWallet: text("our_wallet").notNull(),
		targetWallet: text("target_wallet").notNull(),
		/** `event_slug`, else the lowercased condition id. */
		market: text("market").notNull(),
		calculatorVersion: integer("calculator_version").notNull(),
		/** The tenant that owns `our_wallet`; the RLS key. */
		billingAccountId: text("billing_account_id")
			.notNull()
			.references(() => billingAccounts.id, { onDelete: "cascade" }),
		/** Latest Gamma `closedTime` over every condition either side touched. */
		finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),

		ourLegs: integer("our_legs").notNull(),
		ourCostUsdc: numeric("our_cost_usdc", {
			precision: 20,
			scale: 8,
		}).notNull(),
		ourPnlUsdc: numeric("our_pnl_usdc", { precision: 20, scale: 8 }).notNull(),
		/** In percent; null when `our_cost_usdc` is 0. */
		ourReturnPct: numeric("our_return_pct", { precision: 24, scale: 8 }),
		ourFeesUsdc: numeric("our_fees_usdc", {
			precision: 20,
			scale: 8,
		}).notNull(),

		targetLegs: integer("target_legs").notNull(),
		targetCostUsdc: numeric("target_cost_usdc", {
			precision: 20,
			scale: 8,
		}).notNull(),
		targetPnlUsdc: numeric("target_pnl_usdc", {
			precision: 20,
			scale: 8,
		}).notNull(),
		targetReturnPct: numeric("target_return_pct", { precision: 24, scale: 8 }),
		targetFeesUsdc: numeric("target_fees_usdc", {
			precision: 20,
			scale: 8,
		}).notNull(),

		/** True when our cost is above 0 (the market is comparable). */
		entered: boolean("entered").notNull(),
		/** target return - our return, in percent. Diagnosis only; null when not entered. */
		signedGapPct: numeric("signed_gap_pct", { precision: 24, scale: 8 }),
		/** The measure: |signed gap|. Null when not entered. */
		absGapPct: numeric("abs_gap_pct", { precision: 24, scale: 8 }),

		/** Hash of the canonical row content; an unchanged hash skips the write. */
		rowHash: text("row_hash").notNull(),
		/** The run that wrote this row (`poly_market_delta_runs.id`). */
		runId: uuid("run_id").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(table) => [
		primaryKey({
			columns: [
				table.ourWallet,
				table.targetWallet,
				table.market,
				table.calculatorVersion,
			],
		}),
		/** The tenant's rows, newest first (keyset by finished_at, then market). */
		index("poly_market_delta_rows_account_finished_idx").on(
			table.billingAccountId,
			table.targetWallet,
			table.finishedAt.desc(),
			table.market,
		),
		/** The tenant's rows by the measure, largest miss first (keyset by |gap|, then market). */
		index("poly_market_delta_rows_account_abs_gap_idx").on(
			table.billingAccountId,
			table.targetWallet,
			table.absGapPct.desc(),
			table.market,
		),
		index("poly_market_delta_rows_run_idx").on(table.runId),
		check(
			"poly_market_delta_rows_wallet_shape",
			sql`${table.ourWallet} ~ '^0x[0-9a-f]{40}$' AND ${table.targetWallet} ~ '^0x[0-9a-f]{40}$'`,
		),
		check(
			"poly_market_delta_rows_nonnegative_check",
			sql`${table.ourLegs} >= 0 AND ${table.targetLegs} >= 0
        AND ${table.ourCostUsdc} >= 0 AND ${table.targetCostUsdc} >= 0
        AND ${table.ourFeesUsdc} >= 0 AND ${table.targetFeesUsdc} >= 0`,
		),
		/** A market of this scope exists because the target held it. */
		check(
			"poly_market_delta_rows_target_present",
			sql`${table.targetLegs} > 0 AND ${table.targetCostUsdc} > 0 AND ${table.targetReturnPct} IS NOT NULL`,
		),
		check(
			"poly_market_delta_rows_entered_check",
			sql`${table.entered} = (${table.ourCostUsdc} > 0)`,
		),
		/** Unknown is null, never 0: a gap needs a side that was entered. */
		check(
			"poly_market_delta_rows_gap_check",
			sql`(${table.entered} AND ${table.ourReturnPct} IS NOT NULL AND ${table.signedGapPct} IS NOT NULL AND ${table.absGapPct} = abs(${table.signedGapPct}))
        OR (NOT ${table.entered} AND ${table.ourReturnPct} IS NULL AND ${table.signedGapPct} IS NULL AND ${table.absGapPct} IS NULL)`,
		),
		pgPolicy("tenant_isolation", {
			using: ownsAccount(table.billingAccountId),
			withCheck: ownsAccount(table.billingAccountId),
		}),
		/** Add-only: a live `account:read` grant lets the grantee read rows, never write them. */
		pgPolicy("poly_market_delta_rows_delegated_select", {
			for: "select",
			using: sql`agent_has_scope(${table.billingAccountId}, 'account:read')`,
		}),
	],
).enableRLS();
