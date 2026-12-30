// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/algorithm-net-pnl-calculator`
 * Purpose: The node calculator `poly.algorithm-net-pnl@1`: net P&L after fees of one
 *   algorithm in one billing account over `[T − days, T)` or `[T − hours, T)` (settle-time
 *   keyed; task.1791071206), net per settled market, edge (net as a percent of buy cost,
 *   the unit of `maker-experiment-board`) and the settled-market count, plus its guardrails
 *   `fills_count` and `taker_order_count` (task.1791071044, design atom
 *   `independent-paper-pnl-design`). The maker canary and `goal-dao-profit` read it.
 * Scope: No venue call. It reads the aggregate of `poly.account.algorithm-net-pnl.v1`
 *   through an injected reader (production: `node-ai` over the app role).
 * Invariants:
 *   - ONE_CALCULATOR: every value is a field of the capability aggregate; this file
 *     only selects the output and maps refusals.
 *   - METRIC_READS_NEED_A_GRANT: no owner grant to `node-ai` gives
 *     `metric_authority_unavailable`.
 *   - UNKNOWN_IS_UNAVAILABLE: an unknown fee basis, fill size, net-short token, outcome
 *     conflict, lookback truncation, mixed modes or an unstamped order refuses with a
 *     stable detail; no settled market refuses `net_pnl` with `zero_denominator`.
 *     The per-market outputs and `edge_pct` refuse `insufficient_history` at 0 markets (goal
 *     page `building`); `edge_pct` refuses `zero_denominator` on a buy cost of 0.
 *     Never a 0 reading for unknown. `net_pnl` is realized only: open markets are counted
 *     in evidence, never marked.
 * Side-effects: IO (app-role DB reads through the reader)
 * Links: https://poly.cognidao.org/knowledge/independent-paper-pnl-design, work/items/task.1791071044
 * @public
 */

import type { PolyAccountAlgorithmNetPnlResponse } from "@cogni/poly-node-contracts";
import {
	POLY_ALGORITHM_NET_PNL_LAST_MARKETS_WINDOW_DAYS,
	POLY_ALL_ALGORITHMS_ID,
	PolyAlgorithmNetPnlTargetIdSchema,
} from "@cogni/poly-node-contracts";
import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { z } from "zod";

export const ALGORITHM_NET_PNL_CALCULATOR_ID = "poly.algorithm-net-pnl@1";

export const ALGORITHM_NET_PNL_BUDGET = {
	timeoutMs: 8_000,
	maxSourceCalls: 1,
	maxRows: 1,
	maxResponseBytes: 64 * 1024,
} as const;

const OUTPUTS = {
	net_pnl: { unit: "usdc", display: "volume" },
	fills_count: { unit: "fills", display: "volume" },
	taker_order_count: { unit: "orders", display: "volume" },
	/** Net USDC per settled market (task.1791071206): one ratio of two aggregate fields. */
	net_per_market: { unit: "usdc per market", display: "volume" },
	settled_markets: { unit: "markets", display: "volume" },
	/** Edge: net P&L after fees ÷ buy cost of the settled markets, in percent. */
	edge_pct: { unit: "% of cost", display: "volume" },
} as const;
export type AlgorithmNetPnlOutput = keyof typeof OUTPUTS;
type Output = AlgorithmNetPnlOutput;

/** Outputs over the settled cohort that read `building` at 0 markets and accept `last_markets`. */
const COHORT_OUTPUTS: ReadonlySet<Output> = new Set<Output>([
	"net_per_market",
	"settled_markets",
	"edge_pct",
]);

/**
 * Exactly one window mode: `days` (1-30), `hours` (1-23; 24 h is `days: 1`) or
 * `last_markets` (5-100; searched over a 3 d window). Rows that
 * carry `days` keep their stored params and identity.
 */
