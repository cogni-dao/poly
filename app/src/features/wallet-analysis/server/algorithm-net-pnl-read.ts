// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/algorithm-net-pnl-read`
 * Purpose: The bounded ledger read behind `poly.account.algorithm-net-pnl.v1`
 *   (task.1791071044): net P&L after fees of one algorithm in one account over a
 *   half-open window, from `poly_copy_trade_fills` and `poly_market_outcomes`.
 * Scope: One SELECT on the capability-plane transaction (app role) plus a pure
 *   composer. No authorization, no HTTP, no container, no venue call.
 * Invariants:
 *   - ACCOUNT_IS_EXPLICIT: fills filter on the account the executor authorized;
 *     RLS on `poly_copy_trade_fills` is the backstop. `poly_market_outcomes` is
 *     public market data with no tenant column.
 *   - AGGREGATE_IN_SQL (poly-wallet-reads-sql): Postgres groups fills per
 *     (condition, token) and returns ONE row. No fill reaches V8.
 *   - BOUNDED: fills with `observed_at` in `[window_start − 30 d, window_end)`
 *     through `(billing_account_id, observed_at)`; one outcome row per held token
 *     through `poly_market_outcomes_condition_token_latest_lower_idx`; 5 s
 *     statement timeout.
 *   - SETTLED_COHORT / SETTLEMENT_ONCE / FEE_BASIS_PER_FILL / UNKNOWN_IS_NULL:
 *     see the contract module. A fill counts by realized `shares > 0` and
 *     `price`, whatever its status (a partly filled resting order is `open`).
 *   - FILTER_BEFORE_JSONB: only fill rows (and, inside the window, order rows)
 *     reach the jsonb reads; cancelled requotes outside the window are never read.
 *   - LOOKBACK_PROBE: same-statement terminal outcomes detect possible old-only
 *     history; the per-settled-market probe retains a diagnostic count. Index and
 *     production-size plan proof are required before delivery.
 * Side-effects: DB reads only.
 * Links: https://poly.cognidao.org/knowledge/independent-paper-pnl-design,
 *   https://poly.cognidao.org/knowledge/poly-wallet-reads-sql
 * @public
 */

import {
	polyCopyTradeDecisions,
	polyCopyTradeFills,
} from "@cogni/poly-db-schema/copy-trade";
import {
	POLY_ALGORITHM_NET_PNL_LOOKBACK_DAYS,
	POLY_ALL_ALGORITHMS_ID,
	type PolyAccountAlgorithmNetPnlQuery,
	type PolyAccountAlgorithmNetPnlResponse,
	type PolyAlgorithmNetPnlCondition,
	type PolyAlgorithmNetPnlFamilyBreakdown,
} from "@cogni/poly-node-contracts";
import { type SQL, sql } from "drizzle-orm";

import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";

const STATEMENT_TIMEOUT_MS = 5_000;
const DAY_MS = 86_400_000;

type AlgorithmNetPnlReadQuery = Omit<
	PolyAccountAlgorithmNetPnlQuery,
	"billing_account_id"
>;

/** The one aggregate row as Postgres returns it: numerics as text. */
export type RawAlgorithmNetPnlRow = {
	lineage_assignments: string[] | null;
	lineage_version: string | null;
	lineage_config: string | null;
	lineage_entry_hash?: string | null;
	lineage_entry_hashes?: number | string | null;
	lineage_entry_unstamped_fills?: number | string | null;
	lineage_entry_unstamped_orders?: number | string | null;
	lineage_complete: boolean;
	activity_placed: number | string;
	activity_filled: number | string;
	activity_markets: number | string;
	activity_complete: boolean;
	activity_as_of_complete: boolean;
	activity_execution_complete: boolean;
	open_cost_complete: boolean;
	activity_sizes_complete: boolean;
	activity_min_size: string | null;
	activity_max_size: string | null;
	read_at: string | Date;
	outcomes_as_of: string | Date | null;
	modes: string[] | null;
	settled_markets: number | string;
	/** Present only with `last_markets`. */
	oldest_resolved_at?: string | Date | null;
	outcome_conflicts: number | string;
	lookback_truncated: number | string;
	lookback_complete: boolean;
	settled_fills: number | string;
	buy_cost: string | null;
	sell_proceeds: string | null;
	settlement: string | null;
	fees: string | null;
	maker_fills: number | string;
	recorded_fee_fills: number | string;
	unknown_fee_fills: number | string;
	fill_size_unknown: number | string;
	net_short_tokens: number | string;
	open_markets: number | string;
	open_cost: string | null;
	open_positions: number | string;
	open_positions_complete: boolean;
	orders_placed: number | string;
	orders_taker: number | string;
	orders_unproven: number | string;
	/** `per_condition` only: one object per settled (or unresolved) condition with ledger rows. */
	conditions_with_fills?: RawConditionWithFills[] | string | null;
	/** `per_condition` only: one object per no-fill condition whose outcome settled in the window. */
	conditions_no_fill?: RawConditionNoFill[] | string | null;
	/** `algorithm_id = "all"` only: one object per algorithm family present in `tok`, sorted ascending. */
	by_family?: RawFamilyBreakdown[] | string | null;
};

/** Postgres jsonb for one algorithm family grouped from `tok`. */
export type RawFamilyBreakdown = {
	algorithm_id: string;
	markets: number | string;
	fills: number | string;
	buy_cost: number | string;
	sell_proceeds: number | string;
	settlement: number | string;
	fees: number | string;
	maker_fills: number | string;
	recorded_fee_fills: number | string;
	unknown_fee_fills: number | string;
	fill_size_unknown: number | string;
	net_short_tokens: number | string;
	outcome_conflicts: number | string;
	lookback_truncated: number | string;
	open_markets: number | string;
	open_cost: number | string;
};

/** Postgres jsonb for one condition grouped from `tok`; numerics arrive as JSON numbers. */
export type RawConditionWithFills = {
	condition_id: string;
	kind: "settled" | "unresolved";
	fills: number | string;
	buy_cost: number | string;
	sell_proceeds: number | string;
	settlement: number | string;
	fees: number | string;
	maker_fills: number | string;
	recorded_fee_fills: number | string;
	unknown_fee_fills: number | string;
	fill_size_unknown: number | string;
	net_short_tokens: number | string;
	conflict: boolean;
	truncated: boolean;
	settled_at: string | null;
	placed_orders: number | string;
	event_key: string | null;
	market_ids: string[];
	version_ids: string[];
	config_hashes: string[];
};

/** Postgres jsonb for one condition with orders, no fill row, and a settled outcome. */
export type RawConditionNoFill = {
	condition_id: string;
	placed_orders: number | string;
	market_ids: string[];
	event_key: string | null;
	settled_at: string | null;
};

const rowsOf = <T>(result: unknown): T[] =>
	Array.isArray(result)
		? (result as T[])
		: (((result as { rows?: T[] }).rows ?? []) as T[]);

const isoOf = (value: string | Date): string =>
	(value instanceof Date ? value : new Date(value)).toISOString();

