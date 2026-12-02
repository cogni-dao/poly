// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/finished-divergence-calculator`
 * Purpose: Node calculator `poly.finished-divergence@1`: finished-position return
 *   divergence |Δ| of ONE declared Cogni wallet against the copy targets it mirrored,
 *   over markets resolved in the last N days (story.5027).
 * Scope: Thin adapter. Pairs, returns and the summary come from the shared
 *   `finished-position-divergence` reader that the dashboard and research also read.
 * Invariants:
 *   - DECLARED_FLAGSHIP_ONLY: the reading is account performance read from private
 *     copy-trade lineage, so only a wallet in DECLARED_FLAGSHIP_WALLETS (the DAO
 *     flagship, declared in reviewed code) is computed; any other wallet is refused
 *     as `metric_authority_unavailable` before any read.
 *   - AGGREGATE_ONLY_PUBLICATION: a reading is one number. Evidence holds counts and
 *     the window; never a target address, token or per-position fact. The inputs are
 *     public on-chain fills and outcomes cached by the observer; account lineage only
 *     selects which pairs count.
 *   - UNKNOWN_IS_NOT_ZERO: fewer than MIN_COMPARABLE_PAIRS comparable pairs makes a
 *     gap/ratio output `insufficient_history`; an unobserved wallet or blown bound is
 *     `incomplete_or_invalid_source`; a failed read throws (`source_failed`).
 *   - BOUNDED: three statements in one transaction under an 8s statement timeout.
 * Side-effects: IO (database reads through the injected service DB)
 * Links: https://poly.cognidao.org/work/items/story.5027
 * @public
 */

import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { z } from "zod";
import {
	DIVERGENCE_THRESHOLD_PP,
	MAX_PAIRS,
	MIN_COMPARABLE_PAIRS,
	readFinishedPositionDivergence,
	summarizeFinishedDivergence,
} from "@/features/wallet-analysis/server/finished-position-divergence";

export const FINISHED_DIVERGENCE_CALCULATOR_ID = "poly.finished-divergence@1";

/** DAO flagship wallets whose aggregate |Δ| may be published node-wide. */
export const DECLARED_FLAGSHIP_WALLETS: ReadonlySet<string> = new Set([
	"0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296",
]);

export const FINISHED_DIVERGENCE_BUDGET = {
	timeoutMs: 10_000,
	maxSourceCalls: 3,
	maxRows: MAX_PAIRS,
	maxResponseBytes: 8 * 1024 * 1024,
} as const;

const OUTPUTS = {
	weighted_mean_abs_gap_pp: { unit: "pp", display: "volume" },
	unweighted_mean_abs_gap_pp: { unit: "pp", display: "volume" },
	within_10pp_ratio: { unit: "ratio", display: "progress" },
	coverage_ratio: { unit: "ratio", display: "progress" },
	comparable_count: { unit: "positions", display: "volume" },
} as const;
type Output = keyof typeof OUTPUTS;

export const FinishedDivergenceParamsSchema = z.strictObject({
	wallet: z.string().regex(/^0x[0-9a-f]{40}$/, "lowercase 0x-prefixed address"),
	days: z.number().int().min(1).max(30),
	output: z.enum(
		Object.keys(OUTPUTS) as [Output, ...Output[]],
	),
});

type Db = Parameters<typeof readFinishedPositionDivergence>[0];

export function createFinishedDivergenceCalculator(deps: {
	db: () => Db;
}): MetricCalculator {
	const shape = (params: unknown) =>
		OUTPUTS[FinishedDivergenceParamsSchema.parse(params).output];
	return {
		id: FINISHED_DIVERGENCE_CALCULATOR_ID,
		unit: "pp",
		unitFor: (params) => shape(params).unit,
		display: "volume",
		displayFor: (params) => shape(params).display,
		windowSeconds: (params) =>
			FinishedDivergenceParamsSchema.parse(params).days * 86_400,
		paramsSchema: FinishedDivergenceParamsSchema,
		budget: FINISHED_DIVERGENCE_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = FinishedDivergenceParamsSchema.parse(params);
			const unit = OUTPUTS[p.output].unit;
			const watermark = [
				{ source: "poly.saved-fills+outcomes", asOf: ctx.window.end },
			];
			const windowRef = `poly:finished-divergence:${p.wallet}:${ctx.window.start}..${ctx.window.end}`;
			if (!DECLARED_FLAGSHIP_WALLETS.has(p.wallet))
				return {
					value: 0,
					unit,
					complete: false,
					reason: "metric_authority_unavailable",
					sourceWatermarks: watermark,
					evidenceRefs: [windowRef, "wallet_not_declared_flagship"],
				};
			let pairs: Awaited<ReturnType<typeof readFinishedPositionDivergence>>;
			try {
				pairs = await ctx.read(() =>
					readFinishedPositionDivergence(deps.db(), {
						walletAddress: p.wallet,
						windowStart: new Date(ctx.window.start),
						windowEnd: new Date(ctx.window.end),
					}),
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : "";
				if (!message.startsWith("divergence_")) throw error;
				return {
					value: 0,
					unit,
					complete: false,
					reason: "incomplete_or_invalid_source",
					sourceWatermarks: watermark,
					evidenceRefs: [windowRef, message],
				};
			}
			const s = summarizeFinishedDivergence(pairs);
			const evidenceRefs = [
				windowRef,
				`eligible=${s.eligibleCount},comparable=${s.comparableCount},omitted=${s.omittedCount}`,
				`omitted:${Object.entries(s.omitted)
					.map(([k, v]) => `${k}=${v}`)
					.join(",")}`,
				`exposure_usdc=${s.comparableExposureUsdc}`,
				`over_${DIVERGENCE_THRESHOLD_PP}pp=${s.overThreshold.length},min_comparable=${MIN_COMPARABLE_PAIRS}`,
			];
			const value =
				p.output === "comparable_count"
					? s.comparableCount
					: p.output === "coverage_ratio"
						? s.coverageRatio
						: p.output === "within_10pp_ratio"
							? s.withinThresholdRatio
							: p.output === "unweighted_mean_abs_gap_pp"
								? s.unweightedMeanAbsGapPp
								: s.weightedMeanAbsGapPp;
			if (value === null)
				return {
					value: 0,
					unit,
					complete: false,
					reason:
						p.output === "coverage_ratio"
							? "zero_denominator"
							: "insufficient_history",
					sourceWatermarks: watermark,
					evidenceRefs,
				};
			return {
				value,
				unit,
				complete: Number.isFinite(value),
				sourceWatermarks: watermark,
				evidenceRefs,
			};
		},
	};
}
