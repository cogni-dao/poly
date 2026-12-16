// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `closed-markets.spec`
 * Purpose: Prove the dashboard Closed view lists the SAVED market-delta rows (story.5031,
 *   task.1791071021): title, |gap| and one more value per row, one-level drill-down with the
 *   signed gap as plain text, sort by |gap| held in the URL, keyset "Load more", and no colour,
 *   filter or rank by the sign of the gap. Hooks and the chart are doubled; the component
 *   renders what the capability returned.
 * Invariants: SAVED_ROWS_ONLY, ABS_GAP_IS_THE_MEASURE, TITLE_GAP_AND_ONE_VALUE, SORT_IN_URL.
 * Side-effects: none
 * @vitest-environment jsdom
 */

import type { PolyMarketDeltaRow } from "@cogni/poly-node-contracts";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hook = vi.hoisted(() => ({
	calls: [] as Array<[string, string]>,
	rows: [] as unknown[],
	hasRowsData: true,
	rowsLoading: false,
	rowsError: false,
	aggregateError: false,
	hasNextPage: false,
	fetchNextPage: vi.fn(),
	aggregate: null as unknown,
}));

vi.mock("@/app/(app)/dashboard/_hooks/useMarketDeltas", () => ({
	useMarketDeltas: (interval: string, sort: string) => {
		hook.calls.push([interval, sort]);
		return {
			aggregate: {
				data: hook.aggregate
					? { aggregate: hook.aggregate, freshness: undefined }
					: undefined,
				isError: hook.aggregateError,
			},
			rows: {
				data: hook.hasRowsData
					? { pages: [{ markets: hook.rows }] }
					: undefined,
				isLoading: hook.rowsLoading,
				isError: hook.rowsError,
				hasNextPage: hook.hasNextPage,
				isFetchingNextPage: false,
				fetchNextPage: hook.fetchNextPage,
			},
		};
	},
}));

vi.mock("@/app/(app)/_components/markets-table/DeltaDistribution", () => ({
	DeltaDistribution: ({
		aggregate,
	}: {
		aggregate?: { eligible_markets: number };
	}) => <div>histogram {aggregate?.eligible_markets ?? "none"}</div>,
	formatPct: (value: number | null) =>
		value === null ? "—" : `${value.toFixed(1)}%`,
}));

import { ClosedMarkets } from "@/app/(app)/_components/markets-table/ClosedMarkets";

const OURS = `0x${"1".repeat(40)}`;
const TARGET = `0x${"2".repeat(40)}`;

function row(
	patch: Partial<PolyMarketDeltaRow> & { market: string },
): PolyMarketDeltaRow {
	return {
		title: null,
		our_wallet: OURS,
		target_wallet: TARGET,
		finished_at: "2026-12-03T08:00:00.000Z",
		entered: true,
		abs_gap_pct: 24,
		signed_gap_pct: -24,
		ours: {
			legs: 4,
			cost_usdc: 9.57,
			pnl_usdc: 0.43,
			return_pct: 4.53,
			fees_usdc: 0.2,
		},
		target: {
			legs: 10,
			cost_usdc: 95213,
			pnl_usdc: -18527,
			return_pct: -19.46,
			fees_usdc: 762.79,
		},
		legs: [],
		...patch,
	};
}

beforeEach(() => {
	hook.calls = [];
	hook.hasNextPage = false;
	hook.fetchNextPage.mockClear();
	hook.aggregate = { eligible_markets: 29 };
	hook.rows = [
		row({
			market: "cs2-ts7-nemi1-2026-12-03",
			title: "CS2: TS7 vs Nemi1",
			abs_gap_pct: 24,
			signed_gap_pct: -24,
		}),
		row({
			market: "nba-min-sac-2026-11-29",
			title: null,
			abs_gap_pct: 3.1,
			signed_gap_pct: 3.1,
		}),
		row({
			market: "never-followed",
			title: "Not followed",
			entered: false,
			abs_gap_pct: null,
			signed_gap_pct: null,
			ours: {
				legs: 0,
				cost_usdc: 0,
				pnl_usdc: 0,
				return_pct: null,
				fees_usdc: 0,
			},
		}),
	];
	window.history.replaceState(null, "", "/dashboard");
	hook.hasRowsData = true;
	hook.rowsLoading = false;
	hook.rowsError = false;
	hook.aggregateError = false;
});