export const AlgorithmNetPnlParamsSchema = z
	.strictObject({
		algorithm_id: PolyAlgorithmNetPnlTargetIdSchema,
		billing_account_id: z.string().uuid(),
		/** Required when `algorithm_id === "all"`; forbidden with `last_markets`. */
		mode: z.enum(["live", "paper"]).optional(),
		days: z.number().int().min(1).max(30).optional(),
		hours: z.number().int().min(1).max(23).optional(),
		/** The N most recent settled markets of a 3 d search window (net_per_market, settled_markets, edge_pct). */
		last_markets: z.number().int().min(5).max(100).optional(),
		output: z.enum(Object.keys(OUTPUTS) as [Output, ...Output[]]),
	})
	.refine(
		(p) => p.algorithm_id !== POLY_ALL_ALGORITHMS_ID || p.mode !== undefined,
		{
			message: '`algorithm_id="all"` requires explicit `mode`',
			path: ["mode"],
		},
	)
	.refine((p) => p.last_markets === undefined || p.mode === undefined, {
		message: "`last_markets` is not available with `mode`",
		path: ["last_markets"],
	})
	.refine(
		(p) =>
			[p.days, p.hours, p.last_markets].filter((v) => v !== undefined)
				.length === 1,
		{
			message: "exactly one of `days`, `hours` or `last_markets`",
			path: ["days"],
		},
	)
	.refine((p) => p.last_markets === undefined || COHORT_OUTPUTS.has(p.output), {
		message:
			"`last_markets` applies to net_per_market, settled_markets and edge_pct",
		path: ["last_markets"],
	});
export type AlgorithmNetPnlParams = z.infer<typeof AlgorithmNetPnlParamsSchema>;

export const windowSecondsOf = (p: AlgorithmNetPnlParams): number =>
	p.days !== undefined
		? p.days * 86_400
		: p.hours !== undefined
			? p.hours * 3_600
			: POLY_ALGORITHM_NET_PNL_LAST_MARKETS_WINDOW_DAYS * 86_400;

/**
 * Net USDC per settled market. The one definition site: null for 0 markets or an unknown
 * net (never 0); the refusal chain runs first, so a served value always has both.
 */
export function netPerMarket(
	net: number | null,
	markets: number,
): number | null {
	if (net === null || !(markets > 0)) return null;
	return net / markets;
}

/**
 * Edge in percent: net ÷ buy cost × 100. The one definition site: null for an unknown net
 * or a buy cost that is not above 0 (never 0).
 */
export function edgePct(net: number | null, buyCost: number): number | null {
	if (net === null || !(buyCost > 0)) return null;
	return (net / buyCost) * 100;
}

export type AlgorithmNetPnlRequest = {
	billingAccountId: string;
	algorithmId: string;
	mode?: "live" | "paper" | undefined;
	windowStart: string;
	windowEnd: string;
	/** Count only this many most recent settled markets of the window. */
	lastMarkets?: number | undefined;
};

export type AlgorithmNetPnlResult =
	| { status: "ok"; aggregate: PolyAccountAlgorithmNetPnlResponse }
	/** No grant (or no such account) for `node-ai`: the owner must enable it. */
	| { status: "authority_unavailable" }
	| { status: "failed" }
	| { status: "timeout" };

export type AlgorithmNetPnlReader = (
	request: AlgorithmNetPnlRequest,
) => Promise<AlgorithmNetPnlResult>;

const SOURCE = "poly_copy_trade_fills";

type Refusal = {
	reason: NonNullable<MetricSample["reason"]>;
	detail: string;
};

/** Pure: the refusal for one output, or null when the output has a value. */
/** The aggregate fields the refusal reads; the published twin stamp carries the same subset. */
export type AlgorithmNetPnlRefusalInput = {
	readonly modes: readonly string[];
	readonly orders?: { readonly unproven: number };
	readonly settled: Pick<
		PolyAccountAlgorithmNetPnlResponse["settled"],
		| "markets"
		| "net_pnl_usdc"
		| "lookback_complete"
		| "fill_size_unknown"
		| "unknown_fee_fills"
		| "net_short_tokens"
		| "outcome_conflicts"
	>;
};

