// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/market-delta-calculator`
 * Purpose: The node calculator `poly.market-delta@2` of the market-level return gap between ONE declared
 *   Cogni wallet and its copy target over markets that finished in the last N days, plus the follow rate
 *   and the fees (story.5031, design atom `market-delta-contract`). It is a client of the saved-rows
 *   capability, in percent.
 * Scope: No Data API call. It reads the SQL aggregate of `poly.account.market-deltas.v1` through an
 *   injected reader (production: `node-ai` over the app role, `market-delta-node-ai-reader.ts`).
 * Invariants:
 *   - ONE_CALCULATOR: every value is a field of the capability aggregate over saved rows; this file
 *     computes no return, gap, share or fee.
 *   - METRIC_READS_NEED_A_GRANT: no owner grant to `node-ai` gives `metric_authority_unavailable`.
 *   - UNKNOWN_IS_UNAVAILABLE: a newest complete run older than 90 minutes (or never run) gives
 *     `incomplete_or_invalid_source`; an undefined share gives `zero_denominator`; a median below 20
 *     comparable markets gives `insufficient_history`. Never a 0 reading.
 *   - PERCENT_UNITS: shares, gaps and the fee share are in %, fees in USDC.
 * Side-effects: IO (app-role DB reads)
 * Links: https://poly.cognidao.org/knowledge/market-delta-contract, https://poly.cognidao.org/work/items/story.5031
 * @public
 */

import {
	type MetricCalculator,
	type MetricSample,
	parseStoredMetricSpec,
} from "@cogni-dao/metrics";
import { z } from "zod";
import type {
	MarketDeltaAggregateReader,
	MarketDeltaAggregateResult,
} from "./market-delta-node-ai-reader";

export const MARKET_DELTA_V2_CALCULATOR_ID = "poly.market-delta@2";

export const MARKET_DELTA_V2_BUDGET = {
	timeoutMs: 20_000,
	maxSourceCalls: 2,
	maxRows: 10,
	maxResponseBytes: 256 * 1024,
} as const;

const OUTPUTS_V2 = {
	within_threshold_share: { unit: "%", display: "progress" },
	within_threshold_share_of_comparable: { unit: "%", display: "progress" },
	follow_rate: { unit: "%", display: "progress" },
	median_abs_gap: { unit: "%", display: "volume" },
	fee_share: { unit: "%", display: "volume" },
	fees_usdc: { unit: "usdc", display: "volume" },
	eligible_markets: { unit: "markets", display: "volume" },
	comparable_markets: { unit: "markets", display: "volume" },
} as const;
type OutputV2 = keyof typeof OUTPUTS_V2;

const address = z.string().regex(/^0x[0-9a-f]{40}$/, "lowercase 0x-prefixed address");
export const MarketDeltaV2ParamsSchema = z.strictObject({
	wallet: address,
	target: address,
	days: z.number().int().min(1).max(30),
	output: z.enum(Object.keys(OUTPUTS_V2) as [OutputV2, ...OutputV2[]]),
	/** Faithful-market bound for the two within-threshold shares, in percent. */
	threshold_pct: z.number().min(0.1).max(100).optional(),
});

/** The outputs of one definition set share one capability call per window. */
const AGGREGATE_CACHE_TTL_MS = 2 * 60_000;
const SOURCE_V2 = "poly_market_delta_rows";

