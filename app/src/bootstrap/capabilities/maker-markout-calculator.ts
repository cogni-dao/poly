// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/maker-markout-calculator`
 * Purpose: The node calculator `poly.maker-markout@1` (task.1791071207): the 60 s or 5 min tape markout of one
 *   maker account's own BUY fills, over the 30 minutes ending 5 minutes before the read, with the number of
 *   fills and of events behind it. A mechanism reading that sits beside net per settled market and never
 *   replaces it (quant-proof-checklist step 8).
 * Scope: No venue call and no database call here. An injected reader returns saved fills and the public tape,
 *   read outside any transaction; the arithmetic is `computeMakerMarkout` (one calculator).
 * Invariants:
 *   - ONE_CALCULATOR: every value comes from `computeMakerMarkout`; this file selects an output and maps refusals.
 *   - WINDOW: the engine window is 35 minutes; fills count in its first 30, and the tape is read to the window end,
 *     so the 5 min mark of the last counted fill still lands inside the read window.
 *   - CONFIG_PINNED: two entry config hashes among the counted fills refuse with `config_changed:<count>`; a
 *     fill with no hash refuses with `config_hash_unknown:<count>`. Never a blended reading.
 *   - UNKNOWN_IS_UNAVAILABLE: a truncated tape, no fill with a tape sample, or a missing read grant refuses with a
 *     stable detail. Never a 0 reading for unknown.
 *   - EVENT_CLUSTERED: evidence carries the event-clustered standard error and t beside n.
 * Side-effects: IO (through the injected reader)
 * Links: https://poly.cognidao.org/knowledge/quant-proof-checklist, work/items/task.1791071207, work/items/story.5055
 * @public
 */

import { PolyAlgorithmFamilyIdSchema } from "@cogni/poly-node-contracts";
import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { z } from "zod";
import {
	computeMakerMarkout,
	type MarkoutFill,
	type MarkoutTradePrint,
} from "@/features/algorithms/market-maker/maker-markout";

export const MAKER_MARKOUT_CALCULATOR_ID = "poly.maker-markout@1";

/** Fills count in the first 30 minutes of the 35-minute engine window. */
export const MAKER_MARKOUT_COUNT_WINDOW_MS = 30 * 60_000;
export const MAKER_MARKOUT_LAG_MS = 5 * 60_000;
const ENGINE_WINDOW_SECONDS =
	(MAKER_MARKOUT_COUNT_WINDOW_MS + MAKER_MARKOUT_LAG_MS) / 1_000;

export const MAKER_MARKOUT_BUDGET = {
	timeoutMs: 20_000,
	maxSourceCalls: 1,
	maxRows: 5_000,
	maxResponseBytes: 8 * 1024 * 1024,
} as const;

const OUTPUTS = {
	mean_cents: { unit: "cents_per_share", display: "volume" },
	samples: { unit: "fills", display: "volume" },
	events: { unit: "events", display: "volume" },
} as const;
export type MakerMarkoutOutput = keyof typeof OUTPUTS;

export const MakerMarkoutParamsSchema = z.strictObject({
	algorithm_id: PolyAlgorithmFamilyIdSchema,
	billing_account_id: z.string().uuid(),
	horizon_s: z.union([z.literal(60), z.literal(300)]),
	output: z.enum(
		Object.keys(OUTPUTS) as [MakerMarkoutOutput, ...MakerMarkoutOutput[]],
	),
});
export type MakerMarkoutParams = z.infer<typeof MakerMarkoutParamsSchema>;

export interface MakerMarkoutSavedFill extends MarkoutFill {
	/** The entry config hash stamped on the order that produced this fill. */
	readonly configHash: string | null;
}

export interface MakerMarkoutRequest {
	readonly billingAccountId: string;
	readonly algorithmId: string;
	/** Fills in `[sinceMs, untilMs)`; the tape runs to `untilMs`. */
	readonly sinceMs: number;
	readonly untilMs: number;
}

export type MakerMarkoutReadResult =
	| {
			status: "ok";
			fills: readonly MakerMarkoutSavedFill[];
			tradesByCondition: ReadonlyMap<string, readonly MarkoutTradePrint[]>;
			truncatedTradeConditions: ReadonlySet<string>;
			/** Conditions whose fills are mixed with another actor's and so unreadable. */
			contaminatedConditions?: ReadonlySet<string>;
			readAtMs: number;
	  }
	/** No grant (or no such account) for `node-ai`: the owner must enable it. */
	| { status: "authority_unavailable" }
	| { status: "failed" }
	| { status: "timeout" };

export type MakerMarkoutReader = (
	request: MakerMarkoutRequest,
) => Promise<MakerMarkoutReadResult>;

const SOURCE = "poly_copy_trade_fills+polymarket_data_api_trades";

const round = (x: number, dp: number) => Number(x.toFixed(dp));

