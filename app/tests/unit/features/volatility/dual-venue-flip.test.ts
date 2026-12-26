// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { PredictionVenueQuoteEnvelope } from "@cogni/poly-node-contracts";
import { describe, expect, it } from "vitest";
import { parseHslTriplet } from "@/features/volatility/components/LiveProbabilityCanvas";
import {
	appendVenueTick,
	sanitizeStreamConditionIds,
	shouldAcceptEnvelope,
} from "@/features/volatility/hooks/useKalshiLiveFeed";
import {
	buildJurisdictionVenueLinks,
	KALSHI_ROOT_URL,
	POLYMARKET_US_ROOT_URL,
} from "@/shared/geo/venue-links";

function makeKalshiEnvelope(
	overrides: Partial<PredictionVenueQuoteEnvelope> = {},
): PredictionVenueQuoteEnvelope {
	return {
		envelopeVersion: "poly.venue-quote.v1",
		venue: "kalshi",
		conditionId: "0xabc",
		venueMarketId: "KXBTC15M-26DEC260300-00",
		status: "live",
		outcomes: ["Up", "Down"],
		mid: 0.55,
		bestBid: 0.54,
		bestAsk: 0.56,
		spreadCents: 2,
		volumeUsd: 1000,
		liquidityUsd: 500,
		asOfMs: 1_700_000_000_000,
		invertedFromVenue: false,
		matchConfidence: 0.99,
		matchKey: "btc:15m:2026-12-26T08:00Z",
		attribution: {
			label: "Kalshi",
			url: "https://kalshi.com/markets/kxbtc15m",
			jurisdictionScope: "us",
			isExactMarketUrl: true,
		},
		unavailabilityReason: null,
		...overrides,
	};
}

describe("useKalshiLiveFeed pure helpers", () => {
	it("sanitizes, deduplicates, sorts, and caps conditionIds at 10", () => {
		const raw = [
			"bad id with spaces",
			"../traversal",
			"",
			"0xc11",
			"0xc02",
			"0xc02",
			"0xc01",
			"0xc03",
			"0xc04",
			"0xc05",
			"0xc06",
			"0xc07",
			"0xc08",
			"0xc09",
			"0xc10",
		];
		const out = sanitizeStreamConditionIds(raw);
		expect(out).toHaveLength(10);
		expect(out).toEqual([
			"0xc01",
			"0xc02",
			"0xc03",
			"0xc04",
			"0xc05",
			"0xc06",
			"0xc07",
			"0xc08",
			"0xc09",
			"0xc10",
		]);
	});

	it("accepts newer quotes, rejects older quotes, and allows null asOfMs downgrades", () => {
		const live = makeKalshiEnvelope({ asOfMs: 2_000 });
		const older = makeKalshiEnvelope({ asOfMs: 1_000, mid: 0.42 });
		const newer = makeKalshiEnvelope({ asOfMs: 3_000, mid: 0.61 });
		const offline = makeKalshiEnvelope({
			status: "unavailable",
			venueMarketId: null,
			mid: null,
			bestBid: null,
			bestAsk: null,
			spreadCents: null,
			volumeUsd: null,
			liquidityUsd: null,
			asOfMs: null,
			unavailabilityReason: "stream_disconnected",
		});

		expect(shouldAcceptEnvelope(undefined, live)).toBe(true);
		expect(shouldAcceptEnvelope(live, older)).toBe(false);
		expect(shouldAcceptEnvelope(live, newer)).toBe(true);
		expect(shouldAcceptEnvelope(live, offline)).toBe(true);
		expect(shouldAcceptEnvelope(offline, live)).toBe(true);
	});

	it("appends, dedupes equal timestamps, collapses bursts, ignores out-of-order, and caps at 180", () => {
		let ticks = appendVenueTick([], 1_000, 0.5);
		ticks = appendVenueTick(ticks, 900, 0.4); // out of order ignored
		expect(ticks).toEqual([{ tsMs: 1_000, mid: 0.5 }]);

		ticks = appendVenueTick(ticks, 1_000, 0.52); // equal ts updated in place
		expect(ticks).toEqual([{ tsMs: 1_000, mid: 0.52 }]);

		ticks = appendVenueTick(ticks, 1_100, 0.55); // <250ms burst collapsed
		expect(ticks).toEqual([{ tsMs: 1_000, mid: 0.55 }]);

		ticks = appendVenueTick(ticks, 1_400, 0.6); // >=250ms appended
		expect(ticks).toHaveLength(2);

		for (let i = 1; i <= 200; i++) {
			ticks = appendVenueTick(ticks, 1_400 + i * 500, 0.5);
		}
		expect(ticks).toHaveLength(180);
	});
});

describe("LiveProbabilityCanvas parseHslTriplet", () => {
	it("parses valid bare HSL triplets and rejects invalid strings", () => {
		expect(parseHslTriplet("221 90% 62%")).toEqual({ h: 221, s: 90, l: 62 });
		expect(parseHslTriplet(" 158.5 72% 46% ")).toEqual({
			h: 158.5,
			s: 72,
			l: 46,
		});
		expect(parseHslTriplet("#6ca0ff")).toBeNull();
		expect(parseHslTriplet("hsl(221, 90%, 62%)")).toBeNull();
		expect(parseHslTriplet("")).toBeNull();
	});
});

describe("buildJurisdictionVenueLinks dual-venue safety", () => {
	it("enforces US-safe Polymarket US links and validates Kalshi origins", () => {
		const usUnverified = buildJurisdictionVenueLinks({
			jurisdiction: "us",
			eventSlug: "nba-test",
			marketSlug: "ml",
			polymarketUrl: "https://polymarket.com/event/nba-test/ml",
			kalshiUrl: "https://evil.example/markets/kxnbagame",
		});
		expect(usUnverified.polymarketLabel).toBe("Polymarket US");
		expect(usUnverified.polymarketUrl).toBe(POLYMARKET_US_ROOT_URL);
		expect(usUnverified.polymarketUrl).not.toContain("polymarket.com");
		expect(usUnverified.kalshiUrl).toBe(KALSHI_ROOT_URL);
		expect(usUnverified.kalshiIsExact).toBe(false);

		const usExactKalshi = buildJurisdictionVenueLinks({
			jurisdiction: "us",
			eventSlug: "btc-15m",
			kalshiUrl: "https://kalshi.com/markets/kxbtc15m",
		});
		expect(usExactKalshi.kalshiUrl).toBe("https://kalshi.com/markets/kxbtc15m");
		expect(usExactKalshi.kalshiIsExact).toBe(true);
	});
});
