// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/algorithm-net-pnl-calculator`
 * Purpose: The node calculator `poly.algorithm-net-pnl@1`: net P&L after fees of one
 *   algorithm in one billing account over `[T − days, T)`, plus its guardrails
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
 *     Never a 0 reading for unknown. `net_pnl` is realized only: open markets are counted
 *     in evidence, never marked.
 * Side-effects: IO (app-role DB reads through the reader)
 * Links: https://poly.cognidao.org/knowledge/independent-paper-pnl-design, work/items/task.1791071044
 * @public
 */

import type { PolyAccountAlgorithmNetPnlResponse } from "@cogni/poly-node-contracts";
import { PolyAlgorithmFamilyIdSchema } from "@cogni/poly-node-contracts";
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
} as const;
export type AlgorithmNetPnlOutput = keyof typeof OUTPUTS;
type Output = AlgorithmNetPnlOutput;

export const AlgorithmNetPnlParamsSchema = z.strictObject({
	algorithm_id: PolyAlgorithmFamilyIdSchema,
	billing_account_id: z.string().uuid(),
	days: z.number().int().min(1).max(30),
	output: z.enum(Object.keys(OUTPUTS) as [Output, ...Output[]]),
});
export type AlgorithmNetPnlParams = z.infer<typeof AlgorithmNetPnlParamsSchema>;

export type AlgorithmNetPnlRequest = {
	billingAccountId: string;
	algorithmId: string;
	windowStart: string;
	windowEnd: string;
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
		return { reason: "zero_denominator", detail: "no_resolved_markets" };
	if (s.net_pnl_usdc === null) return incomplete("net_pnl_unavailable");
	return null;
}

function outputValue(
	output: Output,
	a: PolyAccountAlgorithmNetPnlResponse,
): number {
	if (output === "fills_count") return a.settled.fills;
	if (output === "taker_order_count") return a.orders.taker;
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
			AlgorithmNetPnlParamsSchema.parse(params).days * 86_400,
		paramsSchema: AlgorithmNetPnlParamsSchema,
		budget: ALGORITHM_NET_PNL_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = AlgorithmNetPnlParamsSchema.parse(params);
			const unit = OUTPUTS[p.output].unit;
			const windowRef = `${SOURCE}:${p.algorithm_id}:${ctx.window.start}..${ctx.window.end}`;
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
					windowStart: ctx.window.start,
					windowEnd: ctx.window.end,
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
			];
			const refusal = algorithmNetPnlRefusal(p.output, a);
			if (refusal) return unavailable(refusal, evidenceRefs, a.read_at);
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
