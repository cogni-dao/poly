// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `delta-distribution.spec`
 * Purpose: Prove the Closed view's |Δ| histogram PLOTS the SQL aggregate of the saved market-delta
 *   rows and computes nothing itself (story.5031): bins, median, mean, both shares and the follow
 *   rate come from `PolyMarketDeltasAggregate`; an unavailable statistic renders "—", never 0.
 * Scope: Presentational rendering with inert chart doubles.
 * Invariants: AGGREGATE_NOT_PREVIEW, UNKNOWN_IS_UNAVAILABLE, ALWAYS_VISIBLE.
 * Side-effects: none
 * Links: task.1791071021, bug.5073
 * @vitest-environment jsdom
 */

import type { PolyMarketDeltasAggregate } from "@cogni/poly-node-contracts";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const bars: { data: unknown } = { data: null };
vi.mock("recharts", () => ({
	Bar: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	BarChart: ({ children, data }: { children: ReactNode; data: unknown }) => {
		bars.data = data;
		return <div>{children}</div>;
	},
	CartesianGrid: () => null,
	Cell: () => null,
	XAxis: () => null,
	YAxis: () => null,
}));

vi.mock("@/components/vendor/shadcn/chart", () => ({
	ChartContainer: ({ children }: { children: ReactNode }) => (
		<div>{children}</div>
	),
	ChartTooltip: () => null,
	ChartTooltipContent: () => null,
}));

import {
	closedHistoryNote,
	DeltaDistribution,
} from "@/app/(app)/_components/markets-table/DeltaDistribution";

const LABELS = ["<1%", "1–5%", "5–10%", "10–25%", "25–50%", "50–100%", "100%+"];

function aggregate(
	patch: Partial<PolyMarketDeltasAggregate> = {},
): PolyMarketDeltasAggregate {
	return {
		eligible_markets: 40,
		comparable_markets: 25,
		follow_rate_pct: 62.5,
		threshold_pct: 10,
		within_threshold_share_pct: 20,
		within_threshold_share_of_comparable_pct: 32,
		median_abs_gap_pct: 14.25,
		mean_abs_gap_pct: 21.5,
		min_comparable: 20,
		histogram: LABELS.map((label, index) => ({
			label,
			lo_pct: index,
			hi_pct: index + 1,
			count: [3, 5, 4, 6, 4, 2, 1][index] ?? 0,
		})),
		our_fees_usdc: 16.02,
		our_cost_usdc: 1042.43,
		fee_share_pct: 1.5,
		...patch,
	};
}

describe("DeltaDistribution reads the saved-rows aggregate", () => {
	it("plots the aggregate's bin counts and prints its figures verbatim", () => {
		render(
			<DeltaDistribution aggregate={aggregate()} subtitle="closed · 1W" />,
		);

		expect(screen.getByText("|Δ| distribution")).toBeInTheDocument();
		expect(bars.data).toEqual(
			LABELS.map((bin, index) => ({
				bin,
				count: [3, 5, 4, 6, 4, 2, 1][index],
				fill: expect.any(String),
			})),
		);
		expect(screen.getByText("14.3%")).toBeInTheDocument(); // median 14.25
		expect(screen.getByText("21.5%")).toBeInTheDocument(); // mean
		expect(screen.getByText("20.0%")).toBeInTheDocument(); // KPI share over eligible
		expect(screen.getByText("32.0%")).toBeInTheDocument(); // diagnostic over followed
		expect(screen.getByText("62.5%")).toBeInTheDocument(); // follow rate
		expect(
			screen.getByText(/25 of 40 finished markets followed/),
		).toBeInTheDocument();
	});

	it("an unavailable median and mean render a dash, not 0", () => {
		render(
			<DeltaDistribution
				aggregate={aggregate({
					median_abs_gap_pct: null,
					mean_abs_gap_pct: null,
				})}
				subtitle="closed · 1W"
			/>,
		);
		expect(screen.queryByText("0.0%")).not.toBeInTheDocument();
		expect(screen.getAllByText("—")).toHaveLength(2);
	});

	it("keeps the frame mounted while loading and for an empty interval, with no stats", () => {
		const { rerender } = render(
			<DeltaDistribution aggregate={undefined} subtitle="closed · 1W" />,
		);
		expect(screen.getByText("|Δ| distribution")).toBeInTheDocument();
		rerender(
			<DeltaDistribution
				aggregate={aggregate({ eligible_markets: 0, comparable_markets: 0 })}
				subtitle="closed · 1W"
			/>,
		);
		expect(screen.getByText("|Δ| distribution")).toBeInTheDocument();
		expect(screen.queryByText(/median/i)).not.toBeInTheDocument();
	});

	it("says when the saved rows are stale or not built yet", () => {
		const base = {
			calculator_version: 2 as const,
			max_age_seconds: 5400 as const,
			runs: [],
		};
		const { rerender } = render(
			<DeltaDistribution
				aggregate={aggregate()}
				freshness={{ ...base, status: "stale", age_seconds: 7200 }}
				subtitle="closed · 1W"
			/>,
		);
		expect(screen.getByRole("status")).toHaveTextContent(/stale.*120 min/);
		rerender(
			<DeltaDistribution
				aggregate={aggregate()}
				freshness={{ ...base, status: "never_run", age_seconds: null }}
				subtitle="closed · 1W"
			/>,
		);
		expect(screen.getByRole("status")).toHaveTextContent(/still being built/);
	});
});

describe("closed history coverage", () => {
	const end = "2026-12-09T12:00:00.000Z";
	const daysBefore = (n: number) =>
		new Date(Date.parse(end) - n * 86_400_000).toISOString();

	it("notes the 9-day CLOSED coverage only for a window older than it", () => {
		expect(closedHistoryNote({ start: null, end }, 9)).toBe(
			"Closed history covers 9 days",
		);
		expect(closedHistoryNote({ start: daysBefore(30), end }, 9)).toBe(
			"Closed history covers 9 days",
		);
		expect(closedHistoryNote({ start: daysBefore(7), end }, 9)).toBeNull();
		expect(closedHistoryNote({ start: daysBefore(9), end }, 9)).toBeNull();
	});

	it("renders the note beside the histogram", () => {
		render(
			<DeltaDistribution
				aggregate={aggregate()}
				closedHistoryNote="Closed history covers 9 days"
				subtitle="closed · 1M"
			/>,
		);
		expect(screen.getByText("Closed history covers 9 days")).toBeInTheDocument();
	});
});
