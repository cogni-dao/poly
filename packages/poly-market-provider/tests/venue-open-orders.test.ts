// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Purpose: Falsify strict authenticated venue reads.
 * Links: https://poly.cognidao.org/knowledge/maker-venue-truth
 * Side-effects: None; transport is mocked.
 */
import { describe, expect, it, vi } from "vitest";
import { PolymarketClobAdapter } from "../src/adapters/polymarket/polymarket.clob.adapter.js";

const funder = "0x1111111111111111111111111111111111111111" as const;
const creds = { key: "owner-key", secret: "c2VjcmV0", passphrase: "pass" };
const signer = {
	account: { address: funder },
	signTypedData: vi.fn(),
} as never;
const row = (id: string, side = "BUY", token = "1") => ({
	id: `0x${id.repeat(64)}`,
	owner: creds.key,
	maker_address: funder,
	market: `0x${"a".repeat(64)}`,
	asset_id: token,
	side,
	status: "LIVE",
	price: "0.37",
	original_size: "10",
	size_matched: "4",
});
const page = (data: unknown[], next_cursor = "LTE=") =>
	Response.json({ data, next_cursor, count: data.length, limit: 100 });
function adapter(fetchImpl: typeof fetch) {
	return new PolymarketClobAdapter({
		signer,
		creds,
		funderAddress: funder,
		fetchImpl,
	});
}

describe("strict venue open orders", () => {
	it("walks all pages with authenticated unfiltered requests and exact locks", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(page([row("a")], "Mg=="))
			.mockResolvedValueOnce(
				page([
					row("b", "SELL", "2"),
					{
						...row("c", "SELL", "3"),
						original_size: "0.001",
						size_matched: "0",
					},
				]),
			);
		const result = await adapter(fetchImpl).readVenueOpenOrders();
		expect(result).toMatchObject({
			complete: true,
			pages: 2,
			buyCollateral: "2.22",
			sellShares: { "2": "6", "3": "0.001" },
		});
		expect(result.orders).toHaveLength(3);
		const [url, options] = fetchImpl.mock.calls[0] ?? [];
		expect(new URL(url).searchParams.toString()).toBe("next_cursor=MA%3D%3D");
		expect(options.redirect).toBe("error");
		expect(options.headers.POLY_ADDRESS).toBe(funder);
		expect(options.headers.POLY_SIGNATURE).toBeTruthy();
	});
	it("distinguishes a valid empty page from a failed empty response", async () => {
		expect(
			await adapter(vi.fn().mockResolvedValue(page([]))).readVenueOpenOrders(),
		).toMatchObject({ orders: [], buyCollateral: "0", sellShares: {} });
		await expect(
			adapter(
				vi.fn().mockResolvedValue(
					Response.json({
						success: false,
						data: [],
						count: 0,
						limit: 100,
						next_cursor: "LTE=",
					}),
				),
			).readVenueOpenOrders(),
		).rejects.toThrow("Venue open orders unavailable");
	});
	it("rejects second-page failure, cycles, and invalid or conflicting quantities and identity", async () => {
		const cases = [
			[page([row("a")], "Mg=="), new Response("error", { status: 500 })],
			[page([row("a")], "Mg=="), page([], "Mg==")],
			[page([{ ...row("a"), size_matched: undefined }])],
			[page([{ ...row("a"), size_matched: "11" }])],
			[page([{ ...row("a"), owner: "other" }])],
			[page([row("a"), row("a")])],
			[
				Response.json({
					error: "denied",
					data: [],
					count: 0,
					limit: 100,
					next_cursor: "LTE=",
				}),
			],
		];
		for (const responses of cases) {
			const fetchImpl = vi.fn();
			for (const response of responses)
				fetchImpl.mockResolvedValueOnce(response);
			await expect(adapter(fetchImpl).readVenueOpenOrders()).rejects.toThrow(
				"Venue open orders unavailable",
			);
		}
	});
});
