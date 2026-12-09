// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/_components/markets-table/DeltaDistribution`
 * Purpose: The |Δ| histogram and stats of the Closed markets view. It PLOTS the SQL aggregate
 *   of `poly.account.market-deltas.v1` (`width_bucket` counts, median, mean, the two
 *   within-threshold shares, the follow rate) over every finished market of the interval.
 * Scope: Pure client component. No fetch, no binning, no median: every figure is read from
 *   the saved rows' aggregate (story.5031, design atom `market-delta-contract` section 3).
 * Invariants:
 *   - AGGREGATE_NOT_PREVIEW: the chart never sees a page of rows or the 30-position preview
 *     (bug.5073). Its counts equal the KPI reading of the same run.
 *   - ABS_GAP_IS_THE_MEASURE: bins are by |gap|; no colour, filter or rank by sign.
 *   - UNKNOWN_IS_UNAVAILABLE: a statistic the aggregate reports as null (fewer than 20
 *     comparable markets, no eligible market) renders "—", never 0.
 *   - ALWAYS_VISIBLE: the chart frame stays mounted for an empty or loading interval.
 * Side-effects: none
 * @public
 */

"use client";

import type {
	PolyAccountMarketDeltasResponse,
	PolyMarketDeltasAggregate,
} from "@cogni/poly-node-contracts";
import type { ReactElement } from "react";
import { Bar, BarChart, CartesianGrid, Cell, XAxis, YAxis } from "recharts";

// eslint-disable-next-line no-restricted-imports -- pre-existing vendor import in app/, predates the kit-wrapper rule; tracked as follow-up
import {
	type ChartConfig,
	ChartContainer,
	ChartTooltip,
	ChartTooltipContent,
} from "@/components/vendor/shadcn/chart";

// Green → amber → red gradient by bin index (the aggregate's 7 `width_bucket` bins). Hard-coded
// hex (not theme tokens) so the gradient survives dark/light mode. Colour follows the SIZE of
// the miss, never the sign of the gap.
const BIN_COLORS = [
	"#22c55e",
	"#84cc16",
	"#eab308",
	"#f97316",
	"#ef4444",
	"#dc2626",
	"#991b1b",
] as const;

const CHART_CONFIG: ChartConfig = {
	count: {
		label: "Markets",
		color: "var(--chart-1)",
	},
};

// Class strings extracted to consts so prettier-plugin-tailwindcss leaves
// them alone and biome's useSortedClasses can settle on a single ordering.
const CONTAINER_CLASS =
	"space-y-2 rounded-md border border-border/60 bg-card/40 p-3";
const HEADER_ROW_CLASS =
	"flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1";
const HEADER_LEFT_CLASS = "flex items-baseline gap-2";
const TITLE_CLASS =
	"font-semibold text-foreground text-xs uppercase tracking-wider";
const HEADER_META_CLASS = "text-muted-foreground text-xs";
const STATS_ROW_CLASS =
	"flex flex-wrap gap-x-3 font-mono text-muted-foreground text-xs tabular-nums";
const STAT_VALUE_CLASS = "text-foreground";
const CHART_WRAPPER_CLASS = "aspect-auto h-24 w-full";

export function formatPct(value: number | null | undefined): string {
	return value === null || value === undefined ? "—" : `${value.toFixed(1)}%`;
}

/**
 * The honest coverage note: CLOSED history reaches back `closedCoverageDays` only. A window that
 * starts earlier (or has no start) gets the note; a window inside it gets none.
 */
export function closedHistoryNote(
	window: { start: string | null; end: string },
	closedCoverageDays: number,
): string | null {
	const insideCoverage =
		window.start !== null &&
		Date.parse(window.end) - Date.parse(window.start) <=
			closedCoverageDays * 86_400_000;
	return insideCoverage
		? null
		: `Closed history covers ${closedCoverageDays} days`;
}

