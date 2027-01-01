// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/market-data/kalshi-macro-feed`
 * Purpose: Unit tests for the unauthenticated public Kalshi 7-series macro
 *   survival-curve adapter (`story.5078` / `subtask.5026` / `subtask.5027`).
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createKalshiMacroFeed,
	isAllowedKalshiMacroSeries,
	KALSHI_MACRO_ALLOWED_SERIES,
	KALSHI_MACRO_MAX_RESPONSE_BYTES,
	KALSHI_MACRO_MIN_REQUEST_SPACING_MS,
	kalshiMacroPairKey,
	parseKalshiDollarQuote,
	parseKalshiGreaterStrikeK10,
	parseKalshiMacroEventsResponse,
	parseKalshiMacroEventYm,
} from "@/adapters/server/market-data/kalshi-macro-feed";
import { EVENT_NAMES } from "@/shared/observability/events";

function createTestLogger() {
	const info: Array<{ fields: Record<string, unknown>; msg?: string }> = [];
	const warn: Array<{ fields: Record<string, unknown>; msg?: string }> = [];
	const logger: LoggerPort = {
		info(fields, msg) {
			info.push({ fields: (fields ?? {}) as Record<string, unknown>, msg });
		},
		warn(fields, msg) {
			warn.push({ fields: (fields ?? {}) as Record<string, unknown>, msg });
		},
		error(fields, msg) {
			warn.push({ fields: (fields ?? {}) as Record<string, unknown>, msg });
		},
		debug() {},
		child() {
			return logger;
		},
	};
	return { logger, info, warn };
}

function makeJsonResponse(
	body: unknown,
	init?: { status?: number; headers?: Record<string, string> },
): Response {
	return new Response(JSON.stringify(body), {
		status: init?.status ?? 200,
		headers: {
			"content-type": "application/json",
			...(init?.headers ?? {}),
		},
	});
}

afterEach(() => {
	vi.useRealTimers();
});

