// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	computeMakerMarkout,
	MAKER_MARKOUT_HORIZONS_MS,
	type MarkoutFill,
	type MarkoutTradePrint,
	normalizeConditionKey,
	resolveTapeMarkoutPrice,
} from "@/features/algorithms/market-maker/maker-markout";

const T0 = 1_000_000_000_000;
const H60 = MAKER_MARKOUT_HORIZONS_MS["60s"];
const H300 = MAKER_MARKOUT_HORIZONS_MS["300s"];

const fill = (over: Partial<MarkoutFill> = {}): MarkoutFill => ({
	conditionId: "0xc1",
	tokenId: "tok",
	side: "BUY",
	price: 0.5,
	timestampMs: T0,
	...over,
});
const print = (over: Partial<MarkoutTradePrint> = {}): MarkoutTradePrint => ({
	tokenId: "tok",
	price: 0.49,
	timestampMs: T0 + H60,
	...over,
});
const tape = (m: Record<string, MarkoutTradePrint[]>) =>
	new Map(Object.entries(m));

describe("resolveTapeMarkoutPrice", () => {
	it("size-weights prints within 5 s of the target", () => {
		const prints = [
			print({ price: 0.4, size: 1, timestampMs: T0 + H60 - 2_000 }),
			print({ price: 0.6, size: 3, timestampMs: T0 + H60 + 3_000 }),
		];
		expect(resolveTapeMarkoutPrice(prints, "tok", T0, T0 + H60)).toBeCloseTo(
			(0.4 * 1 + 0.6 * 3) / 4,
			10,
		);
	});

	it("falls back to the latest print before the target, never one hours later", () => {
		const prints = [
			print({ price: 0.45, timestampMs: T0 + 20_000 }),
			print({ price: 0.99, timestampMs: T0 + 3 * 3_600_000 }),
		];
		expect(resolveTapeMarkoutPrice(prints, "tok", T0, T0 + H60)).toBe(0.45);
	});

	it("ignores other tokens and prints at or before the fill", () => {
		const prints = [
			print({ tokenId: "other", price: 0.1 }),
			print({ price: 0.9, timestampMs: T0 }),
		];
		expect(resolveTapeMarkoutPrice(prints, "tok", T0, T0 + H60)).toBeNull();
	});
});