export type DeltaDistributionProps = {
	/** The SQL aggregate over every finished market of the interval; null while loading. */
	aggregate: PolyMarketDeltasAggregate | null | undefined;
	freshness?: PolyAccountMarketDeltasResponse["freshness"] | undefined;
	/** Set when the window reaches past the CLOSED walk window (`closedHistoryNote`). */
	closedHistoryNote?: string | null | undefined;
	/** Right-side caption, e.g. the interval. */
	subtitle: string;
};

export function DeltaDistribution({
	aggregate,
	freshness,
	closedHistoryNote: coverageNote,
	subtitle,
}: DeltaDistributionProps): ReactElement {
	const bars = (aggregate?.histogram ?? []).map((bin, index) => ({
		bin: bin.label,
		count: bin.count,
		fill: BIN_COLORS[index] ?? BIN_COLORS[BIN_COLORS.length - 1],
	}));
	const hasMarkets = (aggregate?.eligible_markets ?? 0) > 0;
	return (
		<div className={CONTAINER_CLASS}>
			<div className={HEADER_ROW_CLASS}>
				<div className={HEADER_LEFT_CLASS}>
					<h4 className={TITLE_CLASS}>|Δ| distribution</h4>
					<span className={HEADER_META_CLASS}>
						{subtitle}
						{aggregate
							? ` · ${aggregate.comparable_markets} of ${aggregate.eligible_markets} finished markets followed`
							: ""}
					</span>
				</div>
				{aggregate && hasMarkets ? (
					<div className={STATS_ROW_CLASS}>
						<span>
							median{" "}
							<span className={STAT_VALUE_CLASS}>
								{formatPct(aggregate.median_abs_gap_pct)}
							</span>
						</span>
						<span>
							mean{" "}
							<span className={STAT_VALUE_CLASS}>
								{formatPct(aggregate.mean_abs_gap_pct)}
							</span>
						</span>
						<span title="Markets within the threshold ÷ every finished target market (the KPI)">
							≤{aggregate.threshold_pct}%{" "}
							<span className={STAT_VALUE_CLASS}>
								{formatPct(aggregate.within_threshold_share_pct)}
							</span>
						</span>
						<span title="Markets within the threshold ÷ markets we followed (diagnostic)">
							of followed{" "}
							<span className={STAT_VALUE_CLASS}>
								{formatPct(aggregate.within_threshold_share_of_comparable_pct)}
							</span>
						</span>
						<span>
							follow rate{" "}
							<span className={STAT_VALUE_CLASS}>
								{formatPct(aggregate.follow_rate_pct)}
							</span>
						</span>
					</div>
				) : null}
			</div>
			{freshness && freshness.status !== "fresh" ? (
				<p className={HEADER_META_CLASS} role="status">
					{freshness.status === "never_run"
						? "Saved market deltas are still being built for this account."
						: `Saved market deltas are stale: the newest complete run is ${Math.round((freshness.age_seconds ?? 0) / 60)} min old.`}
				</p>
			) : null}
			{coverageNote ? (
				<p className={HEADER_META_CLASS} role="note">
					{coverageNote}
				</p>
			) : null}
			<ChartContainer config={CHART_CONFIG} className={CHART_WRAPPER_CLASS}>
				<BarChart
					data={bars}
					margin={{ top: 4, right: 8, left: 0, bottom: 0 }}
					barCategoryGap="14%"
				>
					<CartesianGrid vertical={false} />
					<XAxis
						dataKey="bin"
						tickLine={false}
						axisLine={false}
						tickMargin={6}
						fontSize={11}
					/>
					<YAxis
						tickLine={false}
						axisLine={false}
						width={28}
						allowDecimals={false}
						fontSize={11}
					/>
					<ChartTooltip
						cursor={false}
						content={<ChartTooltipContent indicator="dot" />}
					/>
					<Bar dataKey="count" radius={[2, 2, 0, 0]}>
						{bars.map((b) => (
							<Cell key={b.bin} fill={b.fill} />
						))}
					</Bar>
				</BarChart>
			</ChartContainer>
		</div>
	);
}
