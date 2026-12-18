// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/twin-calculators`
 * Purpose: The hosted production twin's KPI calculators on the twin's engine
 *   (task.1791071152, hub atoms `production-twin` and `paper-metric-set` (c), (d)):
 *   `poly.twin-version-skew@1` (hours of version skew from the follower journal) and
 *   `poly.twin-hosted-delta@1` (abs fills and net P&L delta against the public source stamp).
 * Scope: Folds and comparisons only. The journal read, the twin aggregate read and the stamp
 *   fetch are injected.
 * Invariants:
 *   - UNKNOWN_IS_NEVER_ZERO: an empty journal, a journal younger than the window, an unreadable
 *     stamp, a refused aggregate on either side, a stale stamp window, a read gap over 15 min, or
 *     source-off time in the window each refuse with a stable detail.
 *   - ONE_CALCULATOR: both sides of the delta are fields of `poly.account.algorithm-net-pnl.v1`
 *     and pass the `poly.algorithm-net-pnl@1` refusal; nothing re-derives P&L.
 *   - SIMULATED_NEVER_PROFIT: these rows carry no `serves` edge to `goal-dao-profit`.
 * Side-effects: IO through the injected readers.
 * Links: https://poly.cognidao.org/knowledge/production-twin, https://poly.cognidao.org/knowledge/paper-metric-set
 * @public
 */

import {
	PolyAlgorithmFamilyIdSchema,
	type PolyMakerTwinSettled,
} from "@cogni/poly-node-contracts";
import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { z } from "zod";
import {
	foldTwinSkew,
	twinSettledOf,
} from "@/features/algorithms/market-maker/twin";
import type { TwinJournalReader } from "../twin/journal";
import type { StampFetchResult } from "../twin/stamp-fetch";
import {
	type AlgorithmNetPnlReader,
	algorithmNetPnlRefusal,
} from "./algorithm-net-pnl-calculator";

export const TWIN_VERSION_SKEW_CALCULATOR_ID = "poly.twin-version-skew@1";
export const TWIN_HOSTED_DELTA_CALCULATOR_ID = "poly.twin-hosted-delta@1";

const HOUR_MS = 3_600_000;
/** The stamp window may end at most this long before the engine's T. */
export const TWIN_STAMP_MAX_LAG_MS = 2 * HOUR_MS;
/** Both settled reads must be this close together (the stamp caches 10 min). */
export const TWIN_COHORT_MAX_GAP_MS = 15 * 60_000;

type Refusal = { reason: NonNullable<MetricSample["reason"]>; detail: string };

const refuse = (
	unit: string,
	refusal: Refusal,
	evidenceRefs: readonly string[],
	source: string,
	asOf: string | null,
): MetricSample => ({
	// The engine persists an incomplete sample's value as null.
	value: 0,
	unit,
	complete: false,
	reason: refusal.reason,
	sourceWatermarks: [{ source, asOf }],
	evidenceRefs: [...evidenceRefs, `detail=${refusal.detail}`],
});

const hours = (ms: number): number => Math.round((ms / HOUR_MS) * 1000) / 1000;

function byReasonText(byReasonMs: Readonly<Record<string, number>>): string {
	const parts = Object.entries(byReasonMs)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([k, v]) => `${k}=${hours(v)}`);
	return parts.length ? parts.join(",") : "none";
}

export const TwinVersionSkewParamsSchema = z.strictObject({
	algorithm_id: PolyAlgorithmFamilyIdSchema,
	twin_billing_account_id: z.string().uuid(),
	days: z.number().int().min(1).max(30),
});

export function createTwinVersionSkewCalculator(deps: {
	readonly environment: string;
	readonly readJournal: TwinJournalReader;
}): MetricCalculator {
	const SOURCE = "poly_twin_version_states";
	return {
		id: TWIN_VERSION_SKEW_CALCULATOR_ID,
		unit: "hours",
		display: "volume",
		windowSeconds: (params) =>
			TwinVersionSkewParamsSchema.parse(params).days * 86_400,
		paramsSchema: TwinVersionSkewParamsSchema,
		budget: {
			timeoutMs: 8_000,
			maxSourceCalls: 1,
			maxRows: 20_000,
			maxResponseBytes: 1024 * 1024,
		},
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = TwinVersionSkewParamsSchema.parse(params);
			const startMs = Date.parse(ctx.window.start);
			const endMs = Date.parse(ctx.window.end);
			const windowRef = `${SOURCE}:${deps.environment}:${ctx.window.start}..${ctx.window.end}`;
			const journal = await ctx.read(() =>
				deps.readJournal({
					billingAccountId: p.twin_billing_account_id,
					environment: deps.environment,
					algorithmId: p.algorithm_id,
					startMs,
					endMs,
				}),
			);
			if (journal.firstStartedAtMs === null)
				return refuse(
					"hours",
					{ reason: "history_unavailable", detail: "no_journal" },
					[windowRef],
					SOURCE,
					null,
				);
			const first = new Date(journal.firstStartedAtMs).toISOString();
			if (journal.firstStartedAtMs > startMs)
				return refuse(
					"hours",
					{ reason: "insufficient_history", detail: `journal_epoch=${first}` },
					[windowRef],
					SOURCE,
					null,
				);
			const fold = foldTwinSkew(journal.rows, { startMs, endMs });
			const lastSeen = journal.rows.reduce(
				(m, r) => Math.max(m, r.lastSeenAt),
				0,
			);
			return {
				value: hours(fold.skewMs),
				unit: "hours",
				complete: true,
				sourceWatermarks: [
					{
						source: SOURCE,
						asOf: lastSeen ? new Date(lastSeen).toISOString() : null,
					},
				],
				evidenceRefs: [
					windowRef,
					`skew_h=${hours(fold.skewMs)},match_h=${hours(fold.matchMs)},source_off_h=${hours(fold.sourceOffMs)},uncovered_h=${hours(fold.uncoveredMs)}`,
					`by_reason_h:${byReasonText(fold.byReasonMs)}`,
					`journal_epoch=${first},rows=${journal.rows.length}`,
				],
			};
		},
	};
}

