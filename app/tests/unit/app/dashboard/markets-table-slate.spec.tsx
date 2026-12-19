// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Unified MarketsTable + observation.slate tests. @vitest-environment jsdom */

import type {
	PolyAlgorithmSlate,
	WalletExecutionMakerConditionStats,
	WalletExecutionMarketGroup,
	WalletExecutionMarketLine,
} from "@cogni/poly-node-contracts";
import { flexRender, type Table } from "@tanstack/react-table";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Fragment, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import {
	MarketsTable,
	mergeMarketsWithSlate,
	summarizeGroupVwap,
	summarizeOurPosition,
} from "@/app/(app)/_components/markets-table";
import {
	groupFillsAndOpen,
	type MarketsTableRowGroup,
	ourMarketsTabCounts,
} from "@/app/(app)/_components/markets-table/mergeSlate";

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
		const expandedColumn = table
			.getAllColumns()
			.find((column) => column.columnDef.meta?.expandedContent);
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
						<Fragment key={row.id}>
							<tr>
								{row.getVisibleCells().map((cell) => (
									<td key={cell.id}>
										{flexRender(cell.column.columnDef.cell, cell.getContext())}
									</td>
								))}
							</tr>
							{row.getIsExpanded() &&
							expandedColumn?.columnDef.meta?.expandedContent ? (
								<tr>
									<td colSpan={row.getVisibleCells().length}>
										{expandedColumn.columnDef.meta.expandedContent(
											row.original,
										)}
									</td>
								</tr>
							) : null}
						</Fragment>
					))}
				</tbody>
			</table>
		);
	},
}));

const OUR_WALLET = "0x1111111111111111111111111111111111111111";
const RAW_TOKEN_A =
	"123456789012345678901234567890123456789012345678901234567890123456789012345678";
const RAW_TOKEN_B =
	"987654321098765432109876543210987654321098765432109876543210987654321098765432";

const LIVE_QUOTING_STATS: WalletExecutionMakerConditionStats = {
	conditionId: "cond-quoting",
	fillsCount: 6,
	buyFillsCount: 6,
	sellFillsCount: 0,
	openOrdersCount: 2,
	restingQuotes: [
		{
			tokenId: RAW_TOKEN_A,
			outcome: "Knicks",
			side: "BUY",
			limitPrice: 0.47,
			shares: 5,
			openOrdersCount: 1,
		},
		{
			tokenId: RAW_TOKEN_B,
			outcome: "Celtics",
			side: "BUY",
			limitPrice: 0.51,
			shares: 5,
			openOrdersCount: 1,
		},
	],
	plannedQuotes: [],
	latestDecisionAt: "2026-12-15T10:00:00.000Z",
	latestDecisionOutcome: "placed",
	latestPlanStatus: "ready",
	waitingReason: null,
	waitingDetail: null,
};