export function algorithmNetPnlRefusal(
	output: Output,
	a: AlgorithmNetPnlRefusalInput,
	opts?: { readonly lastMarkets?: number | undefined },
): Refusal | null {
	const s = a.settled;
	const incomplete = (detail: string): Refusal => ({
		reason: "incomplete_or_invalid_source",
		detail,
	});
	if (a.modes.length > 1) return incomplete("mixed_modes");
	if (output === "taker_order_count") {
		if (!a.orders) return incomplete("orders_unavailable");
		return a.orders.unproven > 0
			? incomplete(`order_placement_unproven:${a.orders.unproven}`)
			: null;
	}
	if (!s.lookback_complete)
		return {
			reason: "insufficient_history",
			detail: "cohort_completeness_unproven",
		};
	if (s.fill_size_unknown > 0)
		return incomplete(`fill_size_unavailable:${s.fill_size_unknown}`);
	if (output === "fills_count") return null;
	if (s.unknown_fee_fills > 0)
		return incomplete(`fee_basis_unavailable:${s.unknown_fee_fills}`);
	if (s.net_short_tokens > 0)
		return incomplete(`net_short_token:${s.net_short_tokens}`);
	if (s.outcome_conflicts > 0)
		return incomplete(`outcome_conflict:${s.outcome_conflicts}`);
	if (s.markets === 0)
		// The per-market outputs read `building` on the goal page (insufficient_history);
		// `net_pnl` keeps its existing reason.
		return {
			reason: COHORT_OUTPUTS.has(output)
				? "insufficient_history"
				: "zero_denominator",
			detail: "no_resolved_markets",
		};
	if (s.net_pnl_usdc === null) return incomplete("net_pnl_unavailable");
	if (opts?.lastMarkets !== undefined && s.markets < opts.lastMarkets)
		return {
			reason: "insufficient_history",
			detail: `markets=${s.markets}_of_${opts.lastMarkets}`,
		};
	return null;
}

function outputValue(
	output: Output,
	a: PolyAccountAlgorithmNetPnlResponse,
): number {
	if (output === "fills_count") return a.settled.fills;
	if (output === "taker_order_count") return a.orders.taker;
	if (output === "settled_markets") return a.settled.markets;
	if (output === "net_per_market")
		return netPerMarket(a.settled.net_pnl_usdc, a.settled.markets) as number;
	if (output === "edge_pct")
		return edgePct(a.settled.net_pnl_usdc, a.settled.buy_cost_usdc) as number;
	return a.settled.net_pnl_usdc as number;
}

