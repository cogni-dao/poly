// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/market-data/metar-weather-universe-source`
 * Purpose: Unit tests for bounded Gamma `/events/keyset` cursor pagination,
 *   gzip header, cross-page dedupe, stall/truncation/error/timeout/byte-cap
 *   fail-closed guards, and composition with
 *   `createMetarWeatherScannerService` (`story.5073`).
 * Links: app/src/adapters/server/market-data/metar-weather-universe-source.ts
 * @internal
 */

import { describe, expect, it } from "vitest";
import { classifyMetarTemperatureContract as classifyParserContract } from "@/adapters/server/market-data/metar-weather-parser";
import { createMetarWeatherUniverseSource } from "@/adapters/server/market-data/metar-weather-universe-source";
import { createMetarWeatherScannerService } from "@/bootstrap/metar-weather-scanner";
import { classifyMetarTemperatureContract as classifySelectorContract } from "@/features/algorithms/selectors";

const NOW_MS = Date.parse("2026-12-30T03:00:00Z");
const RESOLUTION_DATE = "2026-12-31T05:00:00Z"; // 2026-12-31T00:00 EST (+3h = 05:00Z)

function makeMetarEvent(args: {
	readonly id: string;
	readonly slug: string;
	readonly conditionId: string;
	readonly icao?: string;
	readonly bracketLabel?: string;
	readonly resolutionDate?: string;
	readonly bestBid?: string;
	readonly bestAsk?: string;
	readonly liquidityNum?: number;
}) {
	const icao = args.icao ?? "KLGA";
	const bracketLabel = args.bracketLabel ?? "40-41°F";
	const resolutionSource = `https://aviationweather.gov/api/data/metar?ids=${icao}&format=raw&date=${args.resolutionDate ?? RESOLUTION_DATE}`;
	return {
		id: args.id,
		slug: args.slug,
		resolutionSource,
		markets: [
			{
				conditionId: args.conditionId,
				question: `Will highest temperature in NYC be ${bracketLabel}?`,
				groupItemTitle: bracketLabel,
				resolutionSource,
				clobTokenIds: JSON.stringify([
					`${args.conditionId}-yes`,
					`${args.conditionId}-no`,
				]),
				orderPriceMinTickSize: 0.01,
				orderMinSize: 5,
				closed: false,
				acceptingOrders: true,
				umaResolutionStatus: "pending",
				bestBid: args.bestBid ?? "0.42",
				bestAsk: args.bestAsk ?? "0.45",
				liquidityNum: args.liquidityNum ?? 2500,
			},
		],
	};
}

function makeNonMetarEvent(id: string, slug: string) {
	return {
		id,
		slug,
		resolutionSource: "https://earthquake.usgs.gov/earthquakes/feed/",
		markets: [
			{
				conditionId: `0xnonmetar-${id}`,
				question: "Will a major earthquake occur?",
				groupItemTitle: "Yes",
			},
		],
	};
}

function jsonResponse(payload: unknown, init?: ResponseInit): Response {
	return new Response(JSON.stringify(payload), {
		status: 200,
		headers: { "content-type": "application/json" },
		...init,
	});
}

function keysetResponse(
	events: readonly unknown[],
	nextCursor?: string | null,
	init?: ResponseInit,
): Response {
	const body: Record<string, unknown> = { events };
	if (nextCursor !== undefined) {
		body.next_cursor = nextCursor;
	}
	return jsonResponse(body, init);
}

