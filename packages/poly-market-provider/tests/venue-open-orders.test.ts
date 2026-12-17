// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Purpose: Falsify strict authenticated venue reads.
 * Links: https://poly.cognidao.org/knowledge/maker-venue-truth
 * Side-effects: None; transport is mocked.
 */
import { SignatureTypeV2 } from "@polymarket/clob-client-v2";
import { describe, expect, it, vi } from "vitest";
import { PolymarketClobAdapter } from "../src/adapters/polymarket/polymarket.clob.adapter.js";

const funder = "0x1111111111111111111111111111111111111111" as const;
const creds = { key: "owner-key", secret: "c2VjcmV0", passphrase: "pass" };
const signer = {
	account: { address: "0x2222222222222222222222222222222222222222" },
	signTypedData: vi.fn(),
} as never;
const row = (id: string, side = "BUY", token = "1") => ({
	id: `0x${id.repeat(64)}`,
	owner: null,
	signer_address: "0x3333333333333333333333333333333333333333",
	maker_address: funder,
	market: `0x${"a".repeat(64)}`,
	asset_id: token,
	side,
	status: "LIVE",
	price: "0.37",
	original_size: "10",
	size_matched: "4",
});
const page = (data: unknown[], next_cursor = "") =>
	Response.json({ data, next_cursor });
function adapter(fetchImpl: typeof fetch) {
	return new PolymarketClobAdapter({
		signer,
		creds,
		funderAddress: funder,
		signatureType: SignatureTypeV2.POLY_1271,
		fetchImpl,
	});
}

describe("strict venue open orders", () => {
	it("walks all pages with authenticated unfiltered requests and exact locks", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(page([row("a")], "Mg=="))
			.mockResolvedValueOnce(page([], "Mw=="))
			.mockResolvedValueOnce(
				page([
					{ ...row("b", "SELL", "2"), owner: "different-key" },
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
			scope: "deposit_wallet_all_signers",
			pages: 3,
			buyCollateral: "2.22",
			sellShares: { "2": "6", "3": "0.001" },
		});
		expect(result.orders).toHaveLength(3);
		const [url, options] = fetchImpl.mock.calls[0] ?? [];
		expect(new URL(url).pathname).toBe("/data/wallet-open-orders");
		expect(new URL(url).search).toBe("");
		expect(
			new URL(fetchImpl.mock.calls[1]?.[0]).searchParams.get("cursor"),
		).toBe("Mg==");
		expect(
			new URL(fetchImpl.mock.calls[2]?.[0]).searchParams.get("cursor"),
		).toBe("Mw==");
		expect(options.redirect).toBe("error");
		expect(options.headers.POLY_ADDRESS).toBe(signer.account.address);
		expect(options.headers.POLY_SIGNATURE).toBeTruthy();
	});
	it("rejects unknown scope before making a request", async () => {
		const fetchImpl = vi.fn();
		const unknown = new PolymarketClobAdapter({
			signer,
			creds,
			funderAddress: funder,
			fetchImpl,
		});
		await expect(unknown.readVenueOpenOrders()).rejects.toThrow(
			"Venue open orders unavailable",
		);
		expect(fetchImpl).not.toHaveBeenCalled();
	});
	it("rejects EOA and ambiguous deposit-wallet bindings", async () => {
		const fetchImpl = vi.fn();
		const eoa = new PolymarketClobAdapter({
			signer,
			creds,
			funderAddress: funder,
			signatureType: SignatureTypeV2.EOA,
			fetchImpl,
		});
		const sameAddress = new PolymarketClobAdapter({
			signer,
			creds,
			funderAddress: "0x2222222222222222222222222222222222222222",
			signatureType: SignatureTypeV2.POLY_1271,
			fetchImpl,
		});
		await expect(eoa.readVenueOpenOrders()).rejects.toThrow(
			"Venue open orders unavailable",
		);
		await expect(sameAddress.readVenueOpenOrders()).rejects.toThrow(
			"Venue open orders unavailable",
		);
		expect(fetchImpl).not.toHaveBeenCalled();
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
						next_cursor: "",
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
			[
				page([
					{
						...row("a"),
						maker_address: "0x4444444444444444444444444444444444444444",
					},
				]),
			],
			[page([row("a"), row("a")])],
			[
				Response.json({
					error: "denied",
					data: [],
					count: 0,
					limit: 100,
					next_cursor: "",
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