describe("kalshi-macro-feed whitelist and pure parsers", () => {
	it("whitelists strictly the 7 verified BLS/BEA series", () => {
		expect([...KALSHI_MACRO_ALLOWED_SERIES]).toEqual([
			"KXCPI",
			"KXCPICORE",
			"KXCPICOREYOY",
			"KXCPIYOY",
			"KXPAYROLLS",
			"KXPCECORE",
			"KXU3",
		]);
		for (const series of KALSHI_MACRO_ALLOWED_SERIES) {
			expect(isAllowedKalshiMacroSeries(series)).toBe(true);
		}
		expect(isAllowedKalshiMacroSeries("KXGDP")).toBe(false);
		expect(isAllowedKalshiMacroSeries("KXFED")).toBe(false);
		expect(isAllowedKalshiMacroSeries("KXPAYROLLS")).toBe(true);
		expect(isAllowedKalshiMacroSeries("KXHIGHMIA")).toBe(false);
		expect(kalshiMacroPairKey("kxcpiyoy", "2027-01")).toBe("KXCPIYOY|2027-01");
		expect(kalshiMacroPairKey("kxpayrolls", "2026-12")).toBe(
			"KXPAYROLLS|2026-12",
		);
	});

	it("enforces Trap #16 dollar-string parsing and never divides integer cents by 100", () => {
		expect(
			parseKalshiDollarQuote({
				yes_bid_dollars: "0.4200",
				yes_ask_dollars: "0.4600",
			}),
		).toEqual({ yesBid: 0.42, yesAsk: 0.46 });
		// Integer cents fallback fields must be ignored / rejected.
		expect(
			parseKalshiDollarQuote({
				yes_bid: 42,
				yes_ask: 46,
			} as Parameters<typeof parseKalshiDollarQuote>[0]),
		).toBeNull();
		// Out-of-range dollar strings (>1, negative, blank, crossed, >0.25 spread) fail closed.
		expect(
			parseKalshiDollarQuote({ yes_bid_dollars: "42", yes_ask_dollars: "46" }),
		).toBeNull();
		expect(
			parseKalshiDollarQuote({
				yes_bid_dollars: "-0.01",
				yes_ask_dollars: "0.10",
			}),
		).toBeNull();
		expect(
			parseKalshiDollarQuote({
				yes_bid_dollars: "",
				yes_ask_dollars: "0.10",
			}),
		).toBeNull();
		expect(
			parseKalshiDollarQuote({
				yes_bid_dollars: "0.50",
				yes_ask_dollars: "0.48",
			}),
		).toBeNull();
		expect(
			parseKalshiDollarQuote({
				yes_bid_dollars: "0.20",
				yes_ask_dollars: "0.50",
			}),
		).toBeNull();
	});

	it("strictly parses greater strikes into exact integer tenths k10", () => {
		expect(
			parseKalshiGreaterStrikeK10({
				strike_type: "greater",
				floor_strike: 2.6,
			}),
		).toBe(26);
		expect(
			parseKalshiGreaterStrikeK10({
				strike_type: "greater",
				floor_strike: "-0.0",
			}),
		).toBe(0);
		expect(
			parseKalshiGreaterStrikeK10({
				strike_type: "greater",
				floor_strike: "-0.2",
			}),
		).toBe(-2);
		expect(
			parseKalshiGreaterStrikeK10({
				strike_type: "between",
				floor_strike: 2.5,
			}),
		).toBeNull();
		expect(
			parseKalshiGreaterStrikeK10({ strike_type: "less", floor_strike: 2.5 }),
		).toBeNull();
		expect(
			parseKalshiGreaterStrikeK10({
				strike_type: "greater_or_equal",
				floor_strike: 2.5,
			}),
		).toBeNull();
		expect(
			parseKalshiGreaterStrikeK10({
				strike_type: "greater",
				floor_strike: 2.35,
			}),
		).toBeNull();
	});

	it("parses KXPAYROLLS-26DEC greater strikes as raw integer multiples of 1000 (never * 10)", () => {
		expect(
			parseKalshiGreaterStrikeK10(
				{ strike_type: "greater", floor_strike: -25000 },
				"KXPAYROLLS",
			),
		).toBe(-25000);
		expect(
			parseKalshiGreaterStrikeK10(
				{ strike_type: "greater", floor_strike: "-0" },
				"KXPAYROLLS",
			),
		).toBe(0);
		expect(
			parseKalshiGreaterStrikeK10(
				{ strike_type: "greater", floor_strike: 250000 },
				"KXPAYROLLS",
			),
		).toBe(250000);
		expect(
			parseKalshiGreaterStrikeK10(
				{ strike_type: "greater", floor_strike: "25000.0" },
				"KXPAYROLLS",
			),
		).toBe(25000);
		expect(
			parseKalshiGreaterStrikeK10(
				{ strike_type: "greater", floor_strike: 25500 },
				"KXPAYROLLS",
			),
		).toBeNull();
		expect(
			parseKalshiGreaterStrikeK10(
				{ strike_type: "greater", floor_strike: 25000.5 },
				"KXPAYROLLS",
			),
		).toBeNull();
		expect(
			parseKalshiGreaterStrikeK10(
				{ strike_type: "greater_or_equal", floor_strike: 25000 },
				"KXPAYROLLS",
			),
		).toBeNull();

		const parsed = parseKalshiMacroEventsResponse({
			seriesTicker: "KXPAYROLLS",
			receiptAtMs: 1_700_000_000_000,
			body: {
				events: [
					{
						event_ticker: "KXPAYROLLS-26DEC",
						series_ticker: "KXPAYROLLS",
						markets: [
							{
								strike_type: "greater",
								floor_strike: 25000,
								yes_bid_dollars: "0.58",
								yes_ask_dollars: "0.62",
								close_time: "2027-01-08T13:29:00Z",
							},
							{
								strike_type: "greater",
								floor_strike: 0,
								yes_bid_dollars: "0.78",
								yes_ask_dollars: "0.82",
								close_time: "2027-01-08T13:29:00Z",
							},
							{
								strike_type: "greater",
								floor_strike: -25000,
								yes_bid_dollars: "0.90",
								yes_ask_dollars: "0.94",
								close_time: "2027-01-08T13:29:00Z",
							},
							{
								strike_type: "greater_or_equal",
								floor_strike: 50000,
								yes_bid_dollars: "0.38",
								yes_ask_dollars: "0.42",
								close_time: "2027-01-08T13:29:00Z",
							},
							{
								strike_type: "greater",
								floor_strike: 25500,
								yes_bid_dollars: "0.50",
								yes_ask_dollars: "0.54",
								close_time: "2027-01-08T13:29:00Z",
							},
						],
					},
				],
			},
		});
		expect(parsed.matchedEvents).toBe(1);
		expect(parsed.ignoredNonGreaterCount).toBe(2);
		expect(parsed.curves[0]).toMatchObject({
			seriesTicker: "KXPAYROLLS",
			eventTicker: "KXPAYROLLS-26DEC",
			ym: "2026-12",
			pairKey: "KXPAYROLLS|2026-12",
			strikes: [
				{ k10: -25000, yesBid: 0.9, yesAsk: 0.94 },
				{ k10: 0, yesBid: 0.78, yesAsk: 0.82 },
				{ k10: 25000, yesBid: 0.58, yesAsk: 0.62 },
			],
		});
	});

	it("reports series_count: 7 when refreshing all allowed series", async () => {
		const { logger, info } = createTestLogger();
		let nowMs = 1_700_000_000_000;
		const fetchFn: typeof fetch = vi.fn(async (url) => {
			const match = /series_ticker=([^&]+)/.exec(String(url));
			const series = match?.[1] ?? "UNKNOWN";
			const isPayrolls = series === "KXPAYROLLS";
			return makeJsonResponse({
				events: [
					{
						event_ticker: `${series}-26DEC`,
						series_ticker: series,
						markets: [
							{
								strike_type: "greater",
								floor_strike: isPayrolls ? 0 : 2.5,
								yes_bid_dollars: "0.68",
								yes_ask_dollars: "0.72",
								close_time: "2027-01-08T13:29:00Z",
							},
							{
								strike_type: "greater",
								floor_strike: isPayrolls ? 25000 : 2.6,
								yes_bid_dollars: "0.43",
								yes_ask_dollars: "0.47",
								close_time: "2027-01-08T13:29:00Z",
							},
						],
					},
				],
			});
		});
		const feed = createKalshiMacroFeed({
			logger,
			fetchFn,
			now: () => nowMs,
			sleepFn: async (ms) => {
				nowMs += ms;
			},
		});
		const byPair = await feed.refreshSeries();
		expect(byPair.size).toBe(7);
		expect(byPair.get("KXPAYROLLS|2026-12")?.strikes[1]?.k10).toBe(25000);
		expect(info[info.length - 1]?.fields.series_count).toBe(7);
		feed.close();
	});

	it("parses event year-month and rejects duplicates, non-matching series, and <2 strikes", () => {
		expect(parseKalshiMacroEventYm({ eventTicker: "KXCPIYOY-27JAN" })).toBe(
			"2027-01",
		);
		expect(
			parseKalshiMacroEventYm({
				eventTicker: "UNKNOWN",
				strikeDate: "2027-02-12T13:30:00Z",
			}),
		).toBe("2027-02");

		const parsed = parseKalshiMacroEventsResponse({
			seriesTicker: "KXCPIYOY",
			receiptAtMs: 1_700_000_000_000,
			body: {
				events: [
					{
						event_ticker: "KXCPIYOY-27JAN",
						series_ticker: "KXCPIYOY",
						markets: [
							{
								strike_type: "greater",
								floor_strike: 2.6,
								yes_bid_dollars: "0.43",
								yes_ask_dollars: "0.47",
								close_time: "2027-02-12T13:29:00Z",
							},
							{
								strike_type: "greater",
								floor_strike: 2.5,
								yes_bid_dollars: "0.68",
								yes_ask_dollars: "0.72",
								close_time: "2027-02-12T13:29:00Z",
							},
							{
								strike_type: "between",
								floor_strike: 2.5,
								yes_bid_dollars: "0.20",
								yes_ask_dollars: "0.24",
								close_time: "2027-02-12T13:29:00Z",
							},
						],
					},
					{
						event_ticker: "KXCPIYOY-27FEB-DUP",
						series_ticker: "KXCPIYOY",
						markets: [
							{
								strike_type: "greater",
								floor_strike: 2.5,
								yes_bid_dollars: "0.60",
								yes_ask_dollars: "0.64",
								close_time: "2027-03-12T13:29:00Z",
							},
							{
								strike_type: "greater",
								floor_strike: 2.5,
								yes_bid_dollars: "0.58",
								yes_ask_dollars: "0.62",
								close_time: "2027-03-12T13:29:00Z",
							},
						],
					},
					{
						event_ticker: "KXGDP-27Q1",
						series_ticker: "KXGDP",
						markets: [
							{
								strike_type: "greater",
								floor_strike: 2.0,
								yes_bid_dollars: "0.50",
								yes_ask_dollars: "0.52",
								close_time: "2027-04-30T12:30:00Z",
							},
							{
								strike_type: "greater",
								floor_strike: 2.1,
								yes_bid_dollars: "0.40",
								yes_ask_dollars: "0.42",
								close_time: "2027-04-30T12:30:00Z",
							},
						],
					},
				],
			},
		});
		expect(parsed.matchedEvents).toBe(1);
		expect(parsed.rejectedCount).toBe(2);
		expect(parsed.ignoredNonGreaterCount).toBe(1);
		expect(parsed.curves[0]).toMatchObject({
			seriesTicker: "KXCPIYOY",
			eventTicker: "KXCPIYOY-27JAN",
			ym: "2027-01",
			pairKey: "KXCPIYOY|2027-01",
			strikes: [
				{ k10: 25, yesBid: 0.68, yesAsk: 0.72 },
				{ k10: 26, yesBid: 0.43, yesAsk: 0.47 },
			],
		});
	});
});