describe("createMetarWeatherUniverseSource /events/keyset pagination (story.5073)", () => {
	it("paginates monotonically with after_cursor, order=id, ascending=true, and gzip header until next_cursor is absent", async () => {
		const calls: Array<{ url: string; headers: Headers }> = [];
		const pages = [
			{
				events: [
					makeMetarEvent({
						id: "100",
						slug: "nyc-dec-30",
						conditionId: "0xcond-1",
					}),
					makeNonMetarEvent("101", "quake-dec-30"),
				],
				nextCursor: "cur+1/==",
			},
			{
				events: [
					makeNonMetarEvent("102", "volcano-dec-30"),
					makeMetarEvent({
						id: "103",
						slug: "milan-dec-30",
						conditionId: "0xcond-2",
						icao: "LIMC",
						bracketLabel: "7°C",
						resolutionDate: "2026-12-31T02:00:00Z",
					}),
				],
				nextCursor: "cur-2",
			},
			{
				events: [
					makeMetarEvent({
						id: "104",
						slug: "london-dec-30",
						conditionId: "0xcond-3",
						icao: "EGLC",
						bracketLabel: "10°C or higher",
						resolutionDate: "2026-12-31T03:00:00Z",
					}),
				],
				nextCursor: null,
			},
		];

		const source = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test///",
			pageSize: 2,
			maxPages: 5,
			now: () => NOW_MS,
			fetchFn: async (input, init) => {
				calls.push({
					url: String(input),
					headers: new Headers(init?.headers),
				});
				const page = pages[calls.length - 1];
				return keysetResponse(page?.events ?? [], page?.nextCursor);
			},
		});

		const result = await source.read();
		expect(result.scanComplete).toBe(true);
		expect(result.pagesFetched).toBe(3);
		expect(result.eventsScanned).toBe(5);
		expect(result.warnings).toEqual([]);
		expect(result.readAtMs).toBe(NOW_MS);
		expect(result.items.map((i) => i.conditionId)).toEqual([
			"0xcond-1",
			"0xcond-2",
			"0xcond-3",
		]);
		expect(result.items[0]).toMatchObject({
			stationIcao: "KLGA",
			stationUtcOffsetMin: -300,
			unit: "F",
			bracketMinInclusive: 40,
			bracketMaxInclusive: 41,
			spreadCents: 3,
			liquidityUsd: 2500,
		});
		expect(result.items[2]).toMatchObject({
			stationIcao: "EGLC",
			unit: "C",
			bracketMinInclusive: 10,
			bracketMaxInclusive: null,
		});

		expect(calls.map((c) => c.url)).toEqual([
			"https://gamma.test/events/keyset?active=true&closed=false&limit=2&order=id&ascending=true&tag_slug=weather",
			"https://gamma.test/events/keyset?active=true&closed=false&limit=2&order=id&ascending=true&tag_slug=weather&after_cursor=cur%2B1%2F%3D%3D",
			"https://gamma.test/events/keyset?active=true&closed=false&limit=2&order=id&ascending=true&tag_slug=weather&after_cursor=cur-2",
		]);
		for (const call of calls) {
			expect(call.headers.get("accept")).toBe("application/json");
			expect(call.headers.get("accept-encoding")).toBe("gzip");
		}
	});

	it("marks scanComplete true on exact-multiple boundary after empty terminal page without next_cursor", async () => {
		let callCount = 0;
		const pages = [
			{
				events: [
					makeMetarEvent({ id: "1", slug: "ev-1", conditionId: "0x1" }),
					makeMetarEvent({ id: "2", slug: "ev-2", conditionId: "0x2" }),
				],
				nextCursor: "c1",
			},
			{
				events: [
					makeMetarEvent({ id: "3", slug: "ev-3", conditionId: "0x3" }),
					makeMetarEvent({ id: "4", slug: "ev-4", conditionId: "0x4" }),
				],
				nextCursor: "c2",
			},
			{
				events: [],
				nextCursor: undefined,
			},
		];
		const source = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 4,
			now: () => NOW_MS,
			fetchFn: async () => {
				const page = pages[callCount];
				callCount += 1;
				return keysetResponse(page?.events ?? [], page?.nextCursor);
			},
		});

		const result = await source.read();
		expect(callCount).toBe(3);
		expect(result.scanComplete).toBe(true);
		expect(result.pagesFetched).toBe(3);
		expect(result.eventsScanned).toBe(4);
		expect(result.warnings).toEqual([]);
		expect(result.items).toHaveLength(4);
	});

	it("deduplicates repeated conditionIds across pages", async () => {
		const pages = [
			{
				events: [
					makeMetarEvent({ id: "1", slug: "ev-1", conditionId: "0xdup" }),
					makeMetarEvent({ id: "2", slug: "ev-2", conditionId: "0xunique-a" }),
				],
				nextCursor: "c1",
			},
			{
				events: [
					makeMetarEvent({ id: "3", slug: "ev-3", conditionId: "0xdup" }),
				],
				nextCursor: undefined,
			},
		];
		let idx = 0;
		const source = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 5,
			now: () => NOW_MS,
			fetchFn: async () => {
				const page = pages[idx++];
				return keysetResponse(page?.events ?? [], page?.nextCursor);
			},
		});

		const result = await source.read();
		expect(result.scanComplete).toBe(true);
		expect(result.items.map((i) => i.conditionId)).toEqual([
			"0xdup",
			"0xunique-a",
		]);
	});

	it("fails closed with gamma_weather_truncated when hitting maxPages or maxEvents with next_cursor remaining", async () => {
		let maxPagesCalls = 0;
		const fullPage = (start: number) => [
			makeMetarEvent({
				id: String(start),
				slug: `ev-${start}`,
				conditionId: `0x${start}`,
			}),
			makeMetarEvent({
				id: String(start + 1),
				slug: `ev-${start + 1}`,
				conditionId: `0x${start + 1}`,
			}),
		];
		const limitedByPages = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 2,
			now: () => NOW_MS,
			fetchFn: async () => {
				maxPagesCalls += 1;
				return keysetResponse(
					fullPage(maxPagesCalls * 10),
					`c${maxPagesCalls}`,
				);
			},
		});
		const pagesRes = await limitedByPages.read();
		expect(maxPagesCalls).toBe(2);
		expect(pagesRes.scanComplete).toBe(false);
		expect(pagesRes.pagesFetched).toBe(2);
		expect(pagesRes.eventsScanned).toBe(4);
		expect(pagesRes.warnings).toEqual(["gamma_weather_truncated"]);
		expect(pagesRes.items).toHaveLength(4);

		const maxEventsUrls: string[] = [];
		const limitedByEvents = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 5,
			maxEvents: 3,
			now: () => NOW_MS,
			fetchFn: async (input) => {
				maxEventsUrls.push(String(input));
				const start = maxEventsUrls.length * 10;
				if (maxEventsUrls.length === 1) {
					return keysetResponse(fullPage(start), "c1");
				}
				return keysetResponse(
					[
						makeMetarEvent({
							id: String(start),
							slug: `ev-${start}`,
							conditionId: `0x${start}`,
						}),
					],
					"c2",
				);
			},
		});
		const eventsRes = await limitedByEvents.read();
		expect(maxEventsUrls).toHaveLength(2);
		expect(maxEventsUrls[1]).toContain("limit=1");
		expect(maxEventsUrls[1]).toContain("after_cursor=c1");
		expect(eventsRes.scanComplete).toBe(false);
		expect(eventsRes.eventsScanned).toBe(3);
		expect(eventsRes.warnings).toEqual(["gamma_weather_truncated"]);
		expect(eventsRes.items).toHaveLength(3);
	});

	it("fails closed with gamma_weather_pagination_stalled on repeated IDs, cycled cursor, or empty page with cursor", async () => {
		const repeated = [
			makeMetarEvent({ id: "10", slug: "ev-10", conditionId: "0x10" }),
			makeMetarEvent({ id: "11", slug: "ev-11", conditionId: "0x11" }),
		];
		let repeatedCalls = 0;
		const repeatedIdsSource = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 5,
			now: () => NOW_MS,
			fetchFn: async () => {
				repeatedCalls += 1;
				return keysetResponse(repeated, `c${repeatedCalls}`);
			},
		});
		const repeatedIdsRes = await repeatedIdsSource.read();
		expect(repeatedCalls).toBe(2);
		expect(repeatedIdsRes.scanComplete).toBe(false);
		expect(repeatedIdsRes.pagesFetched).toBe(2);
		expect(repeatedIdsRes.warnings).toEqual([
			"gamma_weather_pagination_stalled",
		]);
		expect(repeatedIdsRes.items.map((i) => i.conditionId)).toEqual([
			"0x10",
			"0x11",
		]);

		let cycleCalls = 0;
		const cycledCursorSource = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 5,
			now: () => NOW_MS,
			fetchFn: async () => {
				cycleCalls += 1;
				return keysetResponse(
					[
						makeMetarEvent({
							id: String(cycleCalls),
							slug: `ev-${cycleCalls}`,
							conditionId: `0x${cycleCalls}`,
						}),
					],
					"same-cursor",
				);
			},
		});
		const cycledRes = await cycledCursorSource.read();
		expect(cycleCalls).toBe(2);
		expect(cycledRes.scanComplete).toBe(false);
		expect(cycledRes.warnings).toEqual(["gamma_weather_pagination_stalled"]);

		let emptyWithCursorCalls = 0;
		const emptyWithCursorSource = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 5,
			now: () => NOW_MS,
			fetchFn: async () => {
				emptyWithCursorCalls += 1;
				return keysetResponse([], "still-more");
			},
		});
		const emptyRes = await emptyWithCursorSource.read();
		expect(emptyWithCursorCalls).toBe(1);
		expect(emptyRes.scanComplete).toBe(false);
		expect(emptyRes.warnings).toEqual(["gamma_weather_pagination_stalled"]);
	});

	it("fails closed on mid-scan HTTP error, invalid JSON, invalid envelope, invalid cursor, AbortError, and deadline while retaining page 0 items", async () => {
		const page0 = [
			makeMetarEvent({ id: "1", slug: "ev-1", conditionId: "0x1" }),
			makeMetarEvent({ id: "2", slug: "ev-2", conditionId: "0x2" }),
		];

		let http502Cancelled = false;
		const scenarios: Array<{
			name: string;
			warning: string;
			secondResponse: () => Promise<Response> | Response;
		}> = [
			{
				name: "http_502",
				warning: "gamma_weather_http_502",
				secondResponse: () =>
					new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(Buffer.from("bad gateway", "utf8"));
							},
							cancel() {
								http502Cancelled = true;
							},
						}),
						{ status: 502 },
					),
			},
			{
				name: "invalid_json",
				warning: "gamma_weather_invalid_json",
				secondResponse: () =>
					new Response("{not-json", {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
			},
			{
				name: "invalid_envelope_object",
				warning: "gamma_weather_invalid_envelope",
				secondResponse: () => jsonResponse({ error: "unexpected" }),
			},
			{
				name: "invalid_envelope_array",
				warning: "gamma_weather_invalid_envelope",
				secondResponse: () => jsonResponse([]),
			},
			{
				name: "invalid_cursor_type",
				warning: "gamma_weather_invalid_cursor",
				secondResponse: () => jsonResponse({ events: [], next_cursor: 123 }),
			},
			{
				name: "abort_error",
				warning: "gamma_weather_AbortError",
				secondResponse: async () => {
					const err = new Error("aborted");
					err.name = "AbortError";
					throw err;
				},
			},
		];

		for (const sc of scenarios) {
			let calls = 0;
			const source = createMetarWeatherUniverseSource({
				gammaBaseUrl: "https://gamma.test",
				pageSize: 2,
				maxPages: 5,
				now: () => NOW_MS,
				fetchFn: async () => {
					calls += 1;
					if (calls === 1) return keysetResponse(page0, "c1");
					return sc.secondResponse();
				},
			});
			const result = await source.read();
			expect(calls, sc.name).toBe(2);
			expect(result.scanComplete, sc.name).toBe(false);
			expect(result.pagesFetched, sc.name).toBe(1);
			expect(result.warnings, sc.name).toEqual([sc.warning]);
			expect(
				result.items.map((i) => i.conditionId),
				sc.name,
			).toEqual(["0x1", "0x2"]);
		}
		expect(http502Cancelled).toBe(true);

		let clock = NOW_MS;
		let deadlineCalls = 0;
		const deadlineSource = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 5,
			timeoutMs: 1_000,
			totalTimeoutMs: 1_500,
			now: () => clock,
			fetchFn: async () => {
				deadlineCalls += 1;
				clock += 2_000;
				return keysetResponse(page0, "c1");
			},
		});
		const deadlineRes = await deadlineSource.read();
		expect(deadlineCalls).toBe(1);
		expect(deadlineRes.scanComplete).toBe(false);
		expect(deadlineRes.warnings).toEqual(["gamma_weather_timeout"]);
		expect(deadlineRes.items).toHaveLength(2);
	});

	it("rejects oversized pages by both content-length header and streamed byte count", async () => {
		let headerCancelled = false;
		const headerStream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(Buffer.from("{}", "utf8"));
			},
			cancel() {
				headerCancelled = true;
			},
		});
		const headerOversized = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 5,
			maxPageBytes: 64,
			now: () => NOW_MS,
			fetchFn: async () =>
				new Response(headerStream, {
					status: 200,
					headers: { "content-length": "100" },
				}),
		});
		const headerRes = await headerOversized.read();
		expect(headerRes.scanComplete).toBe(false);
		expect(headerRes.warnings).toEqual(["gamma_weather_page_too_large"]);
		expect(headerRes.items).toEqual([]);
		expect(headerCancelled).toBe(true);

		let cancelled = false;
		const payloadBytes = Buffer.from(
			JSON.stringify({
				events: [makeMetarEvent({ id: "1", slug: "ev-1", conditionId: "0x1" })],
			}),
			"utf8",
		);
		let chunkIndex = 0;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (chunkIndex === 0) {
					chunkIndex += 1;
					controller.enqueue(payloadBytes.subarray(0, 40));
					return;
				}
				controller.enqueue(payloadBytes.subarray(40));
			},
			cancel() {
				cancelled = true;
			},
		});
		const streamOversized = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 5,
			maxPageBytes: 64,
			now: () => NOW_MS,
			fetchFn: async () => new Response(stream, { status: 200 }),
		});
		const streamRes = await streamOversized.read();
		expect(streamRes.scanComplete).toBe(false);
		expect(streamRes.warnings).toEqual(["gamma_weather_page_too_large"]);
		expect(streamRes.items).toEqual([]);
		expect(cancelled).toBe(true);
	});

	it("propagates scanComplete, warnings, pagesFetched, and eventsScanned through createMetarWeatherScannerService without clobbering warm cache on empty failure", async () => {
		let callsComplete = 0;
		const completeSource = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 4,
			now: () => NOW_MS,
			fetchFn: async () => {
				callsComplete += 1;
				if (callsComplete === 1) {
					return keysetResponse(
						[
							makeMetarEvent({ id: "1", slug: "nyc-1", conditionId: "0xc1" }),
							makeMetarEvent({ id: "2", slug: "nyc-2", conditionId: "0xc2" }),
						],
						"c1",
					);
				}
				return keysetResponse([
					makeMetarEvent({ id: "3", slug: "nyc-3", conditionId: "0xc3" }),
				]);
			},
		});
		const completeScanner = createMetarWeatherScannerService({
			source: completeSource,
			cacheTtlMs: 60_000,
			now: () => NOW_MS,
		});
		const completeOut = await completeScanner.getCandidates({
			held: [],
			liveSlots: 3,
			limit: 10,
		});
		expect(completeOut.ok).toBe(true);
		if (completeOut.ok) {
			expect(completeOut.snapshot.selectorVersion).toBe(
				"metar-weather-ranker/v1",
			);
			expect(completeOut.snapshot.scanComplete).toBe(true);
			expect(completeOut.snapshot.warnings).toEqual([]);
			expect(completeOut.snapshot.pagesFetched).toBe(2);
			expect(completeOut.snapshot.eventsScanned).toBe(3);
			expect(completeOut.snapshot.candidates).toHaveLength(3);
		}

		let clock = NOW_MS;
		let callNum = 0;
		const warmThenFailSource = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 1,
			now: () => clock,
			fetchFn: async () => {
				callNum += 1;
				if (callNum === 1) {
					return keysetResponse(
						[
							makeMetarEvent({ id: "1", slug: "nyc-1", conditionId: "0xc1" }),
							makeMetarEvent({ id: "2", slug: "nyc-2", conditionId: "0xc2" }),
						],
						"c1",
					);
				}
				return new Response("upstream down", { status: 503 });
			},
		});
		const truncatedScanner = createMetarWeatherScannerService({
			source: warmThenFailSource,
			cacheTtlMs: 60_000,
			now: () => clock,
		});
		const truncatedOut = await truncatedScanner.getCandidates({
			held: [],
			liveSlots: 3,
			limit: 10,
		});
		expect(truncatedOut.ok).toBe(true);
		if (truncatedOut.ok) {
			expect(truncatedOut.snapshot.scanComplete).toBe(false);
			expect(truncatedOut.snapshot.warnings).toEqual([
				"gamma_weather_truncated",
			]);
			expect(truncatedOut.snapshot.pagesFetched).toBe(1);
			expect(truncatedOut.snapshot.eventsScanned).toBe(2);
			expect(truncatedOut.snapshot.candidates).toHaveLength(2);
		}

		clock += 61_000;
		const emptyFailOut = await truncatedScanner.getCandidates({
			held: [],
			liveSlots: 3,
			limit: 10,
		});
		expect(emptyFailOut.ok).toBe(true);
		if (emptyFailOut.ok) {
			expect(emptyFailOut.snapshot.scanComplete).toBe(false);
			expect(emptyFailOut.snapshot.warnings).toEqual([
				"gamma_weather_http_503",
			]);
			expect(emptyFailOut.snapshot.pagesFetched).toBe(0);
			expect(emptyFailOut.snapshot.eventsScanned).toBe(0);
			expect(emptyFailOut.snapshot.candidates).toHaveLength(0);
		}

		// Warm cache was not clobbered by empty failure (verified by reading within TTL of the cached snapshot).
		clock = NOW_MS + 30_000;
		const cachedAfterFailOut = await truncatedScanner.getCandidates({
			held: [],
			liveSlots: 3,
			limit: 10,
		});
		expect(cachedAfterFailOut.ok).toBe(true);
		if (cachedAfterFailOut.ok) {
			expect(cachedAfterFailOut.snapshot.warnings).toEqual([
				"gamma_weather_truncated",
			]);
			expect(cachedAfterFailOut.snapshot.candidates).toHaveLength(2);
		}
	});

	it("excludes lowest-temperature, contradictory, and ambiguous METAR events without false pagination stalls and matches selector classifier parity (bug.5373)", async () => {
		const resUrl = `https://aviationweather.gov/api/data/metar?ids=SBGR&format=raw&date=${RESOLUTION_DATE}`;
		const cases = [
			{
				eventSlug: "highest-temperature-in-nyc-on-december-29-2026",
				eventTitle: "Highest temperature in NYC on December 29?",
				marketSlug: "highest-temperature-in-nyc-on-december-29-2026-40-41f",
				question: "Will the highest temperature in NYC be 40-41°F?",
				expected: "daily_high",
			},
			{
				eventSlug: "lowest-temperature-in-sao-paulo-on-december-29-2026",
				eventTitle: "Lowest temperature in Sao Paulo on December 29?",
				marketSlug: "lowest-temperature-in-sao-paulo-on-december-29-2026-18c",
				question: "Will the lowest temperature in Sao Paulo be 18°C?",
				expected: "daily_low",
			},
			{
				eventSlug: "low-temperature-in-miami-on-december-29-2026",
				eventTitle: "",
				marketSlug: "",
				question: "Will Miami stay at 50°F?",
				expected: "daily_low",
			},
			{
				eventSlug: "highest-temperature-in-nyc-on-december-29-2026",
				eventTitle: "Highest temperature in NYC",
				marketSlug: "nyc-temp",
				question: "Will the lowest temperature in NYC be 33°F or below?",
				expected: "unknown",
			},
			{
				eventSlug: "average-temperature-in-nyc-on-december-29-2026",
				eventTitle: "Average temperature in NYC",
				marketSlug: "nyc-avg",
				question: "Will the temperature in NYC be 40°F or higher?",
				expected: "unknown",
			},
			{
				eventSlug: "temperature-in-london-on-december-29-2026",
				eventTitle: "",
				marketSlug: "",
				question: "Will the temperature in London be 10°C or lower?",
				expected: "unknown",
			},
			{
				eventSlug: "",
				eventTitle: "",
				marketSlug: "",
				question: "",
				expected: "unknown",
			},
		] as const;

		for (const c of cases) {
			expect(classifyParserContract(c), c.eventSlug).toBe(c.expected);
			expect(classifySelectorContract(c), c.eventSlug).toBe(c.expected);
		}

		// Page 0 contains ONLY lowest-temperature events; pagination must NOT stall.
		const pages = [
			{
				events: [
					{
						id: "201",
						slug: "lowest-temperature-in-sao-paulo-on-december-29-2026",
						title: "Lowest temperature in Sao Paulo on December 29?",
						resolutionSource: resUrl,
						markets: [
							{
								conditionId: "0xlow-1",
								slug: "lowest-temperature-in-sao-paulo-on-december-29-2026-18c",
								question:
									"Will the lowest temperature in Sao Paulo be 18°C on December 29?",
								groupItemTitle: "18°C",
								resolutionSource: resUrl,
								clobTokenIds: JSON.stringify(["low-1-y", "low-1-n"]),
								orderPriceMinTickSize: 0.01,
								orderMinSize: 5,
								closed: false,
								acceptingOrders: true,
							},
						],
					},
					{
						id: "202",
						slug: "highest-temperature-in-nyc-on-december-29-2026",
						title: "Highest temperature in NYC on December 29?",
						resolutionSource: resUrl,
						markets: [
							{
								conditionId: "0xcontradict",
								question:
									"Will the lowest temperature in NYC be 33°F or below on December 29?",
								groupItemTitle: "33°F or below",
								resolutionSource: resUrl,
								clobTokenIds: JSON.stringify(["con-y", "con-n"]),
								orderPriceMinTickSize: 0.01,
								orderMinSize: 5,
								closed: false,
								acceptingOrders: true,
							},
						],
					},
				],
				nextCursor: "c-next",
			},
			{
				events: [
					{
						id: "203",
						slug: "temperature-in-sao-paulo-on-december-29-2026",
						title: "Temperature in Sao Paulo on December 29?",
						resolutionSource: resUrl,
						markets: [
							{
								conditionId: "0xambig",
								question:
									"Will the temperature in Sao Paulo be 25°C or higher?",
								groupItemTitle: "25°C or higher",
								resolutionSource: resUrl,
								clobTokenIds: JSON.stringify(["amb-y", "amb-n"]),
								orderPriceMinTickSize: 0.01,
								orderMinSize: 5,
								closed: false,
								acceptingOrders: true,
							},
						],
					},
					makeMetarEvent({
						id: "204",
						slug: "highest-temperature-in-nyc-on-december-30-2026",
						conditionId: "0xhigh-1",
						icao: "KLGA",
						bracketLabel: "42-43°F",
					}),
				],
				nextCursor: null,
			},
		];

		let pageIdx = 0;
		const source = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 5,
			now: () => NOW_MS,
			fetchFn: async () => {
				const p = pages[pageIdx++];
				return keysetResponse(p?.events ?? [], p?.nextCursor);
			},
		});
		const read = await source.read();
		expect(read.scanComplete).toBe(true);
		expect(read.warnings).toEqual([]);
		expect(read.eventsScanned).toBe(4);
		expect(read.pagesFetched).toBe(2);
		expect(read.items.map((i) => i.conditionId)).toEqual(["0xhigh-1"]);

		pageIdx = 0;
		const scanner = createMetarWeatherScannerService({
			source,
			cacheTtlMs: 60_000,
			now: () => NOW_MS,
		});
		const out = await scanner.getCandidates({
			held: [],
			liveSlots: 5,
			limit: 10,
		});
		expect(out.ok).toBe(true);
		if (out.ok) {
			expect(out.snapshot.candidates.map((c) => c.item.conditionId)).toEqual([
				"0xhigh-1",
			]);
		}
	});

	it("excludes one-sided, pegged-at-1, locked, crossed, and zero-bid weather books without dropping valid siblings or stalling pagination (story.5073)", async () => {
		const resUrl = `https://aviationweather.gov/api/data/metar?ids=RJTT&format=raw&date=${RESOLUTION_DATE}`;
		const baseMarket = (
			conditionId: string,
			bracketLabel: string,
			overrides: Record<string, unknown>,
		) => ({
			conditionId,
			question: `Will the highest temperature in Tokyo be ${bracketLabel} on December 30?`,
			groupItemTitle: bracketLabel,
			resolutionSource: resUrl,
			clobTokenIds: JSON.stringify([`${conditionId}-yes`, `${conditionId}-no`]),
			orderPriceMinTickSize: 0.001,
			orderMinSize: 5,
			closed: false,
			acceptingOrders: true,
			liquidityNum: 15_000,
			...overrides,
		});

		const pages = [
			{
				// Page 0 contains only one-sided / pegged weather markets — must NOT stall pagination.
				events: [
					{
						id: "301",
						slug: "highest-temperature-in-shanghai-on-december-30-2026",
						title: "Highest temperature in Shanghai on December 30?",
						resolutionSource: `https://aviationweather.gov/api/data/metar?ids=ZSPD&format=raw&date=${RESOLUTION_DATE}`,
						markets: [
							// Eliminated NO-pegged bracket: omitted bestBid, bestAsk: 0.001.
							baseMarket("0xshanghai-9c", "9°C", { bestAsk: 0.001 }),
							// Winning YES-pegged bracket: bestBid: 0.999, bestAsk: 1 (previously got fake spreadCents: 0.1).
							baseMarket("0xwellington-24c", "24°C", {
								bestBid: 0.999,
								bestAsk: 1,
							}),
						],
					},
				],
				nextCursor: "c-page-2",
			},
			{
				events: [
					{
						id: "302",
						slug: "highest-temperature-in-tokyo-on-december-30-2026",
						title: "Highest temperature in Tokyo on December 30?",
						resolutionSource: resUrl,
						markets: [
							// Explicit JSON null bestBid on one bracket must NOT drop sibling two-sided markets.
							baseMarket("0xtokyo-6c-null", "6°C", {
								bestBid: null,
								bestAsk: 0.001,
							}),
							// Locked, crossed, and zero-bid books must be excluded.
							baseMarket("0xlocked", "7°C", {
								bestBid: 0.5,
								bestAsk: 0.5,
							}),
							baseMarket("0xcrossed", "8°C", {
								bestBid: 0.52,
								bestAsk: 0.5,
							}),
							baseMarket("0xzero-bid", "9°C", {
								bestBid: 0,
								bestAsk: 0.05,
							}),
							// Valid 0.001-tick two-sided brackets (Seoul 5°C & Tokyo 11°C shapes).
							baseMarket("0xseoul-5c", "5°C", {
								bestBid: 0.946,
								bestAsk: 0.997,
								liquidityNum: 1_129.36,
							}),
							baseMarket("0xtokyo-11c", "11°C", {
								bestBid: 0.001,
								bestAsk: 0.005,
								liquidityNum: 1_982.84,
							}),
							// Valid 0.01-tick two-sided bracket.
							baseMarket("0xcent-tick", "10°C", {
								orderPriceMinTickSize: 0.01,
								bestBid: "0.08",
								bestAsk: "0.12",
								liquidityNum: 900,
							}),
						],
					},
				],
				nextCursor: null,
			},
		];

		let pageIdx = 0;
		const source = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 10,
			maxPages: 5,
			now: () => NOW_MS,
			fetchFn: async () => {
				const p = pages[pageIdx++];
				return keysetResponse(p?.events ?? [], p?.nextCursor);
			},
		});

		const read = await source.read();
		expect(read.scanComplete).toBe(true);
		expect(read.warnings).toEqual([]);
		expect(read.pagesFetched).toBe(2);
		expect(read.eventsScanned).toBe(2);
		expect(read.items.map((i) => i.conditionId)).toEqual([
			"0xseoul-5c",
			"0xtokyo-11c",
			"0xcent-tick",
		]);
		expect(read.items.map((i) => i.spreadCents)).toEqual([5.1, 0.4, 4]);
	});

	it("supports contractKind daily_low and all while keeping default ABSENT_IS_OLD strictly daily_high (story.5076)", async () => {
		const resUrl = `https://aviationweather.gov/api/data/metar?ids=LIMC&format=raw&date=${RESOLUTION_DATE}`;
		const pages = [
			{
				events: [
					makeMetarEvent({
						id: "301",
						slug: "highest-temperature-in-milan-on-december-30-2026",
						conditionId: "0xhigh-milan",
						icao: "LIMC",
						bracketLabel: "6°C",
					}),
					{
						id: "302",
						slug: "lowest-temperature-in-milan-on-december-30-2026",
						title: "Lowest temperature in Milan on December 30?",
						resolutionSource: resUrl,
						markets: [
							{
								conditionId: "0xlow-milan",
								slug: "lowest-temperature-in-milan-on-december-30-2026-1c",
								question:
									"Will the lowest temperature in Milan be 1°C on December 30?",
								groupItemTitle: "1°C",
								resolutionSource: resUrl,
								clobTokenIds: JSON.stringify(["low-y", "low-n"]),
								orderPriceMinTickSize: 0.01,
								orderMinSize: 5,
								closed: false,
								acceptingOrders: true,
								bestBid: 0.5,
								bestAsk: 0.54,
							},
						],
					},
					{
						id: "303",
						slug: "lowest-temperature-in-milan-contradictory",
						title: "Highest temperature in Milan?",
						resolutionSource: resUrl,
						markets: [
							{
								conditionId: "0xcontra",
								question: "Will the lowest temperature in Milan be 2°C?",
								groupItemTitle: "2°C",
								resolutionSource: resUrl,
								clobTokenIds: JSON.stringify(["c-y", "c-n"]),
								orderPriceMinTickSize: 0.01,
								orderMinSize: 5,
								closed: false,
								acceptingOrders: true,
								bestBid: 0.5,
								bestAsk: 0.54,
							},
						],
					},
					{
						id: "304",
						slug: "temperature-in-milan-ambiguous",
						title: "Temperature in Milan?",
						resolutionSource: resUrl,
						markets: [
							{
								conditionId: "0xambig",
								question: "Will Milan be 2°C?",
								groupItemTitle: "2°C",
								resolutionSource: resUrl,
								clobTokenIds: JSON.stringify(["a-y", "a-n"]),
								orderPriceMinTickSize: 0.01,
								orderMinSize: 5,
								closed: false,
								acceptingOrders: true,
								bestBid: 0.5,
								bestAsk: 0.54,
							},
						],
					},
				],
				nextCursor: null,
			},
		];
		const fetchOnce = async () => keysetResponse(pages[0]?.events ?? [], null);

		const defaultRes = await createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			now: () => NOW_MS,
			fetchFn: fetchOnce,
		}).read();
		expect(defaultRes.items.map((i) => i.conditionId)).toEqual([
			"0xhigh-milan",
		]);
		expect(defaultRes.items[0]?.contractKind).toBe("daily_high");

		const lowRes = await createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			contractKind: "daily_low",
			now: () => NOW_MS,
			fetchFn: fetchOnce,
		}).read();
		expect(lowRes.items.map((i) => i.conditionId)).toEqual(["0xlow-milan"]);
		expect(lowRes.items[0]).toMatchObject({
			contractKind: "daily_low",
			stationIcao: "LIMC",
			stationUtcOffsetMin: 60,
			marketSlug: "lowest-temperature-in-milan-on-december-30-2026-1c",
		});

		const allRes = await createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			contractKind: "all",
			now: () => NOW_MS,
			fetchFn: fetchOnce,
		}).read();
		expect(allRes.items.map((i) => [i.conditionId, i.contractKind])).toEqual([
			["0xhigh-milan", "daily_high"],
			["0xlow-milan", "daily_low"],
		]);
	});
});
