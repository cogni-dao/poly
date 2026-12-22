// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import { DEFAULT_MARKET_MAKER_CONFIG } from "@/features/algorithms/market-maker";
import {
	buildMarketMakerSlateSnapshot,
	computeMarketMakerSlateDigest,
	formatMarketSlateTitle,
	MARKET_MAKER_SLATE_ITEM_LIMIT,
	type MarketMakerGameMarket,
	type MarketMakerSlateSnapshot,
	startMarketMakerLane,
} from "@/features/algorithms/market-maker/runtime";

function makeMarket(
	overrides: Partial<MarketMakerGameMarket> & { conditionId: string },
): MarketMakerGameMarket {
	return {
		eventId: `ev-${overrides.conditionId}`,
		eventSlug: "nba-lal-bos-2026-12-15",
		marketSlug: "nba-lal-bos-2026-12-15-moneyline",
		sportsMarketType: "moneyline",
		acceptingOrders: true,
		closed: false,
		endDate: "2026-12-16T00:00:00.000Z",
		sportTag: "nba",
		volumeUsd: 10_000,
		liquidityUsd: 5_000,
		tickSize: 0.01,
		bestBid: 0.48,
		bestAsk: 0.52,
		negRisk: false,
		outcomeCount: 2,
		tokens: [
			{ tokenId: `${overrides.conditionId}-a`, outcome: "Yes" },
			{ tokenId: `${overrides.conditionId}-b`, outcome: "No" },
		],
		state: {
			startedAt: "2026-12-15T10:00:00.000Z",
			ended: false,
			period: "NS",
		},
		...overrides,
	};
}