const DELTA_OUTPUTS = {
	fills_abs_delta: "fills",
	net_pnl_abs_delta: "usdc",
} as const;
type DeltaOutput = keyof typeof DELTA_OUTPUTS;

export const TwinHostedDeltaParamsSchema = z.strictObject({
	algorithm_id: PolyAlgorithmFamilyIdSchema,
	twin_billing_account_id: z.string().uuid(),
	output: z.enum(Object.keys(DELTA_OUTPUTS) as [DeltaOutput, ...DeltaOutput[]]),
});

/** Pure: a stamp window is exactly 7 days and ends on a whole UTC hour. */
export function isTwinStampWindow(window: {
	readonly window_start: string;
	readonly window_end: string;
}): boolean {
	const start = Date.parse(window.window_start);
	const end = Date.parse(window.window_end);
	return (
		Number.isFinite(start) &&
		Number.isFinite(end) &&
		end - start === 7 * 24 * HOUR_MS &&
		end % HOUR_MS === 0
	);
}

/** Pure: compare one output of the two settled sides, or the refusal that applies. */
export function compareTwinSettled(input: {
	readonly output: DeltaOutput;
	readonly source: PolyMakerTwinSettled;
	readonly twin: PolyMakerTwinSettled;
	readonly engineEndMs: number;
	readonly sourceOffMs: number;
}):
	| { readonly status: "ok"; readonly value: number; readonly signed: number }
	| { readonly status: "refused"; readonly refusal: Refusal } {
	const { source, twin, output } = input;
	if (!isTwinStampWindow(source))
		return {
			status: "refused",
			refusal: {
				reason: "incomplete_or_invalid_source",
				detail: "stamp_window_invalid",
			},
		};
	if (input.engineEndMs - Date.parse(source.window_end) > TWIN_STAMP_MAX_LAG_MS)
		return {
			status: "refused",
			refusal: { reason: "history_unavailable", detail: "stamp_window_stale" },
		};
	if (
		Math.abs(Date.parse(twin.read_at) - Date.parse(source.read_at)) >
		TWIN_COHORT_MAX_GAP_MS
	)
		return {
			status: "refused",
			refusal: {
				reason: "incomplete_or_invalid_source",
				detail: "cohort_skew",
			},
		};
	if (input.sourceOffMs > 0)
		return {
			status: "refused",
			refusal: {
				reason: "incomplete_or_invalid_source",
				detail: "source_off_in_window",
			},
		};
	const netOutput = output === "fills_abs_delta" ? "fills_count" : "net_pnl";
	for (const [side, s] of [
		["source", source],
		["twin", twin],
	] as const) {
		const r = algorithmNetPnlRefusal(netOutput, { modes: s.modes, settled: s });
		if (r)
			return {
				status: "refused",
				refusal: { reason: r.reason, detail: `${side}:${r.detail}` },
			};
	}
	const a =
		output === "fills_abs_delta" ? twin.fills : (twin.net_pnl_usdc as number);
	const b =
		output === "fills_abs_delta"
			? source.fills
			: (source.net_pnl_usdc as number);
	const signed = Math.round((a - b) * 1e6) / 1e6;
	return { status: "ok", value: Math.abs(signed), signed };
}