describe("ClosedMarkets", () => {
	it("lists the saved rows: title (or slug), |gap| and the finished date, with the histogram of the aggregate", () => {
		render(<ClosedMarkets interval="1W" />);
		// The |Δ| histogram is one card above the tabs, not part of this list.
		expect(screen.queryByText(/^histogram/)).not.toBeInTheDocument();
		expect(screen.getByText("29 finished markets")).toBeInTheDocument();
		expect(screen.getByText("CS2: TS7 vs Nemi1")).toBeInTheDocument();
		// No saved title: the slug is the label, never a blank.
		expect(screen.getByText("nba-min-sac-2026-11-29")).toBeInTheDocument();
		expect(screen.getByText("24.0%")).toBeInTheDocument();
		expect(screen.getByText("3.1%")).toBeInTheDocument();
		// A market we did not follow has no gap: a dash, never 0.
		const notFollowed = screen.getByText("Not followed").closest("tr");
		expect(
			within(notFollowed as HTMLElement).getByText("—"),
		).toBeInTheDocument();
		expect(
			within(notFollowed as HTMLElement).queryByText("0.0%"),
		).not.toBeInTheDocument();
	});

	it("each row shows exactly its title, |gap| and one more value", () => {
		render(<ClosedMarkets interval="1W" />);
		const first = screen
			.getByText("CS2: TS7 vs Nemi1")
			.closest("tr") as HTMLElement;
		const cells = within(first).getAllByRole("cell");
		// expand control, title, |gap|, finished
		expect(cells).toHaveLength(4);
		expect(first.textContent).not.toMatch(/9\.57|95,213|19\.46|0\.43/);
	});

	it("colours nothing by the sign of the gap: a +gap and a -gap row use the same classes", () => {
		render(<ClosedMarkets interval="1W" />);
		const negative = screen.getByText("24.0%");
		const positive = screen.getByText("3.1%");
		expect(negative.className).toBe(positive.className);
		for (const cell of [negative, positive]) {
			expect(cell.className).not.toMatch(/success|destructive|green|red/);
		}
		expect(screen.queryByText(/alpha leak/i)).not.toBeInTheDocument();
	});

	it("the one-level drill-down shows cost, P&L, fees and return per side, and the signed gap as plain text", () => {
		render(<ClosedMarkets interval="1W" />);
		fireEvent.click(
			screen.getAllByRole("button", {
				name: "Expand market",
			})[0] as HTMLElement,
		);
		expect(screen.getByText("$9.57")).toBeInTheDocument();
		expect(screen.getByText("$95,213.00")).toBeInTheDocument();
		expect(screen.getByText("4.53%")).toBeInTheDocument();
		expect(screen.getByText("-19.46%")).toBeInTheDocument();
		const note = screen.getByText(/Signed gap \(target − ours\): -24\.00 pp/);
		expect(note.className).not.toMatch(/success|destructive/);
		// A second click collapses.
		fireEvent.click(
			screen.getAllByRole("button", {
				name: "Collapse market",
			})[0] as HTMLElement,
		);
		expect(screen.queryByText("$9.57")).not.toBeInTheDocument();
	});

	it("sorts by |gap| by default and keeps the sort in the URL", () => {
		render(<ClosedMarkets interval="1W" />);
		expect(hook.calls.at(-1)).toEqual(["1W", "abs_gap"]);
		fireEvent.click(screen.getByRole("radio", { name: "Newest" }));
		expect(hook.calls.at(-1)).toEqual(["1W", "finished_at"]);
		expect(new URLSearchParams(window.location.search).get("market_sort")).toBe(
			"finished_at",
		);
	});

	it("reads the sort from the URL on mount", () => {
		window.history.replaceState(
			null,
			"",
			"/dashboard?market_sort=finished_at#markets",
		);
		render(<ClosedMarkets interval="1M" />);
		expect(hook.calls.at(-1)).toEqual(["1M", "finished_at"]);
		expect(window.location.hash).toBe("#markets");
	});

	it("pages by keyset through Load more, and hides it on the last page", () => {
		const { rerender } = render(<ClosedMarkets interval="1W" />);
		expect(
			screen.queryByRole("button", { name: "Load more" }),
		).not.toBeInTheDocument();
		hook.hasNextPage = true;
		rerender(<ClosedMarkets interval="1W" />);
		fireEvent.click(screen.getByRole("button", { name: "Load more" }));
		expect(hook.fetchNextPage).toHaveBeenCalledTimes(1);
	});

	it("an empty window says so instead of showing zero rows as a table of zeroes", () => {
		hook.rows = [];
		hook.aggregate = { eligible_markets: 0 };
		render(<ClosedMarkets interval="1D" />);
		expect(
			screen.getByText("No finished markets in this window."),
		).toBeInTheDocument();
	});

	it("shows blocking error when rows are missing and not loading without falling back to empty window", () => {
		hook.hasRowsData = false;
		hook.rowsError = true;
		const { rerender } = render(<ClosedMarkets interval="1W" />);
		expect(
			screen.getByText("Failed to load finished markets. Try again shortly."),
		).toBeInTheDocument();
		expect(
			screen.queryByText("No finished markets in this window."),
		).not.toBeInTheDocument();

		hook.rowsError = false;
		rerender(<ClosedMarkets interval="1W" />);
		expect(
			screen.getByText("Failed to load finished markets. Try again shortly."),
		).toBeInTheDocument();
		expect(
			screen.queryByText("No finished markets in this window."),
		).not.toBeInTheDocument();
	});

	it("does not show stale notice while initial rows are loading even if aggregate failed", () => {
		hook.hasRowsData = false;
		hook.rowsLoading = true;
		hook.aggregate = null;
		hook.aggregateError = true;
		render(<ClosedMarkets interval="1W" />);
		expect(screen.getByText("Loading finished markets…")).toBeInTheDocument();
		expect(
			screen.queryByText("Refresh failed — showing last saved snapshot."),
		).not.toBeInTheDocument();
	});

	it("preserves loaded finished markets on refetch errors and clears notice on recovery", () => {
		hook.rowsError = true;
		const { rerender } = render(<ClosedMarkets interval="1W" />);
		expect(screen.getByText("CS2: TS7 vs Nemi1")).toBeInTheDocument();
		expect(
			screen.getByText("Refresh failed — showing last saved snapshot."),
		).toBeInTheDocument();
		expect(
			screen.queryByText("Failed to load finished markets. Try again shortly."),
		).not.toBeInTheDocument();

		hook.rowsError = false;
		hook.aggregate = null;
		hook.aggregateError = true;
		rerender(<ClosedMarkets interval="1W" />);
		expect(screen.getByText("CS2: TS7 vs Nemi1")).toBeInTheDocument();
		expect(
			screen.getByText("Refresh failed — showing last saved snapshot."),
		).toBeInTheDocument();

		hook.aggregateError = false;
		rerender(<ClosedMarkets interval="1W" />);
		expect(screen.getByText("CS2: TS7 vs Nemi1")).toBeInTheDocument();
		expect(
			screen.queryByText("Refresh failed — showing last saved snapshot."),
		).not.toBeInTheDocument();
	});
});
