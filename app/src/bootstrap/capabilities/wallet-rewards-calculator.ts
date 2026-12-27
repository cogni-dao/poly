// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/wallet-rewards-calculator`
 * Purpose: Node calculator `poly.wallet-rewards@1`: absolute USDC.e Polymarket
 *   Liquidity Rewards paid (`type=REWARD`) to ONE declared wallet over the
 *   last N days, read from Polymarket's public Data API v2 `GET /v2/activity`.
 * Scope: Measurement only. Registered through `createGoalMetrics({ nodeCalculators })`;
 *   metric definition rows and goals are hub contributions, never code.
 * Invariants:
 *   - PUBLIC_DATA_ONLY: reads only unauthenticated public Data API v2 activity
 *     for the wallet declared in the metric definition. No private DB or key.
 *   - CURSOR_ONLY_PAGINATION: Data API v2 rejects `offset`; pages advance solely
 *     by `pagination.next_cursor` with cursor-cycle detection and cross-page
 *     overlap rejection (preserving distinct same-page records).
 *   - EXACT_ZERO_ON_EMPTY_VALID_PAGE: a validated HTTP 200 response with
 *     `data: []`, `has_more: false`, and `next_cursor: null` (or all rows outside
 *     `[startSec, endSec)` with `has_more: false`) returns `0 usdc` with
 *     `complete: true`. Truncation returns `incomplete_or_invalid_source`;
 *     HTTP/schema/identity/cursor/overlap errors throw (`source_failed`).
 *   - BOUNDED: `<= 8s`, `<= 4` pages × `500` rows (`<= 2,000` rows), `<= 4 MiB`
 *     per response, no redirects (reuses `boundedFetch`).
 * Side-effects: IO (up to 4 HTTPS GET calls to data-api.polymarket.com per compute)
 * Links: https://poly.cognidao.org/knowledge/kpi-review-20261226,
 *   https://poly.cognidao.org/work/items/task.1791071348,
 *   https://data-api.polymarket.com/v2/docs
 * @public
 */

import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { z } from "zod";
import {
	fetchRewardActivityPages,
	LOWERCASE_WALLET_PATTERN,
	WALLET_REWARDS_BUDGET,
} from "./wallet-rewards-activity";

export { WALLET_REWARDS_BUDGET };

export const WALLET_REWARDS_CALCULATOR_ID = "poly.wallet-rewards@1";

/**
 * `wallet` is canonical lowercase so two spellings can never fork one series.
 * `output` is `rewards_usdc` only (absolute USDC.e `type=REWARD` payouts;
 * excludes `MAKER_REBATE`, trading P&L, and redemptions).
 */
export const WalletRewardsParamsSchema = z.strictObject({
	wallet: z
		.string()
		.regex(LOWERCASE_WALLET_PATTERN, "lowercase 0x-prefixed address"),
	days: z.number().int().min(1).max(90),
	output: z.enum(["rewards_usdc"]),
});
export type WalletRewardsParams = z.infer<typeof WalletRewardsParamsSchema>;

function roundUsdc(n: number): number {
	return Math.round(n * 1e6) / 1e6;
}

function incomplete(
	reason: NonNullable<MetricSample["reason"]>,
	evidenceRefs: string[],
	asOf: string,
): MetricSample {
	return {
		value: 0, // never read: `complete: false` stores null + reason
		unit: "usdc",
		complete: false,
		reason,
		sourceWatermarks: [{ source: "polymarket.data-api.v2", asOf }],
		evidenceRefs,
	};
}

export function createWalletRewardsCalculator(deps?: {
	fetch?: typeof fetch;
}): MetricCalculator {
	const perCallTimeoutMs = WALLET_REWARDS_BUDGET.timeoutMs - 1_000;

	return {
		id: WALLET_REWARDS_CALCULATOR_ID,
		unit: "usdc",
		unitFor: () => "usdc",
		display: "volume",
		windowSeconds: (params) =>
			WalletRewardsParamsSchema.parse(params).days * 86_400,
		paramsSchema: WalletRewardsParamsSchema,
		budget: WALLET_REWARDS_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = WalletRewardsParamsSchema.parse(params);
			const startSec = Date.parse(ctx.window.start) / 1000;
			const endSec = Date.parse(ctx.window.end) / 1000;
			const queryStart = Math.max(0, Math.floor(startSec));
			const queryEnd = Math.max(queryStart, Math.ceil(endSec));
			const windowRef = `polymarket:v2:activity:REWARD:${p.wallet}:${ctx.window.start}..${ctx.window.end}`;
			const maxCalls = Math.min(
				WALLET_REWARDS_BUDGET.maxSourceCalls,
				ctx.budget.maxSourceCalls,
			);
			const maxRows = Math.min(
				WALLET_REWARDS_BUDGET.maxRows,
				ctx.budget.maxRows,
			);

			const fetched = await fetchRewardActivityPages({
				wallet: p.wallet,
				queryStartSec: queryStart,
				queryEndSec: queryEnd,
				maxSourceCalls: maxCalls,
				maxRows,
				perCallTimeoutMs,
				maxResponseBytes: WALLET_REWARDS_BUDGET.maxResponseBytes,
				...(deps?.fetch ? { fetch: deps.fetch } : {}),
				runRead: (source) => ctx.read((signal) => source(signal)),
			});

			if (!fetched.complete) {
				const detail =
					fetched.reason === "max_rows"
						? [`scanned=${fetched.scanned}`, `maxRows=${maxRows}`]
						: fetched.reason === "max_pages"
							? [`pages=${fetched.pages}`, `scanned=${fetched.scanned}`]
							: [`scanned=${fetched.scanned}`];
				return incomplete(
					"incomplete_or_invalid_source",
					[windowRef, ...detail],
					ctx.window.end,
				);
			}

			const daysPaid = new Set<string>();
			const txRefs: string[] = [];
			let payoutsCount = 0;
			let sumUsdc = 0;
			for (const row of fetched.rows) {
				if (row.timestamp < startSec || row.timestamp >= endSec) {
					continue;
				}
				payoutsCount += 1;
				sumUsdc += row.usdc_size;
				daysPaid.add(new Date(row.timestamp * 1000).toISOString().slice(0, 10));
				if (txRefs.length < 10) {
					txRefs.push(
						`tx=${row.transaction_hash.slice(0, 14)}:${roundUsdc(row.usdc_size)}`,
					);
				}
			}

			const value = payoutsCount === 0 ? 0 : roundUsdc(sumUsdc);
			const evidenceRefs =
				payoutsCount === 0
					? [windowRef, "payouts=0", `scanned=${fetched.scanned}`]
					: [
							windowRef,
							`payouts=${payoutsCount}`,
							`days_paid=${daysPaid.size}`,
							`scanned=${fetched.scanned}`,
							...txRefs,
						];
			return {
				value,
				unit: "usdc",
				complete: Number.isFinite(value),
				sourceWatermarks: [
					{ source: "polymarket.data-api.v2", asOf: ctx.window.end },
				],
				evidenceRefs,
			};
		},
	};
}