const num = (value: string | number | null | undefined): number =>
	value === null || value === undefined ? 0 : Number(value);

const int = (value: string | number | null | undefined): number =>
	Math.trunc(num(value));

/** Round to a micro-USDC so float sums of SQL numerics read stable. */
const usd = (value: number): number => Math.round(value * 1e6) / 1e6;

export function algorithmNetPnlLookbackStart(windowStart: string): string {
	return new Date(
		Date.parse(windowStart) - POLY_ALGORITHM_NET_PNL_LOOKBACK_DAYS * DAY_MS,
	).toISOString();
}

/**
 * The single aggregate statement. A fill row has realized shares or a filled/partial
 * status; it is a valid fill when shares, price, side and token are all set. Payout is the
 * recorded one (redeem's chain payout) or 1 for `winner` / 0 for `loser` (the CLOB writer
 * writes a terminal row only for a unique winner). A settled market conflicts when it has
 * more than one winner without a payout, no winner at all, or a token whose case-variant
 * rows disagree. Live maker fills come from placement-time `post_only = true`
 * or verified `clob_associated_trades` rows with `venue_fill_role = 'maker'`
 * (a `taker` or `mixed` trade role fails closed even if `post_only = true`). A paper maker fill
 * is a `post_only = true` paper row with a non-NULL fee (bug.5237).
 */