export function createTwinHostedDeltaCalculator(deps: {
	readonly environment: string;
	readonly sourceEnvironment: string;
	/** Fetch the source stamp with its settled part (`?settled=1`). */
	readonly fetchStamp: () => Promise<StampFetchResult>;
	readonly readTwin: AlgorithmNetPnlReader;
	readonly readJournal: TwinJournalReader;
}): MetricCalculator {
	const SOURCE = "poly.maker.twin-source.v1";
	return {
		id: TWIN_HOSTED_DELTA_CALCULATOR_ID,
		unit: "usdc",
		unitFor: (params) =>
			DELTA_OUTPUTS[TwinHostedDeltaParamsSchema.parse(params).output],
		display: "volume",
		windowSeconds: () => 7 * 86_400,
		paramsSchema: TwinHostedDeltaParamsSchema,
		budget: {
			timeoutMs: 16_000,
			maxSourceCalls: 3,
			maxRows: 20_000,
			maxResponseBytes: 1024 * 1024,
		},
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = TwinHostedDeltaParamsSchema.parse(params);
			const unit = DELTA_OUTPUTS[p.output];
			const engineRef = `engine_window=${ctx.window.start}..${ctx.window.end}`;
			const stamp = await ctx.read(() => deps.fetchStamp());
			if (stamp.status !== "ok")
				return refuse(
					unit,
					{ reason: "source_failed", detail: stamp.reason },
					[engineRef, `source_environment=${deps.sourceEnvironment}`],
					SOURCE,
					null,
				);
			const source = stamp.stamp.settled;
			if (!source)
				return refuse(
					unit,
					{
						reason: "source_failed",
						detail: `source_settled:${stamp.stamp.settled_reason ?? "unavailable"}`,
					},
					[engineRef],
					SOURCE,
					null,
				);
			const stampRef = `stamp_window=${source.window_start}..${source.window_end},source_read_at=${source.read_at},source_outcomes_as_of=${source.outcomes_as_of ?? "none"}`;
			// Never let a stamp choose an arbitrary window for the twin read.
			if (!isTwinStampWindow(source))
				return refuse(
					unit,
					{
						reason: "incomplete_or_invalid_source",
						detail: "stamp_window_invalid",
					},
					[engineRef, stampRef],
					SOURCE,
					source.read_at,
				);
			const twinRead = await ctx.read(() =>
				deps.readTwin({
					billingAccountId: p.twin_billing_account_id,
					algorithmId: p.algorithm_id,
					windowStart: source.window_start,
					windowEnd: source.window_end,
				}),
			);
			if (twinRead.status === "authority_unavailable")
				return refuse(
					unit,
					{
						reason: "metric_authority_unavailable",
						detail: "twin:no_account_read_grant",
					},
					[engineRef, stampRef],
					SOURCE,
					source.read_at,
				);
			if (twinRead.status === "timeout")
				return refuse(
					unit,
					{ reason: "source_timeout", detail: "twin:statement_timeout" },
					[engineRef, stampRef],
					SOURCE,
					source.read_at,
				);
			if (twinRead.status !== "ok")
				throw new Error("twin_hosted_delta_twin_read_failed");
			const twin = twinSettledOf(twinRead.aggregate);
			const journal = await ctx.read(() =>
				deps.readJournal({
					billingAccountId: p.twin_billing_account_id,
					environment: deps.environment,
					algorithmId: p.algorithm_id,
					startMs: Date.parse(source.window_start),
					endMs: Date.parse(source.window_end),
				}),
			);
			const fold = foldTwinSkew(journal.rows, {
				startMs: Date.parse(source.window_start),
				endMs: Date.parse(source.window_end),
			});
			const evidenceRefs = [
				engineRef,
				stampRef,
				`twin_read_at=${twin.read_at},twin_outcomes_as_of=${twin.outcomes_as_of ?? "none"}`,
				`source:markets=${source.markets},fills=${source.fills},net_pnl=${source.net_pnl_usdc ?? "null"},modes=${source.modes.join("|") || "none"}`,
				`twin:markets=${twin.markets},fills=${twin.fills},net_pnl=${twin.net_pnl_usdc ?? "null"},modes=${twin.modes.join("|") || "none"}`,
				`version:source_state=${stamp.stamp.version.state},source_reason=${stamp.stamp.version.reason ?? "none"},skew_h=${hours(fold.skewMs)},source_off_h=${hours(fold.sourceOffMs)},by_reason_h:${byReasonText(fold.byReasonMs)}`,
			];
			const compared = compareTwinSettled({
				output: p.output,
				source,
				twin,
				engineEndMs: Date.parse(ctx.window.end),
				sourceOffMs: fold.sourceOffMs,
			});
			if (compared.status === "refused")
				return refuse(
					unit,
					compared.refusal,
					evidenceRefs,
					SOURCE,
					source.read_at,
				);
			return {
				value: compared.value,
				unit,
				complete: true,
				sourceWatermarks: [
					{ source: SOURCE, asOf: source.read_at },
					{ source: "poly_copy_trade_fills", asOf: twin.read_at },
				],
				evidenceRefs: [...evidenceRefs, `signed_delta=${compared.signed}`],
			};
		},
	};
}
