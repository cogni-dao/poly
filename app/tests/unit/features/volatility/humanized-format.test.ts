// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	computeAvailableTimeframes,
	computeShortCryptoStartMs,
	formatDisplayClock,
	formatDisplayScore,
	formatHumanMarketTitle,
	isEsportsMarket,
	trimStartupRampPoints,
} from "@/features/volatility/components/format";

describe("formatDisplayScore and formatDisplayClock", () => {
	it("parses raw esports pipe scores cleanly and purges 000-000 / 3/3 noise", () => {
		expect(formatDisplayScore("000-000|1-1|Bo3", "3/3", null, true)).toEqual({
			primary: "1 – 1",
			secondary: "Map 3 of 3",
		});
		expect(formatDisplayScore("14-11|1-0|Bo3", "2/3", "18:42", true)).toEqual({
			primary: "14 – 11",
			secondary: "Series 1–0 · Map 2 of 3 · 18:42",
		});
	});

	it("returns null for malformed pipe strings so Hero falls back to countdown", () => {
		expect(formatDisplayScore("000|bad|wire", "3/3", null, true)).toBeNull();
		expect(formatDisplayScore("TBD | TBD", null, null, true)).toBeNull();
	});

	it("formats normal sports scores, protects non-esports X/Y periods, and strips pipe clocks", () => {
		expect(formatDisplayScore("92-84", "End Q3", null, false)).toEqual({
			primary: "92 – 84",
			secondary: "End Q3",
		});
		expect(formatDisplayClock("3/3", null, false)).toBe("3/3");
		expect(formatDisplayClock("3/3", null, true)).toBe("Map 3 of 3");
		expect(formatDisplayClock("1|2", "bad|clock", true)).toBeNull();
		expect(formatDisplayClock("3/3", "bad|clock", true)).toBe("Map 3 of 3");
		expect(formatDisplayClock("End Q3", "bad|clock", false)).toBe("End Q3");
		expect(formatDisplayClock(null, "bad|clock", false)).toBeNull();
		expect(
			formatDisplayScore("000-000|1-1|Bo3", "3/3", "bad|clock", true),
		).toEqual({
			primary: "1 – 1",
			secondary: "Map 3 of 3",
		});
		expect(isEsportsMarket("dota2")).toBe(true);
		expect(isEsportsMarket("nba")).toBe(false);
	});

	it("humanizes multi-set tennis scores and S1–S5 set periods", () => {
		expect(formatDisplayScore("6-3, 1-2", "S2", null, false)).toEqual({
			primary: "1 – 2",
			secondary: "Set 2 · 6–3",
		});
		expect(formatDisplayScore("6-3, 1-2", null, null, false)).toEqual({
			primary: "1 – 2",
			secondary: "Set 2 · 6–3",
		});
		expect(formatDisplayScore("6-4, 3-6, 5-4", "S3", null, false)).toEqual({
			primary: "5 – 4",
			secondary: "Set 3 · 6–4, 3–6",
		});
		expect(formatDisplayScore("7-6(4), 3-2", "S2", null, false)).toEqual({
			primary: "3 – 2",
			secondary: "Set 2 · 7–6(4)",
		});
		expect(formatDisplayScore("6-3, 7-6(4)", "S2", null, false)).toEqual({
			primary: "7 – 6(4)",
			secondary: "Set 2 · 6–3",
		});
		expect(formatDisplayScore("7-6(4)", "S1", null, false)).toEqual({
			primary: "7 – 6(4)",
			secondary: "Set 1",
		});
		expect(formatDisplayScore("4-3", "S1", null, false)).toEqual({
			primary: "4 – 3",
			secondary: "Set 1",
		});
		expect(formatDisplayScore("6-3, , 1-2", "S2", null, false)).toBeNull();
		expect(formatDisplayScore("6-3, ", "S2", null, false)).toBeNull();
		expect(formatDisplayClock("S2", "30-15", false)).toBe("Set 2 · 30-15");
		expect(formatDisplayClock("S6", null, false)).toBe("S6");
	});
});