describe("createKalshiMacroFeed pacing, cooldown, and bounds", () => {
	it("enforces >= 300ms spacing, host-level 429 Retry-After cooldown, and emits POLY_KALSHI_MACRO_FEED", async () => {
		const { logger, info, warn } = createTestLogger();
		let nowMs = 1_700_000_000_000;
		const sleeps: number[] = [];
		const urls: string[] = [];
		const fetchFn: typeof fetch = vi.fn(async (url) => {
			urls.push(String(url));
			if (urls.length === 1) {
				return makeJsonResponse(
					{
						events: [
							{
								event_ticker: "KXCPIYOY-27JAN",
								series_ticker: "KXCPIYOY",
								markets: [
									{
										strike_type: "greater",
										floor_strike: 2.5,
										yes_bid_dollars: "0.68",
										yes_ask_dollars: "0.72",
										close_time: "2027-02-12T13:29:00Z",
									},
									{
										strike_type: "greater",
										floor_strike: 2.6,
										yes_bid_dollars: "0.43",
										yes_ask_dollars: "0.47",
										close_time: "2027-02-12T13:29:00Z",
									},
								],
							},
						],
					},
					{ status: 200 },
				);
			}
			return new Response("rate limited", {
				status: 429,
				headers: { "retry-after": "5" },
			});
		});

		const feed = createKalshiMacroFeed({
			logger,
			fetchFn,
			now: () => nowMs,
			sleepFn: async (ms) => {
				sleeps.push(ms);
				nowMs += ms;
			},
		});

		// Unwhitelisted series rejected without network call.
		const badSub = feed.subscribe(
			{ seriesTicker: "KXGDP", eventTicker: "KXGDP-27Q1" },
			() => {},
		);
		expect(badSub.seriesTicker).toBeNull();
		expect(badSub.current()).toBeNull();

		const byPair = await feed.refreshSeries(["KXCPIYOY", "KXU3", "KXPCECORE"]);
		expect(urls).toHaveLength(2); // 3rd series skipped due to host-level 429 cooldown
		expect(sleeps).toEqual([KALSHI_MACRO_MIN_REQUEST_SPACING_MS]);
		expect(byPair.get("KXCPIYOY|2027-01")?.eventTicker).toBe("KXCPIYOY-27JAN");
		expect(
			info.some((e) => e.fields.event === EVENT_NAMES.POLY_KALSHI_MACRO_FEED),
		).toBe(true);
		expect(
			warn.some(
				(e) =>
					e.fields.event === EVENT_NAMES.POLY_KALSHI_MACRO_FEED &&
					e.fields.r429 === 1,
			),
		).toBe(true);

		// Calling refreshSeries again while in host cooldown performs zero fetches.
		await feed.refreshSeries(["KXPCECORE"]);
		expect(urls).toHaveLength(2);

		feed.close();
	});

	it("fails closed when response exceeds maxResponseBytes", async () => {
		const { logger, warn } = createTestLogger();
		const bigBody = "x".repeat(64);
		const fetchFn: typeof fetch = vi.fn(
			async () =>
				new Response(bigBody, {
					status: 200,
					headers: { "content-length": String(bigBody.length) },
				}),
		);
		const feed = createKalshiMacroFeed({
			logger,
			fetchFn,
			maxResponseBytes: Math.min(32, KALSHI_MACRO_MAX_RESPONSE_BYTES),
		});
		const out = await feed.refreshSeries(["KXCPI"]);
		expect(out.size).toBe(0);
		expect(warn.some((e) => e.fields.error_code === "response_too_large")).toBe(
			true,
		);
		feed.close();
	});

	it("fails closed on duplicate open events sharing the same series|ym pairKey", async () => {
		const { logger } = createTestLogger();
		const fetchFn: typeof fetch = vi.fn(async () =>
			makeJsonResponse({
				events: [
					{
						event_ticker: "KXCPIYOY-27JAN-A",
						series_ticker: "KXCPIYOY",
						markets: [
							{
								strike_type: "greater",
								floor_strike: 2.5,
								yes_bid_dollars: "0.68",
								yes_ask_dollars: "0.72",
								close_time: "2027-02-12T13:29:00Z",
							},
							{
								strike_type: "greater",
								floor_strike: 2.6,
								yes_bid_dollars: "0.43",
								yes_ask_dollars: "0.47",
								close_time: "2027-02-12T13:29:00Z",
							},
						],
					},
					{
						event_ticker: "KXCPIYOY-27JAN-B",
						series_ticker: "KXCPIYOY",
						markets: [
							{
								strike_type: "greater",
								floor_strike: 2.5,
								yes_bid_dollars: "0.68",
								yes_ask_dollars: "0.72",
								close_time: "2027-02-12T13:29:00Z",
							},
							{
								strike_type: "greater",
								floor_strike: 2.6,
								yes_bid_dollars: "0.43",
								yes_ask_dollars: "0.47",
								close_time: "2027-02-12T13:29:00Z",
							},
						],
					},
				],
			}),
		);
		const feed = createKalshiMacroFeed({ logger, fetchFn });
		const out = await feed.refreshSeries(["KXCPIYOY"]);
		expect(out.has("KXCPIYOY|2027-01")).toBe(false);
		feed.close();
	});

	it("serializes concurrent refreshSeries calls through a global spacing mutex with zero duplicate fetches", async () => {
		const { logger } = createTestLogger();
		let nowMs = 1_700_000_000_000;
		let inFlight = 0;
		let maxConcurrent = 0;
		const starts: Array<{ series: string; atMs: number }> = [];
		const sleeps: number[] = [];

		const fetchFn: typeof fetch = vi.fn(async (url) => {
			const match = /series_ticker=([^&]+)/.exec(String(url));
			const series = match?.[1] ?? "UNKNOWN";
			inFlight += 1;
			maxConcurrent = Math.max(maxConcurrent, inFlight);
			starts.push({ series, atMs: nowMs });
			// Simulate async response time inside the mutex.
			await Promise.resolve();
			await Promise.resolve();
			inFlight -= 1;
			return makeJsonResponse({
				events: [
					{
						event_ticker: `${series}-27JAN`,
						series_ticker: series,
						markets: [
							{
								strike_type: "greater",
								floor_strike: 2.5,
								yes_bid_dollars: "0.68",
								yes_ask_dollars: "0.72",
								close_time: "2027-02-12T13:29:00Z",
							},
							{
								strike_type: "greater",
								floor_strike: 2.6,
								yes_bid_dollars: "0.43",
								yes_ask_dollars: "0.47",
								close_time: "2027-02-12T13:29:00Z",
							},
						],
					},
				],
			});
		});

		const feed = createKalshiMacroFeed({
			logger,
			fetchFn,
			now: () => nowMs,
			sleepFn: async (ms) => {
				sleeps.push(ms);
				nowMs += ms;
			},
		});

		const [a, b, c] = await Promise.all([
			feed.refreshSeries(["KXCPIYOY", "KXU3"]),
			feed.refreshSeries(["KXCPIYOY", "KXU3"]),
			feed.refreshSeries(["KXPCECORE"]),
		]);

		expect(maxConcurrent).toBe(1);
		expect(starts.map((s) => s.series).sort()).toEqual([
			"KXCPIYOY",
			"KXPCECORE",
			"KXU3",
		]);
		for (let i = 1; i < starts.length; i += 1) {
			const prev = starts[i - 1];
			const curr = starts[i];
			if (!prev || !curr) throw new Error("missing start timestamp");
			expect(curr.atMs - prev.atMs).toBeGreaterThanOrEqual(
				KALSHI_MACRO_MIN_REQUEST_SPACING_MS,
			);
		}
		expect(
			sleeps.every((ms) => ms >= KALSHI_MACRO_MIN_REQUEST_SPACING_MS),
		).toBe(true);
		expect(a.has("KXCPIYOY|2027-01")).toBe(true);
		expect(b.has("KXU3|2027-01")).toBe(true);
		expect(c.has("KXPCECORE|2027-01")).toBe(true);
		feed.close();
	});
});
