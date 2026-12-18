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
 *   - SUM_OF_ROWS (bug.5195): the same statement groups the per-token terms per
 *     settled market (`mk`); the aggregate money fields are sums over `mk`, so there
 *     is no second formula. `markets` carries the newest 224 rows; `condition_ids`
 *     (<= 224) filters the legs. `readSettledMarketRows` is the dashboard's bounded
 *     read; it restores the caller's statement timeout.
 * Links: https://poly.cognidao.org/knowledge/independent-paper-pnl-design,
 *   https://poly.cognidao.org/knowledge/poly-wallet-reads-sql,
 *   https://poly.cognidao.org/knowledge/net-pnl-market-rows, work/items/bug.5195
 * @public
 */

import { polyCopyTradeFills } from "@cogni/poly-db-schema/copy-trade";
import {
	POLY_ALGORITHM_NET_PNL_LOOKBACK_DAYS,
	POLY_ALGORITHM_NET_PNL_MAX_MARKET_ROWS,
	POLY_ALGORITHM_NET_PNL_MAX_WINDOW_DAYS,
	type PolyAccountAlgorithmNetPnlQuery,
	type PolyAccountAlgorithmNetPnlResponse,
	type PolyAlgorithmNetPnlMarketRow,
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
	/** `mk` rows as jsonb (parsed, or text from a driver that does not parse). */
	market_rows: RawMarketRow[] | string | null;
	market_rows_total: number | string;
};

