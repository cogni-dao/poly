// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/twin-fidelity-calculator`
 * Purpose: `poly.twin-fidelity@1` (task.1791071142 part A): how closely a paper replay of the
 *   production maker's own orders on the recorded tape reproduces its live fills. Two rows share
 *   one calculator: `twin-fill-error-7d` (`output: fill_error`) and `twin-coverage-7d`
 *   (`output: coverage`), hub atom `paper-metric-set` (c).
 * Scope: Folds only. The per-order replay records and the live-state read are injected readers
 *   (wired to Postgres by `twin-fidelity-readers.ts` in `container.ts`, task.1791071199). When no
 *   live replay rows exist for the window, `createTwinReplayReader` reports `source_absent`, so the
 *   reading is a truthful `unavailable`, never 0.
 * Invariants:
 *   - UNKNOWN_IS_NEVER_ZERO: an absent or incomplete source, too few live fills, low coverage, a
 *     changed version key, a stopped maker or an unjournaled version each refuse with a stable
 *     `detail=`; nothing returns a ratio over a partial read.
 *   - COVERAGE_DENOMINATOR_IS_EVERY_LIVE_ORDER: the replay reader returns one record per live
 *     order including excluded ones, so coverage is never computed over replayed orders only.
 *   - FIDELITY_NOT_PNL: this measures fill fidelity. Net P&L stays with `poly.algorithm-net-pnl@1`
 *     (one calculator per measure); no `serves` edge to `goal-dao-profit` is implied here.
 *   - NO_NEW_GATE: the 0.90 coverage and 30 live fill floors are the atom's own "unavailable"
 *     rules on registered rows; this module adds no cap, guard or algorithm knob.
 * Side-effects: IO through the injected readers.
 * Links: https://poly.cognidao.org/knowledge/paper-metric-set, https://poly.cognidao.org/knowledge/paper-venue-parity, https://poly.cognidao.org/knowledge/poly-algo-experiments
 * @public
 */

import { PolyAlgorithmFamilyIdSchema } from "@cogni/poly-node-contracts";
import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { z } from "zod";

export const TWIN_FIDELITY_CALCULATOR_ID = "poly.twin-fidelity@1";

/** Coverage the atom needs before a fill error is a reading (paper-metric-set (c)). */
export const TWIN_FIDELITY_MIN_COVERAGE = 0.9;
/** Live fills the atom needs before a fill error is a reading (paper-metric-set (c)). */
export const TWIN_FIDELITY_MIN_LIVE_FILLS = 30;

const SOURCE = "poly.twin-replay.v1";
const UNIT = "ratio";

export const TWIN_EXCLUSION_REASONS = [
	"no_tape",
	"tape_gap",
	"no_receipt_times",
	"cancel_unanchored",
	"open_at_end",
	"fill_incomplete",
	"version_unjournaled",
] as const;
export type TwinExclusionReason = (typeof TWIN_EXCLUSION_REASONS)[number];

/** One record per live order in the window, replayed or excluded. */
export interface TwinReplayRecord {
	readonly order_id: string;
	readonly condition_id: string;
	readonly token_id: string;
	readonly side: "BUY" | "SELL";
	readonly limit_price: number;
	readonly size_shares: number;
	readonly placed_ms: number;
	readonly cancel_ms: number | null;
	/** The version key of the live order. Null only when `version_unjournaled`. */
	readonly algorithm_id: string | null;
	readonly planner_digest: string | null;
	/** The resolved entry config hash (bug.5187), never the decision config_hash. */
	readonly config_hash: string | null;
	readonly tape_id: string | null;
	readonly tape_gap_free: boolean;
	readonly live_filled_shares: number | null;
	readonly live_fill_count: number | null;
	readonly live_fee_usdc: number | null;
	readonly live_markout_30s: number | null;
	readonly twin_filled_shares_queue_on: number | null;
	readonly twin_filled_shares_queue_off: number | null;
	readonly twin_fill_count_queue_on: number | null;
	readonly twin_fee_queue_on: number | null;
	readonly twin_markout_30s_queue_on: number | null;
	/** Opaque label owned by the replay: `take` or `rest_level_<n>`. */
	readonly order_class: string;
	readonly exclusion_reason: TwinExclusionReason | null;
}

export type TwinReplayRead =
	| { readonly status: "source_absent" }
	| {
			readonly status: "ok";
			readonly records: readonly TwinReplayRecord[];
			/** False when a page bound was hit: the read is partial. */
			readonly complete: boolean;
			readonly read_at: string;
	  };

export type TwinLiveStateRead =
	| { readonly status: "source_absent" }
	| {
			readonly status: "ok";
			/** `poly.account.own-trades.v1` rows with `order_complete` for live orders placed in the window. */
			readonly live_fill_count: number;
			/** The maker control's desiredEnabled now; null when no control row exists. */
			readonly maker_enabled: boolean | null;
			readonly complete: boolean;
	  };

export interface TwinFidelityWindow {
	readonly billingAccountId: string;
	readonly startMs: number;
	readonly endMs: number;
	/** Optional algorithm filter for `live_fill_count` and `maker_enabled`. */
	readonly algorithmId?: string;
}

