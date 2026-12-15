// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	buildGammaMarketsUrl,
	extractMetricsFromItems,
	parseDataApiActivityRow,
	parseDataApiTradeRow,
	parseMakerControlResponse,
	parseRecentAttemptRow,
	pickNewestLokiState,
} from "../../../../scripts/quant/maker-quant-health-read";

describe("maker-quant-health-read wire parsers", () => {
	it("parses PolyCopyTradeAttemptSchema nested snake_case algorithm and decision fields", () => {
		const parsed = parseRecentAttemptRow({
			attempt_id: "att-1",
			decided_at: "2026-12-15T06:30:00.000Z",
			target_id: "00000000-0000-4000-8000-000000000001",
			market_id: "prediction-market:polymarket:0xABCD",
			algorithm: {
				availability: "observed",
				algorithm_id: "poly.copy-mirror.position-gap",
			},
			decision: {
				outcome: "placed",
				reason: "mirror_ok",
			},
		});

		expect(parsed).toEqual({
			conditionId: "0xabcd",
			targetId: "00000000-0000-4000-8000-000000000001",
			algorithmId: "poly.copy-mirror.position-gap",
			outcome: "placed",
			decidedAtMs: Date.parse("2026-12-15T06:30:00.000Z"),
		});
	});

	it("parses Polymarket Data API /v2/activity snake_case rows", () => {
		const row = parseDataApiActivityRow({
			type: "TRADE",
			timestamp: 1797310000,
			condition_id: "0xCondA",
			token_id: "tok123",
			side: "buy",
			size: "12.5",
			price: "0.48",
			title: "Game A",
			slug: "game-a",
			transaction_hash: "0xtx1",
		});

		expect(row).toEqual({
			conditionId: "0xconda",
			tokenId: "tok123",
			side: "BUY",
			shares: 12.5,
			price: 0.48,
			timestampMs: 1797310000 * 1000,
			title: "Game A",
			slug: "game-a",
			transactionHash: "0xtx1",
		});
	});

	it("parses /v2/trades rows and drops own-wallet prints", () => {
		const own = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296";
		expect(
			parseDataApiTradeRow(
				{
					timestamp: 1797310060,
					token_id: "tok123",
					price: 0.51,
					size: 20,
					proxy_wallet: own.toUpperCase(),
				},
				own,
			),
		).toBeNull();

		expect(
			parseDataApiTradeRow(
				{
					timestamp: 1797310060,
					token_id: "tok123",
					price: 0.51,
					size: 20,
					proxy_wallet: "0x9999999999999999999999999999999999999999",
				},
				own,
			),
		).toEqual({
			tokenId: "tok123",
			price: 0.51,
			timestampMs: 1797310060 * 1000,
			size: 20,
		});
	});

	it("builds Gamma /markets URLs with repeated condition_ids query params", () => {
		const url = new URL(buildGammaMarketsUrl(["0xaaa", "0xbbb"], true));
		expect(url.searchParams.getAll("condition_ids")).toEqual([
			"0xaaa",
			"0xbbb",
		]);
		expect(url.searchParams.get("closed")).toBe("true");
		expect(url.searchParams.get("limit")).toBe("100");
	});

	it("keeps chronologically newest Loki state when lines arrive newest-first", () => {
		const newest = {
			event: "poly.maker_control.state",
			time: "2026-12-15T07:04:00.000Z",
			phase: "confirmed",
		};
		const older = {
			event: "poly.maker_control.state",
			time: "2026-12-15T05:32:00.000Z",
			phase: "requested",
		};

		let acc = pickNewestLokiState(null, newest);
		acc = pickNewestLokiState(acc, older);
		expect(acc.event).toEqual(newest);
	});

	it("extracts metrics from lastGood and surfaces fetch errors without spoofing not_deployed", () => {
		const errSummary = extractMetricsFromItems(
			[],
			"2aa53f4c-65bd-40af-8b53-b41722e39d4f",
			"HTTP 502: bad gateway",
		);
		expect(errSummary.algoNetPnl.status).toBe("unavailable");
		expect(errSummary.algoNetPnl.reason).toBe("HTTP 502: bad gateway");

		const okSummary = extractMetricsFromItems(
			[
				{
					definition: {
						id: "maker-wallet-pnl-7d",
						spec: { params: { wallet: "0xf710" } },
					},
					lastGood: {
						value: -14.39,
						observedAt: "2026-12-15T07:00:00.000Z",
					},
				},
			],
			"2aa53f4c-65bd-40af-8b53-b41722e39d4f",
		);
		expect(okSummary.walletsPnl7d[0]).toEqual({
			metricId: "maker-wallet-pnl-7d",
			wallet: "0xf710",
			value: -14.39,
			measuredAt: "2026-12-15T07:00:00.000Z",
		});
	});

	it("falls back from stale observation.buildSha to /version.buildSha", () => {
		const control = parseMakerControlResponse(
			{
				ok: true,
				status: 200,
				error: null,
				data: {
					algorithms: [
						{
							algorithmId: "poly.market-maker.two-sided",
							control: { desiredEnabled: false, stopStatus: "confirmed" },
							observation: {
								status: "STOPPED",
								availabilityReason: "stale",
								buildSha: "1111111111111111",
							},
						},
					],
				},
			},
			"c243e387dbba0c9c0b87650a8440e96654684e25",
			null,
		);
		expect(control.resolvedBuildSha).toBe(
			"c243e387dbba0c9c0b87650a8440e96654684e25",
		);
		expect(control.buildShaSource).toBe("version");
	});
});
