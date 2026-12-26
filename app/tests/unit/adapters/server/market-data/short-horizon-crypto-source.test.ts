// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `createShortHorizonCryptoSource` (Gamma `/markets/keyset`).
 */

import { describe, expect, it, vi } from "vitest";
import { createShortHorizonCryptoSource } from "@/adapters/server/market-data/short-horizon-crypto-source";

function rawMarket(overrides: Record<string, unknown> = {}) {
	return {
		conditionId: "0xbtc1",
		slug: "btc-updown-5m-100",
		question: "Bitcoin Up or Down",
		outcomes: '["Up","Down"]',
		clobTokenIds: '["t1","t2"]',
		closed: false,
		acceptingOrders: true,
		endDate: "2026-12-26T02:10:00Z",
		volumeNum: 5_000,
		liquidityNum: 8_000,
		bestBid: 0.49,
		bestAsk: 0.51,
		events: [{ slug: "btc-updown-5m-100", seriesSlug: "btc-updown-5m" }],
		...overrides,
	};
}

describe("createShortHorizonCryptoSource", () => {
	it("passes volume_num_min=500, filters closed/unaccepting rows, coalesces in-flight & TTL cache", async () => {
		const seenUrls: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			seenUrls.push(String(input));
			return new Response(
				JSON.stringify({
					markets: [
						rawMarket(),
						rawMarket({ conditionId: "0xclosed", closed: true }),
						rawMarket({ conditionId: "0xnoacc", acceptingOrders: false }),
						rawMarket({ conditionId: "0xbtc1" }), // duplicate
					],
					next_cursor: null,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});

		let nowMs = 1_800_000_000_000;
		const src = createShortHorizonCryptoSource({
			fetchImpl: fetchImpl as typeof fetch,
			now: () => nowMs,
		});

		const [r1, r2] = await Promise.all([src.read(), src.read()]);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(seenUrls[0]).toContain("tag_id=21");
		expect(seenUrls[0]).toContain("volume_num_min=500");
		expect(seenUrls[0]).not.toContain("_cb=");
		expect(r1.truncated).toBe(false);
		expect(r1.markets.map((m) => m.conditionId)).toEqual(["0xbtc1"]);
		expect(r2.markets).toEqual(r1.markets);

		nowMs += 10_000;
		await src.read();
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it("marks truncated=true after 2 pages and fails closed on page-2 error", async () => {
		let call = 0;
		const truncFetch = vi.fn(async () => {
			call += 1;
			return new Response(
				JSON.stringify({
					markets: [rawMarket({ conditionId: `0xp${call}` })],
					next_cursor: `cur-${call}`,
				}),
				{ status: 200 },
			);
		});
		const srcTrunc = createShortHorizonCryptoSource({
			fetchImpl: truncFetch as typeof fetch,
			ttlMs: 0,
		});
		const res = await srcTrunc.read();
		expect(truncFetch).toHaveBeenCalledTimes(2);
		expect(res.truncated).toBe(true);
		expect(res.markets.map((m) => m.conditionId)).toEqual(["0xp1", "0xp2"]);

		let failCall = 0;
		const failFetch = vi.fn(async () => {
			failCall += 1;
			if (failCall === 1) {
				return new Response(
					JSON.stringify({
						markets: [rawMarket()],
						next_cursor: "cur-1",
					}),
					{ status: 200 },
				);
			}
			return new Response("boom", { status: 503 });
		});
		const srcFail = createShortHorizonCryptoSource({
			fetchImpl: failFetch as typeof fetch,
			ttlMs: 0,
		});
		await expect(srcFail.read()).rejects.toThrow("gamma_crypto_http_503");
	});
});