export type TwinReplayReader = (
	window: TwinFidelityWindow,
	signal?: AbortSignal,
) => Promise<TwinReplayRead>;
export type TwinLiveStateReader = (
	window: TwinFidelityWindow,
	signal?: AbortSignal,
) => Promise<TwinLiveStateRead>;

/** The reader both rows use until part B ships. */
export const absentTwinReplayReader: TwinReplayReader = async () => ({
	status: "source_absent",
});
export const absentTwinLiveStateReader: TwinLiveStateReader = async () => ({
	status: "source_absent",
});

export const TWIN_FIDELITY_OUTPUTS = ["fill_error", "coverage"] as const;

export const TwinFidelityParamsSchema = z.strictObject({
	maker_billing_account_id: z.string().uuid(),
	output: z.enum(TWIN_FIDELITY_OUTPUTS),
	days: z.literal(7),
	algorithm_id: PolyAlgorithmFamilyIdSchema,
	planner_digest: z.string().min(1),
	config_hash: z.string().min(1),
});
export type TwinFidelityParams = z.infer<typeof TwinFidelityParamsSchema>;

export const TWIN_FIDELITY_BUDGET = {
	timeoutMs: 16_000,
	maxSourceCalls: 2,
	maxRows: 20_000,
	maxResponseBytes: 8 * 1024 * 1024,
} as const;

type Refusal = { reason: NonNullable<MetricSample["reason"]>; detail: string };

const refuse = (
	refusal: Refusal,
	evidenceRefs: readonly string[],
	asOf: string | null,
): MetricSample => ({
	// The engine persists an incomplete sample's value as null.
	value: 0,
	unit: UNIT,
	complete: false,
	reason: refusal.reason,
	sourceWatermarks: [{ source: SOURCE, asOf }],
	evidenceRefs: [...evidenceRefs, `detail=${refusal.detail}`],
});

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;
const text = (n: number | null): string =>
	n === null ? "n/a" : String(round6(n));

function sum<T>(rows: readonly T[], f: (r: T) => number): number {
	let s = 0;
	for (const r of rows) s += f(r);
	return s;
}

/** A replayed order: not excluded, gap-free tape, both fill sides present. */
export function isTwinReplayed(r: TwinReplayRecord): boolean {
	return (
		r.exclusion_reason === null &&
		r.tape_gap_free &&
		r.live_filled_shares !== null &&
		r.twin_filled_shares_queue_on !== null
	);
}

/** Σ abs(a − b) / Σ b over the rows, or null when Σ b is 0. */
function relativeError(
	rows: readonly TwinReplayRecord[],
	twin: (r: TwinReplayRecord) => number | null,
	live: (r: TwinReplayRecord) => number | null,
): number | null {
	let diff = 0;
	let base = 0;
	for (const r of rows) {
		const a = twin(r);
		const b = live(r);
		if (a === null || b === null) continue;
		diff += Math.abs(a - b);
		base += b;
	}
	return base > 0 ? round6(diff / base) : null;
}

/** Mean abs 30 s markout difference over the rows that carry both sides, or null. */
function markoutError(rows: readonly TwinReplayRecord[]): number | null {
	let diff = 0;
	let n = 0;
	for (const r of rows) {
		if (r.twin_markout_30s_queue_on === null || r.live_markout_30s === null)
			continue;
		diff += Math.abs(r.twin_markout_30s_queue_on - r.live_markout_30s);
		n += 1;
	}
	return n > 0 ? round6(diff / n) : null;
}

/** Evidence for a complete reading: the other bound and the other errors, per order class. */
function evidenceFor(
	records: readonly TwinReplayRecord[],
	replayed: readonly TwinReplayRecord[],
	liveFillCount: number,
): string[] {
	const excluded = new Map<string, number>();
	for (const r of records)
		if (r.exclusion_reason !== null || !isTwinReplayed(r)) {
			const key = r.exclusion_reason ?? "unreplayed";
			excluded.set(key, (excluded.get(key) ?? 0) + 1);
		}
	const classes = [...new Set(replayed.map((r) => r.order_class))].sort();
	const perClass = classes.map((c) => {
		const rows = replayed.filter((r) => r.order_class === c);
		const err = relativeError(
			rows,
			(r) => r.twin_filled_shares_queue_on,
			(r) => r.live_filled_shares,
		);
		return `class:${c}=orders:${rows.length},fill_error:${text(err)}`;
	});
	return [
		`live_orders=${records.length},replayed=${replayed.length},live_fills=${liveFillCount}`,
		`excluded:${
			[...excluded.entries()]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([k, v]) => `${k}=${v}`)
				.join(",") || "none"
		}`,
		`fill_error_queue_off=${text(
			relativeError(
				replayed,
				(r) => r.twin_filled_shares_queue_off,
				(r) => r.live_filled_shares,
			),
		)}`,
		`fill_count_error_queue_on=${text(
			relativeError(
				replayed,
				(r) => r.twin_fill_count_queue_on,
				(r) => r.live_fill_count,
			),
		)}`,
		`fee_error_queue_on=${text(
			relativeError(
				replayed,
				(r) => r.twin_fee_queue_on,
				(r) => r.live_fee_usdc,
			),
		)}`,
		`markout_30s_error_queue_on=${text(markoutError(replayed))}`,
		...perClass,
	];
}