describe("MarketMaker slate snapshot builder", () => {
	it("formats human-readable titles with date stripping and fallback", () => {
		expect(
			formatMarketSlateTitle(
				"nba-lal-bos-2026-12-15-more-markets",
				"nba-lal-bos-2026-12-15",
				"moneyline",
			),
		).toBe("NBA LAL BOS · moneyline");
		expect(formatMarketSlateTitle(null, null, null, "0x1234567890abcdef")).toBe(
			"0x1234567890…",
		);
	});

	it("orders quoting -> prepared -> eligible ascending by startsAt, leaves missing startsAt null last, and caps at 24 items", () => {
		const markets: MarketMakerGameMarket[] = [
			makeMarket({
				conditionId: "0x-elig-late",
				state: {
					startedAt: "2026-12-15T14:00:00.000Z",
					ended: false,
					period: "NS",
				},
			}),
			makeMarket({
				conditionId: "0x-elig-early",
				state: {
					startedAt: "2026-12-15T10:30:00.000Z",
					ended: false,
					period: "NS",
				},
			}),
			makeMarket({
				conditionId: "0x-prep",
				state: {
					startedAt: "2026-12-15T11:00:00.000Z",
					ended: false,
					period: "NS",
				},
			}),
			makeMarket({
				conditionId: "0x-quote-no-start",
				state: null,
			}),
			makeMarket({
				conditionId: "0x-quote-live",
				state: {
					startedAt: "2026-12-15T09:00:00.000Z",
					ended: false,
					period: "1H",
				},
			}),
		];

		// Add 25 extra eligible markets to verify the 24-item bound.
		for (let i = 0; i < 25; i++) {
			markets.push(
				makeMarket({
					conditionId: `0x-extra-${String(i).padStart(2, "0")}`,
					state: {
						startedAt: new Date(
							Date.parse("2026-12-15T15:00:00.000Z") + i * 60_000,
						).toISOString(),
						ended: false,
						period: "NS",
					},
				}),
			);
		}

		const byId = new Map(markets.map((m) => [m.conditionId, m]));
		const snapshot = buildMarketMakerSlateSnapshot({
			nowMs: Date.parse("2026-12-15T09:30:00.000Z"),
			candidatesCount: markets.length,
			rankedIds: markets
				.filter((m) => !m.conditionId.startsWith("0x-quote"))
				.map((m) => m.conditionId),
			marketsById: byId,
			preparedIds: new Set(["0x-prep"]),
			activeIds: new Set(["0x-quote-no-start", "0x-quote-live"]),
			activeBookSpreadsById: new Map([["0x-quote-live", 3]]),
		});

		expect(snapshot.items).toHaveLength(MARKET_MAKER_SLATE_ITEM_LIMIT);
		expect(snapshot.counts).toEqual({
			candidates: markets.length,
			eligible: markets.length - 2,
			prepared: 1,
			active: 2,
		});
		expect(snapshot.items.slice(0, 5).map((i) => i.conditionId)).toEqual([
			"0x-quote-live",
			"0x-quote-no-start",
			"0x-prep",
			"0x-elig-early",
			"0x-elig-late",
		]);
		expect(snapshot.items[0]?.spreadCents).toBe(3);
		expect(snapshot.items[1]?.startsAt).toBeNull();
	});

	it("keeps slateDigest independent of changedAt", () => {
		const base = buildMarketMakerSlateSnapshot({
			nowMs: Date.parse("2026-12-15T09:00:00.000Z"),
			candidatesCount: 1,
			rankedIds: ["0x1"],
			marketsById: new Map([["0x1", makeMarket({ conditionId: "0x1" })]]),
			preparedIds: new Set(),
			activeIds: new Set(),
		});
		const later = buildMarketMakerSlateSnapshot({
			nowMs: Date.parse("2026-12-15T09:05:00.000Z"),
			candidatesCount: 1,
			rankedIds: ["0x1"],
			marketsById: new Map([["0x1", makeMarket({ conditionId: "0x1" })]]),
			preparedIds: new Set(),
			activeIds: new Set(),
		});
		expect(base.changedAt).not.toBe(later.changedAt);
		expect(base.digest).toBe(later.digest);
		expect(
			computeMarketMakerSlateDigest({
				counts: base.counts,
				items: base.items,
			}),
		).toBe(base.digest);
	});

	it("emits onSlate snapshots from startMarketMakerLane without breaking on callback errors", async () => {
		const nowMs = Date.parse("2026-12-15T09:30:00.000Z");
		const upcoming = makeMarket({
			conditionId: "0x-upcoming",
			state: {
				startedAt: "2026-12-15T09:40:00.000Z",
				ended: false,
				period: "NS",
			},
		});
		const snapshots: MarketMakerSlateSnapshot[] = [];
		const silent = {
			debug() {},
			info() {},
			warn() {},
			error() {},
			child() {
				return silent;
			},
		};
		let callCount = 0;
		const lane = startMarketMakerLane({
			lane: {
				lane: "local",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				venue: "paper",
				market: { kind: "ranked_universe", liveSlots: 2, paperSlots: 0 },
				config: DEFAULT_MARKET_MAKER_CONFIG,
			},
			now: () => nowMs,
			selectEveryMs: 60_000,
			setTimeout: (() => 0) as never,
			clearTimeout: (() => {}) as never,
			logger: silent as never,
			listUniverse: async () => ({
				markets: [upcoming],
				truncatedByType: {},
				pageCapRows: null,
			}),
			listGameMarkets: async () => [upcoming],
			readConditionTokens: async () => [
				{ tokenId: "t1", outcome: "Yes" },
				{ tokenId: "t2", outcome: "No" },
			],
			createFeed: () => ({
				current: () => ({
					conditionId: "0x-upcoming",
					tokens: [
						{ tokenId: "t1", outcome: "Yes", book: null, metadata: null },
						{ tokenId: "t2", outcome: "No", book: null, metadata: null },
					],
					game: null,
				}),
				subscribe: () => () => {},
				refresh: async () => {},
				bookQuality: () => ({}),
				stop: () => {},
			}),
			startJob: () => ({ state: () => "running", stop: async () => {} }),
			onSlate: (snapshot) => {
				callCount += 1;
				if (callCount === 1) throw new Error("transient listener failure");
				snapshots.push(snapshot);
			},
		});

		// bug.5317: an Off lane scans nothing; the slate comes once it is On.
		await lane.setExecution(true);
		await vi.waitFor(() => expect(callCount).toBeGreaterThanOrEqual(1));
		await lane.setExecution(false);
		expect(snapshots.length).toBeGreaterThanOrEqual(1);
		expect(snapshots[0]?.items[0]?.conditionId).toBe("0x-upcoming");
		await lane.stop();
	});
});
