// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Unified MarketsTable + observation.slate tests. @vitest-environment jsdom */

import type {
	PolyAlgorithmSlate,
	WalletExecutionMarketGroup,
} from "@cogni/poly-node-contracts";
import { flexRender, type Table } from "@tanstack/react-table";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import {
	MarketsTable,
	mergeMarketsWithSlate,
	summarizeGroupVwap,
	summarizeOurPosition,
} from "@/app/(app)/_components/markets-table";

// Reui is excluded from app tsconfig paths resolution in unit vitest; keep
// MarketsTable, makeColumns(), and TanStack table rendering real.
const GridContext = vi.hoisted(() => ({
	table: null as Table<unknown> | null,
}));

vi.mock("@/components/reui/badge", () => ({
	Badge: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

vi.mock("@/components/reui/data-grid/data-grid-column-header", () => ({
	DataGridColumnHeader: ({ title }: { title: string }) => <span>{title}</span>,
}));

vi.mock("@/components/reui/data-grid/data-grid", () => ({
	DataGrid: ({
		table,
		recordCount,
		emptyMessage,
		children,
	}: {
		table: Table<unknown>;
		recordCount: number;
		emptyMessage: string;
		children: ReactNode;
	}) => {
		GridContext.table = table;
		return recordCount === 0 ? (
			<div>{emptyMessage}</div>
		) : (
			<div>{children}</div>
		);
	},
	DataGridContainer: ({ children }: { children: ReactNode }) => (
		<div>{children}</div>
	),
}));

vi.mock("@/components/reui/data-grid/data-grid-pagination", () => ({
	DataGridPagination: () => null,
}));

vi.mock("@/components/reui/data-grid/data-grid-table", () => ({
	DataGridTable: () => {
		const table = GridContext.table;
		if (!table) return null;
		return (
			<table>
				<thead>
					{table.getHeaderGroups().map((hg) => (
						<tr key={hg.id}>
							{hg.headers.map((header) => (
								<th key={header.id}>
									{flexRender(
										header.column.columnDef.header,
										header.getContext(),
									)}
								</th>
							))}
						</tr>
					))}
				</thead>
				<tbody>
					{table.getRowModel().rows.map((row) => (
						<tr key={row.id}>
							{row.getVisibleCells().map((cell) => (
								<td key={cell.id}>
									{flexRender(cell.column.columnDef.cell, cell.getContext())}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		);
	},
}));

const OUR_WALLET = "0x1111111111111111111111111111111111111111";

const LIVE_QUOTING_GROUP: WalletExecutionMarketGroup = {
	groupKey: "cond-quoting",
	eventTitle: "Knicks vs Celtics",
	eventSlug: "nba-nyk-bos-2026-12-15",
	marketCount: 1,
	status: "live",
	ourValueUsdc: 6.12,
	targetValueUsdc: null,
	ourEntryValueUsdc: 5.76,
	targetEntryValueUsdc: null,
	ourGrossBuyNotionalUsdc: 5.76,
	targetGrossBuyNotionalUsdc: null,
	pnlUsd: 0.36,
	edgeGapUsdc: null,
	edgeGapPct: null,
	hedgeCount: 0,
	lines: [
		{
			conditionId: "cond-quoting",
			marketTitle: "Knicks ML",
			marketSlug: "knicks-ml",
			resolvesAt: null,
			status: "live",
			ourValueUsdc: 6.12,
			targetValueUsdc: null,
			ourEntryValueUsdc: 5.76,
			targetEntryValueUsdc: null,
			ourGrossBuyNotionalUsdc: 5.76,
			targetGrossBuyNotionalUsdc: null,
			ourVwap: 0.48,
			targetVwap: null,
			hedgeCount: 0,
			edgeGapUsdc: null,
			edgeGapPct: null,
			participants: [
				{
					side: "our_wallet",
					source: "live_position",
					label: "Our wallet",
					walletAddress: OUR_WALLET,
					conditionId: "cond-quoting",
					primary: {
						tokenId: "tok-yes",
						outcome: "YES",
						shares: 12,
						vwap: 0.48,
						currentValueUsdc: 6.12,
						costBasisUsdc: 5.76,
						pnlUsdc: 0.36,
						unrealizedPnlUsdc: 0.36,
						grossBuyNotionalUsdc: 5.76,
					},
					hedge: null,
					net: {
						currentValueUsdc: 6.12,
						costBasisUsdc: 5.76,
						pnlUsdc: 0.36,
					},
					lastObservedAt: "2026-12-15T10:00:00.000Z",
				},
			],
		},
	],
};

const SLATE: PolyAlgorithmSlate = {
	changedAt: "2026-12-15T10:00:00.000Z",
	counts: { candidates: 20, eligible: 2, prepared: 1, active: 1 },
	items: [
		{
			conditionId: "cond-eligible-late",
			eventSlug: "nba-lal-den",
			title: "Lakers vs Nuggets",
			sport: "NBA",
			marketType: "moneyline",
			stage: "eligible",
			startsAt: "2026-12-15T14:00:00.000Z",
			rank: 3,
			score: 7.1,
			liquidityUsd: 4200,
			spreadCents: 3.5,
		},
		{
			conditionId: "cond-prepared-soon",
			eventSlug: "epl-ars-che",
			title: "Arsenal vs Chelsea",
			sport: "EPL",
			marketType: "moneyline",
			stage: "prepared",
			startsAt: "2026-12-15T11:30:00.000Z",
			rank: 2,
			score: 8.4,
			liquidityUsd: 8900,
			spreadCents: 2.0,
		},
		{
			conditionId: "cond-quoting",
			eventSlug: "nba-nyk-bos-2026-12-15",
			title: "Knicks vs Celtics",
			sport: "NBA",
			marketType: "moneyline",
			stage: "quoting",
			startsAt: "2026-12-15T10:00:00.000Z",
			rank: 1,
			score: 9.2,
			liquidityUsd: 12000,
			spreadCents: 1.5,
		},
	],
};

describe("mergeMarketsWithSlate + MarketsTable", () => {
	it("joins live positions with slate items without duplicates and orders quoting -> prepared -> eligible ascending by startsAt", () => {
		const merged = mergeMarketsWithSlate([LIVE_QUOTING_GROUP], SLATE, "all");
		expect(merged).toHaveLength(3);
		expect(merged.map((r) => [r.eventTitle, r.slate?.stage])).toEqual([
			["Knicks vs Celtics", "quoting"],
			["Arsenal vs Chelsea", "prepared"],
			["Lakers vs Nuggets", "eligible"],
		]);
		expect(merged[0]?.pnlUsd).toBe(0.36);
		expect(summarizeOurPosition(LIVE_QUOTING_GROUP)).toEqual({
			shares: 12,
			vwap: 0.48,
		});

		expect(
			mergeMarketsWithSlate([LIVE_QUOTING_GROUP], SLATE, "active").map(
				(r) => r.eventTitle,
			),
		).toEqual(["Knicks vs Celtics"]);
		expect(
			mergeMarketsWithSlate([LIVE_QUOTING_GROUP], SLATE, "upcoming").map(
				(r) => r.eventTitle,
			),
		).toEqual(["Arsenal vs Chelsea", "Lakers vs Nuggets"]);

		// Null startsAt held rows never yield NaN (Infinity - Infinity), so ourValueUsdc tie-breaker holds.
		const baseLine = LIVE_QUOTING_GROUP.lines[0];
		if (!baseLine) throw new Error("missing base line fixture");
		const heldLow: WalletExecutionMarketGroup = {
			...LIVE_QUOTING_GROUP,
			groupKey: "held-low",
			eventTitle: "Held Low Value",
			eventSlug: "held-low",
			ourValueUsdc: 10,
			lines: [{ ...baseLine, conditionId: "cond-held-low" }],
		};
		const heldHigh: WalletExecutionMarketGroup = {
			...heldLow,
			groupKey: "held-high",
			eventTitle: "Held High Value",
			eventSlug: "held-high",
			ourValueUsdc: 100,
			lines: [{ ...baseLine, conditionId: "cond-held-high" }],
		};
		expect(
			mergeMarketsWithSlate([heldLow, heldHigh], null, "all").map(
				(r) => r.groupKey,
			),
		).toEqual(["held-high", "held-low"]);
	});

	it("renders unified Stage, Starts, Size, VWAP, Entry, Value, and P/L inside MarketsTable", () => {
		const rows = mergeMarketsWithSlate([LIVE_QUOTING_GROUP], SLATE, "all");
		const { rerender } = render(
			<MarketsTable groups={rows} showCopyColumns={false} showSlateColumns />,
		);

		expect(screen.getByText("Stage")).toBeInTheDocument();
		expect(screen.getByText("Starts")).toBeInTheDocument();
		expect(screen.getByText("Size")).toBeInTheDocument();
		expect(screen.getByText("VWAP")).toBeInTheDocument();
		expect(screen.getByText("Knicks vs Celtics")).toBeInTheDocument();
		expect(screen.getByText("Arsenal vs Chelsea")).toBeInTheDocument();
		expect(screen.getByText("Lakers vs Nuggets")).toBeInTheDocument();
		expect(screen.getByText("Quoting")).toBeInTheDocument();
		expect(screen.getByText("Prepared")).toBeInTheDocument();
		expect(screen.getByText("Eligible")).toBeInTheDocument();
		expect(screen.getByText("12 sh")).toBeInTheDocument();
		expect(screen.getByText("48.0¢")).toBeInTheDocument();
		expect(screen.getByText("+$0.36")).toBeInTheDocument();
		// Only the DB-backed row (with lines) gets an expand chevron; slate-only rows do not.
		expect(screen.getAllByRole("button", { name: /market$/i })).toHaveLength(1);
		expect(GridContext.table?.getRowModel().rows[0]?.getIsExpanded()).toBe(
			true,
		);

		// Switching to upcoming slate-only rows never leaks expanded row state onto index 0.
		const upcomingOnly = mergeMarketsWithSlate(
			[LIVE_QUOTING_GROUP],
			SLATE,
			"upcoming",
		);
		rerender(
			<MarketsTable
				groups={upcomingOnly}
				showCopyColumns={false}
				showSlateColumns
			/>,
		);
		expect(screen.getByText("Arsenal vs Chelsea")).toBeInTheDocument();
		expect(screen.queryAllByRole("button", { name: /market$/i })).toHaveLength(
			0,
		);
		expect(
			GridContext.table?.getRowModel().rows.some((row) => row.getIsExpanded()),
		).toBe(false);
	});

	it("renders closed market_groups inside the same standardized MarketsTable with lifetime entry and line VWAP", () => {
		const baseLine = LIVE_QUOTING_GROUP.lines[0];
		if (!baseLine) throw new Error("missing base line fixture");
		const closedGroup: WalletExecutionMarketGroup = {
			...LIVE_QUOTING_GROUP,
			groupKey: "closed-group-1",
			eventTitle: "Sevilla vs Getafe",
			eventSlug: "laliga-sev-get-2026-12-14",
			status: "closed",
			ourValueUsdc: 0,
			ourEntryValueUsdc: 0,
			ourGrossBuyNotionalUsdc: 5.35,
			pnlUsd: 0.65,
			lines: [
				{
					...baseLine,
					status: "closed",
					resolvesAt: "2026-12-14T20:00:00.000Z",
					ourValueUsdc: 0,
					ourEntryValueUsdc: 0,
					ourGrossBuyNotionalUsdc: 5.35,
					ourVwap: 0.281,
					participants: [],
				},
			],
		};
		expect(summarizeGroupVwap(closedGroup)).toBeCloseTo(0.281, 4);

		render(
			<MarketsTable
				groups={[closedGroup]}
				statusFilter="closed"
				showCopyColumns={false}
				showSlateColumns
			/>,
		);

		expect(screen.getByText("Sevilla vs Getafe")).toBeInTheDocument();
		expect(screen.getByText("Closed")).toBeInTheDocument();
		expect(screen.getByText("28.1¢")).toBeInTheDocument();
		expect(screen.getByText("$5.35")).toBeInTheDocument();
		expect(screen.getByText("+$0.65")).toBeInTheDocument();
	});
});