export function createTwinFidelityCalculator(deps: {
	readonly readReplay: TwinReplayReader;
	readonly readLiveState: TwinLiveStateReader;
}): MetricCalculator {
	return {
		id: TWIN_FIDELITY_CALCULATOR_ID,
		unit: UNIT,
		unitFor: () => UNIT,
		display: "volume",
		windowSeconds: (params) =>
			TwinFidelityParamsSchema.parse(params).days * 86_400,
		paramsSchema: TwinFidelityParamsSchema,
		budget: TWIN_FIDELITY_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = TwinFidelityParamsSchema.parse(params);
			const startMs = Date.parse(ctx.window.start);
			const endMs = Date.parse(ctx.window.end);
			const window: TwinFidelityWindow = {
				billingAccountId: p.maker_billing_account_id,
				startMs,
				endMs,
				algorithmId: p.algorithm_id,
			};
			const windowRef = `window=${ctx.window.start}..${ctx.window.end},output=${p.output}`;
			const versionRef = `version_key=${p.algorithm_id}|${p.planner_digest}|${p.config_hash}`;
			const refs = [windowRef, versionRef];

			let replay: TwinReplayRead;
			let live: TwinLiveStateRead;
			try {
				replay = await ctx.read((signal) => deps.readReplay(window, signal));
				live = await ctx.read((signal) => deps.readLiveState(window, signal));
			} catch (err) {
				// A timeout or an aborted budget keeps its own engine reason.
				if (ctx.signal.aborted) throw err;
				return refuse(
					{ reason: "source_failed", detail: "reader_error" },
					refs,
					null,
				);
			}

			if (replay.status !== "ok" || live.status !== "ok")
				return refuse(
					{
						reason: "incomplete_or_invalid_source",
						detail: "source_absent",
					},
					refs,
					replay.status === "ok" ? replay.read_at : null,
				);
			const asOf = replay.read_at;
			const records = replay.records;
			if (records.length === 0)
				return refuse(
					{ reason: "zero_denominator", detail: "zero_live_orders" },
					refs,
					asOf,
				);
			if (
				!replay.complete ||
				!live.complete ||
				records.length > TWIN_FIDELITY_BUDGET.maxRows
			)
				return refuse(
					{
						reason: "incomplete_or_invalid_source",
						detail: "incomplete_read",
					},
					[...refs, `records=${records.length}`],
					asOf,
				);
			const journaled = records.filter(
				(r) => r.exclusion_reason !== "version_unjournaled",
			);
			if (journaled.length === 0)
				return refuse(
					{
						reason: "incomplete_or_invalid_source",
						detail: "version_unjournaled",
					},
					refs,
					asOf,
				);
			const changed = journaled.filter(
				(r) =>
					r.algorithm_id !== p.algorithm_id ||
					r.planner_digest !== p.planner_digest ||
					r.config_hash !== p.config_hash,
			);
			if (changed.length > 0)
				return refuse(
					{ reason: "incomplete_or_invalid_source", detail: "config_changed" },
					[...refs, `orders_with_other_version_key=${changed.length}`],
					asOf,
				);
			if (live.maker_enabled !== true)
				return refuse(
					{
						reason: "incomplete_or_invalid_source",
						detail:
							live.maker_enabled === false
								? "maker_off"
								: "maker_state_unknown",
					},
					refs,
					asOf,
				);

			const replayed = records.filter(isTwinReplayed);
			const coverage = round6(replayed.length / records.length);
			const evidence = [
				...refs,
				...evidenceFor(records, replayed, live.live_fill_count),
			];
			const done = (value: number): MetricSample => ({
				value,
				unit: UNIT,
				complete: true,
				sourceWatermarks: [{ source: SOURCE, asOf }],
				evidenceRefs: evidence,
			});

			if (p.output === "coverage") return done(coverage);

			if (coverage < TWIN_FIDELITY_MIN_COVERAGE)
				return refuse(
					{ reason: "incomplete_or_invalid_source", detail: "coverage" },
					[...evidence, `coverage=${coverage}`],
					asOf,
				);
			if (live.live_fill_count < TWIN_FIDELITY_MIN_LIVE_FILLS)
				return refuse(
					{
						reason: "incomplete_or_invalid_source",
						detail: "live_fills_lt_30",
					},
					evidence,
					asOf,
				);
			const liveShares = sum(replayed, (r) => r.live_filled_shares ?? 0);
			if (liveShares <= 0)
				return refuse(
					{ reason: "zero_denominator", detail: "zero_live_filled_shares" },
					evidence,
					asOf,
				);
			const error = sum(replayed, (r) =>
				Math.abs(
					(r.twin_filled_shares_queue_on ?? 0) - (r.live_filled_shares ?? 0),
				),
			);
			return done(round6(error / liveShares));
		},
	};
}