export function createMakerMarkoutCalculator(deps: {
	read: MakerMarkoutReader;
}): MetricCalculator {
	const shape = (params: unknown) =>
		OUTPUTS[MakerMarkoutParamsSchema.parse(params).output];
	return {
		id: MAKER_MARKOUT_CALCULATOR_ID,
		unit: "cents_per_share",
		unitFor: (params) => shape(params).unit,
		display: "volume",
		displayFor: (params) => shape(params).display,
		windowSeconds: () => ENGINE_WINDOW_SECONDS,
		paramsSchema: MakerMarkoutParamsSchema,
		budget: MAKER_MARKOUT_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = MakerMarkoutParamsSchema.parse(params);
			const unit = OUTPUTS[p.output].unit;
			const endMs = Date.parse(ctx.window.end);
			const untilMs = endMs - MAKER_MARKOUT_LAG_MS;
			const sinceMs = untilMs - MAKER_MARKOUT_COUNT_WINDOW_MS;
			const windowRef = `${SOURCE}:${p.algorithm_id}:${new Date(sinceMs).toISOString()}..${new Date(untilMs).toISOString()},horizon=${p.horizon_s}s`;
			const unavailable = (
				reason: NonNullable<MetricSample["reason"]>,
				detail: string,
				evidenceRefs: string[],
				asOf: string | null,
			): MetricSample => ({
				// The engine persists an incomplete sample's value as null.
				value: 0,
				unit,
				complete: false,
				reason,
				sourceWatermarks: [{ source: SOURCE, asOf }],
				evidenceRefs: [...evidenceRefs, `detail=${detail}`],
			});

			const result = await ctx.read(() =>
				deps.read({
					billingAccountId: p.billing_account_id,
					algorithmId: p.algorithm_id,
					sinceMs,
					untilMs,
				}),
			);
			if (result.status === "timeout")
				return unavailable("source_timeout", "read_timeout", [windowRef], null);
			if (result.status === "failed")
				throw new Error("maker_markout_read_failed");
			if (result.status === "authority_unavailable") {
				return unavailable(
					"metric_authority_unavailable",
					"no_account_read_grant",
					[windowRef],
					null,
				);
			}

			const asOf = new Date(result.readAtMs).toISOString();
			const buys = result.fills.filter(
				(f) =>
					f.side.toUpperCase() === "BUY" &&
					f.timestampMs !== undefined &&
					f.timestampMs >= sinceMs &&
					f.timestampMs < untilMs,
			);
			const hashes = new Set<string>();
			let unhashed = 0;
			for (const f of buys) {
				if (f.configHash) hashes.add(f.configHash);
				else unhashed += 1;
			}
			const horizonMs = p.horizon_s * 1_000;
			const evidenceBase = [
				windowRef,
				`buys=${buys.length},config_hashes=${hashes.size}`,
			];
			if (unhashed > 0)
				return unavailable(
					"incomplete_or_invalid_source",
					`config_hash_unknown:${unhashed}`,
					evidenceBase,
					asOf,
				);
			if (hashes.size > 1)
				return unavailable(
					"incomplete_or_invalid_source",
					`config_changed:${hashes.size}`,
					evidenceBase,
					asOf,
				);

			const { byHorizon, partial } = computeMakerMarkout({
				fills: buys,
				sinceMs,
				untilMs,
				tapeEndMs: endMs,
				horizonsMs: [horizonMs],
				...(result.contaminatedConditions
					? { contaminated: result.contaminatedConditions }
					: {}),
				tradesByCondition: result.tradesByCondition,
				truncatedTradeConditions: result.truncatedTradeConditions,
			});
			const h = byHorizon[horizonMs];
			const evidenceRefs = [
				...evidenceBase,
				`markout:n=${h?.n ?? 0},events=${h?.events ?? 0},no_sample=${h?.noSample ?? 0},after_window=${h?.skippedAfterWindow ?? 0}`,
				`stats:mean_c=${h?.mean == null ? "none" : round(h.mean * 100, 4)},se_event_c=${h?.seEvent == null ? "none" : round(h.seEvent * 100, 4)},t_event=${h?.tEvent == null ? "none" : round(h.tEvent, 3)},t_fill=${h?.tStat == null ? "none" : round(h.tStat, 3)}`,
				"basis=public_tape_descriptive,never_proof",
			];
			if (partial)
				return unavailable(
					"incomplete_or_invalid_source",
					"tape_truncated",
					evidenceRefs,
					asOf,
				);
			if (!h || h.n === 0 || h.mean === null)
				return unavailable(
					"zero_denominator",
					"no_markout_samples",
					evidenceRefs,
					asOf,
				);
			const value =
				p.output === "mean_cents"
					? h.mean * 100
					: p.output === "samples"
						? h.n
						: h.events;
			return {
				value,
				unit,
				complete: true,
				sourceWatermarks: [{ source: SOURCE, asOf }],
				evidenceRefs,
			};
		},
	};
}