const LIVE_QUOTING_GROUP: WalletExecutionMarketGroup = {
	groupKey: "cond-quoting",
	eventTitle: "Knicks vs Celtics",
	eventSlug: "nba-nyk-bos-2026-12-15",
	marketCount: 1,
	status: "live",
	ourValueUsdc: 10.6,
	targetValueUsdc: null,
	ourEntryValueUsdc: 9.7,
	targetEntryValueUsdc: null,
	ourGrossBuyNotionalUsdc: 9.7,
	targetGrossBuyNotionalUsdc: null,
	pnlUsd: 0.9,
	fillsCount: 6,
	openOrdersCount: 2,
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
			ourValueUsdc: 10.6,
			targetValueUsdc: null,
			ourEntryValueUsdc: 9.7,
			targetEntryValueUsdc: null,
			ourGrossBuyNotionalUsdc: 9.7,
			targetGrossBuyNotionalUsdc: null,
			ourVwap: 0.485,
			targetVwap: null,
			hedgeCount: 0,
			pnlUsd: 0.9,
			makerStats: LIVE_QUOTING_STATS,
			edgeGapUsdc: null,
			edgeGapPct: null,
			participants: [
				{
					side: "our_wallet",
					source: "ledger",
					label: "Our wallet",
					walletAddress: OUR_WALLET,
					conditionId: "cond-quoting",
					primary: {
						tokenId: RAW_TOKEN_A,
						outcome: "Knicks",
						shares: 12,
						vwap: 0.48,
						currentValueUsdc: 6.12,
						costBasisUsdc: 5.76,
						pnlUsdc: 0.36,
						unrealizedPnlUsdc: 0.36,
						lifecycle: "active",
					},
					hedge: {
						tokenId: RAW_TOKEN_B,
						outcome: "Celtics",
						shares: 8,
						vwap: 0.49,
						currentValueUsdc: 4.48,
						costBasisUsdc: 3.94,
						pnlUsdc: 0.54,
						unrealizedPnlUsdc: 0.54,
						lifecycle: "active",
					},
					legs: [
						{
							tokenId: RAW_TOKEN_A,
							outcome: "Knicks",
							shares: 12,
							vwap: 0.48,
							currentValueUsdc: 6.12,
							costBasisUsdc: 5.76,
							pnlUsdc: 0.36,
							unrealizedPnlUsdc: 0.36,
							lifecycle: "active",
						},
						{
							tokenId: RAW_TOKEN_B,
							outcome: "Celtics",
							shares: 8,
							vwap: 0.49,
							currentValueUsdc: 4.48,
							costBasisUsdc: 3.94,
							pnlUsdc: 0.54,
							unrealizedPnlUsdc: 0.54,
							lifecycle: "active",
						},
					],
					net: {
						currentValueUsdc: 10.6,
						costBasisUsdc: 9.7,
						pnlUsdc: 0.9,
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
			rank: 5,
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
	it("joins live positions with slate items without duplicates, threads score/topK, and orders properly", () => {
		const merged = mergeMarketsWithSlate([LIVE_QUOTING_GROUP], SLATE, "all", {
			maxTargetedMarkets: 2,
		});
		expect(merged).toHaveLength(3);
		expect(
			merged.map((r) => [r.eventTitle, r.slate?.stage, r.slate?.score]),
		).toEqual([
			["Knicks vs Celtics", "quoting", 9.2],
			["Arsenal vs Chelsea", "prepared", 8.4],
			["Lakers vs Nuggets", "eligible", 7.1],
		]);
		expect(merged[1]?.slate?.isTargetedTopK).toBe(true);
		expect(merged[2]?.slate?.isTargetedTopK).toBe(false);
		expect(merged[0]?.pnlUsd).toBe(0.9);
		expect(summarizeOurPosition(LIVE_QUOTING_GROUP)).toEqual({
			shares: 20,
			vwap: 0.484,
		});

		expect(
			mergeMarketsWithSlate([LIVE_QUOTING_GROUP], SLATE, "active").map(
				(r) => r.eventTitle,
			),
		).toEqual(["Knicks vs Celtics"]);
		expect(
			mergeMarketsWithSlate([LIVE_QUOTING_GROUP], SLATE, "upcoming", {
				maxTargetedMarkets: 2,
			}).map((r) => [r.eventTitle, r.slate?.isTargetedTopK]),
		).toEqual([
			["Arsenal vs Chelsea", true],
			["Lakers vs Nuggets", false],
		]);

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
		).toEqual(["event:held-high", "event:held-low"]);
	});

	it("drops net Size/VWAP in MM mode, renders Fills/Open + score + Top K/Bench + waitingReason + 2-sided MakerLineBreakdown without raw tokenIds", async () => {
		const user = userEvent.setup();
		const statsMap = new Map<string, WalletExecutionMakerConditionStats>([
			[
				"cond-prepared-soon",
				{
					conditionId: "cond-prepared-soon",
					fillsCount: 0,
					buyFillsCount: 0,
					sellFillsCount: 0,
					openOrdersCount: 0,
					restingQuotes: [],
					plannedQuotes: [
						{
							tokenId: RAW_TOKEN_A,
							outcome: "Arsenal",
							side: "BUY",
							limitPrice: 0.45,
							shares: 5,
							openOrdersCount: 0,
						},
						{
							tokenId: RAW_TOKEN_B,
							outcome: "Chelsea",
							side: "BUY",
							limitPrice: 0.51,
							shares: 5,
							openOrdersCount: 0,
						},
					],
					latestDecisionAt: "2026-12-15T10:00:00.000Z",
					latestDecisionOutcome: "skipped",
					latestPlanStatus: "blocked",
					waitingReason: "spread_too_wide",
					waitingDetail: "spread 24c > max 20c",
				},
			],
		]);
		const rows = mergeMarketsWithSlate([LIVE_QUOTING_GROUP], SLATE, "all", {
			makerStatsByCondition: statsMap,
			maxTargetedMarkets: 2,
		});
		const { rerender } = render(
			<MarketsTable groups={rows} showCopyColumns={false} showSlateColumns />,
		);

		const outerVisibleColumnIds = GridContext.table
			?.getVisibleLeafColumns()
			.map((c) => c.id);
		expect(outerVisibleColumnIds).toEqual([
			"expand",
			"market",
			"stage",
			"starts",
			"ourEntry",
			"ourValue",
			"pnl",
			"fillsOpen",
		]);
		expect(outerVisibleColumnIds).not.toContain("size");
		expect(outerVisibleColumnIds).not.toContain("vwap");
		expect(
			screen.getByRole("columnheader", { name: "Stage" }),
		).toBeInTheDocument();
		expect(
			screen.getByRole("columnheader", { name: "Starts" }),
		).toBeInTheDocument();
		expect(
			screen.getByRole("columnheader", { name: "Fills / Open" }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("columnheader", { name: "Size" }),
		).not.toBeInTheDocument();
		expect(screen.getByText("Knicks vs Celtics")).toBeInTheDocument();
		expect(screen.getByText("Arsenal vs Chelsea")).toBeInTheDocument();
		expect(screen.getByText("Lakers vs Nuggets")).toBeInTheDocument();
		// Row stage badge + the expanded market line's own stage badge (bug.5209).
		expect(screen.getAllByText("Quoting")).toHaveLength(2);
		expect(screen.getByText("Prepared")).toBeInTheDocument();
		expect(screen.getByText("Eligible")).toBeInTheDocument();
		expect(screen.getByText("Top K")).toBeInTheDocument();
		expect(screen.getByText("Bench")).toBeInTheDocument();
		expect(screen.getByText(/score 8\.4/)).toBeInTheDocument();
		expect(screen.getByText("spread_too_wide")).toBeInTheDocument();
		expect(screen.getAllByText("6 / 2").length).toBeGreaterThan(0);
		expect(screen.getByText("+$0.90")).toBeInTheDocument();

		// Expanded 2-sided MM breakdown renders without copy-trade noise or raw 78-digit tokenIds.
		expect(GridContext.table?.getRowModel().rows[0]?.getIsExpanded()).toBe(
			true,
		);
		expect(screen.getByText("Matched Pairs")).toBeInTheDocument();
		expect(screen.getByText("Net Skew")).toBeInTheDocument();
		expect(screen.getByText("Locked Pair Edge")).toBeInTheDocument();
		expect(screen.getByText("+3.0¢ (+3.0%)")).toBeInTheDocument();
		expect(screen.getByText("Quoted Pair Spread")).toBeInTheDocument();
		expect(screen.getByText("+2.0¢")).toBeInTheDocument();
		expect(screen.getByText("47.0¢")).toBeInTheDocument();
		expect(screen.getByText("51.0¢")).toBeInTheDocument();
		expect(screen.queryByText("Primary")).not.toBeInTheDocument();
		expect(screen.queryByText("Hedge")).not.toBeInTheDocument();
		expect(screen.queryByText("Our wallet")).not.toBeInTheDocument();
		expect(screen.queryByText(RAW_TOKEN_A)).not.toBeInTheDocument();
		expect(screen.queryByText(RAW_TOKEN_B)).not.toBeInTheDocument();
		expect(screen.queryByText(/\b12 sh\b/)).not.toBeInTheDocument();

		// Slate-only row with waitingReason/plannedQuotes is expandable and keeps Quoted Pair Spread as — when resting bids are inactive.
		const upcomingWithStats = mergeMarketsWithSlate(
			[LIVE_QUOTING_GROUP],
			SLATE,
			"upcoming",
			{ makerStatsByCondition: statsMap, maxTargetedMarkets: 8 },
		);
		rerender(
			<MarketsTable
				groups={upcomingWithStats}
				showCopyColumns={false}
				showSlateColumns
			/>,
		);
		await user.click(screen.getByRole("button", { name: "Expand market" }));
		expect(screen.getByText("spread 24c > max 20c")).toBeInTheDocument();
		const quotedSpreadLabel = screen.getByText("Quoted Pair Spread");
		const quotedSpreadContainer = quotedSpreadLabel.closest("div");
		expect(quotedSpreadContainer).not.toBeNull();
		expect(
			within(quotedSpreadContainer as HTMLElement).getByText("—"),
		).toBeInTheDocument();

		// Slate-only rows without makerStats stay non-expandable.
		const upcomingWithoutStats = mergeMarketsWithSlate(
			[LIVE_QUOTING_GROUP],
			SLATE,
			"upcoming",
		);
		rerender(
			<MarketsTable
				groups={upcomingWithoutStats}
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

	it("renders closed MM columns: Closed timestamp header, Trades, and Pair Edge (with — when one-sided)", () => {
		const baseLine = LIVE_QUOTING_GROUP.lines[0];
		if (!baseLine) throw new Error("missing base line fixture");
		const closedTwoSided: WalletExecutionMarketGroup = {
			...LIVE_QUOTING_GROUP,
			groupKey: "closed-group-1",
			eventTitle: "Sevilla vs Getafe",
			eventSlug: "laliga-sev-get-2026-12-14",
			status: "closed",
			closedAt: "2026-12-14T21:15:00.000Z",
			ourValueUsdc: 0,
			ourEntryValueUsdc: 0,
			ourGrossBuyNotionalUsdc: 5.35,
			pnlUsd: 0.65,
			fillsCount: 4,
			openOrdersCount: 0,
			lines: [
				{
					...baseLine,
					status: "closed",
					closedAt: "2026-12-14T21:15:00.000Z",
					resolvesAt: "2026-12-14T20:00:00.000Z",
					ourValueUsdc: 0,
					ourEntryValueUsdc: 0,
					ourGrossBuyNotionalUsdc: 5.35,
					ourVwap: 0.281,
					makerStats: {
						...LIVE_QUOTING_STATS,
						fillsCount: 4,
						openOrdersCount: 0,
					},
				},
			],
		};
		const baseParticipant = baseLine.participants[0];
		if (!baseParticipant?.primary) {
			throw new Error("missing base participant fixture");
		}
		const closedOneSided: WalletExecutionMarketGroup = {
			...closedTwoSided,
			groupKey: "closed-group-2",
			eventTitle: "One Sided Game",
			eventSlug: "one-sided-game",
			closedAt: null,
			ourGrossBuyNotionalUsdc: 2.4,
			pnlUsd: -0.2,
			fillsCount: 1,
			lines: [
				{
					...baseLine,
					conditionId: "cond-one-sided",
					status: "closed",
					closedAt: null,
					resolvesAt: null,
					ourValueUsdc: 0,
					ourEntryValueUsdc: 0,
					ourGrossBuyNotionalUsdc: 2.4,
					ourVwap: 0.48,
					makerStats: null,
					participants: [
						{
							...baseParticipant,
							hedge: null,
							legs: [baseParticipant.primary],
						},
					],
				},
			],
		};
		expect(summarizeGroupVwap(closedTwoSided)).toBeCloseTo(0.484, 4);

		render(
			<MarketsTable
				groups={[closedTwoSided, closedOneSided]}
				statusFilter="closed"
				showCopyColumns={false}
				showSlateColumns
			/>,
		);

		expect(
			screen.getByRole("columnheader", { name: "Closed" }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("columnheader", { name: "Starts" }),
		).not.toBeInTheDocument();
		expect(
			screen.getByRole("columnheader", { name: "Trades" }),
		).toBeInTheDocument();
		expect(
			screen.getByRole("columnheader", { name: "Pair Edge" }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("columnheader", { name: "Fills / Open" }),
		).not.toBeInTheDocument();
		expect(screen.getByText("Sevilla vs Getafe")).toBeInTheDocument();
		expect(screen.getByText("4")).toBeInTheDocument();
		expect(screen.getByText("+3.0¢")).toBeInTheDocument();
		expect(screen.getByText("$5.35")).toBeInTheDocument();
		expect(screen.getByText("+$0.65")).toBeInTheDocument();
		expect(screen.getByText("One Sided Game")).toBeInTheDocument();
		const oneSidedRow = screen.getByText("One Sided Game").closest("tr");
		expect(oneSidedRow).not.toBeNull();
		const oneSidedCells = within(oneSidedRow as HTMLElement).getAllByRole(
			"cell",
		);
		// Closed columns: expand(0), market(1), stage(2), closed(3), ourEntry(4), ourValue(5), pnl(6), trades(7), pairEdge(8)
		expect(oneSidedCells[3]).toHaveTextContent("—");
		expect(oneSidedCells[7]).toHaveTextContent("1");
		expect(oneSidedCells[8]).toHaveTextContent("—");
	});

	it("isolates fallbackMakerStats across multi-line events, normalizes case-insensitive conditionId, and shows Unrealized P/L label", async () => {
		const user = userEvent.setup();
		const line1 = LIVE_QUOTING_GROUP.lines[0];
		const baseParticipant = line1?.participants[0];
		if (!line1 || !baseParticipant?.primary) {
			throw new Error("missing fixture");
		}
		const line1Upper: WalletExecutionMarketLine = {
			...line1,
			conditionId: "0xABCD1111",
			marketTitle: "Line 1 — Moneyline",
			makerStats: null,
		};
		const line2NoStats: WalletExecutionMarketLine = {
			...line1,
			conditionId: "0xabcd2222",
			marketTitle: "Line 2 — Spread",
			makerStats: null,
			participants: [
				{
					...baseParticipant,
					conditionId: "0xabcd2222",
					primary: {
						...baseParticipant.primary,
						pnlUsdc: null,
						unrealizedPnlUsdc: 1.5,
					},
					hedge: null,
					legs: [
						{
							...baseParticipant.primary,
							pnlUsdc: null,
							unrealizedPnlUsdc: 1.5,
						},
					],
				},
			],
		};
		const multiLineGroup: WalletExecutionMarketGroup = {
			...LIVE_QUOTING_GROUP,
			groupKey: "multi-line-event",
			marketCount: 2,
			lines: [line1Upper, line2NoStats],
		};
		const statsByCond = new Map<string, WalletExecutionMakerConditionStats>([
			[
				"0xabcd1111",
				{
					...LIVE_QUOTING_STATS,
					conditionId: "0xabcd1111",
					waitingReason: "line1_only_reason",
					waitingDetail: "Only line 1 waiting detail",
				},
			],
		]);
		const firstSlateItem = SLATE.items[0];
		if (!firstSlateItem) throw new Error("missing slate item");
		const slateForMulti: PolyAlgorithmSlate = {
			...SLATE,
			items: [
				{
					...firstSlateItem,
					conditionId: "0xABCD1111",
					eventSlug: LIVE_QUOTING_GROUP.eventSlug ?? "multi-line-event",
				},
			],
		};
		const rows = mergeMarketsWithSlate([multiLineGroup], slateForMulti, "all", {
			makerStatsByCondition: statsByCond,
		});

		render(
			<MarketsTable groups={rows} showCopyColumns={false} showSlateColumns />,
		);
		// Multi-line event should show Line 1's stats on Line 1, NOT leak them onto Line 2, and show Unrealized on Line 2.
		expect(screen.getByText("Only line 1 waiting detail")).toBeInTheDocument();
		expect(screen.getAllByText("Only line 1 waiting detail")).toHaveLength(1);
		expect(screen.getByText("Unrealized")).toBeInTheDocument();
		expect(screen.getByText("+$1.50")).toBeInTheDocument();
		// Collapse via user interaction keeps control responsive
		await user.click(screen.getByRole("button", { name: "Collapse market" }));
		expect(
			screen.queryByText("Only line 1 waiting detail"),
		).not.toBeInTheDocument();
	});

	it("targets prepared markets regardless of high global universe rank and fills open upcoming slots by lookahead position", () => {
		const highRankPreparedSlate: PolyAlgorithmSlate = {
			changedAt: "2026-12-15T10:00:00.000Z",
			counts: { candidates: 1439, eligible: 148, prepared: 3, active: 0 },
			items: [
				{
					conditionId: "cond-prep-51",
					eventSlug: "prep-51",
					title: "Prepared Global 51",
					sport: "ATP",
					marketType: "moneyline",
					stage: "prepared",
					startsAt: "2026-12-15T11:00:00.000Z",
					rank: 51,
					score: 0.15,
					liquidityUsd: 3000,
					spreadCents: 2,
				},
				{
					conditionId: "cond-prep-46",
					eventSlug: "prep-46",
					title: "Prepared Global 46",
					sport: "ATP",
					marketType: "moneyline",
					stage: "prepared",
					startsAt: "2026-12-15T11:15:00.000Z",
					rank: 46,
					score: 0.54,
					liquidityUsd: 3200,
					spreadCents: 2,
				},
				{
					conditionId: "cond-prep-70",
					eventSlug: "prep-70",
					title: "Prepared Global 70",
					sport: "ITF",
					marketType: "moneyline",
					stage: "prepared",
					startsAt: "2026-12-15T11:30:00.000Z",
					rank: 70,
					score: -3.48,
					liquidityUsd: 2100,
					spreadCents: 3,
				},
				{
					conditionId: "cond-elig-16",
					eventSlug: "elig-16",
					title: "Eligible Global 16",
					sport: "NBA",
					marketType: "moneyline",
					stage: "eligible",
					startsAt: "2026-12-15T12:00:00.000Z",
					rank: 16,
					score: 2.31,
					liquidityUsd: 5000,
					spreadCents: 1.5,
				},
			],
		};

		const upcomingStopped = mergeMarketsWithSlate(
			[],
			highRankPreparedSlate,
			"upcoming",
			{ maxTargetedMarkets: 3 },
		);
		expect(
			upcomingStopped.map((r) => [r.eventTitle, r.slate?.isTargetedTopK]),
		).toEqual([
			["Prepared Global 46", true],
			["Prepared Global 51", true],
			["Prepared Global 70", true],
			["Eligible Global 16", false],
		]);

		// When only 1 market is prepared for 3 slots, the soonest 2 lookahead eligible items fill remaining Top-K slots.
		const partialSlate: PolyAlgorithmSlate = {
			changedAt: "2026-12-15T10:00:00.000Z",
			counts: { candidates: 1439, eligible: 3, prepared: 1, active: 0 },
			items: [
				{
					conditionId: "cond-prep-51",
					eventSlug: "prep-51",
					title: "Prepared Global 51",
					sport: "ATP",
					marketType: "moneyline",
					stage: "prepared",
					startsAt: "2026-12-15T11:00:00.000Z",
					rank: 51,
					score: 0.15,
					liquidityUsd: 3000,
					spreadCents: 2,
				},
				{
					conditionId: "cond-elig-late-16",
					eventSlug: "elig-late-16",
					title: "Eligible Later Rank 16",
					sport: "NBA",
					marketType: "moneyline",
					stage: "eligible",
					startsAt: "2026-12-15T14:00:00.000Z",
					rank: 16,
					score: 2.31,
					liquidityUsd: 5000,
					spreadCents: 1.5,
				},
				{
					conditionId: "cond-elig-soon-42",
					eventSlug: "elig-soon-42",
					title: "Eligible Soon Rank 42",
					sport: "NHL",
					marketType: "moneyline",
					stage: "eligible",
					startsAt: "2026-12-15T11:30:00.000Z",
					rank: 42,
					score: 1.1,
					liquidityUsd: 4000,
					spreadCents: 2,
				},
				{
					conditionId: "cond-elig-soon-99",
					eventSlug: "elig-soon-99",
					title: "Eligible Soon Rank 99",
					sport: "EPL",
					marketType: "moneyline",
					stage: "eligible",
					startsAt: "2026-12-15T12:00:00.000Z",
					rank: 99,
					score: 0.8,
					liquidityUsd: 3500,
					spreadCents: 2,
				},
			],
		};

		const promotedUpcoming = mergeMarketsWithSlate(
			[],
			partialSlate,
			"upcoming",
			{ maxTargetedMarkets: 3 },
		);
		expect(
			promotedUpcoming.map((r) => [r.eventTitle, r.slate?.isTargetedTopK]),
		).toEqual([
			["Eligible Soon Rank 42", true],
			["Prepared Global 51", true],
			["Eligible Soon Rank 99", true],
			["Eligible Later Rank 16", false],
		]);

		// Handles null startsAt/rank/score ties and non-finite/non-positive maxTargetedMarkets cleanly without NaN.
		const tiedNullSlate: PolyAlgorithmSlate = {
			changedAt: "2026-12-15T10:00:00.000Z",
			counts: { candidates: 2, eligible: 2, prepared: 0, active: 0 },
			items: [
				{
					conditionId: "cond-tie-b",
					eventSlug: "tie-b",
					title: "Tied Null B",
					sport: "NBA",
					marketType: "moneyline",
					stage: "eligible",
					startsAt: null,
					rank: null,
					score: null,
					liquidityUsd: 1000,
					spreadCents: 2,
				},
				{
					conditionId: "cond-tie-a",
					eventSlug: "tie-a",
					title: "Tied Null A",
					sport: "NBA",
					marketType: "moneyline",
					stage: "eligible",
					startsAt: null,
					rank: null,
					score: null,
					liquidityUsd: 1000,
					spreadCents: 2,
				},
			],
		};
		expect(
			mergeMarketsWithSlate([], tiedNullSlate, "upcoming", {
				maxTargetedMarkets: 1,
			}).map((r) => [r.slate?.conditionId, r.slate?.isTargetedTopK]),
		).toEqual([
			["cond-tie-a", true],
			["cond-tie-b", false],
		]);
		expect(
			mergeMarketsWithSlate([], tiedNullSlate, "upcoming", {
				maxTargetedMarkets: Number.NaN,
			}).every((r) => r.slate?.isTargetedTopK === undefined),
		).toBe(true);

		// Regression (bug.5166): observationSlots=20 prepared rows with maxMarkets=2 tags at most
		// remainingSlots = max(0, maxMarkets - active) as Top K, routing excess prepared rows to Bench.
		const twentyPreparedItems = Array.from({ length: 20 }, (_, i) => ({
			conditionId: `cond-prep-${String(i + 1).padStart(2, "0")}`,
			eventSlug: `nba-prep-${i + 1}`,
			title: `Prepared Game ${i + 1}`,
			sport: "NBA",
			marketType: "spreads",
			stage: "prepared" as const,
			startsAt: `2026-12-16T23:${String(30 + (i % 25)).padStart(2, "0")}:00.000Z`,
			rank: i + 1,
			score: 5.3 - i * 0.05,
			liquidityUsd: 50_000,
			spreadCents: 1,
		}));
		const prodSlateIdle: PolyAlgorithmSlate = {
			changedAt: "2026-12-16T23:00:00.000Z",
			counts: { candidates: 4000, eligible: 70, prepared: 20, active: 0 },
			items: twentyPreparedItems,
		};
		const idleUpcoming = mergeMarketsWithSlate([], prodSlateIdle, "upcoming", {
			maxTargetedMarkets: 2,
		});
		expect(idleUpcoming.filter((r) => r.slate?.isTargetedTopK === true)).toHaveLength(2);
		expect(idleUpcoming.filter((r) => r.slate?.isTargetedTopK === false)).toHaveLength(18);

		const prodSlateActive: PolyAlgorithmSlate = {
			changedAt: "2026-12-16T23:30:00.000Z",
			counts: { candidates: 4000, eligible: 70, prepared: 18, active: 2 },
			items: [
				{
					conditionId: "cond-q1",
					eventSlug: "cbb-q1",
					title: "Quoting Game 1",
					sport: "CBB",
					marketType: "totals",
					stage: "quoting",
					startsAt: "2026-12-16T23:30:00.000Z",
					rank: null,
					score: null,
					liquidityUsd: 8000,
					spreadCents: 3,
				},
				{
					conditionId: "cond-q2",
					eventSlug: "cbb-q2",
					title: "Quoting Game 2",
					sport: "CBB",
					marketType: "totals",
					stage: "quoting",
					startsAt: "2026-12-16T23:30:00.000Z",
					rank: null,
					score: null,
					liquidityUsd: 7000,
					spreadCents: 3,
				},
				...twentyPreparedItems.slice(0, 18),
			],
		};
		const activeUpcoming = mergeMarketsWithSlate([], prodSlateActive, "upcoming", {
			maxTargetedMarkets: 2,
		});
		expect(activeUpcoming.filter((r) => r.slate?.isTargetedTopK === true)).toHaveLength(0);
		expect(activeUpcoming.filter((r) => r.slate?.isTargetedTopK === false)).toHaveLength(18);
	});
});

// ── bug.5209: one row per event, Active/Holding = account:read values ──────

function statsRow(
	conditionId: string,
	openOrdersCount: number,
	extra: Partial<WalletExecutionMakerConditionStats> = {},
): WalletExecutionMakerConditionStats {
	return {
		conditionId,
		fillsCount: 0,
		buyFillsCount: 0,
		sellFillsCount: 0,
		openOrdersCount,
		restingQuotes: [],
		plannedQuotes: [],
		latestDecisionAt: null,
		latestDecisionOutcome: null,
		latestPlanStatus: null,
		waitingReason: null,
		waitingDetail: null,
		...extra,
	};
}

function heldGroup(
	key: string,
	eventSlug: string | null,
	conditionIds: readonly string[],
): WalletExecutionMarketGroup {
	const baseLine = LIVE_QUOTING_GROUP.lines[0];
	if (!baseLine) throw new Error("missing base line fixture");
	return {
		...LIVE_QUOTING_GROUP,
		groupKey: key,
		eventTitle: `Event ${key}`,
		eventSlug,
		marketCount: conditionIds.length,
		lines: conditionIds.map((conditionId) => ({
			...baseLine,
			conditionId,
			marketTitle: `Market ${conditionId}`,
			makerStats: null,
		})),
	};
}

function slateItem(
	conditionId: string,
	eventSlug: string,
	stage: "quoting" | "prepared" | "eligible",
): PolyAlgorithmSlate["items"][number] {
	return {
		conditionId,
		eventSlug,
		title: `Slate ${conditionId}`,
		sport: "CBB",
		marketType: "moneyline",
		stage,
		startsAt: "2026-12-19T02:00:00.000Z",
		rank: null,
		score: null,
		liquidityUsd: 1000,
		spreadCents: 2,
	};
}

function sumRowOpen(rows: readonly MarketsTableRowGroup[]): number {
	return rows.reduce((sum, row) => sum + (row.openOrdersCount ?? 0), 0);
}

function allConditionIds(rows: readonly MarketsTableRowGroup[]): string[] {
	return rows.flatMap((row) =>
		(row.marketLines ?? []).map((line) => line.conditionId),
	);
}

describe("bug.5209 Our markets counts: one row per event", () => {
	it("02:57Z fixture: Active 2, Holding 10, iowast row Open 4 over 2 market lines, no slate:0x016c0b row", () => {
		const heldOnly = Array.from({ length: 9 }, (_, i) =>
			heldGroup(`held-${i + 1}`, `nba-held-${i + 1}`, [`0xh${i + 1}`]),
		);
		const iowast = heldGroup("iowast", "cbb-iowast-msrst", [
			"0x0aa1",
			"0x016c0b",
		]);
		const groups = [...heldOnly, iowast];
		const slate: PolyAlgorithmSlate = {
			changedAt: "2026-12-19T02:57:00.000Z",
			counts: { candidates: 400, eligible: 0, prepared: 0, active: 2 },
			items: [
				slateItem("0x0aa1", "cbb-iowast-msrst", "quoting"),
				slateItem("0x016c0b", "cbb-iowast-msrst", "quoting"),
			],
		};
		const stats = new Map([
			["0x0aa1", statsRow("0x0aa1", 2)],
			["0x016c0b", statsRow("0x016c0b", 2)],
		]);
		const rows = mergeMarketsWithSlate(groups, slate, "all", {
			makerStatsByCondition: stats,
		});
		expect(rows).toHaveLength(10);
		expect(rows.some((row) => row.groupKey.startsWith("slate:"))).toBe(false);
		const iowastRow = rows.find(
			(row) => row.groupKey === "event:cbb-iowast-msrst",
		);
		expect(iowastRow?.marketLines?.map((line) => line.conditionId)).toEqual([
			"0x0aa1",
			"0x016c0b",
		]);
		expect(iowastRow?.openOrdersCount).toBe(4);
		expect(sumRowOpen(rows)).toBe(4);
		const cids = allConditionIds(rows);
		expect(new Set(cids).size).toBe(cids.length);

		const activeRows = mergeMarketsWithSlate(groups, slate, "active", {
			makerStatsByCondition: stats,
		});
		expect(activeRows).toHaveLength(1);
		expect(
			ourMarketsTabCounts({
				slate,
				groups,
				warnings: [],
				upcomingRowCount: 0,
			}),
		).toMatchObject({ active: "2", holding: "10" });
		// Prod has 204 closed positions, so the preview warning is always on; it
		// must not mark Holding. Only a dropped market group does.
		expect(
			ourMarketsTabCounts({
				slate,
				groups,
				warnings: [
					{
						code: "market_exposure_preview_truncated",
						message: "closed positions exceed the 30-row preview",
					},
				],
				upcomingRowCount: 0,
			}).holding,
		).toBe("10");
		expect(
			ourMarketsTabCounts({
				slate,
				groups,
				warnings: [
					{ code: "market_exposure_preview_truncated", message: "" },
					{ code: "market_groups_truncated", message: "" },
				],
				upcomingRowCount: 0,
			}).holding,
		).toBe("10+");
		expect(
			mergeMarketsWithSlate(groups, slate, "holding", {
				makerStatsByCondition: stats,
			}),
		).toHaveLength(10);
	});

	it("unheld event with 2 quoting markets: 1 row, 2 market lines each with own stage, Open and waiting cell", () => {
		const slate: PolyAlgorithmSlate = {
			changedAt: "2026-12-19T02:57:00.000Z",
			counts: { candidates: 40, eligible: 0, prepared: 0, active: 2 },
			items: [
				slateItem("0xq1", "nba-a-b", "quoting"),
				slateItem("0xq2", "nba-a-b", "quoting"),
			],
		};
		const stats = new Map([
			["0xq1", statsRow("0xq1", 2, { waitingReason: "quoted" })],
			["0xq2", statsRow("0xq2", 2, { waitingReason: "inventory_cap" })],
		]);
		const rows = mergeMarketsWithSlate([], slate, "all", {
			makerStatsByCondition: stats,
		});
		expect(rows).toHaveLength(1);
		expect(
			rows[0]?.marketLines?.map((line) => [
				line.conditionId,
				line.stage,
				line.openOrdersCount,
			]),
		).toEqual([
			["0xq1", "quoting", 2],
			["0xq2", "quoting", 2],
		]);
		expect(rows[0]?.openOrdersCount).toBe(4);

		render(
			<MarketsTable groups={rows} showCopyColumns={false} showSlateColumns />,
		);
		expect(screen.getAllByText("Waiting / Refusal")).toHaveLength(2);
		expect(screen.getByText("inventory_cap")).toBeInTheDocument();
		expect(screen.getAllByText("0 / 2")).toHaveLength(2);
		expect(screen.getByText("0 / 4")).toBeInTheDocument();
		expect(screen.getAllByText("Slate 0xq1").length).toBeGreaterThan(0);
		expect(screen.getByText("Slate 0xq2")).toBeInTheDocument();
	});

	it("orders-only market: own Closing line on its event row, or folded into the held event row; Σ Open = ledger", () => {
		const held = heldGroup("held-y", "nhl-y", ["0xy1"]);
		const ledgerMakerOpenOrders = 3;
		const orphanOwnEvent = new Map([
			["0xorph", statsRow("0xorph", 3, { eventSlug: "nhl-x" })],
		]);
		const rows = mergeMarketsWithSlate([held], null, "all", {
			makerStatsByCondition: orphanOwnEvent,
		});
		expect(rows).toHaveLength(2);
		const orphanRow = rows.find((row) => row.groupKey === "event:nhl-x");
		expect(orphanRow?.marketLines?.map((line) => line.stage)).toEqual([
			"closing",
		]);
		expect(orphanRow?.openOrdersCount).toBe(3);
		expect(sumRowOpen(rows)).toBe(ledgerMakerOpenOrders);

		const orphanHeldEvent = new Map([
			["0xorph", statsRow("0xorph", 3, { eventSlug: "NHL-Y" })],
		]);
		const folded = mergeMarketsWithSlate([held], null, "all", {
			makerStatsByCondition: orphanHeldEvent,
		});
		expect(folded).toHaveLength(1);
		expect(folded[0]?.marketLines?.map((line) => line.stage)).toEqual([
			"held",
			"closing",
		]);
		expect(sumRowOpen(folded)).toBe(ledgerMakerOpenOrders);
	});

	it("Upcoming shows k+ only when the 24-item preview hides more prepared/eligible markets", () => {
		const items = [
			slateItem("0xq1", "q-1", "quoting"),
			slateItem("0xq2", "q-2", "quoting"),
			...Array.from({ length: 22 }, (_, i) =>
				slateItem(`0xe${i + 1}`, `e-${i + 1}`, "eligible"),
			),
		];
		const capped: PolyAlgorithmSlate = {
			changedAt: "2026-12-19T02:57:00.000Z",
			counts: { candidates: 900, eligible: 140, prepared: 0, active: 2 },
			items,
		};
		const upcoming = mergeMarketsWithSlate([], capped, "upcoming");
		expect(upcoming).toHaveLength(22);
		const countsFor = (slate: PolyAlgorithmSlate) =>
			ourMarketsTabCounts({
				slate,
				groups: [],
				warnings: [],
				upcomingRowCount: upcoming.length,
			}).upcoming;
		expect(countsFor(capped)).toBe("22+");
		expect(
			countsFor({ ...capped, counts: { ...capped.counts, eligible: 22 } }),
		).toBe("22");
	});

	it("held group with null eventSlug whose condition sits in the slate under event E lands on E's row only", () => {
		const held = heldGroup("condition:0xn1", null, ["0xn1"]);
		const slate: PolyAlgorithmSlate = {
			changedAt: "2026-12-19T02:57:00.000Z",
			counts: { candidates: 10, eligible: 1, prepared: 1, active: 0 },
			items: [
				slateItem("0xn1", "epl-e", "prepared"),
				slateItem("0xn2", "epl-e", "eligible"),
				// slate.ts falls back to the conditionId when Gamma has no slug: treat as empty.
				slateItem("0xn3", "0xn3", "eligible"),
			],
		};
		const rows = mergeMarketsWithSlate([held], slate, "all", {
			makerStatsByCondition: new Map(),
		});
		expect(rows.map((row) => row.groupKey).sort()).toEqual([
			"condition:0xn3",
			"event:epl-e",
		]);
		expect(
			rows
				.find((row) => row.groupKey === "event:epl-e")
				?.marketLines?.map((line) => [line.conditionId, line.stage]),
		).toEqual([
			["0xn1", "held"],
			["0xn2", "eligible"],
		]);
	});

	it("row with one held and one quoting line reads Quoting and sits under Active", () => {
		const held = heldGroup("mix", "nba-mix", ["0xheld"]);
		const slate: PolyAlgorithmSlate = {
			changedAt: "2026-12-19T02:57:00.000Z",
			counts: { candidates: 10, eligible: 0, prepared: 0, active: 1 },
			items: [slateItem("0xquote", "nba-mix", "quoting")],
		};
		const rows = mergeMarketsWithSlate([held], slate, "all", {
			makerStatsByCondition: new Map([["0xquote", statsRow("0xquote", 2)]]),
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]?.slate?.stage).toBe("quoting");
		expect(mergeMarketsWithSlate([held], slate, "active")).toHaveLength(1);
		render(
			<MarketsTable groups={rows} showCopyColumns={false} showSlateColumns />,
		);
		expect(screen.getAllByText("Quoting").length).toBeGreaterThan(0);
		expect(screen.getAllByText("Held").length).toBeGreaterThan(0);
	});

	it("paper: full preview with counts.active above its quoting items stages an orders-only line '—', not Closing", () => {
		const items = Array.from({ length: 24 }, (_, i) =>
			slateItem(`0xp${i + 1}`, `paper-${i + 1}`, "quoting"),
		);
		const fullPaper: PolyAlgorithmSlate = {
			changedAt: "2026-12-19T02:57:00.000Z",
			counts: { candidates: 900, eligible: 0, prepared: 0, active: 30 },
			items,
		};
		const stats = new Map([
			["0xextra", statsRow("0xextra", 2, { eventSlug: "paper-x" })],
		]);
		const stageOf = (slate: PolyAlgorithmSlate) =>
			mergeMarketsWithSlate([], slate, "all", {
				makerStatsByCondition: stats,
			}).find((row) => row.groupKey === "event:paper-x")?.marketLines?.[0]
				?.stage;
		expect(stageOf(fullPaper)).toBe("unknown");
		expect(
			stageOf({ ...fullPaper, counts: { ...fullPaper.counts, active: 24 } }),
		).toBe("closing");
	});

	it("slate null -> Active (—); stats unavailable -> every Open —, never 0 or a partial sum", () => {
		const counts = ourMarketsTabCounts({
			slate: null,
			groups: [LIVE_QUOTING_GROUP],
			warnings: [{ code: "market_groups_truncated" }],
			upcomingRowCount: 0,
		});
		expect(counts).toEqual({ active: "—", holding: "1+", upcoming: "0" });
		expect(
			ourMarketsTabCounts({
				slate: null,
				groups: [],
				warnings: [{ code: "market_exposure_unavailable" }],
				upcomingRowCount: 0,
			}).holding,
		).toBe("—");

		// LIVE_QUOTING_GROUP carries server fillsCount 6 / openOrdersCount 2 and an
		// inline line makerStats; without the stats read neither may leak through.
		const rows = mergeMarketsWithSlate([LIVE_QUOTING_GROUP], SLATE, "all");
		expect(rows.every((row) => row.openOrdersCount === null)).toBe(true);
		expect(
			rows.every(
				(row) =>
					groupFillsAndOpen(row).openOrdersCount === null &&
					groupFillsAndOpen(row).fillsCount === null,
			),
		).toBe(true);
		render(
			<MarketsTable groups={rows} showCopyColumns={false} showSlateColumns />,
		);
		expect(screen.queryByText("6 / 2")).not.toBeInTheDocument();
		expect(screen.queryByText(/^0 \/ 0$/)).not.toBeInTheDocument();
	});
});