export function createMarketDeltaV2Calculator(deps: {
	read: MarketDeltaAggregateReader;
}): MetricCalculator {
	const cache = new Map<
		string,
		{ at: number; result: Promise<MarketDeltaAggregateResult> }
	>();
	const shape = (params: unknown) =>
		OUTPUTS_V2[MarketDeltaV2ParamsSchema.parse(params).output];
	return {
		id: MARKET_DELTA_V2_CALCULATOR_ID,
		unit: "%",
		unitFor: (params) => shape(params).unit,
		display: "progress",
		displayFor: (params) => shape(params).display,
		windowSeconds: (params) => MarketDeltaV2ParamsSchema.parse(params).days * 86_400,
		paramsSchema: MarketDeltaV2ParamsSchema,
		budget: MARKET_DELTA_V2_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = MarketDeltaV2ParamsSchema.parse(params);
			const unit = OUTPUTS_V2[p.output].unit;
			const thresholdPct = p.threshold_pct ?? MARKET_DELTA_THRESHOLD_PCT_V2;
			const windowRef = `poly_market_delta_rows:v2:${p.wallet}~${p.target}:${ctx.window.start}..${ctx.window.end}`;
			const unavailable = (
				reason: NonNullable<MetricSample["reason"]>,
				evidenceRefs: string[],
				asOf: string | null = ctx.window.end,
			): MetricSample => ({
				value: 0,
				unit,
				complete: false,
				reason,
				sourceWatermarks: [{ source: SOURCE_V2, asOf }],
				evidenceRefs,
			});

			const key = `${p.wallet}:${p.target}:${ctx.window.start}:${ctx.window.end}:${thresholdPct}`;
			const cached = cache.get(key);
			const pending =
				cached && Date.now() - cached.at < AGGREGATE_CACHE_TTL_MS
					? cached.result
					: ctx.read(() =>
							deps.read({
								wallet: p.wallet,
								target: p.target,
								windowStart: ctx.window.start,
								windowEnd: ctx.window.end,
								thresholdPct,
							}),
						);
			if (pending !== cached?.result) {
				cache.set(key, { at: Date.now(), result: pending });
				pending.catch(() => cache.delete(key));
			}
			const result = await pending;
			if (result.status === "failed") throw new Error("market_delta_read_failed");
			if (result.status === "authority_unavailable") {
				return unavailable("metric_authority_unavailable", [windowRef, "no_account_read_grant"]);
			}

			const { aggregate: a, freshness } = result;
			const runRefs = freshness.runs.map((run) => `run:${run.run_id}`);
			const evidenceRefs = [
				windowRef,
				...runRefs,
				`markets:eligible=${a.eligible_markets},comparable=${a.comparable_markets}`,
				`threshold_pct=${a.threshold_pct},min_comparable=${a.min_comparable},mean_abs_gap_pct=${a.mean_abs_gap_pct ?? "unavailable"}`,
				`freshness=${freshness.status},age_seconds=${freshness.age_seconds ?? "none"}`,
			];
			const oldestRun =
				freshness.runs.map((run) => run.ended_at).sort()[0] ?? null;
			// The newest complete run is too old (or a wallet never ran): rows are not current.
			if (freshness.status !== "fresh") {
				return unavailable("incomplete_or_invalid_source", evidenceRefs, oldestRun);
			}
			const values: Record<OutputV2, number | null> = {
				within_threshold_share: a.within_threshold_share_pct,
				within_threshold_share_of_comparable: a.within_threshold_share_of_comparable_pct,
				follow_rate: a.follow_rate_pct,
				median_abs_gap: a.median_abs_gap_pct,
				fee_share: a.fee_share_pct,
				fees_usdc: a.eligible_markets > 0 ? a.our_fees_usdc : null,
				eligible_markets: a.eligible_markets,
				comparable_markets: a.comparable_markets,
			};
			const value = values[p.output];
			if (value === null || !Number.isFinite(value)) {
				return unavailable(
					p.output === "median_abs_gap" && a.eligible_markets > 0
						? "insufficient_history"
						: "zero_denominator",
					evidenceRefs,
					oldestRun,
				);
			}
			return {
				value,
				unit,
				complete: true,
				sourceWatermarks: [{ source: SOURCE_V2, asOf: oldestRun }],
				evidenceRefs,
			};
		},
	};
}

/** The default faithful-market bound of @2, in percent; equals the capability default. */
const MARKET_DELTA_THRESHOLD_PCT_V2 = 10;

