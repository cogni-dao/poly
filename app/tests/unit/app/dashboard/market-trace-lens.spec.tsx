// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { MarketsTableRowGroup } from "@/app/(app)/_components/markets-table/mergeSlate";
import { MarketTraceLens } from "@/app/(app)/dashboard/_components/MarketTraceLens";

const CID_7C = `0x${"07".repeat(32)}`;
const CID_10C = `0x${"10".repeat(32)}`;
const CID_9C = `0x${"09".repeat(32)}`;
const CID_SOLO = `0x${"55".repeat(32)}`;

const mockFetchTrace = vi.fn();

vi.mock("@/app/(app)/dashboard/_api/fetchActiveMarketTrace", () => ({
	activeMarketTraceQueryKey: (
		principalId: string,
		conditionId: string,
		mode?: string,
	) => ["trace", principalId, conditionId, mode ?? "auto"],
	fetchActiveMarketTrace: (...args: unknown[]) => mockFetchTrace(...args),
}));

const mockUseMarketPriceHistory = vi.fn(() => ({
	points: [],
	isLoading: false,
	isFetching: false,
}));
const mockCanvasProps = vi.fn();

vi.mock("@/features/volatility", () => ({
	AnimatedNumber: ({
		value,
		format,
	}: {
		value: number;
		format: (v: number) => string;
	}) => <span>{format(value)}</span>,
	LiveProbabilityCanvas: (props: Record<string, unknown>) => {
		mockCanvasProps(props);
		return <div data-testid="mock-canvas" />;
	},
	mergeSeriesPoints: () => [],
	shortOutcomeLabel: (s: string) => s,
	useClobMarketIdentity: () => ({ identity: null }),
	useClobMarketIdentities: () => ({}),
	useMarketPriceHistory: (args: unknown) => mockUseMarketPriceHistory(args),
	useMultiMarketPriceHistory: () => ({ pointsById: {}, isLoading: false }),
	usePolymarketLiveFeed: () => ({
		wsStatus: "offline",
		quotesByConditionId: {},
		liveTicksByConditionId: {},
		tradePrintsByConditionId: {},
	}),
}));

function makeMultiLineRow(): MarketsTableRowGroup {
	return {
		groupKey: "tokyo-dec-27",
		eventTitle: "Highest temperature in Tokyo on December 27",
		eventSlug: "highest-temperature-in-tokyo-on-december-27",
		status: "live",
		ourEntryValueUsdc: 44.62,
		ourValueUsdc: 39.85,
		pnlUsd: -4.77,
		targetEntryValueUsdc: null,
		targetValueUsdc: null,
		lines: [
			{
				conditionId: CID_7C,
				marketTitle:
					"Will the highest temperature in Tokyo be 7°C on December 27?",
				marketSlug: "tokyo-7c",
				status: "live",
				pnlUsd: 4.39,
				ourEntryValueUsdc: 15.6,
				ourValueUsdc: 19.99,
				targetEntryValueUsdc: null,
				targetValueUsdc: null,
				participants: [],
			} as never,
			{
				conditionId: CID_10C,
				marketTitle:
					"Will the highest temperature in Tokyo be 10°C on December 27?",
				marketSlug: "tokyo-10c",
				status: "live",
				pnlUsd: 0.23,
				ourEntryValueUsdc: 19.62,
				ourValueUsdc: 19.85,
				targetEntryValueUsdc: null,
				targetValueUsdc: null,
				participants: [],
			} as never,
		],
		marketLines: [
			{
				conditionId: CID_7C,
				stage: "held",
				marketTitle:
					"Will the highest temperature in Tokyo be 7°C on December 27?",
				line: {
					conditionId: CID_7C,
					marketTitle:
						"Will the highest temperature in Tokyo be 7°C on December 27?",
					marketSlug: "tokyo-7c",
					status: "live",
					pnlUsd: 4.39,
					ourEntryValueUsdc: 15.6,
					ourValueUsdc: 19.99,
					targetEntryValueUsdc: null,
					targetValueUsdc: null,
					participants: [],
				} as never,
				slateItem: null,
				makerStats: null,
				openOrdersCount: 0,
			},
			{
				conditionId: CID_10C,
				stage: "held",
				marketTitle:
					"Will the highest temperature in Tokyo be 10°C on December 27?",
				line: {
					conditionId: CID_10C,
					marketTitle:
						"Will the highest temperature in Tokyo be 10°C on December 27?",
					marketSlug: "tokyo-10c",
					status: "live",
					pnlUsd: 0.23,
					ourEntryValueUsdc: 19.62,
					ourValueUsdc: 19.85,
					targetEntryValueUsdc: null,
					targetValueUsdc: null,
					participants: [],
				} as never,
				slateItem: null,
				makerStats: null,
				openOrdersCount: 0,
			},
		],
	};
}