describe("computeMakerMarkout", () => {
	it("marks own BUY fills at 60 s and 300 s from one tape", () => {
		const r = computeMakerMarkout({
			fills: [fill()],
			sinceMs: T0 - 1,
			untilMs: T0 + 10 * 60_000,
			horizonsMs: [H60, H300],
			tradesByCondition: tape({
				"0xc1": [
					print({ price: 0.48, timestampMs: T0 + H60 }),
					print({ price: 0.44, timestampMs: T0 + H300 }),
				],
			}),
		});
		expect(r.byHorizon[H60]?.mean).toBeCloseTo(-0.02, 10);
		expect(r.byHorizon[H300]?.mean).toBeCloseTo(-0.06, 10);
		expect(r.byHorizon[H60]?.n).toBe(1);
		expect(r.partial).toBe(false);
	});

	it("skips SELL fills, fills outside the half-open window and contaminated conditions", () => {
		const r = computeMakerMarkout({
			fills: [
				fill({ side: "SELL" }),
				fill({ timestampMs: T0 - 5 }),
				fill({ timestampMs: T0 + 10 * 60_000 }),
				fill({ conditionId: "0xbad" }),
			],
			sinceMs: T0,
			untilMs: T0 + 10 * 60_000,
			horizonsMs: [H60],
			contaminated: new Set(["0xbad"]),
			tradesByCondition: tape({ "0xc1": [print()], "0xbad": [print()] }),
		});
		expect(r.byHorizon[H60]?.n).toBe(0);
		expect(r.byHorizon[H60]?.mean).toBeNull();
	});

	it("counts a fill whose horizon ends after the window as skipped, not extrapolated", () => {
		const r = computeMakerMarkout({
			fills: [fill({ timestampMs: T0 + 5 * 60_000 })],
			sinceMs: T0,
			untilMs: T0 + 6 * 60_000,
			horizonsMs: [H60, H300],
			tradesByCondition: tape({
				"0xc1": [print({ timestampMs: T0 + 6 * 60_000 })],
			}),
		});
		expect(r.byHorizon[H60]?.n).toBe(1);
		expect(r.byHorizon[H300]?.n).toBe(0);
		expect(r.byHorizon[H300]?.skippedAfterWindow).toBe(1);
	});

	it("lets a late fill reach its 5 min mark when the tape ends later than the fill window", () => {
		const lateFill = fill({ timestampMs: T0 + 9 * 60_000 });
		const base = {
			fills: [lateFill],
			sinceMs: T0,
			untilMs: T0 + 10 * 60_000,
			horizonsMs: [H300],
			tradesByCondition: tape({
				"0xc1": [print({ price: 0.45, timestampMs: T0 + 9 * 60_000 + H300 })],
			}),
		};
		const bound = computeMakerMarkout(base);
		expect(bound.byHorizon[H300]?.n).toBe(0);
		expect(bound.byHorizon[H300]?.skippedAfterWindow).toBe(1);
		const open = computeMakerMarkout({ ...base, tapeEndMs: T0 + 15 * 60_000 });
		expect(open.byHorizon[H300]?.n).toBe(1);
		expect(open.byHorizon[H300]?.mean).toBeCloseTo(-0.05, 10);
	});

	it("flags partial when a tape was truncated, and counts no-sample fills", () => {
		const r = computeMakerMarkout({
			fills: [fill()],
			sinceMs: T0,
			untilMs: T0 + 10 * 60_000,
			horizonsMs: [H60],
			truncatedTradeConditions: new Set(["0xc1"]),
			tradesByCondition: tape({}),
		});
		expect(r.partial).toBe(true);
		expect(r.byHorizon[H60]?.noSample).toBe(1);
	});

	it("clusters the standard error by event, hand-computed", () => {
		// Event A: 3 fills, each marked -0.10. Event B: 3 fills, each marked -0.02.
		// mean = -0.06; fill-level se = 0.0438 / sqrt(6) = 0.01789.
		// cluster residuals S_g - mean * n_g = -0.12 and +0.12; variance = 0.0288 * (2 / 1) / 36
		// = 0.0016; se_event = 0.04; t_event = -1.5.
		const fills = [
			...[0, 1, 2].map(() => fill({ conditionId: "0xa", eventKey: "A" })),
			...[0, 1, 2].map(() => fill({ conditionId: "0xb", eventKey: "B" })),
		];
		const r = computeMakerMarkout({
			fills,
			sinceMs: T0,
			untilMs: T0 + 10 * 60_000,
			horizonsMs: [H60],
			tradesByCondition: tape({
				"0xa": [print({ price: 0.4, timestampMs: T0 + H60 })],
				"0xb": [print({ price: 0.48, timestampMs: T0 + H60 })],
			}),
		});
		const h = r.byHorizon[H60];
		expect(h?.n).toBe(6);
		expect(h?.events).toBe(2);
		expect(h?.mean).toBeCloseTo(-0.06, 10);
		expect((h?.std as number) / Math.sqrt(6)).toBeCloseTo(0.017889, 5);
		expect(h?.seEvent).toBeCloseTo(0.04, 10);
		expect(h?.tEvent).toBeCloseTo(-1.5, 10);
	});

	it("gives no event standard error from a single event", () => {
		const r = computeMakerMarkout({
			fills: [fill(), fill({ timestampMs: T0 + 1_000 })],
			sinceMs: T0,
			untilMs: T0 + 10 * 60_000,
			horizonsMs: [H60],
			tradesByCondition: tape({
				"0xc1": [
					print({ timestampMs: T0 + H60 }),
					print({ timestampMs: T0 + H60 + 1_000 }),
				],
			}),
		});
		expect(r.byHorizon[H60]?.events).toBe(1);
		expect(r.byHorizon[H60]?.seEvent).toBeNull();
		expect(r.byHorizon[H60]?.tEvent).toBeNull();
	});
});

describe("normalizeConditionKey", () => {
	it("strips the prediction-market prefix and lowercases", () => {
		expect(normalizeConditionKey(" prediction-market:polymarket:0xAB ")).toBe(
			"0xab",
		);
	});
});