export function algorithmNetPnlSelect(args: {
	accountId: string;
	algorithmId: string;
	mode?: "live" | "paper" | undefined;
	windowStart: string;
	windowEnd: string;
	lookbackStart: string;
	/** task.1791071198: also return per-condition rows. Needs `mode`; absent = same SQL as before. */
	perCondition?: boolean | undefined;
	/** Keep only the N most recent settled markets of the window (task.1791071206). */
	lastMarkets?: number | undefined;
}): SQL {
	const f = polyCopyTradeFills;
	const isAll = args.algorithmId === POLY_ALL_ALGORITHMS_ID;
	const includeModeLineage = Boolean(args.mode && !isAll);
	const pc = Boolean(args.perCondition && args.mode && !isAll);
	const start = sql`${args.windowStart}::timestamptz`;
	const end = sql`${args.windowEnd}::timestamptz`;
	const lookback = sql`${args.lookbackStart}::timestamptz`;
	// last_markets: the `settled` CTE ranks the terminal conditions of the window by resolved_at
	// desc, then condition id, and keeps N BEFORE its correlated conflict / truncated subqueries
	// run; `cand` and `coverage` stay whole-window. Absent, `settled` reads `cond` as before.
	// When `algorithmId === "all"`, legacy rows with `algorithm_id IS NULL` are excluded and
	// `legs`/`cond`/`settled`/`tok` key per family so one family's missing token or pre-lookback
	// fill never masks or poisons another family. Single-family SQL stays byte-for-byte unchanged.
	const withHeader = isAll
		? sql`WITH RECURSIVE acct_algos(algorithm_id) AS (
			(
				SELECT f0.algorithm_id
				FROM ${f} f0
				WHERE f0.billing_account_id = ${args.accountId}
					AND f0.algorithm_id IS NOT NULL
					AND (f0.shares > 0 OR f0.status IN ('filled', 'partial'))
				ORDER BY f0.algorithm_id ASC
				LIMIT 1
			)
			UNION ALL
			SELECT (
				SELECT f1.algorithm_id
				FROM ${f} f1
				WHERE f1.billing_account_id = ${args.accountId}
					AND f1.algorithm_id > aa.algorithm_id
					AND (f1.shares > 0 OR f1.status IN ('filled', 'partial'))
				ORDER BY f1.algorithm_id ASC
				LIMIT 1
			)
			FROM acct_algos aa
			WHERE aa.algorithm_id IS NOT NULL
		),
		f AS (`
		: sql`WITH f AS (`;
	return sql`
		${withHeader}
			SELECT
				${isAll ? sql`${f.algorithmId} AS algorithm_id,` : sql``}
				lower(COALESCE(NULLIF(${f.attributes}->>'condition_id', ''),
					regexp_replace(${f.marketId}, '^prediction-market:polymarket:', ''))) AS condition_id,
				NULLIF(${f.attributes}->>'token_id', '') AS token_id,
				${f.attributes}->>'side' AS side,
                ${includeModeLineage ? sql`${f.assignmentId} AS assignment_id, ${f.algorithmVersionId} AS algorithm_version_id, ${f.configHash} AS config_hash, ${f.attributes}->>'entry_config_hash' AS entry_config_hash, ${f.updatedAt} AS updated_at, ${f.orderId} AS order_id,` : sql``}
                ${pc ? sql`${f.marketId} AS market_id, ${f.attributes}->>'event_slug' AS event_slug,` : sql``}
				-- Live maker provenance comes either from placement-time post_only = true
				-- OR verified CLOB trade receipts (venue_fill_role = 'maker' under
				-- clob_associated_trades). An absent stamp or contradictory
				-- post_only = true paired with taker/mixed venue execution fails closed.
				COALESCE(
					${f.mode} = 'live'
					AND (
						COALESCE(${f.attributes}->>'post_only', '') = 'true'
						OR (
							COALESCE(${f.attributes}->>'fee_provenance_source', '') = 'clob_associated_trades'
							AND COALESCE(${f.attributes}->>'venue_fill_role', '') = 'maker'
						)
					)
					AND NOT (
						COALESCE(${f.attributes}->>'fee_provenance_source', '') = 'clob_associated_trades'
						AND COALESCE(${f.attributes}->>'venue_fill_role', '') IN ('taker', 'mixed')
					),
					false
				) AS live_maker,
				-- bug.5237: a paper post-only fill with a recorded fee is a maker fill. The hosted
				-- engine rejects a post-only order that would cross, so it cannot fill as taker.
				-- A NULL fee stays unknown; an unstamped fee 0 stays unknown.
				COALESCE(
					${f.mode} = 'paper'
					AND COALESCE(${f.attributes}->>'post_only', '') = 'true'
					AND ${f.feesUsdc} IS NOT NULL
					AND ${f.feesUsdc} >= 0,
					false
				) AS paper_maker,
				${f.price} AS price,
				${f.shares} AS shares,
				${f.feesUsdc} AS fees_usdc,
				${f.mode} AS mode
			FROM ${f}
			WHERE ${f.billingAccountId} = ${args.accountId}
				${isAll ? sql`AND ${f.algorithmId} IS NOT NULL` : sql`AND ${f.algorithmId} = ${args.algorithmId}`}
				${args.mode ? sql`AND ${f.mode} = ${args.mode}` : sql``}
				AND ${f.observedAt} >= ${lookback}
				AND ${f.observedAt} < ${end}
				AND (${f.shares} > 0 OR ${f.status} IN ('filled', 'partial'))
		),
		fv AS (
			SELECT *, COALESCE(shares > 0 AND price IS NOT NULL AND token_id IS NOT NULL
				AND side IN ('BUY', 'SELL'), false) AS is_fill,
				(live_maker OR paper_maker) AS maker_known
			FROM f
		),
		legs AS (
			SELECT
				${isAll ? sql`algorithm_id,` : sql``}
				condition_id,
				token_id,
				count(*) FILTER (WHERE is_fill) AS fills,
				COALESCE(sum(shares) FILTER (WHERE is_fill AND side = 'BUY'), 0) AS buy_shares,
				COALESCE(sum(price * shares) FILTER (WHERE is_fill AND side = 'BUY'), 0) AS buy_cost,
				COALESCE(sum(shares) FILTER (WHERE is_fill AND side = 'SELL'), 0) AS sell_shares,
				COALESCE(sum(price * shares) FILTER (WHERE is_fill AND side = 'SELL'), 0) AS sell_proceeds,
				COALESCE(sum(CASE
					WHEN maker_known THEN COALESCE(fees_usdc, 0)
					WHEN fees_usdc > 0 THEN fees_usdc
					ELSE 0 END) FILTER (WHERE is_fill), 0) AS fees,
				count(*) FILTER (WHERE is_fill AND maker_known) AS maker_fills,
				count(*) FILTER (WHERE is_fill AND NOT maker_known AND fees_usdc > 0) AS recorded_fee_fills,
				count(*) FILTER (WHERE is_fill AND NOT maker_known
					AND COALESCE(fees_usdc, 0) <= 0) AS unknown_fee_fills,
				count(*) FILTER (WHERE NOT is_fill) AS fill_size_unknown
			FROM fv
			GROUP BY ${isAll ? sql`algorithm_id, ` : sql``}condition_id, token_id
		),
		oc AS (
			SELECT l.*, o.outcome,
				COALESCE(o.payout, CASE o.outcome WHEN 'winner' THEN 1 WHEN 'loser' THEN 0 END) AS payout,
				o.resolved_at, o.updated_at AS outcome_updated_at
			FROM legs l
			LEFT JOIN LATERAL (
				SELECT outcome, payout, resolved_at, updated_at
				FROM poly_market_outcomes
				WHERE lower(condition_id) = l.condition_id AND token_id = l.token_id
				ORDER BY updated_at DESC, condition_id
				LIMIT 1
			) o ON l.token_id IS NOT NULL
		),
		cond AS (
			SELECT
				${isAll ? sql`algorithm_id,` : sql``}
				condition_id,
				COALESCE(bool_and(outcome IN ('winner', 'loser') AND resolved_at IS NOT NULL)
					FILTER (WHERE token_id IS NOT NULL), false) AS terminal,
				max(resolved_at) AS resolved_at
				${pc ? sql`, bool_and(token_id IS NULL) AS no_token` : sql``}
			FROM oc
			GROUP BY ${isAll ? sql`algorithm_id, ` : sql``}condition_id
		),
		cand AS MATERIALIZED (
			SELECT ${isAll ? sql`DISTINCT ` : sql``}
				lower(condition_id) AS condition_id,
				md5(lower(condition_id)) AS condition_digest
			FROM poly_market_outcomes
			WHERE resolved_at IS NOT NULL
				AND outcome IN ('winner', 'loser')
				AND resolved_at >= ${start}
				AND resolved_at < ${end}
		),
		settled AS (
			SELECT ${isAll ? sql`c.algorithm_id, ` : sql``}c.condition_id${args.lastMarkets ? sql`, c.resolved_at` : sql``},
				(SELECT
					count(DISTINCT w.token_id) FILTER (WHERE w.outcome = 'winner' AND w.payout IS NULL) > 1
					OR count(*) FILTER (WHERE w.outcome = 'winner') = 0
					OR count(DISTINCT (w.token_id, w.outcome)) FILTER (WHERE w.outcome IN ('winner', 'loser'))
						> count(DISTINCT w.token_id) FILTER (WHERE w.outcome IN ('winner', 'loser'))
				FROM poly_market_outcomes w
				WHERE lower(w.condition_id) = c.condition_id) AS conflict,
				EXISTS (SELECT 1 FROM ${f} old
					WHERE old.billing_account_id = ${args.accountId}
						AND old.algorithm_id = ${isAll ? sql`c.algorithm_id` : sql`${args.algorithmId}`}
						${args.mode ? sql`AND old.mode = ${args.mode}` : sql``}
						AND old.pnl_condition_digest = md5(c.condition_id)
						AND lower(COALESCE(NULLIF(old.attributes->>'condition_id', ''),
							regexp_replace(old.market_id, '^prediction-market:polymarket:', ''))) = c.condition_id
						AND old.observed_at < ${lookback}
						-- Only an older realized fill truncates; an unfilled requote does not.
						AND (old.shares > 0 OR old.status IN ('filled', 'partial'))) AS truncated
			FROM ${
				args.lastMarkets
					? sql`(SELECT * FROM cond
				WHERE terminal AND resolved_at >= ${start} AND resolved_at < ${end}
				ORDER BY resolved_at DESC, condition_id
				LIMIT ${args.lastMarkets}) c`
					: sql`cond c`
			}
			WHERE c.terminal AND c.resolved_at >= ${start} AND c.resolved_at < ${end}
		),
		coverage AS (
			SELECT NOT EXISTS (
				SELECT 1 FROM cand
				${
					isAll
						? sql`CROSS JOIN acct_algos aa
				WHERE aa.algorithm_id IS NOT NULL
					AND EXISTS (SELECT 1 FROM ${f} old
						WHERE old.billing_account_id = ${args.accountId}
							AND old.algorithm_id = aa.algorithm_id`
						: sql`WHERE EXISTS (SELECT 1 FROM ${f} old
					WHERE old.billing_account_id = ${args.accountId}
						AND old.algorithm_id = ${args.algorithmId}`
				}
						${args.mode ? sql`AND old.mode = ${args.mode}` : sql``}
						AND old.pnl_condition_digest = cand.condition_digest
						AND lower(COALESCE(NULLIF(old.attributes->>'condition_id', ''),
							regexp_replace(old.market_id, '^prediction-market:polymarket:', ''))) = cand.condition_id
						AND old.observed_at < ${lookback}
						AND (old.shares > 0 OR old.status IN ('filled', 'partial')))
			) AND NOT EXISTS (
				SELECT 1 FROM ${f} unbackfilled
				WHERE unbackfilled.billing_account_id = ${args.accountId}
					${isAll ? sql`AND unbackfilled.algorithm_id IS NOT NULL` : sql`AND unbackfilled.algorithm_id = ${args.algorithmId}`}
					${args.mode ? sql`AND unbackfilled.mode = ${args.mode}` : sql``}
					AND unbackfilled.pnl_condition_digest IS NULL
					AND (unbackfilled.shares > 0 OR unbackfilled.status IN ('filled', 'partial'))
			) AND NOT EXISTS (SELECT 1 FROM settled WHERE truncated) AS complete
		),
		tok AS (
			SELECT oc.*, s.condition_id IS NOT NULL AS is_settled,
				NOT COALESCE(c.terminal, false) AS is_open
				${isAll || pc ? sql`, COALESCE(s.conflict, false) AS conflict, COALESCE(s.truncated, false) AS truncated` : sql``}
				${pc ? sql`, c.resolved_at AS cond_resolved_at, c.no_token AS no_token` : sql``}
			FROM oc
			JOIN cond c USING (${isAll ? sql`algorithm_id, ` : sql``}condition_id)
			LEFT JOIN settled s USING (${isAll ? sql`algorithm_id, ` : sql``}condition_id)
		),
		orders AS (
            SELECT ${f.attributes}->>'post_only' AS post_only
                ${
									includeModeLineage
										? sql`, ${f.orderId} AS order_id, ${f.shares} AS shares, ${f.status} AS status, ${f.updatedAt} AS updated_at, ${f.createdAt} AS created_at,
                lower(COALESCE(NULLIF(${f.attributes}->>'condition_id', ''),
                    regexp_replace(${f.marketId}, '^prediction-market:polymarket:', ''))) AS condition_id,
                ${f.attributes}->>'size_usdc' AS size_usdc,
                ${f.assignmentId} AS assignment_id,
                ${f.algorithmVersionId} AS algorithm_version_id, ${f.configHash} AS config_hash,
                ${f.attributes}->>'entry_config_hash' AS entry_config_hash`
										: sql``
								}
                ${pc ? sql`, ${f.marketId} AS market_id, ${f.attributes}->>'event_slug' AS event_slug` : sql``}
            FROM ${f}
            WHERE ${f.billingAccountId} = ${args.accountId}
                ${isAll ? sql`AND ${f.algorithmId} IS NOT NULL` : sql`AND ${f.algorithmId} = ${args.algorithmId}`}
                ${args.mode ? sql`AND ${f.mode} = ${args.mode}` : sql``}
                AND ${f.observedAt} >= ${start} AND ${f.observedAt} < ${end}
                AND ${f.orderId} IS NOT NULL
        )
        ${
					isAll
						? sql`,
		per_family AS (
			SELECT
				algorithm_id,
				count(DISTINCT condition_id) FILTER (WHERE is_settled) AS markets,
				COALESCE(sum(fills) FILTER (WHERE is_settled), 0) AS fills,
				COALESCE(sum(buy_cost) FILTER (WHERE is_settled), 0)::text AS buy_cost,
				COALESCE(sum(sell_proceeds) FILTER (WHERE is_settled), 0)::text AS sell_proceeds,
				COALESCE(sum((buy_shares - sell_shares) * payout) FILTER (WHERE is_settled AND token_id IS NOT NULL), 0)::text AS settlement,
				COALESCE(sum(fees) FILTER (WHERE is_settled), 0)::text AS fees,
				COALESCE(sum(maker_fills) FILTER (WHERE is_settled), 0) AS maker_fills,
				COALESCE(sum(recorded_fee_fills) FILTER (WHERE is_settled), 0) AS recorded_fee_fills,
				COALESCE(sum(unknown_fee_fills) FILTER (WHERE is_settled), 0) AS unknown_fee_fills,
				COALESCE(sum(fill_size_unknown) FILTER (WHERE is_settled), 0) AS fill_size_unknown,
				count(*) FILTER (WHERE is_settled AND buy_shares - sell_shares < 0) AS net_short_tokens,
				count(DISTINCT condition_id) FILTER (WHERE is_settled AND conflict) AS outcome_conflicts,
				count(DISTINCT condition_id) FILTER (WHERE is_settled AND truncated) AS lookback_truncated,
				count(DISTINCT condition_id) FILTER (WHERE is_open) AS open_markets,
				COALESCE(sum(buy_cost) FILTER (WHERE is_open), 0)::text AS open_cost
			FROM tok
			GROUP BY algorithm_id
		)`
						: sql``
				}
        ${
					includeModeLineage
						? sql`,
        lineage_rows AS (
            SELECT assignment_id, algorithm_version_id, config_hash, entry_config_hash, 'f' AS src FROM f
            UNION ALL
            SELECT assignment_id, algorithm_version_id, config_hash, entry_config_hash, 'o' AS src FROM orders
        ),
        lineage AS (
            SELECT bool_and(assignment_id IS NOT NULL AND algorithm_version_id IS NOT NULL
                AND config_hash IS NOT NULL)
                AND count(DISTINCT algorithm_version_id) = 1 AND count(DISTINCT config_hash) = 1
                AND count(DISTINCT assignment_id) <= 200 AS complete,
                (array_agg(DISTINCT assignment_id ORDER BY assignment_id)
                    FILTER (WHERE assignment_id IS NOT NULL))[1:200] AS assignments,
                min(algorithm_version_id) AS version,
                min(config_hash) AS config,
                count(DISTINCT entry_config_hash) AS entry_hashes,
                min(entry_config_hash) AS entry_hash,
                count(*) FILTER (WHERE src = 'f' AND entry_config_hash IS NULL) AS entry_unstamped_fills,
                count(*) FILTER (WHERE src = 'o' AND entry_config_hash IS NULL) AS entry_unstamped_orders
            FROM lineage_rows
        ),
        activity_orders AS (
            SELECT order_id, bool_or(shares > 0) AS filled,
                count(DISTINCT condition_id) FILTER (WHERE shares > 0) AS filled_conditions,
                min(condition_id) FILTER (WHERE shares > 0) AS condition_id,
                bool_and(shares IS NOT NULL OR status NOT IN ('filled', 'partial')) AS shares_known,
                bool_and(COALESCE(size_usdc ~ '^[0-9]+([.][0-9]+)?$', false))
                    AND count(DISTINCT size_usdc) = 1 AS size_known,
                min(CASE WHEN size_usdc ~ '^[0-9]+([.][0-9]+)?$'
                    THEN size_usdc::numeric END) AS size
            FROM orders GROUP BY order_id
        )`
						: sql``
				}
        ${
					pc
						? sql`,
        pc_meta AS (
            SELECT condition_id,
                array_agg(DISTINCT market_id) FILTER (WHERE market_id IS NOT NULL) AS market_ids,
                array_agg(DISTINCT algorithm_version_id ORDER BY algorithm_version_id)
                    FILTER (WHERE algorithm_version_id IS NOT NULL) AS version_ids,
                array_agg(DISTINCT config_hash ORDER BY config_hash)
                    FILTER (WHERE config_hash IS NOT NULL) AS config_hashes,
                NULLIF(max(event_slug), '') AS event_key
            FROM fv GROUP BY condition_id
        ),
        placed_by_cond AS (
            SELECT condition_id, count(DISTINCT order_id) AS placed FROM orders GROUP BY condition_id
        ),
        percond AS (
            SELECT condition_id,
                CASE WHEN bool_or(is_settled) THEN 'settled' ELSE 'unresolved' END AS kind,
                COALESCE(sum(fills), 0) AS fills,
                COALESCE(sum(buy_cost), 0) AS buy_cost,
                COALESCE(sum(sell_proceeds), 0) AS sell_proceeds,
                COALESCE(sum((buy_shares - sell_shares) * payout) FILTER (WHERE token_id IS NOT NULL), 0) AS settlement,
                COALESCE(sum(fees), 0) AS fees,
                COALESCE(sum(maker_fills), 0) AS maker_fills,
                COALESCE(sum(recorded_fee_fills), 0) AS recorded_fee_fills,
                COALESCE(sum(unknown_fee_fills), 0) AS unknown_fee_fills,
                COALESCE(sum(fill_size_unknown), 0) AS fill_size_unknown,
                count(*) FILTER (WHERE buy_shares - sell_shares < 0) AS net_short_tokens,
                COALESCE(bool_or(conflict), false) AS conflict,
                COALESCE(bool_or(truncated), false) AS truncated,
                max(cond_resolved_at) AS settled_at
            FROM tok
            WHERE is_settled OR (is_open AND no_token)
            GROUP BY condition_id
        ),
        nofill AS (
            SELECT o.condition_id, count(DISTINCT o.order_id) AS placed,
                array_agg(DISTINCT o.market_id) FILTER (WHERE o.market_id IS NOT NULL) AS market_ids,
                NULLIF(max(o.event_slug), '') AS event_key
            FROM orders o
            WHERE o.condition_id <> ''
                AND NOT EXISTS (SELECT 1 FROM f WHERE f.condition_id = o.condition_id)
            GROUP BY o.condition_id
        ),
        nofill_settled AS (
            SELECT n.*, t.settled_at
            FROM nofill n
            CROSS JOIN LATERAL (
                SELECT bool_and(x.outcome IN ('winner', 'loser') AND x.resolved_at IS NOT NULL) AS terminal,
                    max(x.resolved_at) AS settled_at
                FROM (
                    SELECT DISTINCT ON (token_id) token_id, outcome, resolved_at
                    FROM poly_market_outcomes
                    WHERE lower(condition_id) = n.condition_id
                    ORDER BY token_id, updated_at DESC
                ) x
            ) t
            WHERE t.terminal AND t.settled_at >= ${start} AND t.settled_at < ${end}
        )`
						: sql``
				}
        SELECT
            ${
							includeModeLineage
								? sql`(SELECT complete FROM lineage) AS lineage_complete,
            (SELECT assignments FROM lineage) AS lineage_assignments,
            (SELECT version FROM lineage) AS lineage_version,
            (SELECT config FROM lineage) AS lineage_config,
            (SELECT entry_hashes FROM lineage) AS lineage_entry_hashes,
            (SELECT CASE WHEN entry_hashes = 1 THEN entry_hash END FROM lineage) AS lineage_entry_hash,
            (SELECT entry_unstamped_fills FROM lineage) AS lineage_entry_unstamped_fills,
            (SELECT entry_unstamped_orders FROM lineage) AS lineage_entry_unstamped_orders,
            (SELECT now() >= ${end}
                AND COALESCE((SELECT bool_and(updated_at < ${end}) FROM f), true)
                AND COALESCE((SELECT bool_and(updated_at < ${end}) FROM orders), true)) AS activity_as_of_complete,
            (SELECT now() >= ${end}
                AND COALESCE((SELECT bool_and(created_at >= ${start} AND updated_at >= ${start} AND updated_at < ${end}) FROM orders), true)
                AND NOT EXISTS (SELECT 1 FROM f WHERE order_id IS NULL)
                AND COALESCE((SELECT bool_and(shares_known AND (NOT COALESCE(filled, false) OR
                    (filled_conditions = 1 AND condition_id IS NOT NULL AND condition_id <> ''))) FROM activity_orders), true)) AS activity_execution_complete,
            (SELECT count(*) FROM activity_orders) AS activity_placed,
            (SELECT count(*) FROM activity_orders WHERE filled) AS activity_filled,
            (SELECT count(DISTINCT condition_id) FROM activity_orders WHERE filled) AS activity_markets,
            (SELECT COALESCE(bool_and(shares_known AND (NOT COALESCE(filled, false) OR
                (filled_conditions = 1 AND condition_id IS NOT NULL AND condition_id <> ''))), true)
                FROM activity_orders) AS activity_complete,
            (SELECT COALESCE(bool_and(size_known), true) FROM activity_orders) AS activity_sizes_complete,
            (SELECT min(size)::text FROM activity_orders) AS activity_min_size,
            (SELECT max(size)::text FROM activity_orders) AS activity_max_size,`
								: sql``
						}
            ${
							includeModeLineage
								? sql`count(*) FILTER (WHERE is_open AND token_id IS NOT NULL AND buy_shares - sell_shares > 0) AS open_positions,
            COALESCE(bool_and(token_id IS NOT NULL AND fill_size_unknown = 0 AND buy_shares >= sell_shares) FILTER (WHERE is_open), true) AS open_positions_complete,
            COALESCE(bool_and(fill_size_unknown = 0) FILTER (WHERE is_open), true) AS open_cost_complete,`
								: sql``
						}
			${
				isAll
					? sql`(SELECT COALESCE(jsonb_agg(jsonb_build_object(
					'algorithm_id', pf.algorithm_id,
					'markets', pf.markets,
					'fills', pf.fills,
					'buy_cost', pf.buy_cost,
					'sell_proceeds', pf.sell_proceeds,
					'settlement', pf.settlement,
					'fees', pf.fees,
					'maker_fills', pf.maker_fills,
					'recorded_fee_fills', pf.recorded_fee_fills,
					'unknown_fee_fills', pf.unknown_fee_fills,
					'fill_size_unknown', pf.fill_size_unknown,
					'net_short_tokens', pf.net_short_tokens,
					'outcome_conflicts', pf.outcome_conflicts,
					'lookback_truncated', pf.lookback_truncated,
					'open_markets', pf.open_markets,
					'open_cost', pf.open_cost
				) ORDER BY pf.algorithm_id ASC), '[]'::jsonb) FROM per_family pf) AS by_family,`
					: sql``
			}
			${
				pc
					? sql`(SELECT COALESCE(jsonb_agg(jsonb_build_object(
					'condition_id', p.condition_id, 'kind', p.kind, 'fills', p.fills,
					'buy_cost', p.buy_cost, 'sell_proceeds', p.sell_proceeds,
					'settlement', p.settlement, 'fees', p.fees, 'maker_fills', p.maker_fills,
					'recorded_fee_fills', p.recorded_fee_fills, 'unknown_fee_fills', p.unknown_fee_fills,
					'fill_size_unknown', p.fill_size_unknown, 'net_short_tokens', p.net_short_tokens,
					'conflict', p.conflict, 'truncated', p.truncated, 'settled_at', p.settled_at,
					'placed_orders', COALESCE(pb.placed, 0), 'event_key', m.event_key,
					'market_ids', COALESCE(m.market_ids, ARRAY[]::text[]),
					'version_ids', COALESCE(m.version_ids, ARRAY[]::text[]),
					'config_hashes', COALESCE(m.config_hashes, ARRAY[]::text[])
				) ORDER BY p.condition_id), '[]'::jsonb)
				FROM percond p
				LEFT JOIN pc_meta m USING (condition_id)
				LEFT JOIN placed_by_cond pb USING (condition_id)) AS conditions_with_fills,
			(SELECT COALESCE(jsonb_agg(jsonb_build_object(
					'condition_id', n.condition_id, 'placed_orders', n.placed,
					'market_ids', COALESCE(n.market_ids, ARRAY[]::text[]),
					'event_key', n.event_key, 'settled_at', n.settled_at
				) ORDER BY n.condition_id), '[]'::jsonb) FROM nofill_settled n) AS conditions_no_fill,`
					: sql``
			}
			now() AS read_at,
			(SELECT max(outcome_updated_at) FROM oc) AS outcomes_as_of,
			(SELECT array_agg(DISTINCT mode ORDER BY mode) FROM f) AS modes,
			(SELECT ${isAll ? sql`count(DISTINCT condition_id)` : sql`count(*)`} FROM settled) AS settled_markets,
			${args.lastMarkets ? sql`(SELECT min(resolved_at) FROM settled) AS oldest_resolved_at,` : sql``}
			(SELECT ${isAll ? sql`count(DISTINCT condition_id)` : sql`count(*)`} FROM settled WHERE conflict) AS outcome_conflicts,
			(SELECT ${isAll ? sql`count(DISTINCT condition_id)` : sql`count(*)`} FROM settled WHERE truncated) AS lookback_truncated,
			(SELECT complete FROM coverage) AS lookback_complete,
			COALESCE(sum(fills) FILTER (WHERE is_settled), 0) AS settled_fills,
			COALESCE(sum(buy_cost) FILTER (WHERE is_settled), 0)::text AS buy_cost,
			COALESCE(sum(sell_proceeds) FILTER (WHERE is_settled), 0)::text AS sell_proceeds,
			COALESCE(sum((buy_shares - sell_shares) * payout) FILTER (WHERE is_settled AND token_id IS NOT NULL), 0)::text AS settlement,
			COALESCE(sum(fees) FILTER (WHERE is_settled), 0)::text AS fees,
			COALESCE(sum(maker_fills) FILTER (WHERE is_settled), 0) AS maker_fills,
			COALESCE(sum(recorded_fee_fills) FILTER (WHERE is_settled), 0) AS recorded_fee_fills,
			COALESCE(sum(unknown_fee_fills) FILTER (WHERE is_settled), 0) AS unknown_fee_fills,
			COALESCE(sum(fill_size_unknown) FILTER (WHERE is_settled), 0) AS fill_size_unknown,
			count(*) FILTER (WHERE is_settled AND buy_shares - sell_shares < 0) AS net_short_tokens,
			count(DISTINCT condition_id) FILTER (WHERE is_open) AS open_markets,
			COALESCE(sum(buy_cost) FILTER (WHERE is_open), 0)::text AS open_cost,
			(SELECT count(*) FROM orders) AS orders_placed,
			(SELECT count(*) FROM orders WHERE post_only = 'false') AS orders_taker,
			(SELECT count(*) FROM orders WHERE post_only IS NULL
				OR post_only NOT IN ('true', 'false')) AS orders_unproven
		FROM tok
	`;
}

/** The Verdict Inputs no read can supply yet, each with the reason (task.1791071198). */
export const NET_PNL_CONDITION_UNAVAILABLE = [
	{
		field: "planner_digest",
		reason: "entry_facts_unjournaled",
		owner: "task.1791071200",
	},
	{
		field: "entry_config_hash",
		reason: "pin_unresolved",
		owner: "task.1791071163",
	},
	{
		field: "window_start",
		reason: "entry_facts_unjournaled",
		owner: "task.1791071200",
	},
	{
		field: "enabled_interval",
		reason: "entry_facts_unjournaled",
		owner: "task.1791071200",
	},
	{
		field: "entry_mid",
		reason: "entry_facts_unjournaled",
		owner: "task.1791071200",
	},
] as const;

/** Every row's unavailable inputs; an absent event key adds its own entry. */
const unavailableFor = (eventKey: string | null) => [
	...NET_PNL_CONDITION_UNAVAILABLE.map((u) => ({ ...u })),
	...(eventKey === null
		? [
				{
					field: "event_key",
					reason: "event_key_unsourced",
					owner: "task.1791071198",
				},
			]
		: []),
];

/** One net formula for the aggregate and every row. */
const netOf = (parts: {
	settlement: number;
	sellProceeds: number;
	buyCost: number;
	fees: number;
}): number =>
	usd(parts.settlement + parts.sellProceeds - parts.buyCost - parts.fees);

/** One condition's decision counts, or why they were not read. */
export type ConditionDecisions =
	| { counts: { outcome: string; reason: string | null; count: number }[] }
	| { unavailable: string };

const jsonList = <T>(value: T[] | string | null | undefined): T[] =>
	typeof value === "string"
		? (JSON.parse(value) as T[])
		: Array.isArray(value)
			? value
			: [];

/**
 * Pure: shape the per-condition rows. A row is `complete` only when its own flags and the
 * read's global `lookback_complete` and single-mode flags hold; its net is null otherwise,
 * never 0. A `no_fill` row has net 0 only when complete.
 */
export function composeConditionRows(
	row: RawAlgorithmNetPnlRow,
	decisionsByCondition: ReadonlyMap<string, ConditionDecisions>,
): PolyAlgorithmNetPnlCondition[] {
	const globalOk = row.lookback_complete && (row.modes ?? []).length <= 1;
	const decisionsOf = (conditionId: string) => {
		const found = decisionsByCondition.get(conditionId);
		if (!found)
			return { decisions: null, decisions_unavailable: "decisions_unmatched" };
		if ("unavailable" in found)
			return { decisions: null, decisions_unavailable: found.unavailable };
		return {
			decisions: found.counts.map((c) => ({
				outcome: c.outcome,
				reason: c.reason,
				count: c.count,
			})),
			decisions_unavailable: null,
		};
	};
	const withFills = jsonList(row.conditions_with_fills).map(
		(c): PolyAlgorithmNetPnlCondition => {
			const buyCost = num(c.buy_cost);
			const sellProceeds = num(c.sell_proceeds);
			const settlement = num(c.settlement);
			const fees = num(c.fees);
			const unknownFee = int(c.unknown_fee_fills);
			const sizeUnknown = int(c.fill_size_unknown);
			const netShort = int(c.net_short_tokens);
			const complete =
				c.kind === "settled" &&
				globalOk &&
				!c.conflict &&
				!c.truncated &&
				unknownFee === 0 &&
				sizeUnknown === 0 &&
				netShort === 0;
			return {
				condition_id: c.condition_id,
				kind: c.kind,
				complete,
				settled_at: c.settled_at ? isoOf(c.settled_at) : null,
				fills: int(c.fills),
				placed_orders: int(c.placed_orders),
				buy_cost_usdc: usd(buyCost),
				sell_proceeds_usdc: usd(sellProceeds),
				settlement_usdc: usd(settlement),
				fees_usdc: usd(fees),
				net_pnl_usdc: complete
					? netOf({ settlement, sellProceeds, buyCost, fees })
					: null,
				maker_fills: int(c.maker_fills),
				recorded_fee_fills: int(c.recorded_fee_fills),
				unknown_fee_fills: unknownFee,
				fill_size_unknown: sizeUnknown,
				net_short_tokens: netShort,
				outcome_conflict: c.conflict,
				lookback_truncated: c.truncated,
				algorithm_version_ids: c.version_ids ?? [],
				decision_config_hashes: c.config_hashes ?? [],
				market_ids: c.market_ids ?? [],
				event_key: c.event_key ?? null,
				...decisionsOf(c.condition_id),
				unavailable: unavailableFor(c.event_key ?? null),
			};
		},
	);
	const noFill = jsonList(row.conditions_no_fill).map(
		(c): PolyAlgorithmNetPnlCondition => ({
			condition_id: c.condition_id,
			kind: "no_fill",
			complete: globalOk,
			settled_at: c.settled_at ? isoOf(c.settled_at) : null,
			fills: 0,
			placed_orders: int(c.placed_orders),
			buy_cost_usdc: 0,
			sell_proceeds_usdc: 0,
			settlement_usdc: 0,
			fees_usdc: 0,
			net_pnl_usdc: globalOk ? 0 : null,
			maker_fills: 0,
			recorded_fee_fills: 0,
			unknown_fee_fills: 0,
			fill_size_unknown: 0,
			net_short_tokens: 0,
			outcome_conflict: false,
			lookback_truncated: false,
			algorithm_version_ids: [],
			decision_config_hashes: [],
			market_ids: c.market_ids ?? [],
			event_key: c.event_key ?? null,
			...decisionsOf(c.condition_id),
			unavailable: unavailableFor(c.event_key ?? null),
		}),
	);
	return [...withFills, ...noFill];
}

/**
 * Pure: shape per-family rows for `algorithm_id === "all"`, sorted ascending by
 * `algorithm_id`. Each family's `net_pnl_usdc` is null if global `lookback_complete`
 * or single-mode fails, the family has 0 settled markets, or any unknown/conflict/
 * truncation count for that family is above 0.
 */
export function composeFamilyBreakdown(
	row: RawAlgorithmNetPnlRow,
): PolyAlgorithmNetPnlFamilyBreakdown[] {
	const globalOk = (row.modes ?? []).length <= 1 && row.lookback_complete;
	return jsonList(row.by_family)
		.map((fam): PolyAlgorithmNetPnlFamilyBreakdown => {
			const markets = int(fam.markets);
			const buyCost = num(fam.buy_cost);
			const sellProceeds = num(fam.sell_proceeds);
			const settlement = num(fam.settlement);
			const fees = num(fam.fees);
			const unknownFee = int(fam.unknown_fee_fills);
			const sizeUnknown = int(fam.fill_size_unknown);
			const netShort = int(fam.net_short_tokens);
			const conflicts = int(fam.outcome_conflicts);
			const truncated = int(fam.lookback_truncated);
			const known =
				globalOk &&
				markets > 0 &&
				unknownFee === 0 &&
				sizeUnknown === 0 &&
				netShort === 0 &&
				conflicts === 0 &&
				truncated === 0;
			return {
				algorithm_id: fam.algorithm_id,
				markets,
				fills: int(fam.fills),
				buy_cost_usdc: usd(buyCost),
				sell_proceeds_usdc: usd(sellProceeds),
				settlement_usdc: usd(settlement),
				fees_usdc: usd(fees),
				net_pnl_usdc: known
					? netOf({ settlement, sellProceeds, buyCost, fees })
					: null,
				maker_fills: int(fam.maker_fills),
				recorded_fee_fills: int(fam.recorded_fee_fills),
				unknown_fee_fills: unknownFee,
				fill_size_unknown: sizeUnknown,
				net_short_tokens: netShort,
				outcome_conflicts: conflicts,
				lookback_truncated: truncated,
				open_markets: int(fam.open_markets),
				open_cost_usdc: usd(num(fam.open_cost)),
			};
		})
		.sort((a, b) =>
			a.algorithm_id < b.algorithm_id
				? -1
				: a.algorithm_id > b.algorithm_id
					? 1
					: 0,
		);
}

/** Pure: reshape the aggregate row into the contract response. */
export function composeAlgorithmNetPnl(args: {
	accountId: string;
	query: AlgorithmNetPnlReadQuery;
	lookbackStart: string;
	row: RawAlgorithmNetPnlRow;
	/** Present only for `per_condition=true`. */
	decisions?: ReadonlyMap<string, ConditionDecisions> | undefined;
}): PolyAccountAlgorithmNetPnlResponse {
	const { row } = args;
	const isAll = args.query.algorithm_id === POLY_ALL_ALGORITHMS_ID;
	const includeModeLineage = Boolean(args.query.mode && !isAll);
	const markets = int(row.settled_markets);
	const buyCost = num(row.buy_cost);
	const sellProceeds = num(row.sell_proceeds);
	const settlement = num(row.settlement);
	const fees = num(row.fees);
	const unknownFee = int(row.unknown_fee_fills);
	const sizeUnknown = int(row.fill_size_unknown);
	const netShort = int(row.net_short_tokens);
	const conflicts = int(row.outcome_conflicts);
	const truncated = int(row.lookback_truncated);
	// The route and the metric must agree: mixed paper and live rows never read as one number.
	const known =
		(row.modes ?? []).length <= 1 &&
		markets > 0 &&
		row.lookback_complete &&
		unknownFee === 0 &&
		sizeUnknown === 0 &&
		netShort === 0 &&
		conflicts === 0 &&
		truncated === 0;
	return {
		billing_account_id: args.accountId,
		algorithm_id: args.query.algorithm_id,
		...(args.query.mode ? { mode: args.query.mode } : {}),
		window_start: new Date(args.query.window_start).toISOString(),
		window_end: new Date(args.query.window_end).toISOString(),
		...(args.query.last_markets
			? { last_markets: args.query.last_markets }
			: {}),
		lookback_start: args.lookbackStart,
		read_at: isoOf(row.read_at),
		outcomes_as_of: row.outcomes_as_of ? isoOf(row.outcomes_as_of) : null,
		modes: row.modes ?? [],
		...(includeModeLineage
			? {
					lineage: {
						complete: row.lineage_complete === true,
						assignment_ids: row.lineage_assignments ?? [],
						algorithm_version_id: row.lineage_version,
						config_hash: row.lineage_config,
						// task.1791071163: stamped rows only; the counts say how many rows carry none.
						entry_config_hash: row.lineage_entry_hash ?? null,
						entry_config_hashes: int(row.lineage_entry_hashes),
						entry_config_unstamped_fills: int(
							row.lineage_entry_unstamped_fills,
						),
						entry_config_unstamped_orders: int(
							row.lineage_entry_unstamped_orders,
						),
					},
					activity: {
						as_of_complete: row.activity_as_of_complete === true,
						open_cost_complete: row.open_cost_complete === true,
						execution_window_complete: row.activity_execution_complete === true,
						open_positions: int(row.open_positions),
						open_positions_complete: row.open_positions_complete === true,
						complete: row.activity_complete === true,
						placed_orders: int(row.activity_placed),
						filled_orders: int(row.activity_filled),
						filled_markets: int(row.activity_markets),
						sizes_complete: row.activity_sizes_complete === true,
						min_size_usdc:
							row.activity_min_size === null
								? null
								: num(row.activity_min_size),
						max_size_usdc:
							row.activity_max_size === null
								? null
								: num(row.activity_max_size),
					},
				}
			: {}),
		settled: {
			markets,
			fills: int(row.settled_fills),
			buy_cost_usdc: usd(buyCost),
			sell_proceeds_usdc: usd(sellProceeds),
			settlement_usdc: usd(settlement),
			fees_usdc: usd(fees),
			net_pnl_usdc: known
				? netOf({ settlement, sellProceeds, buyCost, fees })
				: null,
			maker_fills: int(row.maker_fills),
			recorded_fee_fills: int(row.recorded_fee_fills),
			unknown_fee_fills: unknownFee,
			fill_size_unknown: sizeUnknown,
			net_short_tokens: netShort,
			outcome_conflicts: conflicts,
			lookback_truncated: truncated,
			lookback_complete: row.lookback_complete,
			...(args.query.last_markets
				? {
						oldest_resolved_at: row.oldest_resolved_at
							? isoOf(row.oldest_resolved_at)
							: null,
					}
				: {}),
		},
		open: {
			markets: int(row.open_markets),
			cost_usdc: usd(num(row.open_cost)),
		},
		orders: {
			placed: int(row.orders_placed),
			taker: int(row.orders_taker),
			unproven: int(row.orders_unproven),
		},
		spine: "poly_copy_trade_fills",
		...(args.decisions
			? { conditions: composeConditionRows(row, args.decisions) }
			: {}),
		...(isAll ? { by_family: composeFamilyBreakdown(row) } : {}),
	};
}

/**
 * Decisions by (outcome, reason) per condition: one probe per exact stored market id through
 * `poly_copy_trade_decisions_investigation_idx` (account, `intent->>'market_id'`, mode,
 * `decided_at`). The expression is not wrapped, so the index applies. It runs as its own
 * statement under a savepoint: a timeout makes the field unavailable and cannot abort the
 * aggregate. Zero rows for a condition is reported as unmatched, never as 0.
 */
export function conditionDecisionsSelect(args: {
	accountId: string;
	algorithmId: string;
	mode: "live" | "paper";
	windowStart: string;
	windowEnd: string;
	pairs: readonly { conditionId: string; marketId: string }[];
}): SQL {
	const d = polyCopyTradeDecisions;
	const conds = sql.join(
		args.pairs.map((p) => sql`${p.conditionId}`),
		sql`, `,
	);
	const markets = sql.join(
		args.pairs.map((p) => sql`${p.marketId}`),
		sql`, `,
	);
	return sql`
		SELECT m.condition_id, d.outcome, d.reason, count(*)::int AS n
		FROM unnest(ARRAY[${conds}]::text[], ARRAY[${markets}]::text[]) AS m(condition_id, market_id)
		JOIN ${d} d
			ON d.billing_account_id = ${args.accountId}
			AND (d.intent->>'market_id') = m.market_id
			AND d.mode = ${args.mode}
			AND d.decided_at >= ${args.windowStart}::timestamptz
			AND d.decided_at < ${args.windowEnd}::timestamptz
		WHERE d.algorithm_id = ${args.algorithmId}
		GROUP BY m.condition_id, d.outcome, d.reason
	`;
}

type DecisionRow = {
	condition_id: string;
	outcome: string;
	reason: string | null;
	n: number | string;
};

async function readConditionDecisions(
	tx: AgentGrantTransaction,
	args: {
		accountId: string;
		algorithmId: string;
		mode: "live" | "paper";
		windowStart: string;
		windowEnd: string;
		row: RawAlgorithmNetPnlRow;
	},
): Promise<Map<string, ConditionDecisions>> {
	const pairs: { conditionId: string; marketId: string }[] = [];
	const wanted = new Set<string>();
	for (const c of [
		...jsonList(args.row.conditions_with_fills),
		...jsonList(args.row.conditions_no_fill),
	]) {
		wanted.add(c.condition_id);
		for (const marketId of c.market_ids ?? [])
			pairs.push({ conditionId: c.condition_id, marketId });
	}
	const out = new Map<string, ConditionDecisions>();
	if (pairs.length === 0) return out;
	await tx.execute(sql.raw("SAVEPOINT net_pnl_decisions"));
	try {
		const rows = rowsOf<DecisionRow>(
			await tx.execute(
				conditionDecisionsSelect({
					accountId: args.accountId,
					algorithmId: args.algorithmId,
					mode: args.mode,
					windowStart: args.windowStart,
					windowEnd: args.windowEnd,
					pairs,
				}),
			),
		);
		await tx.execute(sql.raw("RELEASE SAVEPOINT net_pnl_decisions"));
		for (const r of rows) {
			const entry = out.get(r.condition_id);
			const count = { outcome: r.outcome, reason: r.reason, count: int(r.n) };
			if (entry && "counts" in entry) entry.counts.push(count);
			else out.set(r.condition_id, { counts: [count] });
		}
	} catch {
		await tx.execute(sql.raw("ROLLBACK TO SAVEPOINT net_pnl_decisions"));
		for (const id of wanted)
			out.set(id, { unavailable: "decisions_read_failed" });
	}
	return out;
}

/** The capability read: one bounded statement on the authorized transaction. */
export async function getAlgorithmNetPnlForAccount(
	tx: AgentGrantTransaction,
	accountId: string,
	query: AlgorithmNetPnlReadQuery,
): Promise<PolyAccountAlgorithmNetPnlResponse> {
	const lookbackStart = algorithmNetPnlLookbackStart(query.window_start);
	await tx.execute(
		sql.raw(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`),
	);
	const [row] = rowsOf<RawAlgorithmNetPnlRow>(
		await tx.execute(
			algorithmNetPnlSelect({
				accountId,
				algorithmId: query.algorithm_id,
				mode: query.mode,
				windowStart: new Date(query.window_start).toISOString(),
				windowEnd: new Date(query.window_end).toISOString(),
				lookbackStart,
				perCondition: query.per_condition === "true",
				lastMarkets: query.last_markets,
			}),
		),
	);
	if (!row) throw new Error("algorithm_net_pnl_no_aggregate_row");
	if (
		query.per_condition !== "true" ||
		!query.mode ||
		query.algorithm_id === POLY_ALL_ALGORITHMS_ID
	)
		return composeAlgorithmNetPnl({ accountId, query, lookbackStart, row });
	const decisions = await readConditionDecisions(tx, {
		accountId,
		algorithmId: query.algorithm_id,
		mode: query.mode,
		windowStart: new Date(query.window_start).toISOString(),
		windowEnd: new Date(query.window_end).toISOString(),
		row,
	});
	return composeAlgorithmNetPnl({
		accountId,
		query,
		lookbackStart,
		row,
		decisions,
	});
}
