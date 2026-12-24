// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/db-schema/twin-replay-orders`
 * Purpose: Per-order replay results read by `poly.twin-fidelity@1` (`twin-fill-error-7d`,
 *   `twin-coverage-7d`; task.1791071199, hub atoms `paper-metric-set` (c) and
 *   `paper-venue-parity`).
 * Scope: Drizzle table definition only. `app/src/adapters/server/db/twin-replay-orders.ts`
 *   owns bounded upserts and retention deletes; `twin-fidelity-readers.ts` owns the read.
 * Data class (poly-database-expert): fact series.
 *   | table                   | class       | retention                      | size                                                     |
 *   | poly_twin_replay_orders | fact series | 28 days from `observed_at`     | ~900 B/row x 4 windows x 20,000 rows = ~72 MB per engine |
 *   |                         |             | (leader/CLI batch delete 5000) | version (~144 MB max while two versions overlap)         |
 *   `poly_twin_tapes` and `poly_twin_tape_chunks` from the earlier task.1791071199 design
 *   are intentionally omitted because task.1791071223 shipped Cloudflare R2 as the tape
 *   store (`hosted-market-tape`).
 * Invariants:
 *   - SERVICE_ONLY: RLS is enabled and forced with no policy, so the app role is denied.
 *     Only the service role writes and reads this table.
 *   - VERSION_ISOLATED: `engine_version` is part of the PK and the reader index, so two
 *     replay engine versions never double-count an order.
 *   - SOURCE_ISOLATED: `source` separates `live` from `paper`; `poly.twin-fidelity@1` reads
 *     `source = 'live'` only.
 *   - NO_SILENT_ZERO: nullable metric columns stay NULL when unknown.
 * Side-effects: none (schema only).
 * Links: https://poly.cognidao.org/knowledge/paper-metric-set, https://poly.cognidao.org/knowledge/hosted-market-tape, work/items/task.1791071199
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
	pgTable,
	primaryKey,
	text,
	timestamp,
} from "drizzle-orm/pg-core";

export const polyTwinReplayOrders = pgTable(
	"poly_twin_replay_orders",
	{
		billingAccountId: text("billing_account_id").notNull(),
		orderId: text("order_id").notNull(),
		/** Constant of the deployed replay engine (e.g. `nautilus-1.231.0-v1`). */
		engineVersion: text("engine_version").notNull(),
		/** `live` orders feed `poly.twin-fidelity@1`; `paper` rows hold sidecar proofs. */
		source: text("source").notNull(),
		/** `pending` until replay finalizes (or excludes) the order; never moves `final` -> `pending`. */
		state: text("state").notNull(),
		/** Capability window clock (and retention clock); never null. */
		observedAt: timestamp("observed_at", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		conditionId: text("condition_id").notNull(),
		tokenId: text("token_id").notNull(),
		side: text("side").notNull(),
		limitPrice: doublePrecision("limit_price").notNull(),
		sizeShares: doublePrecision("size_shares").notNull(),
		placedMs: bigint("placed_ms", { mode: "number" }),
		cancelMs: bigint("cancel_ms", { mode: "number" }),
		/** Version key triple; NULL only when `exclusion_reason = 'version_unjournaled'` (or pending). */
		algorithmId: text("algorithm_id"),
		plannerDigest: text("planner_digest"),
		/** Resolved entry config hash (bug.5187), never the decision config_hash. */
		configHash: text("config_hash"),
		tapeId: text("tape_id"),
		tapeGapFree: boolean("tape_gap_free").notNull().default(false),
		liveFilledShares: doublePrecision("live_filled_shares"),
		liveFillCount: integer("live_fill_count"),
		liveFeeUsdc: doublePrecision("live_fee_usdc"),
		liveMarkout30s: doublePrecision("live_markout_30s"),
		twinFilledSharesQueueOn: doublePrecision("twin_filled_shares_queue_on"),
		twinFilledSharesQueueOff: doublePrecision("twin_filled_shares_queue_off"),
		twinFillCountQueueOn: integer("twin_fill_count_queue_on"),
		twinFeeQueueOn: doublePrecision("twin_fee_queue_on"),
		twinMarkout30sQueueOn: doublePrecision("twin_markout_30s_queue_on"),
		/** Opaque replay label: `take` or `rest_level_<n>`. */
		orderClass: text("order_class").notNull(),
		exclusionReason: text("exclusion_reason"),
		updatedAt: timestamp("updated_at", {
			withTimezone: true,
			mode: "date",
		})
			.notNull()
			.defaultNow(),
	},
	(t) => [
		primaryKey({
			name: "poly_twin_replay_orders_pk",
			columns: [t.billingAccountId, t.orderId, t.engineVersion],
		}),
		// Serves the calculator's keyset read `(observed_at, order_id)` for one (account, source, engine_version).
		index("poly_twin_replay_orders_account_src_ver_obs_idx").on(
			t.billingAccountId,
			t.source,
			t.engineVersion,
			t.observedAt,
			t.orderId,
		),
		// Serves global bounded retention deletes `WHERE observed_at < $cutoff ORDER BY observed_at LIMIT 5000`.
		index("poly_twin_replay_orders_observed_at_idx").on(t.observedAt),
		check(
			"poly_twin_replay_orders_source_check",
			sql`${t.source} IN ('live','paper')`,
		),
		check(
			"poly_twin_replay_orders_state_check",
			sql`${t.state} IN ('pending','final')`,
		),
		check(
			"poly_twin_replay_orders_side_check",
			sql`${t.side} IN ('BUY','SELL')`,
		),
		check(
			"poly_twin_replay_orders_exclusion_reason_check",
			sql`${t.exclusionReason} IS NULL OR ${t.exclusionReason} IN ('no_tape','tape_gap','no_receipt_times','cancel_unanchored','open_at_end','fill_incomplete','version_unjournaled')`,
		),
	],
).enableRLS();

export type PolyTwinReplayOrder = typeof polyTwinReplayOrders.$inferSelect;
export type NewPolyTwinReplayOrder = typeof polyTwinReplayOrders.$inferInsert;
