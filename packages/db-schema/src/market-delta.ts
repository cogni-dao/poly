// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/db-schema/market-delta`
 * Purpose: Saved inputs and results of the one market-delta calculator (`summarizeMarketDeltaV2`):
 *   the public resolved-book legs of both wallets, the one per-condition resolution truth, one
 *   row per finished market and copy pair, and one run row per wallet walk (story.5031,
 *   design atom `market-delta-contract`).
 * Scope: Schema only. The hourly writer (S2) and the account read capability (S3) live in the app.
 * Data classes (poly-database-expert): each table below names its class, retention and size.
 *   Sizes are bytes per row, heap + index, measured on PostgreSQL 15.19 with real Data API v2 rows
 *   (2026-12-08); the atom `market-delta-contract` section 2 holds the rates and the totals.
 *   | table                       | class      | retention                                                       | bytes/row |
 *   | poly_public_position_legs   | fact       | by reference: kept while a delta row of ANY version names its   | 865       |
 *   |                             | (public)   | (wallet, market). Dropped after 3 complete absences (24 hours   | (453+410) |
 *   |                             |            | too when a row names it), when unreferenced and its event       |           |
 *   |                             |            | closed 7 to 21 days ago, or with no resolution row 180 to 210   |           |
 *   |                             |            | days after its last trade. Never by age alone while referenced. |           |
 *   | poly_market_resolutions     | fact       | by reference: kept while a leg of that condition exists         | 683       |
 *   |                             | (public)   |                                                                 | (546+137) |
 *   | poly_market_delta_rows      | read model | current version kept; an older version expires 30 days after    | 1,204     |
 *   |                             |            | the current version holds the same (pair, market) row           | (391+813) |
 *   | poly_market_delta_runs      | lineage    | 14 days, except the newest complete run and the newest          | 295       |
 *   |                             | (internal) | backfill run of each wallet                                     |           |
 *   Growth: about 2.5 MB a day for RN1, the flagship and one pair; the revisit trigger is 3 GB over
 *   these four relations in `poly_db_relation_bytes` (storage telemetry, PR #405).
 * Invariants:
 *   - ONE_OWNER_PER_FACT: `poly_public_position_legs` is the ONE table of public CLOSED and
 *     REDEEMABLE position facts. The observation writer reads the OPEN book only (never
 *     `status=CLOSED`, value-floored, 5,000-row cap). A REDEEMABLE row in its
 *     `poly_trader_current_positions` is a mark, not a source. No reader joins the two.
 *   - ONE_RESOLUTION_TRUTH: `poly_market_resolutions` holds Gamma's payout per token, once per
 *     condition, for the delta calculator ONLY. A leg joins it on `condition_id`. A per-condition
 *     fact is never copied onto a leg. `poly_market_outcomes` keeps the held-position lifecycle and
 *     chain/CLOB state with its own writers; the two coexist, Gamma wins for delta rows, and the
 *     writer logs a disagreement (`resolution_disagreement`) without writing to the other store.
 *   - NO_RAW_PAYLOAD: a leg holds the typed calculator inputs and `payload_hash`, never the vendor
 *     row. The typed inputs are enough to rebuild a row at any later `calculator_version`.
 *   - NO_SILENT_DELETE: a complete walk that no longer returns a leg only sets `absent_since` and
 *     counts `absent_runs`. The leg keeps counting. It is dropped after 3 consecutive complete
 *     absences, and also after 24 hours when a finished row names it. A redeem (a walked leg of
 *     another status on the same token) drops it at once. Every run logs the counts.
 *   - WRITE_ON_CHANGE: an unchanged leg, resolution or row is not rewritten, so
 *     `last_seen_run_id` is the run that last WROTE the leg, not the last walk that read it.
 *   - PUBLIC_LEGS_HAVE_NO_RLS: `poly_public_position_legs` and `poly_market_resolutions` hold
 *     public market data of any wallet, in the same family as `poly_trader_*`. Only the writer and
 *     the S3 capability read them.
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
	doublePrecision,
	index,
	integer,
	numeric,
	pgPolicy,
	pgTable,
	primaryKey,
	smallint,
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
 * Data class: fact (public). The typed calculator inputs of each Data API v2 resolved-book leg
 * (condition x token x status) of a wallet, and its absence tombstone. The vendor row is NOT
 * stored: the typed columns and `payload_hash` are what the calculator and any reader use.
 * The Gamma settle price lives once per condition in `poly_market_resolutions`.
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

		/** Typed calculator inputs. Doubles round-trip the vendor JSON numbers exactly. */
		avgPrice: doublePrecision("avg_price").notNull(),
		totalSize: doublePrecision("total_size").notNull(),
		currentSize: doublePrecision("current_size").notNull(),
		totalCostUsdc: doublePrecision("total_cost_usdc").notNull(),
		/** Null when the vendor sent none. */
		entryFeesUsdc: doublePrecision("entry_fees_usdc"),
		realizedPnl: doublePrecision("realized_pnl").notNull(),
		/** Null when the vendor sent none. */
		percentRealizedPnl: doublePrecision("percent_realized_pnl"),

		/** Hash of the canonical typed inputs; an unchanged hash skips the write. */
		payloadHash: text("payload_hash").notNull(),
		/**
		 * The run that last WROTE this leg (insert, input change, tombstone start or end). A walk
		 * that returns an unchanged leg does not rewrite it (write on change).
		 */
		lastSeenRunId: uuid("last_seen_run_id").notNull(),
		/** Set by the first complete walk of this leg's status and window that did not return it. */
		absentSince: timestamp("absent_since", { withTimezone: true }),
		/** Consecutive complete walks that did not return it. The leg is dropped at 3. */
		absentRuns: smallint("absent_runs").notNull().default(0),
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
		/** A complete walk of one status and window compares the legs it returns with these. */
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
		/** The join to `poly_market_resolutions`, and its by-reference retention probe. */
		index("poly_public_position_legs_condition_idx").on(table.conditionId),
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
			"poly_public_position_legs_absent_check",
			sql`${table.absentRuns} >= 0 AND (${table.absentRuns} = 0) = (${table.absentSince} IS NULL)`,
		),
	],
);