describe("formatHumanMarketTitle", () => {
	it("keeps crypto time-window subtitle so concurrent contracts stay distinct", () => {
		expect(
			formatHumanMarketTitle(
				"Bitcoin Up or Down - December 26, 2:50AM-2:55AM ET",
				"btc",
			),
		).toEqual({
			title: "Bitcoin Up or Down",
			subtitle: "2:50–2:55 AM ET",
		});
	});

	it("strips redundant sport prefixes and splits tournament suffixes", () => {
		expect(
			formatHumanMarketTitle(
				"Dota 2: Cloud Rising vs Team Resilience (BO3) - ESL Challenger China Playoffs",
				"dota2",
			),
		).toEqual({
			title: "Cloud Rising vs Team Resilience",
			subtitle: "ESL Challenger China Playoffs",
		});
		expect(
			formatHumanMarketTitle("W35 Pune: Ella Seidel vs Victoria Milovanova"),
		).toEqual({
			title: "Ella Seidel vs Victoria Milovanova",
			subtitle: null,
		});
	});
});

describe("crypto startup ramp trimming and smart timeframes", () => {
	it("computes short crypto start timestamps and hides redundant timeframe toggles", () => {
		const endIso = "2026-12-26T08:05:00.000Z";
		const endMs = Date.parse(endIso);
		expect(computeShortCryptoStartMs("updown_5m", endIso)).toBe(
			endMs - 300_000,
		);
		expect(computeShortCryptoStartMs("updown_15m", endIso)).toBe(
			endMs - 900_000,
		);
		expect(
			computeAvailableTimeframes(
				{
					marketClass: "crypto_short",
					marketType: "updown_5m",
					startedAtIso: endIso,
					endDateIso: endIso,
				},
				endMs - 180_000,
			),
		).toEqual(["LIVE"]);
		expect(
			computeAvailableTimeframes(
				{
					marketClass: "sports_esports",
					marketType: "totals",
					startedAtIso: new Date(endMs - 120 * 60_000).toISOString(),
					endDateIso: null,
				},
				endMs,
			),
		).toEqual(["ALL", "GAME", "LIVE"]);
	});

	it("drops pre-open 50% anchors separated by >20s and handles merged history+liveTicks >45s gap and 2-point ramps", () => {
		const startMs = 1_000_000;
		const trimmed = trimStartupRampPoints(
			[
				{ tsMs: startMs - 60_000, mid: 0.5 },
				{ tsMs: startMs, mid: 0.5 },
				{ tsMs: startMs + 120_000, mid: 0.72 },
				{ tsMs: startMs + 125_000, mid: 0.85 },
			],
			[],
			{ contractStartMs: startMs, isShortCrypto: true },
		);
		expect(trimmed).toEqual([
			{ tsMs: startMs + 120_000, mid: 0.72 },
			{ tsMs: startMs + 125_000, mid: 0.85 },
		]);

		const mergedGap = trimStartupRampPoints(
			[
				{ tsMs: startMs, mid: 0.5 },
				{ tsMs: startMs + 2_000, mid: 0.5 },
				{ tsMs: startMs + 3_000, mid: 0.52 },
				{ tsMs: startMs + 120_000, mid: 0.7 },
				{ tsMs: startMs + 122_000, mid: 0.72 },
			],
			[
				{ tsMs: startMs + 120_000, mid: 0.7 },
				{ tsMs: startMs + 122_000, mid: 0.72 },
			],
			{ contractStartMs: startMs, isShortCrypto: true },
		);
		expect(mergedGap).toEqual([
			{ tsMs: startMs + 120_000, mid: 0.7 },
			{ tsMs: startMs + 122_000, mid: 0.72 },
		]);

		const twoPt = trimStartupRampPoints(
			[
				{ tsMs: startMs, mid: 0.5 },
				{ tsMs: startMs + 120_000, mid: 0.72 },
			],
			[],
			{ contractStartMs: startMs, isShortCrypto: true },
		);
		expect(twoPt).toEqual([{ tsMs: startMs + 120_000, mid: 0.72 }]);
	});
});