function makeTraceResponse(conditionId: string, siblings?: unknown[]) {
	return {
		billing_account_id: "2aa53f4c-65bd-40af-8b53-b41722e39d4f",
		mode: "live",
		condition_id: conditionId,
		captured_at: "2026-12-27T06:00:00.000Z",
		account: {
			wallet_address: null,
			funder_address: null,
			wallet_kind: "privy_live",
		},
		market: {
			title: conditionId === CID_SOLO ? "Solo Market" : "7°C",
			event_slug: "highest-temperature-in-tokyo-on-december-27",
			market_slug: "tokyo-7c",
			outcomes: ["Yes", "No"],
			token_ids: ["1001", "1002"],
		},
		trace: {
			schemaVersion: "algo-market-trace/v1",
			algorithmId: "poly.rewards-maker",
			algorithmVersionId: null,
			configHash: null,
			engineVersion: "rewards-maker/v2",
			exitMechanism: "paired_opposite_buy_to_settlement",
			conditionId,
			marketTitle: "7°C",
			outcomes: ["Yes", "No"],
			tokenIds: ["1001", "1002"],
			asOfMs: 1_766_800_000_000,
			windowStartMs: 1_766_796_400_000,
			windowEndMs: 1_766_800_000_000,
			currentMidA: 0.01,
			priceSeries: [],
			markers: [],
			lines: [],
			zones: [],
			positionTimeline: [],
			summary: {
				configAvailable: true,
				holdingsComplete: true,
				matchedShares: 8,
				unmatchedShares: 12,
				heavyOutcome: "No",
				vwapA: 0.35,
				vwapB: 0.64,
				pairVwap: 0.99,
				lockedEdgeCents: 1,
				buyFillsCount: 2,
				sellFillsCount: 0,
				restingOrdersCount: 0,
				desiredQuotesCount: 0,
				activeReason: "quote_active",
				activeDetail: null,
				activeReasonClass: "acting",
				hedgeCapBasis: "unavailable",
				desiredStandingSummary: null,
			},
			dataQuality: {
				fillSource: "order_trades",
				priceSeriesSource: "none",
				priceSeriesPoints: 0,
				fillsTruncated: false,
				tradesTruncated: false,
				restingOrdersTruncated: false,
			},
		},
		trace_digest: `sha256:${"a".repeat(64)}`,
		image: {
			mime: "image/svg+xml",
			width: 960,
			height: 380,
			svg: "<svg></svg>",
			sha256: `sha256:${"b".repeat(64)}`,
		},
		resting_orders: [],
		recent_fills: [],
		...(siblings ? { event_siblings: siblings } : {}),
	};
}

