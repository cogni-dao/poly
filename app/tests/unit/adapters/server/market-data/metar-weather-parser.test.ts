// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/market-data/metar-weather-parser`
 * Purpose: Unit tests for DST-aware station local-day windows, routine METAR
 *   window boundary filtering, and safe 24h fallback behavior in
 *   `metar-weather-parser.ts` (`bug.5361`).
 * Links: app/src/adapters/server/market-data/metar-weather-parser.ts
 * @internal
 */

import { describe, expect, it } from "vitest";
import {
	computeRoutineMetarHigh,
	parseWeatherLocalDayWindow,
} from "@/adapters/server/market-data/metar-weather-parser";

const HOUR_MS = 3_600_000;

function metarUrl(icao: string, dateIso: string): string {
	return `https://aviationweather.gov/api/data/metar?ids=${icao}&format=raw&date=${dateIso}&hours=30`;
}

describe("METAR DST-aware station local-day window (bug.5361)", () => {
	it.each([
		{
			label: "KLGA US spring-forward (23h)",
			icao: "KLGA",
			dateIso: "2027-03-15T07:00:00Z",
			expectedStart: "2027-03-14T05:00:00.000Z",
			expectedEnd: "2027-03-15T04:00:00.000Z",
			expectedHours: 23,
		},
		{
			label: "KLGA US fall-back (25h)",
			icao: "KLGA",
			dateIso: "2027-11-08T08:00:00Z",
			expectedStart: "2027-11-07T04:00:00.000Z",
			expectedEnd: "2027-11-08T05:00:00.000Z",
			expectedHours: 25,
		},
		{
			label: "EGLC UK spring-forward (23h)",
			icao: "EGLC",
			dateIso: "2027-03-29T02:00:00Z",
			expectedStart: "2027-03-28T00:00:00.000Z",
			expectedEnd: "2027-03-28T23:00:00.000Z",
			expectedHours: 23,
		},
		{
			label: "EGLC UK fall-back (25h)",
			icao: "EGLC",
			dateIso: "2027-11-01T03:00:00Z",
			expectedStart: "2027-10-30T23:00:00.000Z",
			expectedEnd: "2027-11-01T00:00:00.000Z",
			expectedHours: 25,
		},
		{
			label: "EDDM EU spring-forward (23h)",
			icao: "EDDM",
			dateIso: "2027-03-29T01:00:00Z",
			expectedStart: "2027-03-27T23:00:00.000Z",
			expectedEnd: "2027-03-28T22:00:00.000Z",
			expectedHours: 23,
		},
		{
			label: "EDDM EU fall-back (25h)",
			icao: "EDDM",
			dateIso: "2027-11-01T02:00:00Z",
			expectedStart: "2027-10-30T22:00:00.000Z",
			expectedEnd: "2027-10-31T23:00:00.000Z",
			expectedHours: 25,
		},
		{
			label: "EFHK EET spring-forward (23h)",
			icao: "EFHK",
			dateIso: "2027-03-29T00:00:00Z",
			expectedStart: "2027-03-27T22:00:00.000Z",
			expectedEnd: "2027-03-28T21:00:00.000Z",
			expectedHours: 23,
		},
		{
			label: "EFHK EET fall-back (25h)",
			icao: "EFHK",
			dateIso: "2027-11-01T01:00:00Z",
			expectedStart: "2027-10-30T21:00:00.000Z",
			expectedEnd: "2027-10-31T22:00:00.000Z",
			expectedHours: 25,
		},
		{
			label: "LLBG Israel spring-forward (23h)",
			icao: "LLBG",
			dateIso: "2027-03-27T00:00:00Z",
			expectedStart: "2027-03-25T22:00:00.000Z",
			expectedEnd: "2027-03-26T21:00:00.000Z",
			expectedHours: 23,
		},
		{
			label: "LLBG Israel fall-back (25h)",
			icao: "LLBG",
			dateIso: "2027-11-01T01:00:00Z",
			expectedStart: "2027-10-30T21:00:00.000Z",
			expectedEnd: "2027-10-31T22:00:00.000Z",
			expectedHours: 25,
		},
		{
			label: "NZWN SH spring-forward (23h)",
			icao: "NZWN",
			dateIso: "2027-09-26T14:00:00Z",
			expectedStart: "2027-09-25T12:00:00.000Z",
			expectedEnd: "2027-09-26T11:00:00.000Z",
			expectedHours: 23,
		},
		{
			label: "NZWN SH fall-back (25h)",
			icao: "NZWN",
			dateIso: "2027-04-04T15:00:00Z",
			expectedStart: "2027-04-03T11:00:00.000Z",
			expectedEnd: "2027-04-04T12:00:00.000Z",
			expectedHours: 25,
		},
		{
			label: "KLGA winter standard day (24h)",
			icao: "KLGA",
			dateIso: "2026-12-27T08:00:00Z",
			expectedStart: "2026-12-26T05:00:00.000Z",
			expectedEnd: "2026-12-27T05:00:00.000Z",
			expectedHours: 24,
		},
		{
			label: "VILK half-hour offset UTC+5:30 (24h)",
			icao: "VILK",
			dateIso: "2026-12-27T21:30:00Z",
			expectedStart: "2026-12-26T18:30:00.000Z",
			expectedEnd: "2026-12-27T18:30:00.000Z",
			expectedHours: 24,
		},
		{
			label: "ZBAA non-DST UTC+8 (24h)",
			icao: "ZBAA",
			dateIso: "2026-12-27T19:00:00Z",
			expectedStart: "2026-12-26T16:00:00.000Z",
			expectedEnd: "2026-12-27T16:00:00.000Z",
			expectedHours: 24,
		},
	])(
		"$label",
		({ icao, dateIso, expectedStart, expectedEnd, expectedHours }) => {
			const win = parseWeatherLocalDayWindow(metarUrl(icao, dateIso));
			expect(win).toEqual({
				icao,
				dayStartUtcMs: Date.parse(expectedStart),
				dayEndUtcMs: Date.parse(expectedEnd),
			});
			expect(
				((win?.dayEndUtcMs ?? 0) - (win?.dayStartUtcMs ?? 0)) / HOUR_MS,
			).toBe(expectedHours);
		},
	);

	it("excludes prior-evening report on 23h spring-forward and includes 00:51 EDT on 25h fall-back", () => {
		const springWin = parseWeatherLocalDayWindow(
			metarUrl("KLGA", "2027-03-15T07:00:00Z"),
		);
		expect(springWin).not.toBeNull();
		if (!springWin) return;

		// 2027-03-13 23:51 EST (04:51Z) is prior local day; 00:51 EST (05:51Z) and 01:51 EST (06:51Z) are in day.
		const springHigh = computeRoutineMetarHigh({
			records: [
				{
					obsTime: Math.floor(Date.parse("2027-03-14T04:51:00Z") / 1_000),
					metarType: "METAR",
					rawOb: "METAR KLGA 140451Z 25/10 RMK AO2 T02500100",
				},
				{
					obsTime: Math.floor(Date.parse("2027-03-14T04:55:00Z") / 1_000),
					metarType: "METAR",
					rawOb: "METAR KLGA 140455Z 25/10 RMK AO2 T02500100",
				},
				{
					obsTime: Math.floor(Date.parse("2027-03-14T05:51:00Z") / 1_000),
					metarType: "METAR",
					rawOb: "METAR KLGA 140551Z 10/02 RMK AO2 T01000020",
				},
				{
					obsTime: Math.floor(Date.parse("2027-03-14T06:51:00Z") / 1_000),
					metarType: "METAR",
					rawOb: "METAR KLGA 140651Z 11/02 RMK AO2 T01100020",
				},
			],
			dayStartUtcMs: springWin.dayStartUtcMs,
			dayEndUtcMs: springWin.dayEndUtcMs,
			unit: "C",
		});
		expect(springHigh).toBe(11);

		const fallWin = parseWeatherLocalDayWindow(
			metarUrl("KLGA", "2027-11-08T08:00:00Z"),
		);
		expect(fallWin).not.toBeNull();
		if (!fallWin) return;

		// 2027-11-07 00:51 EDT (04:51Z) would be dropped by fixed 24h (05:00Z start) but belongs to the 25h local day.
		const fallHigh = computeRoutineMetarHigh({
			records: [
				{
					obsTime: Math.floor(Date.parse("2027-11-07T04:51:00Z") / 1_000),
					metarType: "METAR",
					rawOb: "METAR KLGA 070451Z 22/10 RMK AO2 T02200100",
				},
				{
					obsTime: Math.floor(Date.parse("2027-11-07T04:55:00Z") / 1_000),
					metarType: "METAR",
					rawOb: "METAR KLGA 070455Z 22/10 RMK AO2 T02200100",
				},
				{
					obsTime: Math.floor(Date.parse("2027-11-07T05:51:00Z") / 1_000),
					metarType: "METAR",
					rawOb: "METAR KLGA 070551Z 12/05 RMK AO2 T01200050",
				},
			],
			dayStartUtcMs: fallWin.dayStartUtcMs,
			dayEndUtcMs: fallWin.dayEndUtcMs,
			unit: "C",
		});
		expect(fallHigh).toBe(22);
	});

	it("falls back safely to fixed 24h for unknown ICAOs and non-midnight timestamps", () => {
		const unknown = parseWeatherLocalDayWindow(
			metarUrl("ZZZZ", "2027-03-15T07:00:00Z"),
		);
		expect(unknown).toEqual({
			icao: "ZZZZ",
			dayStartUtcMs: Date.parse("2027-03-14T04:00:00.000Z"),
			dayEndUtcMs: Date.parse("2027-03-15T04:00:00.000Z"),
		});

		const nonMidnight = parseWeatherLocalDayWindow(
			metarUrl("KLGA", "2026-12-27T18:00:00Z"),
		);
		expect(nonMidnight).toEqual({
			icao: "KLGA",
			dayStartUtcMs: Date.parse("2026-12-26T15:00:00.000Z"),
			dayEndUtcMs: Date.parse("2026-12-27T15:00:00.000Z"),
		});
	});
});