export function createAlgorithmNetPnlCalculator(deps: {
	read: AlgorithmNetPnlReader;
}): MetricCalculator {
	const shape = (params: unknown) =>
		OUTPUTS[AlgorithmNetPnlParamsSchema.parse(params).output];
	return {
		id: ALGORITHM_NET_PNL_CALCULATOR_ID,
		unit: "usdc",
		unitFor: (params) => shape(params).unit,
		display: "volume",
		displayFor: (params) => shape(params).display,
		windowSeconds: (params) =>
			windowSecondsOf(AlgorithmNetPnlParamsSchema.parse(params)),
		paramsSchema: AlgorithmNetPnlParamsSchema,
		budget: ALGORITHM_NET_PNL_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = AlgorithmNetPnlParamsSchema.parse(params);
			const unit = OUTPUTS[p.output].unit;
			const windowRef =
				p.mode !== undefined
					? `${SOURCE}:${p.algorithm_id}:${p.mode}:${ctx.window.start}..${ctx.window.end}`
					: `${SOURCE}:${p.algorithm_id}:${ctx.window.start}..${ctx.window.end}`;
			const unavailable = (
				refusal: Refusal,
				evidenceRefs: string[],
				asOf: string | null,
			): MetricSample => ({
				// The engine persists an incomplete sample's value as null.
				value: 0,
				unit,
				complete: false,
				reason: refusal.reason,
				sourceWatermarks: [{ source: SOURCE, asOf }],
				evidenceRefs: [...evidenceRefs, `detail=${refusal.detail}`],
			});

			const result = await ctx.read(() =>
				deps.read({
					billingAccountId: p.billing_account_id,
					algorithmId: p.algorithm_id,
					...(p.mode !== undefined ? { mode: p.mode } : {}),
					windowStart: ctx.window.start,
					windowEnd: ctx.window.end,
					...(p.last_markets !== undefined
						? { lastMarkets: p.last_markets }
						: {}),
				}),
			);
			if (result.status === "timeout")
				return unavailable(
					{ reason: "source_timeout", detail: "statement_timeout" },
					[windowRef],
					null,
				);
			if (result.status === "failed")
				throw new Error("algorithm_net_pnl_read_failed");
			if (result.status === "authority_unavailable") {
				return unavailable(
					{
						reason: "metric_authority_unavailable",
						detail: "no_account_read_grant",
					},
					[windowRef],
					null,
				);
			}

			const a = result.aggregate;
			const s = a.settled;
			const evidenceRefs = [
				windowRef,
				`lookback_start=${a.lookback_start},modes=${a.modes.join("|") || "none"}`,
				`settled:markets=${s.markets},fills=${s.fills},buy_cost=${s.buy_cost_usdc},sell_proceeds=${s.sell_proceeds_usdc},settlement=${s.settlement_usdc},fees=${s.fees_usdc}`,
				`fee_basis:maker=${s.maker_fills},recorded=${s.recorded_fee_fills},unknown=${s.unknown_fee_fills},size_unknown=${s.fill_size_unknown},net_short=${s.net_short_tokens},outcome_conflicts=${s.outcome_conflicts},lookback_truncated=${s.lookback_truncated},lookback_complete=${s.lookback_complete}`,
				`open:markets=${a.open.markets},cost=${a.open.cost_usdc},unrealized=refused`,
				`orders:placed=${a.orders.placed},taker=${a.orders.taker},unproven=${a.orders.unproven}`,
				`outcomes_as_of=${a.outcomes_as_of ?? "none"}`,
				...(p.last_markets !== undefined
					? [
							`last_markets=${p.last_markets},oldest_resolved_at=${s.oldest_resolved_at ?? "none"}`,
						]
					: []),
				...(p.algorithm_id === POLY_ALL_ALGORITHMS_ID && a.by_family
					? [
							`scope=all_families,mode=${p.mode},families=${a.by_family.length},rewards_excluded=poly-rewards-usdc-7d,rebates_excluded=no_ledger_spine`,
							...a.by_family
								.slice(0, 12)
								.map(
									(fam) =>
										`family:${fam.algorithm_id}:markets=${fam.markets},fills=${fam.fills},net=${fam.net_pnl_usdc ?? "null"},fees=${fam.fees_usdc},open=${fam.open_markets}`,
								),
							...(a.by_family.length > 12
								? [`families_omitted=${a.by_family.length - 12}`]
								: []),
						]
					: []),
			];
			// The reader must echo `last_markets` and `mode`: an old node would drop them silently.
			if (p.mode !== undefined && a.mode !== p.mode)
				return unavailable(
					{
						reason: "incomplete_or_invalid_source",
						detail: "mode_not_echoed",
					},
					evidenceRefs,
					a.read_at,
				);
			if (p.mode !== undefined && a.modes.some((m) => m !== p.mode))
				return unavailable(
					{
						reason: "incomplete_or_invalid_source",
						detail: "unexpected_mode",
					},
					evidenceRefs,
					a.read_at,
				);
			if (
				p.algorithm_id === POLY_ALL_ALGORITHMS_ID &&
				a.by_family === undefined
			)
				return unavailable(
					{
						reason: "incomplete_or_invalid_source",
						detail: "by_family_missing",
					},
					evidenceRefs,
					a.read_at,
				);
			if (p.last_markets !== undefined && a.last_markets !== p.last_markets)
				return unavailable(
					{
						reason: "incomplete_or_invalid_source",
						detail: "last_markets_not_echoed",
					},
					evidenceRefs,
					a.read_at,
				);
			const refusal = algorithmNetPnlRefusal(p.output, a, {
				lastMarkets: p.last_markets,
			});
			if (refusal) return unavailable(refusal, evidenceRefs, a.read_at);
			if (p.output === "edge_pct" && !(s.buy_cost_usdc > 0))
				return unavailable(
					{ reason: "zero_denominator", detail: "no_buy_cost" },
					evidenceRefs,
					a.read_at,
				);
			return {
				value: outputValue(p.output, a),
				unit,
				complete: true,
				sourceWatermarks: [{ source: SOURCE, asOf: a.read_at }],
				evidenceRefs,
			};
		},
	};
}
