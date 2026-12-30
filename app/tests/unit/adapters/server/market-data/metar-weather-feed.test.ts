// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/market-data/metar-weather-feed`
 * Purpose: Unit tests for `createMetarWeatherFeed` TGFTP fallback, latency
 *   telemetry, monotonic-high advancement via `priorAcceptedHighTenthsC`, and
 *   cached fixed-cadence screening (`task.1791071426`).
 * Links: app/src/adapters/server/market-data/metar-weather-feed.ts
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import { describe, expect, it, vi } from "vitest";
import { createMetarWeatherFeed } from "@/adapters/server/market-data/metar-weather-feed";
import { extractDayMetarObservations } from "@/adapters/server/market-data/metar-weather-parser";

function makeLogger(): LoggerPort {
	return {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
	} as unknown as LoggerPort;
}

const DAY_START = Date.parse("2026-12-29T00:00:00Z");
const DAY_END = Date.parse("2026-12-30T00:00:00Z");
const NOW = Date.parse("2026-12-29T20:00:00Z");

describe("createMetarWeatherFeed TGFTP fallback & telemetry (task.1791071426)", () => {
	it("populates additive snapshot telemetry and Loki p50/p95 latency fields on AWC success", async () => {
		const logger = makeLogger();
		const obs1 = Math.floor(Date.parse("2026-12-29T18:51:00Z") / 1_000);
		const obs2 = Math.floor(Date.parse("2026-12-29T19:51:00Z") / 1_000);
		const feed = createMetarWeatherFeed({
			logger,
			pollMs: 600_000,
			registerCoalesceMs: 0,
			now: () => NOW,
			fetchFn: async () =>
				new Response(
					JSON.stringify([
						{
							icaoId: "KLGA",
							obsTime: obs1,
							metarType: "METAR",
							rawOb: "KLGA 291851Z 14/02 RMK T01400020",
						},
						{
							icaoId: "KLGA",
							obsTime: obs2,
							metarType: "METAR",
							rawOb: "KLGA 291951Z 12/02 RMK T01200020",
						},
					]),
					{ status: 200 },
				),
		});
		const sub = feed.register(
			{
				icao: "KLGA",
				dayStartUtcMs: DAY_START,
				dayEndUtcMs: DAY_END,
				unit: "C",
				bracketMaxInclusive: 15,
			},
			() => {},
		);
		await vi.waitFor(() => {
			expect(sub.current()?.observedHigh).toBe(14);
		});
		expect(sub.current()).toEqual({
			unit: "C",
			bracketMaxInclusive: 15,
			observedHigh: 14,
			observedAtMs: NOW,
			latestTemp: 12,
			observedHighAtMs: obs1 * 1_000,
			latestObsAtMs: obs2 * 1_000,
			receiptTimeMs: NOW,
			latencyMs: 9 * 60_000,
			source: "awc",
		});
		expect(logger.info).toHaveBeenCalledWith(
			expect.objectContaining({
				phase: "metar_poll_ok",
				awc_count: 1,
				tgftp_fallback_count: 0,
				p50_latency_ms: 9 * 60_000,
				p95_latency_ms: 9 * 60_000,
			}),
			expect.any(String),
		);
		sub.stop();
		feed.close();
	});

	it("screens off-cadence TGFTP spikes on fixed-cadence stations, preserves MMMX jitter, and keeps cold single-record glitch guard", async () => {
		const logger = makeLogger();
		const calls: string[] = [];
		let mode: "partial" | "outage_offcadence" | "outage_valid" = "partial";
		const obsBase = Math.floor(Date.parse("2026-12-29T08:00:00Z") / 1_000);
		const ltfmRecords = Array.from({ length: 10 }, (_, idx) => {
			const min = idx % 2 === 0 ? 20 : 50;
			const ts = obsBase + Math.floor(idx / 2) * 3600 + min * 60;
			return {
				icaoId: "LTFM",
				obsTime: ts,
				metarType: "METAR",
				rawOb: `LTFM 2908${min}Z 10/04 Q1020`,
			};
		});
		const mmmxMins = [45, 40, 42, 43, 41, 44, 50, 48, 46, 47, 49, 51];
		const mmmxRecords = mmmxMins.map((min, idx) => ({
			icaoId: "MMMX",
			obsTime: obsBase + idx * 3600 + min * 60,
			metarType: "METAR",
			rawOb: `MMMX 2908${min}Z 21/05 A3010`,
		}));
		const feed = createMetarWeatherFeed({
			logger,
			pollMs: 600_000,
			registerCoalesceMs: 0,
			tgftpBaseUrl: "https://tgftp.test/stations",
			now: () => NOW,
			fetchFn: async (input) => {
				const url = String(input);
				calls.push(url);
				if (url.includes("aviationweather.gov")) {
					if (mode !== "partial") return new Response("err", { status: 503 });
					return new Response(
						JSON.stringify([...ltfmRecords, ...mmmxRecords]),
						{ status: 200 },
					);
				}
				if (url.endsWith("/EGLL.TXT")) {
					return new Response("2026/12/29 19:50\nEGLL 291950Z 11/07 Q1011", {
						status: 200,
					});
				}
				if (url.endsWith("/LTFM.TXT")) {
					if (mode === "outage_offcadence") {
						return new Response("2026/12/29 19:37\nLTFM 291937Z 14/04 Q1020", {
							status: 200,
						});
					}
					if (mode === "outage_valid") {
						return new Response("2026/12/29 19:50\nLTFM 291950Z 13/04 Q1020", {
							status: 200,
						});
					}
				}
				if (url.endsWith("/MMMX.TXT")) {
					return new Response("2026/12/29 19:53\nMMMX 291953Z 23/05 A3010", {
						status: 200,
					});
				}
				return new Response("not found", { status: 404 });
			},
		});
		const ltfm = feed.register(
			{
				icao: "LTFM",
				dayStartUtcMs: DAY_START,
				dayEndUtcMs: DAY_END,
				unit: "C",
				bracketMaxInclusive: 12,
			},
			() => {},
		);
		const mmmx = feed.register(
			{
				icao: "MMMX",
				dayStartUtcMs: DAY_START,
				dayEndUtcMs: DAY_END,
				unit: "C",
				bracketMaxInclusive: 20,
			},
			() => {},
		);
		const egll = feed.register(
			{
				icao: "EGLL",
				dayStartUtcMs: DAY_START,
				dayEndUtcMs: DAY_END,
				unit: "C",
				bracketMaxInclusive: 15,
			},
			() => {},
		);
		await vi.waitFor(() => {
			expect(ltfm.current()?.observedHigh).toBe(10);
			expect(mmmx.current()?.observedHigh).toBe(21);
		});
		expect(ltfm.current()?.source).toBe("awc");
		expect(mmmx.current()?.source).toBe("awc");
		// Cold EGLL receives only 1 isolated TGFTP record -> glitch guard keeps it null.
		expect(calls.some((u) => u.endsWith("/EGLL.TXT"))).toBe(true);
		expect(egll.current()).toBeNull();

		// Outage step 1: LTFM off-cadence :37 spike (14C) is blocked by cached {20, 50};
		// MMMX jittered :53 (23C, newer than 19:51Z) advances because cached dominantMinutes was cleared.
		mode = "outage_offcadence";
		const dummy1 = feed.register(
			{
				icao: "KJFK",
				dayStartUtcMs: DAY_START,
				dayEndUtcMs: DAY_END,
				unit: "C",
				bracketMaxInclusive: 15,
			},
			() => {},
		);
		await vi.waitFor(() => {
			expect(mmmx.current()?.observedHigh).toBe(23);
		});
		expect(mmmx.current()?.source).toBe("tgftp");
		expect(ltfm.current()?.observedHigh).toBe(10);
		expect(ltfm.current()?.source).toBe("awc");

		// Outage step 2: LTFM on-cadence :50 (13C) advances warm high via prior tenthsC.
		mode = "outage_valid";
		const dummy2 = feed.register(
			{
				icao: "KSEA",
				dayStartUtcMs: DAY_START,
				dayEndUtcMs: DAY_END,
				unit: "C",
				bracketMaxInclusive: 15,
			},
			() => {},
		);
		await vi.waitFor(() => {
			expect(ltfm.current()?.observedHigh).toBe(13);
		});
		expect(ltfm.current()?.source).toBe("tgftp");
		dummy1.stop();
		dummy2.stop();
		egll.stop();
		ltfm.stop();
		mmmx.stop();
		feed.close();
	});

	it("logs metar_poll_failed when both AWC and TGFTP fail", async () => {
		const logger = makeLogger();
		const feed = createMetarWeatherFeed({
			logger,
			pollMs: 600_000,
			registerCoalesceMs: 0,
			tgftpBaseUrl: "https://tgftp.test/stations",
			now: () => NOW,
			fetchFn: async () => new Response("err", { status: 503 }),
		});
		const sub = feed.register(
			{
				icao: "KLGA",
				dayStartUtcMs: DAY_START,
				dayEndUtcMs: DAY_END,
				unit: "C",
				bracketMaxInclusive: 15,
			},
			() => {},
		);
		await vi.waitFor(() => {
			expect(logger.warn).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "metar_poll_failed",
					error_code: "http_503",
					tgftp_fallback_attempted: true,
				}),
				expect.any(String),
			);
		});
		expect(sub.current()).toBeNull();
		sub.stop();
		feed.close();
	});

	it("isolates daily_low vs daily_high obsCacheKey and uses conservative max dedup on duplicate obsAtMs (story.5076 B1)", async () => {
		const dupObsSec = Math.floor(Date.parse("2026-12-29T08:50:00Z") / 1_000);
		const recs = [
			{
				icaoId: "LIMC",
				obsTime: dupObsSec,
				temp: 1,
				metarType: "METAR",
			},
			{
				icaoId: "LIMC",
				obsTime: dupObsSec,
				temp: 3,
				metarType: "METAR",
			},
		];
		expect(
			extractDayMetarObservations({
				records: recs,
				dayStartUtcMs: DAY_START,
				dayEndUtcMs: DAY_END,
				fixedCadenceMinutes: new Set([50]),
			}),
		).toEqual([{ obsAtMs: dupObsSec * 1_000, tempC: 1, isSpeci: false }]);
		expect(
			extractDayMetarObservations({
				records: recs,
				dayStartUtcMs: DAY_START,
				dayEndUtcMs: DAY_END,
				fixedCadenceMinutes: new Set([50]),
				temperatureMode: "daily_low",
			}),
		).toEqual([{ obsAtMs: dupObsSec * 1_000, tempC: 3, isSpeci: false }]);

		const logger = makeLogger();
		let fetchCount = 0;
		const feed = createMetarWeatherFeed({
			logger,
			pollMs: 600_000,
			registerCoalesceMs: 0,
			tgftpBaseUrl: null,
			now: () => NOW,
			fetchFn: async () => {
				fetchCount += 1;
				return new Response(JSON.stringify(recs), { status: 200 });
			},
		});
		const highSub = feed.registerObservations(
			{
				icao: "LIMC",
				dayStartUtcMs: DAY_START,
				dayEndUtcMs: DAY_END,
			},
			() => {},
		);
		await vi.waitFor(() => {
			expect(highSub.current()?.metarObs[0]?.tempC).toBe(1);
		});
		expect(fetchCount).toBe(1);

		// Joining an already-polled airport with daily_low must populate its own :daily_low cache key immediately.
		const lowSub = feed.registerObservations(
			{
				icao: "LIMC",
				dayStartUtcMs: DAY_START,
				dayEndUtcMs: DAY_END,
				temperatureMode: "daily_low",
			},
			() => {},
		);
		await vi.waitFor(() => {
			expect(lowSub.current()?.metarObs[0]?.tempC).toBe(3);
		});
		expect(fetchCount).toBeGreaterThanOrEqual(2);
		expect(highSub.current()?.metarObs[0]?.tempC).toBe(1);
		lowSub.stop();
		highSub.stop();
		feed.close();
	});
});