export type RawMarketRow = {
	condition_id: string;
	resolved_at: string;
	fills: number | string;
	buy_cost: number | string;
	sell_proceeds: number | string;
	settlement: number | string;
	fees: number | string;
	unknown_reason: PolyAlgorithmNetPnlMarketRow["unknown_reason"];
	tokens: Array<{
		token_id: string;
		buy_shares: number | string;
		buy_cost: number | string;
		sell_shares: number | string;
		sell_proceeds: number | string;
		payout: number | string | null;
		fees: number | string;
	}> | null;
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
 * (a `taker` or `mixed` trade role fails closed even if `post_only = true`).
 */
export function algorithmNetPnlSelect(args: {
	accountId: string;
	algorithmId: string;
	mode?: "live" | "paper" | undefined;
	windowStart: string;
	windowEnd: string;
	lookbackStart: string;
	conditionIds?: readonly string[] | undefined;
}): SQL {
	const f = polyCopyTradeFills;
	const start = sql`${args.windowStart}::timestamptz`;
	const end = sql`${args.windowEnd}::timestamptz`;
	const lookback = sql`${args.lookbackStart}::timestamptz`;
	return sql`
		WITH f AS (
			SELECT
				lower(COALESCE(NULLIF(${f.attributes}->>'condition_id', ''),
					regexp_replace(${f.marketId}, '^prediction-market:polymarket:', ''))) AS condition_id,
				NULLIF(${f.attributes}->>'token_id', '') AS token_id,
				${f.attributes}->>'side' AS side,
                ${args.mode ? sql`${f.assignmentId} AS assignment_id, ${f.algorithmVersionId} AS algorithm_version_id, ${f.configHash} AS config_hash, ${f.updatedAt} AS updated_at, ${f.orderId} AS order_id,` : sql``}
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
				${f.price} AS price,
				${f.shares} AS shares,
				${f.feesUsdc} AS fees_usdc,
				${f.mode} AS mode
			FROM ${f}
			WHERE ${f.billingAccountId} = ${args.accountId}
				AND ${f.algorithmId} = ${args.algorithmId}
				${args.mode ? sql`AND ${f.mode} = ${args.mode}` : sql``}
				AND ${f.observedAt} >= ${lookback}
				AND ${f.observedAt} < ${end}
				AND (${f.shares} > 0 OR ${f.status} IN ('filled', 'partial'))
		),
		fv AS (
			SELECT *, COALESCE(shares > 0 AND price IS NOT NULL AND token_id IS NOT NULL
				AND side IN ('BUY', 'SELL'), false) AS is_fill
			FROM f
		),
		legs AS (
			SELECT
				condition_id,
				token_id,
				count(*) FILTER (WHERE is_fill) AS fills,
				COALESCE(sum(shares) FILTER (WHERE is_fill AND side = 'BUY'), 0) AS buy_shares,
				COALESCE(sum(price * shares) FILTER (WHERE is_fill AND side = 'BUY'), 0) AS buy_cost,
				COALESCE(sum(shares) FILTER (WHERE is_fill AND side = 'SELL'), 0) AS sell_shares,
				COALESCE(sum(price * shares) FILTER (WHERE is_fill AND side = 'SELL'), 0) AS sell_proceeds,
				COALESCE(sum(CASE
					WHEN live_maker THEN COALESCE(fees_usdc, 0)
					WHEN fees_usdc > 0 THEN fees_usdc
					ELSE 0 END) FILTER (WHERE is_fill), 0) AS fees,
				count(*) FILTER (WHERE is_fill AND live_maker) AS maker_fills,
				count(*) FILTER (WHERE is_fill AND NOT live_maker AND fees_usdc > 0) AS recorded_fee_fills,
				count(*) FILTER (WHERE is_fill AND NOT live_maker
					AND COALESCE(fees_usdc, 0) <= 0) AS unknown_fee_fills,
				count(*) FILTER (WHERE NOT is_fill) AS fill_size_unknown
			FROM fv
			${
				args.conditionIds && args.conditionIds.length > 0
					? sql`WHERE condition_id IN (${sql.join(
							args.conditionIds.map((id) => sql`${id}`),
							sql`, `,
						)})`
					: sql``
			}
			GROUP BY condition_id, token_id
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
				condition_id,
				COALESCE(bool_and(outcome IN ('winner', 'loser') AND resolved_at IS NOT NULL)
					FILTER (WHERE token_id IS NOT NULL), false) AS terminal,
				max(resolved_at) AS resolved_at
			FROM oc
			GROUP BY condition_id
		),
		cand AS MATERIALIZED (
			SELECT
				lower(condition_id) AS condition_id,
				md5(lower(condition_id)) AS condition_digest
			FROM poly_market_outcomes
			WHERE resolved_at IS NOT NULL
				AND outcome IN ('winner', 'loser')
				AND resolved_at >= ${start}
				AND resolved_at < ${end}
		),
		settled AS (
			SELECT c.condition_id,
				(SELECT
					count(DISTINCT w.token_id) FILTER (WHERE w.outcome = 'winner' AND w.payout IS NULL) > 1
					OR count(*) FILTER (WHERE w.outcome = 'winner') = 0
					OR count(DISTINCT (w.token_id, w.outcome)) FILTER (WHERE w.outcome IN ('winner', 'loser'))
						> count(DISTINCT w.token_id) FILTER (WHERE w.outcome IN ('winner', 'loser'))
				FROM poly_market_outcomes w
				WHERE lower(w.condition_id) = c.condition_id) AS conflict,
				EXISTS (SELECT 1 FROM ${f} old
					WHERE old.billing_account_id = ${args.accountId}
						AND old.algorithm_id = ${args.algorithmId}
						${args.mode ? sql`AND old.mode = ${args.mode}` : sql``}
						AND old.pnl_condition_digest = md5(c.condition_id)
						AND lower(COALESCE(NULLIF(old.attributes->>'condition_id', ''),
							regexp_replace(old.market_id, '^prediction-market:polymarket:', ''))) = c.condition_id
						AND old.observed_at < ${lookback}
						-- Only an older realized fill truncates; an unfilled requote does not.
						AND (old.shares > 0 OR old.status IN ('filled', 'partial'))) AS truncated
			FROM cond c
			WHERE c.terminal AND c.resolved_at >= ${start} AND c.resolved_at < ${end}
		),
		coverage AS (
			SELECT NOT EXISTS (
				SELECT 1 FROM cand
				WHERE EXISTS (SELECT 1 FROM ${f} old
					WHERE old.billing_account_id = ${args.accountId}
						AND old.algorithm_id = ${args.algorithmId}
						${args.mode ? sql`AND old.mode = ${args.mode}` : sql``}
						AND old.pnl_condition_digest = cand.condition_digest
						AND lower(COALESCE(NULLIF(old.attributes->>'condition_id', ''),
							regexp_replace(old.market_id, '^prediction-market:polymarket:', ''))) = cand.condition_id
						AND old.observed_at < ${lookback}
						AND (old.shares > 0 OR old.status IN ('filled', 'partial')))
			) AND NOT EXISTS (
				SELECT 1 FROM ${f} unbackfilled
				WHERE unbackfilled.billing_account_id = ${args.accountId}
					AND unbackfilled.algorithm_id = ${args.algorithmId}
					${args.mode ? sql`AND unbackfilled.mode = ${args.mode}` : sql``}
					AND unbackfilled.pnl_condition_digest IS NULL
					AND (unbackfilled.shares > 0 OR unbackfilled.status IN ('filled', 'partial'))
			) AND NOT EXISTS (SELECT 1 FROM settled WHERE truncated) AS complete
		),
		tok AS (
			SELECT oc.*, s.condition_id IS NOT NULL AS is_settled,
				NOT COALESCE(c.terminal, false) AS is_open
			FROM oc
			JOIN cond c USING (condition_id)
			LEFT JOIN settled s USING (condition_id)
		),
		mk AS (
			SELECT t.condition_id,
				max(t.resolved_at) AS resolved_at,
				sum(t.fills) AS fills,
				sum(t.buy_cost) AS buy_cost,
				sum(t.sell_proceeds) AS sell_proceeds,
				COALESCE(sum((t.buy_shares - t.sell_shares) * t.payout) FILTER (WHERE t.token_id IS NOT NULL), 0) AS settlement,
				sum(t.fees) AS fees,
				to_jsonb((array_agg(jsonb_build_object('token_id', t.token_id, 'buy_shares', t.buy_shares,
					'buy_cost', t.buy_cost, 'sell_shares', t.sell_shares, 'sell_proceeds', t.sell_proceeds,
					'payout', t.payout, 'fees', t.fees) ORDER BY t.token_id)
					FILTER (WHERE t.token_id IS NOT NULL))[1:4]) AS tokens,
				CASE
					WHEN bool_or(s.conflict) THEN 'outcome_conflict'
					WHEN bool_or(s.truncated) THEN 'lookback_truncated'
					WHEN sum(t.fill_size_unknown) > 0 THEN 'fill_size_unknown'
					WHEN count(*) FILTER (WHERE t.buy_shares - t.sell_shares < 0) > 0 THEN 'net_short'
					WHEN sum(t.unknown_fee_fills) > 0 THEN 'fee_unknown'
				END AS unknown_reason
			FROM tok t
			JOIN settled s USING (condition_id)
			WHERE t.is_settled
			GROUP BY t.condition_id
		),
		orders AS (
            SELECT ${f.attributes}->>'post_only' AS post_only
                ${
									args.mode
										? sql`, ${f.orderId} AS order_id, ${f.shares} AS shares, ${f.status} AS status, ${f.updatedAt} AS updated_at, ${f.createdAt} AS created_at,
                lower(COALESCE(NULLIF(${f.attributes}->>'condition_id', ''),
                    regexp_replace(${f.marketId}, '^prediction-market:polymarket:', ''))) AS condition_id,
                ${f.attributes}->>'size_usdc' AS size_usdc,
                ${f.assignmentId} AS assignment_id,
                ${f.algorithmVersionId} AS algorithm_version_id, ${f.configHash} AS config_hash`
										: sql``
								}
            FROM ${f}
            WHERE ${f.billingAccountId} = ${args.accountId}
                AND ${f.algorithmId} = ${args.algorithmId}
                ${args.mode ? sql`AND ${f.mode} = ${args.mode}` : sql``}
                AND ${f.observedAt} >= ${start} AND ${f.observedAt} < ${end}
                AND ${f.orderId} IS NOT NULL
        )
        ${
					args.mode
						? sql`,
        lineage_rows AS (
            SELECT assignment_id, algorithm_version_id, config_hash FROM f
            UNION ALL
            SELECT assignment_id, algorithm_version_id, config_hash FROM orders
        ),
        lineage AS (
            SELECT bool_and(assignment_id IS NOT NULL AND algorithm_version_id IS NOT NULL
                AND config_hash IS NOT NULL)
                AND count(DISTINCT algorithm_version_id) = 1 AND count(DISTINCT config_hash) = 1
                AND count(DISTINCT assignment_id) <= 200 AS complete,
                (array_agg(DISTINCT assignment_id ORDER BY assignment_id)
                    FILTER (WHERE assignment_id IS NOT NULL))[1:200] AS assignments,
                min(algorithm_version_id) AS version,
                min(config_hash) AS config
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
        SELECT
            ${
							args.mode
								? sql`(SELECT complete FROM lineage) AS lineage_complete,
            (SELECT assignments FROM lineage) AS lineage_assignments,
            (SELECT version FROM lineage) AS lineage_version,
            (SELECT config FROM lineage) AS lineage_config,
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
							args.mode
								? sql`count(*) FILTER (WHERE is_open AND token_id IS NOT NULL AND buy_shares - sell_shares > 0) AS open_positions,
            COALESCE(bool_and(token_id IS NOT NULL AND fill_size_unknown = 0 AND buy_shares >= sell_shares) FILTER (WHERE is_open), true) AS open_positions_complete,
            COALESCE(bool_and(fill_size_unknown = 0) FILTER (WHERE is_open), true) AS open_cost_complete,`
								: sql``
						}
			now() AS read_at,
			(SELECT max(outcome_updated_at) FROM oc) AS outcomes_as_of,
			(SELECT array_agg(DISTINCT mode ORDER BY mode) FROM f) AS modes,
			(SELECT count(*) FROM settled) AS settled_markets,
			(SELECT count(*) FROM settled WHERE conflict) AS outcome_conflicts,
			(SELECT count(*) FROM settled WHERE truncated) AS lookback_truncated,
			(SELECT complete FROM coverage) AS lookback_complete,
			(SELECT COALESCE(sum(fills), 0) FROM mk) AS settled_fills,
			(SELECT COALESCE(sum(buy_cost), 0) FROM mk)::text AS buy_cost,
			(SELECT COALESCE(sum(sell_proceeds), 0) FROM mk)::text AS sell_proceeds,
			(SELECT COALESCE(sum(settlement), 0) FROM mk)::text AS settlement,
			(SELECT COALESCE(sum(fees), 0) FROM mk)::text AS fees,
			(SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.resolved_at DESC, r.condition_id), '[]'::jsonb)
				FROM (SELECT * FROM mk ORDER BY resolved_at DESC, condition_id
					LIMIT ${POLY_ALGORITHM_NET_PNL_MAX_MARKET_ROWS}) r) AS market_rows,
			(SELECT count(*) FROM mk) AS market_rows_total,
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

/** Pure: one market's terms into its row; unknown never reads as 0 (UNKNOWN_IS_NULL). */
export function composeMarketRow(
	raw: RawMarketRow,
): PolyAlgorithmNetPnlMarketRow {
	const buy = num(raw.buy_cost);
	const sell = num(raw.sell_proceeds);
	const settlement = num(raw.settlement);
	const fees = num(raw.fees);
	return {
		condition_id: raw.condition_id,
		resolved_at: isoOf(raw.resolved_at),
		fills: int(raw.fills),
		buy_cost_usdc: usd(buy),
		sell_proceeds_usdc: usd(sell),
		settlement_usdc: usd(settlement),
		fees_usdc: usd(fees),
		net_pnl_usdc: raw.unknown_reason
			? null
			: usd(settlement + sell - buy - fees),
		tokens: (raw.tokens ?? []).slice(0, 4).map((t) => {
			const tBuy = num(t.buy_cost);
			const tSell = num(t.sell_proceeds);
			const tSettle = (num(t.buy_shares) - num(t.sell_shares)) * num(t.payout);
			const tFees = num(t.fees);
			return {
				token_id: t.token_id,
				buy_shares: usd(num(t.buy_shares)),
				buy_cost_usdc: usd(tBuy),
				sell_shares: usd(num(t.sell_shares)),
				sell_proceeds_usdc: usd(tSell),
				payout: t.payout === null ? null : num(t.payout),
				settlement_usdc: usd(tSettle),
				fees_usdc: usd(tFees),
				net_pnl_usdc: raw.unknown_reason
					? null
					: usd(tSettle + tSell - tBuy - tFees),
			};
		}),
		unknown_reason: raw.unknown_reason ?? null,
	};
}

/** Pure: reshape the aggregate row into the contract response. */
export function composeAlgorithmNetPnl(args: {
	accountId: string;
	query: AlgorithmNetPnlReadQuery;
	lookbackStart: string;
	row: RawAlgorithmNetPnlRow;
}): PolyAccountAlgorithmNetPnlResponse {
	const { row } = args;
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
	const rawMarkets: RawMarketRow[] =
		typeof row.market_rows === "string"
			? (JSON.parse(row.market_rows) as RawMarketRow[])
			: (row.market_rows ?? []);
	return {
		billing_account_id: args.accountId,
		algorithm_id: args.query.algorithm_id,
		...(args.query.mode ? { mode: args.query.mode } : {}),
		window_start: new Date(args.query.window_start).toISOString(),
		window_end: new Date(args.query.window_end).toISOString(),
		lookback_start: args.lookbackStart,
		read_at: isoOf(row.read_at),
		outcomes_as_of: row.outcomes_as_of ? isoOf(row.outcomes_as_of) : null,
		modes: row.modes ?? [],
		...(args.query.mode
			? {
					lineage: {
						complete: row.lineage_complete === true,
						assignment_ids: row.lineage_assignments ?? [],
						algorithm_version_id: row.lineage_version,
						config_hash: row.lineage_config,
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
				? usd(settlement + sellProceeds - buyCost - fees)
				: null,
			maker_fills: int(row.maker_fills),
			recorded_fee_fills: int(row.recorded_fee_fills),
			unknown_fee_fills: unknownFee,
			fill_size_unknown: sizeUnknown,
			net_short_tokens: netShort,
			outcome_conflicts: conflicts,
			lookback_truncated: truncated,
			lookback_complete: row.lookback_complete,
		},
		markets: rawMarkets.map(composeMarketRow),
		markets_truncated: int(row.market_rows_total) > rawMarkets.length,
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
	};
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
				conditionIds: query.condition_ids,
			}),
		),
	);
	if (!row) throw new Error("algorithm_net_pnl_no_aggregate_row");
	return composeAlgorithmNetPnl({ accountId, query, lookbackStart, row });
}

/**
 * Dashboard read (bug.5195): settled rows of the markets in `conditionIds` over the
 * window [min(windowStart, 30 d cap), now), from the same statement as the KPI. Runs on a shared transaction, so
 * it restores the caller's statement timeout afterwards.
 */
export async function readSettledMarketRows(
	tx: AgentGrantTransaction,
	input: {
		accountId: string;
		algorithmId: string;
		mode: "live" | "paper";
		conditionIds: readonly string[];
		/** Earliest `resolved_at` read; clamped to the 30-day capability window. */
		windowStart?: Date;
		now?: Date;
	},
): Promise<Map<string, PolyAlgorithmNetPnlMarketRow>> {
	if (input.conditionIds.length === 0) return new Map();
	const end = input.now ?? new Date();
	const floor = end.getTime() - POLY_ALGORITHM_NET_PNL_MAX_WINDOW_DAYS * DAY_MS;
	const start = new Date(
		Math.max(floor, input.windowStart?.getTime() ?? floor),
	);
	const [{ value: previous } = { value: "0" }] = rowsOf<{ value: string }>(
		await tx.execute(sql`SELECT current_setting('statement_timeout') AS value`),
	);
	try {
		const response = await getAlgorithmNetPnlForAccount(tx, input.accountId, {
			algorithm_id: input.algorithmId,
			mode: input.mode,
			window_start: start.toISOString(),
			window_end: end.toISOString(),
			condition_ids: [...input.conditionIds],
		});
		return new Map(
			(response.markets ?? []).map((m) => [m.condition_id, m] as const),
		);
	} finally {
		await tx.execute(
			sql`SELECT set_config('statement_timeout', ${previous}, true)`,
		);
	}
}