/**
 * Data class: fact (public). Gamma's resolution of one closed condition: the payout per share of
 * each token, the closing times and the event state. The ONE per-condition resolution truth: a leg
 * joins it on `condition_id`, and no per-condition fact is copied onto a leg. A row exists only for
 * a condition Gamma returned as closed and final (`resolutionFromGamma`); an unresolved condition
 * has no row. The event fields come in the same Gamma payload and are monotonic (an event that
 * closed stays closed); the calculator reads them as `any closed` and `max closedTime` over the
 * conditions of one market.
 */
export const polyMarketResolutions = pgTable(
	"poly_market_resolutions",
	{
		/** Lowercased, as Gamma returns it. */
		conditionId: text("condition_id").primaryKey(),
		/** Gamma `events[0].slug`; the market key (fidelity unit). */
		eventSlug: text("event_slug"),
		/** Gamma `events[0].id`; the key of the stuck-event OPEN read. */
		eventId: text("event_id"),
		/** Gamma market `question`; display only. */
		title: text("title"),
		/** Gamma `clobTokenIds`. */
		tokenIds: text("token_ids").array().notNull(),
		/** Gamma `outcomes`, aligned with `token_ids`; display only. */
		outcomes: text("outcomes").array(),
		/** Final Gamma `outcomePrices`, aligned with `token_ids`: the payout per share. */
		payouts: doublePrecision("payouts").array().notNull(),
		/** Gamma market `closedTime`. */
		closedTime: timestamp("closed_time", { withTimezone: true }).notNull(),
		/** Gamma `events[0].closed`; null when Gamma sent no event. */
		eventClosed: boolean("event_closed"),
		/** Gamma event `closedTime`; null while the event is open or the time is unparsable. */
		eventClosedTime: timestamp("event_closed_time", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.notNull()
			.defaultNow(),
	},
	(table) => [
		/** The bounded by-reference retention band: events that closed 7 to 21 days ago. */
		index("poly_market_resolutions_event_closed_time_idx").on(
			table.eventClosedTime,
		),
		check(
			"poly_market_resolutions_condition_lower",
			sql`${table.conditionId} = lower(${table.conditionId})`,
		),
		check(
			"poly_market_resolutions_payouts_check",
			sql`cardinality(${table.tokenIds}) >= 1
        AND cardinality(${table.tokenIds}) = cardinality(${table.payouts})
        AND (${table.outcomes} IS NULL OR cardinality(${table.outcomes}) = cardinality(${table.tokenIds}))
        AND 0 <= ALL (${table.payouts}) AND 1 >= ALL (${table.payouts})`,
		),
	],
);

/**
 * Data class: lineage (internal). One wallet walk of the hourly writer. Service role writes it.
 * Retention 14 days, except the newest complete run and the newest backfill-pending run of each
 * wallet (the freshness reading and the backfill resume point).
 */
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
		/** True for a walk that read every page of the hourly windows (CLOSED 9 days, REDEEMABLE 30 days) and resolved them; the one-time backfill is tracked in `reason`. */
		complete: boolean("complete").notNull().default(false),
		/** Why a walk is incomplete: page cap, 429 cooldown, bad row, no resolution. */
		reason: text("reason"),
		pages: integer("pages").notNull().default(0),
		requests: integer("requests").notNull().default(0),
		changedLegs: integer("changed_legs").notNull().default(0),
		changedRows: integer("changed_rows").notNull().default(0),
		/** Markets that finished by the 24 h stuck-event fallback in this run. */
		stuckEvents: integer("stuck_events").notNull().default(0),
		/** Legs this run newly marked absent (a complete walk did not return them). */
		tombstonedLegs: integer("tombstoned_legs").notNull().default(0),
		/** Legs that are absent after this run (still counting, not yet dropped). */
		absentLegs: integer("absent_legs").notNull().default(0),
		/** Legs this run dropped after 3 consecutive complete absences. */
		droppedLegs: integer("dropped_legs").notNull().default(0),
		/** Gamma payouts of this wallet's conditions that `poly_market_outcomes` disagrees with (logged and counted, never written). */
		resolutionDisagreements: integer("resolution_disagreements")
			.notNull()
			.default(0),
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
			sql`${table.pages} >= 0 AND ${table.requests} >= 0 AND ${table.changedLegs} >= 0 AND ${table.changedRows} >= 0 AND ${table.stuckEvents} >= 0
        AND ${table.tombstonedLegs} >= 0 AND ${table.absentLegs} >= 0 AND ${table.droppedLegs} >= 0
        AND ${table.resolutionDisagreements} >= 0`,
		),
		check(
			"poly_market_delta_runs_window_check",
			sql`${table.windowEnd} >= ${table.windowStart}`,
		),
	],
);

/**
 * Data class: read model (private). One row per finished market of one (our wallet, target
 * wallet) pair and calculator version: cost, P&L, return and fees of each side, and the gap.
 * Rebuildable: a new `calculator_version` recomputes every market from the retained legs and
 * resolutions. The current version is kept; an older version expires 30 days after the current
 * version holds the same (pair, market) row.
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
		/** The rows that reference a wallet's legs (by-reference leg retention), either side. */
		index("poly_market_delta_rows_market_idx").on(
			table.market,
			table.ourWallet,
			table.targetWallet,
		),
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