/** One (our wallet, target) pair a registered `poly.market-delta@2` definition reads. */
export interface MarketDeltaDeclaredPair {
	readonly ourWallet: string;
	readonly targetWallet: string;
	/** Ids of the definitions that declare this pair, sorted. */
	readonly metricIds: readonly string[];
}

/**
 * bug.5137 — the pairs the registered market-delta KPIs read, so the hourly writer refreshes
 * exactly what they measure. Only `poly.market-delta@2` specs whose params pass the calculator's
 * own schema count; any other spec is ignored. Pure.
 */
export function marketDeltaPairsFromDefinitions(
	definitions: readonly {
		readonly id: string;
		readonly spec: { readonly calculatorId: string; readonly params: unknown };
	}[],
): MarketDeltaDeclaredPair[] {
	const byKey = new Map<string, { ourWallet: string; targetWallet: string; ids: Set<string> }>();
	for (const d of definitions) {
		if (d.spec.calculatorId !== MARKET_DELTA_V2_CALCULATOR_ID) continue;
		const parsed = MarketDeltaV2ParamsSchema.safeParse(d.spec.params);
		if (!parsed.success) continue;
		const key = `${parsed.data.wallet}|${parsed.data.target}`;
		const entry = byKey.get(key) ?? {
			ourWallet: parsed.data.wallet,
			targetWallet: parsed.data.target,
			ids: new Set<string>(),
		};
		entry.ids.add(d.id);
		byKey.set(key, entry);
	}
	return [...byKey.values()]
		.map((e) => ({
			ourWallet: e.ourWallet,
			targetWallet: e.targetWallet,
			metricIds: [...e.ids].sort(),
		}))
		.sort((a, b) =>
			`${a.ourWallet}|${a.targetWallet}`.localeCompare(`${b.ourWallet}|${b.targetWallet}`),
		);
}

/** Rows read for declared pairs; more means the read is incomplete and refuses. */
export const MARKET_DELTA_SPEC_ROW_CAP = 500;

/** A failed declared-pairs read, with a stable reason code for the writer's log. */
export class MarketDeltaDeclaredPairsError extends Error {
	constructor(
		readonly code:
			| "metrics_unavailable"
			| "metric_definitions_row_cap"
			| "doltgres_error",
	) {
		super(code);
		this.name = "MarketDeltaDeclaredPairsError";
	}
}

/**
 * bug.5137 — the declared pairs from ONE definitions-only read of the knowledge store: no metric
 * view, observation or history read. An hourly Doltgres read on the writer's tick
 * (poly-runtime-budgets rule 2: bounded, one statement). A row whose stored spec fails the
 * package parser is skipped, as the metrics service skips it.
 */
export function createMarketDeltaDeclaredPairsReader(
	sql: { unsafe(query: string): PromiseLike<readonly Record<string, unknown>[]> } | undefined,
): () => Promise<MarketDeltaDeclaredPair[]> {
	return async () => {
		if (!sql) throw new MarketDeltaDeclaredPairsError("metrics_unavailable");
		let rows: readonly Record<string, unknown>[];
		try {
			rows = await sql.unsafe(
				`SELECT id, metric_spec FROM knowledge WHERE metric_spec IS NOT NULL AND status <> 'deprecated' ORDER BY id LIMIT ${MARKET_DELTA_SPEC_ROW_CAP + 1}`,
			);
		} catch {
			throw new MarketDeltaDeclaredPairsError("doltgres_error");
		}
		if (rows.length > MARKET_DELTA_SPEC_ROW_CAP)
			throw new MarketDeltaDeclaredPairsError("metric_definitions_row_cap");
		const definitions: { id: string; spec: { calculatorId: string; params: unknown } }[] = [];
		for (const row of rows) {
			try {
				const raw =
					typeof row.metric_spec === "string"
						? JSON.parse(row.metric_spec)
						: row.metric_spec;
				definitions.push({ id: String(row.id), spec: parseStoredMetricSpec(raw).spec });
			} catch {
				// Unparseable stored spec: the metrics service skips it too.
			}
		}
		return marketDeltaPairsFromDefinitions(definitions);
	};
}

