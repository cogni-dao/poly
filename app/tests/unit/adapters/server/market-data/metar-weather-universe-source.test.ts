// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/market-data/metar-weather-universe-source`
 * Purpose: Unit tests for bounded Gamma weather pagination, gzip header,
 *   cross-page dedupe, stall/truncation/error/timeout/byte-cap fail-closed
 *   guards, and composition with `createMetarWeatherScannerService`
 *   (`story.5073` Slice 3).
 * Links: app/src/adapters/server/market-data/metar-weather-universe-source.ts
 * @internal
 */

import { describe, expect, it } from "vitest";
import { createMetarWeatherUniverseSource } from "@/adapters/server/market-data/metar-weather-universe-source";
import { createMetarWeatherScannerService } from "@/bootstrap/metar-weather-scanner";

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

describe("createMetarWeatherUniverseSource bounded pagination (story.5073 Slice 3)", () => {
	it("paginates monotonically with order=id, ascending=true, and gzip header until short page", async () => {
		const calls: Array<{ url: string; headers: Headers }> = [];
		const pages = [
			[
				makeMetarEvent({
					id: "100",
					slug: "nyc-dec-30",
					conditionId: "0xcond-1",
				}),
				makeNonMetarEvent("101", "quake-dec-30"),
			],
			[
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
			[
				makeMetarEvent({
					id: "104",
					slug: "london-dec-30",
					conditionId: "0xcond-3",
					icao: "EGLC",
					bracketLabel: "10°C or higher",
					resolutionDate: "2026-12-31T03:00:00Z",
				}),
			],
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
				const pageIdx = calls.length - 1;
				return jsonResponse(pages[pageIdx] ?? []);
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
			"https://gamma.test/events?active=true&closed=false&limit=2&offset=0&order=id&ascending=true&tag_slug=weather",
			"https://gamma.test/events?active=true&closed=false&limit=2&offset=2&order=id&ascending=true&tag_slug=weather",
			"https://gamma.test/events?active=true&closed=false&limit=2&offset=4&order=id&ascending=true&tag_slug=weather",
		]);
		for (const call of calls) {
			expect(call.headers.get("accept")).toBe("application/json");
			expect(call.headers.get("accept-encoding")).toBe("gzip");
		}
	});

	it("marks scanComplete true on exact-multiple boundary after empty terminal page", async () => {
		let callCount = 0;
		const pages = [
			[
				makeMetarEvent({ id: "1", slug: "ev-1", conditionId: "0x1" }),
				makeMetarEvent({ id: "2", slug: "ev-2", conditionId: "0x2" }),
			],
			[
				makeMetarEvent({ id: "3", slug: "ev-3", conditionId: "0x3" }),
				makeMetarEvent({ id: "4", slug: "ev-4", conditionId: "0x4" }),
			],
			[],
		];
		const source = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 4,
			now: () => NOW_MS,
			fetchFn: async () => {
				const payload = pages[callCount] ?? [];
				callCount += 1;
				return jsonResponse(payload);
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
			[
				makeMetarEvent({ id: "1", slug: "ev-1", conditionId: "0xdup" }),
				makeMetarEvent({ id: "2", slug: "ev-2", conditionId: "0xunique-a" }),
			],
			[makeMetarEvent({ id: "3", slug: "ev-3", conditionId: "0xdup" })],
		];
		let idx = 0;
		const source = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 5,
			now: () => NOW_MS,
			fetchFn: async () => jsonResponse(pages[idx++] ?? []),
		});

		const result = await source.read();
		expect(result.scanComplete).toBe(true);
		expect(result.items.map((i) => i.conditionId)).toEqual([
			"0xdup",
			"0xunique-a",
		]);
	});

	it("fails closed with gamma_weather_truncated when hitting maxPages or maxEvents", async () => {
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
				return jsonResponse(fullPage(maxPagesCalls * 10));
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
				if (maxEventsUrls.length === 1) return jsonResponse(fullPage(start));
				return jsonResponse([
					makeMetarEvent({
						id: String(start),
						slug: `ev-${start}`,
						conditionId: `0x${start}`,
					}),
				]);
			},
		});
		const eventsRes = await limitedByEvents.read();
		expect(maxEventsUrls).toHaveLength(2);
		expect(maxEventsUrls[1]).toContain("limit=1&offset=2");
		expect(eventsRes.scanComplete).toBe(false);
		expect(eventsRes.eventsScanned).toBe(3);
		expect(eventsRes.warnings).toEqual(["gamma_weather_truncated"]);
		expect(eventsRes.items).toHaveLength(3);
	});

	it("fails closed with gamma_weather_pagination_stalled when upstream repeats page 0 IDs", async () => {
		let calls = 0;
		const repeated = [
			makeMetarEvent({ id: "10", slug: "ev-10", conditionId: "0x10" }),
			makeMetarEvent({ id: "11", slug: "ev-11", conditionId: "0x11" }),
		];
		const source = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 5,
			now: () => NOW_MS,
			fetchFn: async () => {
				calls += 1;
				return jsonResponse(repeated);
			},
		});

		const result = await source.read();
		expect(calls).toBe(2);
		expect(result.scanComplete).toBe(false);
		expect(result.pagesFetched).toBe(2);
		expect(result.warnings).toEqual(["gamma_weather_pagination_stalled"]);
		expect(result.items.map((i) => i.conditionId)).toEqual(["0x10", "0x11"]);
	});

	it("fails closed on mid-scan HTTP error, invalid JSON, non-array, and total deadline while retaining page 0 items", async () => {
		const page0 = [
			makeMetarEvent({ id: "1", slug: "ev-1", conditionId: "0x1" }),
			makeMetarEvent({ id: "2", slug: "ev-2", conditionId: "0x2" }),
		];

		const scenarios: Array<{
			name: string;
			warning: string;
			secondResponse: () => Response;
		}> = [
			{
				name: "http_502",
				warning: "gamma_weather_http_502",
				secondResponse: () => new Response("bad gateway", { status: 502 }),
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
				name: "not_array",
				warning: "gamma_weather_not_array",
				secondResponse: () => jsonResponse({ error: "unexpected" }),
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
					if (calls === 1) return jsonResponse(page0);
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
				return jsonResponse(page0);
			},
		});
		const deadlineRes = await deadlineSource.read();
		expect(deadlineCalls).toBe(1);
		expect(deadlineRes.scanComplete).toBe(false);
		expect(deadlineRes.warnings).toEqual(["gamma_weather_timeout"]);
		expect(deadlineRes.items).toHaveLength(2);
	});

	it("rejects oversized pages by both content-length header and streamed byte count", async () => {
		const headerOversized = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 5,
			maxPageBytes: 64,
			now: () => NOW_MS,
			fetchFn: async () =>
				new Response("[]", {
					status: 200,
					headers: { "content-length": "100" },
				}),
		});
		const headerRes = await headerOversized.read();
		expect(headerRes.scanComplete).toBe(false);
		expect(headerRes.warnings).toEqual(["gamma_weather_page_too_large"]);
		expect(headerRes.items).toEqual([]);

		let cancelled = false;
		const payloadBytes = Buffer.from(
			JSON.stringify([
				makeMetarEvent({ id: "1", slug: "ev-1", conditionId: "0x1" }),
			]),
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

	it("propagates scanComplete through createMetarWeatherScannerService and metar-weather-ranker/v1", async () => {
		let callsComplete = 0;
		const completeSource = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 4,
			now: () => NOW_MS,
			fetchFn: async () => {
				callsComplete += 1;
				if (callsComplete === 1) {
					return jsonResponse([
						makeMetarEvent({ id: "1", slug: "nyc-1", conditionId: "0xc1" }),
						makeMetarEvent({ id: "2", slug: "nyc-2", conditionId: "0xc2" }),
					]);
				}
				return jsonResponse([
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
			expect(completeOut.snapshot.candidates).toHaveLength(3);
		}

		const truncatedSource = createMetarWeatherUniverseSource({
			gammaBaseUrl: "https://gamma.test",
			pageSize: 2,
			maxPages: 1,
			now: () => NOW_MS,
			fetchFn: async () =>
				jsonResponse([
					makeMetarEvent({ id: "1", slug: "nyc-1", conditionId: "0xc1" }),
					makeMetarEvent({ id: "2", slug: "nyc-2", conditionId: "0xc2" }),
				]),
		});
		const truncatedScanner = createMetarWeatherScannerService({
			source: truncatedSource,
			cacheTtlMs: 60_000,
			now: () => NOW_MS,
		});
		const truncatedOut = await truncatedScanner.getCandidates({
			held: [],
			liveSlots: 3,
			limit: 10,
		});
		expect(truncatedOut.ok).toBe(true);
		if (truncatedOut.ok) {
			expect(truncatedOut.snapshot.scanComplete).toBe(false);
		}
	});
});