function wrap(ui: React.ReactElement) {
	const qc = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe("MarketTraceLens multi-line event and per-line P&L isolation", () => {
	it("opens multi-line events in All lines mode showing Event P/L, clickable held pills, and non-clickable unheld reference chips", async () => {
		mockFetchTrace.mockResolvedValueOnce(
			makeTraceResponse(CID_7C, [
				{
					condition_id: CID_7C,
					label: "7°C",
					title: "7°C",
					market_slug: "tokyo-7c",
					token_ids: ["1001", "1002"],
					outcomes: ["Yes", "No"],
					last_price_a: 0.01,
				},
				{
					condition_id: CID_10C,
					label: "10°C",
					title: "10°C",
					market_slug: "tokyo-10c",
					token_ids: ["2001", "2002"],
					outcomes: ["Yes", "No"],
					last_price_a: 0.06,
				},
				{
					condition_id: CID_9C,
					label: "9°C",
					title: "9°C",
					market_slug: "tokyo-9c",
					token_ids: ["3001", "3002"],
					outcomes: ["Yes", "No"],
					last_price_a: 0.94,
				},
			]),
		);

		const onSelectLine = vi.fn();
		wrap(
			<MarketTraceLens
				principalId="p1"
				conditionId={CID_7C}
				row={makeMultiLineRow()}
				selectionScope="event"
				onSelectLine={onSelectLine}
			/>,
		);

		const lens = screen.getByTestId("market-trace-lens");
		expect(lens.getAttribute("data-view-mode")).toBe("event");
		expect(screen.getByText("-$4.77 Event P/L")).toBeTruthy();

		await waitFor(() => {
			expect(screen.getByText("9°C")).toBeTruthy();
		});
		// Unheld reference sibling 9°C must NOT be rendered as a clickable button
		expect(screen.queryByRole("button", { name: /9°C/ })).toBeNull();

		// Held pill 7°C IS clickable and triggers line drill-in
		const pill7 = screen.getByRole("button", { name: /7°C.*\$4\.39/ });
		fireEvent.click(pill7);
		expect(onSelectLine).toHaveBeenCalledWith(CID_7C);
		expect(lens.getAttribute("data-view-mode")).toBe("line");
		expect(screen.getByText("+$4.39 P/L")).toBeTruthy();
		expect(screen.queryByText("-$4.77 Event P/L")).toBeNull();
	});

	it("shows single-line P/L in selectionScope='line' (never parent event total)", () => {
		mockFetchTrace.mockResolvedValueOnce(makeTraceResponse(CID_7C));
		wrap(
			<MarketTraceLens
				principalId="p1"
				conditionId={CID_7C}
				row={makeMultiLineRow()}
				selectionScope="line"
			/>,
		);
		expect(
			screen.getByTestId("market-trace-lens").getAttribute("data-view-mode"),
		).toBe("line");
		expect(screen.getByText("+$4.39 P/L")).toBeTruthy();
		expect(screen.queryByText("-$4.77 Event P/L")).toBeNull();
	});

	it("omits the All lines toggle on single-line events", () => {
		mockFetchTrace.mockResolvedValueOnce(makeTraceResponse(CID_SOLO));
		const soloRow: MarketsTableRowGroup = {
			groupKey: "solo",
			eventTitle: "Solo Market",
			eventSlug: "solo-market",
			status: "live",
			ourEntryValueUsdc: 10,
			ourValueUsdc: 12,
			pnlUsd: 2,
			targetEntryValueUsdc: null,
			targetValueUsdc: null,
			lines: [
				{
					conditionId: CID_SOLO,
					marketTitle: "Solo Market",
					marketSlug: "solo-market",
					status: "live",
					pnlUsd: 2,
					ourEntryValueUsdc: 10,
					ourValueUsdc: 12,
					targetEntryValueUsdc: null,
					targetValueUsdc: null,
					participants: [],
				} as never,
			],
		};
		wrap(
			<MarketTraceLens
				principalId="p1"
				conditionId={CID_SOLO}
				row={soloRow}
				selectionScope="event"
			/>,
		);
		expect(screen.queryByRole("button", { name: "All lines" })).toBeNull();
		expect(screen.queryByRole("button", { name: "SVG" })).toBeNull();
		expect(screen.getByText("+$2.00 P/L")).toBeTruthy();
	});

	it("uses account-trace preset, filters to resting_order only, and extracts explicit Yes tokenId synchronously", async () => {
		mockUseMarketPriceHistory.mockClear();
		mockCanvasProps.mockClear();
		const res = makeTraceResponse(CID_SOLO);
		res.trace.lines = [
			{
				id: "rest:1",
				kind: "resting_order",
				side: "BUY",
				tokenId: "1001",
				nativePrice: 0.41,
				chartProbA: 0.41,
				shares: 20,
				label: "Bid Yes 41¢ · 20 sh",
				sublabel: "open",
				tone: "emerald",
				style: "solid",
				extendsFuture: true,
			},
			{
				id: "desired:1",
				kind: "desired_quote",
				side: "BUY",
				tokenId: "1001",
				nativePrice: 0.4,
				chartProbA: 0.4,
				shares: 20,
				label: "Plan Bid Yes 40¢ · 20 sh",
				sublabel: "latest decision",
				tone: "sky",
				style: "dashed",
				extendsFuture: true,
			},
			{
				id: "target:hedge",
				kind: "desired_hedge_target",
				side: "BUY",
				tokenId: "1001",
				nativePrice: 0.41,
				chartProbA: 0.41,
				shares: 20,
				label: "TARGET HEDGE",
				sublabel: "whole_token_vwap",
				tone: "emerald",
				style: "dashed",
				extendsFuture: true,
			},
		] as never;
		mockFetchTrace.mockResolvedValueOnce(res);

		const soloRow: MarketsTableRowGroup = {
			groupKey: "solo-yes",
			eventTitle: "Solo Yes Market",
			eventSlug: "solo-yes",
			status: "live",
			ourEntryValueUsdc: 10,
			ourValueUsdc: 12,
			pnlUsd: 2,
			targetEntryValueUsdc: null,
			targetValueUsdc: null,
			lines: [
				{
					conditionId: CID_SOLO,
					marketTitle: "Solo Yes Market",
					marketSlug: "solo-yes",
					status: "live",
					pnlUsd: 2,
					ourEntryValueUsdc: 10,
					ourValueUsdc: 12,
					targetEntryValueUsdc: null,
					targetValueUsdc: null,
					participants: [
						{
							primary: { tokenId: "tok-no", outcome: "No" },
							hedge: { tokenId: "tok-yes", outcome: "Yes" },
							legs: [
								{ tokenId: "tok-no", outcome: "No" },
								{ tokenId: "tok-yes", outcome: "Yes" },
							],
						},
					],
				} as never,
			],
		};

		wrap(
			<MarketTraceLens
				principalId="p1"
				conditionId={CID_SOLO}
				row={soloRow}
				selectionScope="line"
			/>,
		);

		// Synchronous fetch MUST pick explicit `Yes` leg ("tok-yes"), NOT cost-basis `primary` ("tok-no")!
		expect(mockUseMarketPriceHistory).toHaveBeenCalledWith(
			expect.objectContaining({ tokenId: "tok-yes" }),
		);
		expect(screen.queryByRole("button", { name: /^SVG$/i })).toBeNull();
		expect(screen.queryByRole("button", { name: /^Live$/ })).toBeNull();
		expect(screen.getByRole("button", { name: /^LIVE$/ })).toBeTruthy();

		await waitFor(() => {
			const last = mockCanvasProps.mock.calls.at(-1)?.[0] as
				| {
						layoutPreset?: string;
						algoOverlay?: { lines?: Array<{ kind: string }> } | null;
				  }
				| undefined;
			expect(last?.layoutPreset).toBe("account-trace");
			expect(last?.algoOverlay?.lines?.map((l) => l.kind)).toEqual([
				"resting_order",
			]);
		});
	});
});
