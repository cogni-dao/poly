// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `execution-activity-upcoming.spec`
 * Purpose: Verify `ExecutionActivityCard` `Upcoming` tab keeps prepared/open
 *   targeted slots visible even when global ranks exceed `maxMarkets`, and
 *   guards `"All targeted slots are active."` behind `activeSlots >= maxMarkets`.
 * Scope: Component test with mocked data hooks and table renderer; real
 *   `mergeMarketsWithSlate`.
 * Links: story.5040, task.1791071105
 * @vitest-environment jsdom
 */

import type { PolyAlgorithmSlate } from "@cogni/poly-node-contracts";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	slate: null as PolyAlgorithmSlate | null,
	liveSlots: 3,
	maxMarkets: 3 as number | null,
	marketGroups: [] as unknown[],
	algorithmsOverride: null as unknown[] | null,
}));

vi.mock("@tanstack/react-query", () => ({
	useMutation: () => ({
		isPending: false,
		mutate: vi.fn(),
		variables: undefined,
	}),
	useQuery: () => ({
		data: {
			algorithms: state.algorithmsOverride ?? [
				{
					algorithmId: "poly.market-maker.two-sided",
					effectiveConfig: {
						market: {
							kind: "ranked_universe",
							liveSlots: state.liveSlots,
							paperSlots: 0,
						},
						config: {
							observationSlots: 3,
							lookaheadMs: 14400000,
							firstEntryWindowMs: 30000,
							pairSum: 0.99,
							levels: 1,
							sizeShares: 5,
							maxSpreadCents: 10,
							inventoryCapShares: 10,
							marketCapUsd: 20,
							realizedLegCap: false,
						},
						maxMarkets: state.maxMarkets,
						risk: {
							nightLossStopUsd: 20,
							lossBudgetUsd: 50,
							maxOpenCostUsd: 100,
						},
					},
					observation: state.slate ? { slate: state.slate } : null,
				},
			],
		},
	}),
	useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock("@/app/(app)/dashboard/_hooks/useWalletDashboard", () => ({
	invalidateWalletDashboardSnapshot: vi.fn(),
	useWalletDashboard: () => ({
		data: {
			overview: { account_kind: "privy_live" },
			execution: {
				address: "0x1111111111111111111111111111111111111111",
				freshness: "read_model",
				capturedAt: "2026-12-15T10:00:00.000Z",
				live_positions: [],
				closed_positions: [],
				market_groups: state.marketGroups,
				maker_condition_stats: [],
				warnings: [],
			},
			facts: { positions: { actionsAllowed: true } },
		},
		isLoading: false,
		isError: false,
		interval: "1W",
		setInterval: vi.fn(),
	}),
}));

vi.mock("@/app/(app)/dashboard/_api/fetchPositionActions", () => ({
	postClosePosition: vi.fn(),
	postRedeemPosition: vi.fn(),
}));

vi.mock("@/components", async () => {
	const React = await import("react");
	const ToggleGroupContext = React.createContext<
		((value: string) => void) | undefined
	>(undefined);

	return {
		Card: ({ children }: { children: ReactNode }) => (
			<section>{children}</section>
		),
		CardContent: ({ children }: { children: ReactNode }) => (
			<div>{children}</div>
		),
		CardHeader: ({ children }: { children: ReactNode }) => (
			<header>{children}</header>
		),
		CardTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
		ToggleGroup: ({
			children,
			onValueChange,
		}: {
			children: ReactNode;
			onValueChange?: (value: string) => void;
		}) => (
			<ToggleGroupContext.Provider value={onValueChange}>
				<div>{children}</div>
			</ToggleGroupContext.Provider>
		),
		ToggleGroupItem: ({
			children,
			value,
			...props
		}: ButtonHTMLAttributes<HTMLButtonElement> & { value: string }) => {
			const onValueChange = React.useContext(ToggleGroupContext);
			return (
				<button type="button" {...props} onClick={() => onValueChange?.(value)}>
					{children}
				</button>
			);
		},
	};
});

vi.mock("@/features/wallet-analysis", () => ({
	TimeWindowHeader: () => null,
}));

vi.mock("@/app/(app)/_components/positions-table", () => ({
	PositionsTable: () => null,
}));

vi.mock("@/app/(app)/_components/markets-table", () => ({
	MarketsTable: ({
		groups,
		emptyMessage,
	}: {
		groups: Array<{ eventTitle: string }>;
		emptyMessage?: string;
	}) => (
		<div data-testid="markets-table-stub">
			{groups.length === 0 ? (
				<span>{emptyMessage ?? "No live markets."}</span>
			) : (
				groups.map((g) => <div key={g.eventTitle}>{g.eventTitle}</div>)
			)}
		</div>
	),
}));

import { ExecutionActivityCard } from "@/app/(app)/dashboard/_components/ExecutionActivityCard";

describe("ExecutionActivityCard Upcoming Top-K & empty banner", () => {
	beforeEach(() => {
		window.history.replaceState(null, "", "/");
		state.liveSlots = 3;
		state.maxMarkets = 3;
		state.marketGroups = [];
		state.algorithmsOverride = null;
	});

	it("shows prepared markets with high global ranks on Upcoming instead of hiding them under 'All targeted slots are active.'", () => {
		state.slate = {
			changedAt: "2026-12-15T10:00:00.000Z",
			counts: { candidates: 1439, eligible: 148, prepared: 3, active: 0 },
			items: [
				{
					conditionId: "cond-p1",
					eventSlug: "p1",
					title: "Prepared Match A",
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
					conditionId: "cond-p2",
					eventSlug: "p2",
					title: "Prepared Match B",
					sport: "ATP",
					marketType: "moneyline",
					stage: "prepared",
					startsAt: "2026-12-15T11:10:00.000Z",
					rank: 46,
					score: 0.54,
					liquidityUsd: 3200,
					spreadCents: 2,
				},
				{
					conditionId: "cond-p3",
					eventSlug: "p3",
					title: "Prepared Match C",
					sport: "ITF",
					marketType: "moneyline",
					stage: "prepared",
					startsAt: "2026-12-15T11:20:00.000Z",
					rank: 70,
					score: -3.48,
					liquidityUsd: 2100,
					spreadCents: 3,
				},
				{
					conditionId: "cond-e1",
					eventSlug: "e1",
					title: "Bench Eligible D",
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

		render(<ExecutionActivityCard principalId="acct-1" />);
		fireEvent.click(screen.getByRole("button", { name: /Upcoming/i }));

		expect(screen.getByText("Prepared Match A")).toBeInTheDocument();
		expect(screen.getByText("Prepared Match B")).toBeInTheDocument();
		expect(screen.getByText("Prepared Match C")).toBeInTheDocument();
		expect(screen.queryByText("Bench Eligible D")).not.toBeInTheDocument();
		expect(
			screen.queryByText("All targeted slots are active."),
		).not.toBeInTheDocument();
		expect(
			screen.getByRole("button", { name: "Show bench (1)" }),
		).toBeInTheDocument();
	});

	it("shows 'All targeted slots are active.' only when active >= maxMarkets and lets user reveal bench", () => {
		state.slate = {
			changedAt: "2026-12-15T10:00:00.000Z",
			counts: { candidates: 20, eligible: 2, prepared: 0, active: 3 },
			items: [
				{
					conditionId: "cond-e1",
					eventSlug: "e1",
					title: "Bench Eligible Only",
					sport: "NBA",
					marketType: "moneyline",
					stage: "eligible",
					startsAt: "2026-12-15T12:00:00.000Z",
					rank: 10,
					score: 2.1,
					liquidityUsd: 5000,
					spreadCents: 1.5,
				},
			],
		};

		render(<ExecutionActivityCard principalId="acct-1" />);
		fireEvent.click(screen.getByRole("button", { name: /Upcoming/i }));

		expect(
			screen.getByText("All targeted slots are active."),
		).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Show bench (1)" }));
		expect(screen.getByText("Bench Eligible Only")).toBeInTheDocument();
	});

	it("renders 'No upcoming markets in window.' when empty and active slots remain open", () => {
		state.slate = {
			changedAt: "2026-12-15T10:00:00.000Z",
			counts: { candidates: 20, eligible: 0, prepared: 0, active: 0 },
			items: [],
		};

		render(<ExecutionActivityCard principalId="acct-1" />);
		fireEvent.click(screen.getByRole("button", { name: /Upcoming/i }));

		expect(
			screen.getByText("No upcoming markets in window."),
		).toBeInTheDocument();
		expect(
			screen.queryByText("All targeted slots are active."),
		).not.toBeInTheDocument();
	});

	it("does not count held copy-trade groups toward active maker slots on Upcoming", () => {
		state.marketGroups = [
			{
				groupKey: "held-copy-1",
				eventTitle: "Legacy Held Copy Trade 1",
				eventSlug: "legacy-copy-1",
				marketCount: 1,
				status: "live",
				ourValueUsdc: 10,
				targetValueUsdc: null,
				ourEntryValueUsdc: 10,
				targetEntryValueUsdc: null,
				ourGrossBuyNotionalUsdc: 10,
				targetGrossBuyNotionalUsdc: null,
				pnlUsd: 0,
				fillsCount: 1,
				openOrdersCount: 0,
				edgeGapUsdc: null,
				edgeGapPct: null,
				hedgeCount: 0,
				lines: [
					{
						conditionId: "cond-held-copy-1",
						marketTitle: "Legacy Copy",
						marketSlug: "legacy-copy",
						resolvesAt: null,
						status: "live",
						ourValueUsdc: 10,
						targetValueUsdc: null,
						ourEntryValueUsdc: 10,
						targetEntryValueUsdc: null,
						ourGrossBuyNotionalUsdc: 10,
						targetGrossBuyNotionalUsdc: null,
						ourVwap: 0.5,
						targetVwap: null,
						hedgeCount: 0,
						pnlUsd: 0,
						makerStats: null,
						edgeGapUsdc: null,
						edgeGapPct: null,
						participants: [],
					},
				],
			},
			{
				groupKey: "held-copy-2",
				eventTitle: "Legacy Held Copy Trade 2",
				eventSlug: "legacy-copy-2",
				marketCount: 1,
				status: "live",
				ourValueUsdc: 10,
				targetValueUsdc: null,
				ourEntryValueUsdc: 10,
				targetEntryValueUsdc: null,
				ourGrossBuyNotionalUsdc: 10,
				targetGrossBuyNotionalUsdc: null,
				pnlUsd: 0,
				fillsCount: 1,
				openOrdersCount: 0,
				edgeGapUsdc: null,
				edgeGapPct: null,
				hedgeCount: 0,
				lines: [
					{
						conditionId: "cond-held-copy-2",
						marketTitle: "Legacy Copy 2",
						marketSlug: "legacy-copy-2",
						resolvesAt: null,
						status: "live",
						ourValueUsdc: 10,
						targetValueUsdc: null,
						ourEntryValueUsdc: 10,
						targetEntryValueUsdc: null,
						ourGrossBuyNotionalUsdc: 10,
						targetGrossBuyNotionalUsdc: null,
						ourVwap: 0.5,
						targetVwap: null,
						hedgeCount: 0,
						pnlUsd: 0,
						makerStats: null,
						edgeGapUsdc: null,
						edgeGapPct: null,
						participants: [],
					},
				],
			},
			{
				groupKey: "held-copy-3",
				eventTitle: "Legacy Held Copy Trade 3",
				eventSlug: "legacy-copy-3",
				marketCount: 1,
				status: "live",
				ourValueUsdc: 10,
				targetValueUsdc: null,
				ourEntryValueUsdc: 10,
				targetEntryValueUsdc: null,
				ourGrossBuyNotionalUsdc: 10,
				targetGrossBuyNotionalUsdc: null,
				pnlUsd: 0,
				fillsCount: 1,
				openOrdersCount: 0,
				edgeGapUsdc: null,
				edgeGapPct: null,
				hedgeCount: 0,
				lines: [
					{
						conditionId: "cond-held-copy-3",
						marketTitle: "Legacy Copy 3",
						marketSlug: "legacy-copy-3",
						resolvesAt: null,
						status: "live",
						ourValueUsdc: 10,
						targetValueUsdc: null,
						ourEntryValueUsdc: 10,
						targetEntryValueUsdc: null,
						ourGrossBuyNotionalUsdc: 10,
						targetGrossBuyNotionalUsdc: null,
						ourVwap: 0.5,
						targetVwap: null,
						hedgeCount: 0,
						pnlUsd: 0,
						makerStats: null,
						edgeGapUsdc: null,
						edgeGapPct: null,
						participants: [],
					},
				],
			},
		];
		state.slate = {
			changedAt: "2026-12-15T10:00:00.000Z",
			counts: { candidates: 20, eligible: 1, prepared: 0, active: 0 },
			items: [
				{
					conditionId: "cond-elig-1",
					eventSlug: "e1",
					title: "Open Slot Eligible",
					sport: "NBA",
					marketType: "moneyline",
					stage: "eligible",
					startsAt: "2026-12-15T12:00:00.000Z",
					rank: 40,
					score: 1.5,
					liquidityUsd: 4000,
					spreadCents: 2,
				},
			],
		};

		render(<ExecutionActivityCard principalId="acct-1" />);
		fireEvent.click(screen.getByRole("button", { name: /Upcoming/i }));

		expect(screen.getByText("Open Slot Eligible")).toBeInTheDocument();
		expect(
			screen.queryByText("All targeted slots are active."),
		).not.toBeInTheDocument();
	});

	it("caps Upcoming Top K at maxMarkets=2 across 20 prepared slots and benches the remaining 18 (bug.5166)", () => {
		state.maxMarkets = 2;
		state.liveSlots = 2;
		state.slate = {
			changedAt: "2026-12-16T23:00:00.000Z",
			counts: { candidates: 4000, eligible: 70, prepared: 20, active: 0 },
			items: Array.from({ length: 20 }, (_, i) => ({
				conditionId: `cond-prep-${String(i + 1).padStart(2, "0")}`,
				eventSlug: `nba-prep-${i + 1}`,
				title: `Prepared Game ${i + 1}`,
				sport: "NBA",
				marketType: "spreads",
				stage: "prepared" as const,
				startsAt: `2026-12-16T23:${String(30 + i).padStart(2, "0")}:00.000Z`,
				rank: i + 1,
				score: 5.3 - i * 0.05,
				liquidityUsd: 50_000,
				spreadCents: 1,
			})),
		};

		render(<ExecutionActivityCard principalId="acct-1" />);
		fireEvent.click(screen.getByRole("button", { name: /Upcoming/i }));

		expect(screen.getByText("Prepared Game 1")).toBeInTheDocument();
		expect(screen.getByText("Prepared Game 2")).toBeInTheDocument();
		expect(screen.queryByText("Prepared Game 3")).not.toBeInTheDocument();
		expect(
			screen.getByRole("button", { name: "Show bench (18)" }),
		).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Show bench (18)" }));
		expect(screen.getByText("Prepared Game 20")).toBeInTheDocument();
	});

	it("renders rewards-maker slate and selector version when rewards-maker is enabled and market-maker is stopped", () => {
		state.algorithmsOverride = [
			{
				algorithmId: "poly.market-maker.two-sided",
				desiredEnabled: false,
				effectiveConfig: null,
				observation: { slate: null },
			},
			{
				algorithmId: "poly.rewards-maker",
				desiredEnabled: true,
				effectiveConfig: {
					market: {
						kind: "rewards_ranked_universe",
						version: "rewards-ranker/v1",
					},
					config: {
						quoteOffsetFraction: 0.35,
						maxQuoteOffsetCents: 1.5,
						sizeShares: 25,
						marketCapUsd: 50,
						maxInventorySkewShares: 25,
						requoteTicks: 1,
						staleBookMs: 45_000,
						minMid: 0.1,
						maxMid: 0.9,
						minHoursToExpiry: 1.5,
					},
					maxMarkets: 3,
					risk: {
						nightLossStopUsd: 40,
						lossBudgetUsd: 100,
						maxOpenCostUsd: 250,
					},
				},
				observation: {
					slate: {
						changedAt: "2026-12-26T16:00:00.000Z",
						selectorVersion: "rewards-ranker/v1",
						counts: { candidates: 12, eligible: 2, prepared: 0, active: 1 },
						items: [
							{
								conditionId: "cond-rew-1",
								eventSlug: "wx-nyc-high",
								title: "NYC High Temp Dec 27",
								sport: "weather_daily",
								marketType: "rewards",
								stage: "quoting",
								startsAt: "2026-12-27T23:59:00.000Z",
								rank: 1,
								score: 1.85,
								liquidityUsd: 4200,
								spreadCents: 2,
							},
						],
					},
				},
			},
		];

		render(<ExecutionActivityCard principalId="acct-1" />);

		expect(screen.getByText("rewards-ranker/v1")).toBeInTheDocument();
		expect(screen.getByText("NYC High Temp Dec 27")).toBeInTheDocument();
		expect(
			screen.getByText(/1 quoting · 0 prepared · 2 eligible/i),
		).toBeInTheDocument();
	});

	it("follows ?algo= focus instead of rendering a bespoke dual-slate toggle (task.1791071362)", async () => {
		state.algorithmsOverride = [
			{
				algorithmId: "poly.market-maker.two-sided",
				desiredEnabled: true,
				effectiveConfig: null,
				observation: {
					slate: {
						changedAt: "2026-12-26T16:00:00.000Z",
						selectorVersion: "market-ranker/v1.9",
						counts: { candidates: 50, eligible: 4, prepared: 1, active: 1 },
						items: [
							{
								conditionId: "cond-mm-1",
								eventSlug: "nba-bos-nyk",
								title: "BOS vs NYK Moneyline",
								sport: "nba",
								marketType: "moneyline",
								stage: "quoting",
								startsAt: "2026-12-26T23:00:00.000Z",
								rank: 1,
								score: 4.2,
								liquidityUsd: 18000,
								spreadCents: 1,
							},
						],
					},
				},
			},
			{
				algorithmId: "poly.rewards-maker",
				desiredEnabled: true,
				effectiveConfig: null,
				observation: {
					slate: {
						changedAt: "2026-12-26T16:00:00.000Z",
						selectorVersion: "rewards-ranker/v1",
						counts: { candidates: 12, eligible: 2, prepared: 0, active: 0 },
						items: [
							{
								conditionId: "cond-rew-1",
								eventSlug: "wx-nyc-high",
								title: "NYC High Temp Dec 27",
								sport: "weather_daily",
								marketType: "rewards",
								stage: "eligible",
								startsAt: "2026-12-27T23:59:00.000Z",
								rank: 1,
								score: 1.85,
								liquidityUsd: 4200,
								spreadCents: 2,
							},
						],
					},
				},
			},
		];

		window.history.replaceState(null, "", "/dashboard");
		const { unmount } = render(<ExecutionActivityCard principalId="acct-1" />);

		expect(screen.getByText("market-ranker/v1.9")).toBeInTheDocument();
		expect(screen.getByText("BOS vs NYK Moneyline")).toBeInTheDocument();
		// Bespoke 2-button slate toggle is removed (task.1791071362); focus follows ?algo=.
		expect(
			screen.queryByRole("button", { name: "Rewards maker" }),
		).not.toBeInTheDocument();
		unmount();

		window.history.replaceState(null, "", "/dashboard?algo=poly.rewards-maker");
		render(<ExecutionActivityCard principalId="acct-1" />);
		expect(await screen.findByText("rewards-ranker/v1")).toBeInTheDocument();
		expect(screen.getByText("NYC High Temp Dec 27")).toBeInTheDocument();
		window.history.replaceState(null, "", "/");
	});

	it("shows explicit empty-slate notice when focused algorithm has no slate observation (task.1791071362)", async () => {
		state.algorithmsOverride = [
			{
				algorithmId: "poly.market-maker.two-sided",
				desiredEnabled: true,
				effectiveConfig: null,
				observation: {
					slate: {
						changedAt: "2026-12-26T16:00:00.000Z",
						selectorVersion: "market-ranker/v1.9",
						counts: { candidates: 10, eligible: 2, prepared: 0, active: 1 },
						items: [],
					},
				},
			},
			{
				algorithmId: "poly.rewards-maker",
				desiredEnabled: false,
				effectiveConfig: null,
				observation: null,
			},
		];
		window.history.replaceState(null, "", "/dashboard?algo=poly.rewards-maker");
		render(<ExecutionActivityCard principalId="acct-1" />);
		expect(
			await screen.findByText("No slate observation for Rewards maker."),
		).toBeInTheDocument();
		expect(screen.queryByText("market-ranker/v1.9")).not.toBeInTheDocument();
		window.history.replaceState(null, "", "/");
	});
});
