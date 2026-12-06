// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/tests/polymarket-data-api-positions-page`
 * Purpose: Wire-contract tests of `listUserPositionsV2Page`, the one-page v2 positions read of the
 *   market-delta writer (story.5031, task.1791071009).
 * Scope: Injected fetch only. Pins what is sent (status by name, start/end and event_id on every
 *   page, the cursor) and what is refused (cohort, wallet, identity, lone window bound).
 * Invariants: TS_ONLY_RUNTIME, CONTRACT_IS_SOT.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-delta-contract (section 2 steps 2 and 4)
 * @internal
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	PolyDataApiValidationError,
	PolymarketDataApiClient,
} from "../src/adapters/polymarket/index.js";
import { __resetPolyDataApiCooldownForTests } from "../src/adapters/polymarket/polymarket.data-api.client.js";

const wallet = "0x9f2fe025f84839ca81dd8e0338892605702d2ca8";
const condition = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

const row = (n: number, over: Record<string, unknown> = {}) => ({
	archived: false,
	avg_price: 0.4,
	condition_id: condition(n),
	current_price: 0.8,
	current_size: 10,
	current_value: 8,
	end_date: "2026-12-31T00:00:00Z",
	entry_cost_usdc: 4,
	entry_fees_usdc: 0,
	event_id: "event-1",
	event_slug: "event-slug",
	first_entry_at: 1_700_000_000,
	icon: null,
	last_event_at: 1_700_000_100,
	mergeable: false,
	name: null,
	negative_risk: false,
	opposite_outcome: "NO",
	opposite_token_id: "999",
	outcome: "YES",
	outcome_index: 0,
	percent_pnl: 100,
	percent_realized_pnl: 0,
	profile_image: null,
	proxy_wallet: wallet,
	realized_pnl: 0,
	redeemable: false,
	slug: "market-slug",
	status: "REDEEMABLE",
	title: "Market title",
	token_id: `${n}1`,
	total_cost_usdc: 4,
	total_pnl: 4,
	total_size: 10,
	unrealized_pnl: 4,
	verified: false,
	...over,
});

const page = (data: unknown[], nextCursor: string | null = null) => ({
	data,
	pagination: {
		has_more: nextCursor !== null,
		limit: 1000,
		offset: 0,
		next_cursor: nextCursor,
	},
});

const json = (body: unknown): Response =>
	({
		ok: true,
		status: 200,
		statusText: "OK",
		json: async () => body,
	}) as Response;

const urlOf = (fetchImpl: ReturnType<typeof vi.fn>, call: number): URL =>
	new URL(fetchImpl.mock.calls[call]?.[0] as string);

describe("PolymarketDataApiClient.listUserPositionsV2Page wire contract", () => {
	beforeEach(() => {
		__resetPolyDataApiCooldownForTests();
	});

	it("sends the status by name and the start/end window on every page, re-sending the cursor", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(json(page([row(1)], "cursor-2")))
			.mockResolvedValueOnce(json(page([row(2)])));
		const client = new PolymarketDataApiClient({ fetch: fetchImpl });
		const window = { status: "REDEEMABLE", start: 1_000, end: 2_000 } as const;
		const first = await client.listUserPositionsV2Page(wallet, window);
		expect(first.nextCursor).toBe("cursor-2");
		const second = await client.listUserPositionsV2Page(wallet, {
			...window,
			cursor: first.nextCursor,
		});
		expect(second.nextCursor).toBeNull();
		for (const call of [0, 1]) {
			const url = urlOf(fetchImpl, call);
			expect(url.pathname).toBe("/v2/positions");
			expect(url.searchParams.get("user")).toBe(wallet);
			expect(url.searchParams.get("status")).toBe("REDEEMABLE");
			expect(url.searchParams.get("start")).toBe("1000");
			expect(url.searchParams.get("end")).toBe("2000");
			expect(url.searchParams.get("include_archived")).toBe("true");
			expect(url.searchParams.get("filter_type")).toBe("TOKENS");
			expect(url.searchParams.get("filter_amount")).toBe("0");
		}
		expect(urlOf(fetchImpl, 0).searchParams.get("limit")).toBe("1000");
		expect(urlOf(fetchImpl, 0).searchParams.get("cursor")).toBeNull();
		expect(urlOf(fetchImpl, 1).searchParams.get("cursor")).toBe("cursor-2");
		expect(urlOf(fetchImpl, 1).searchParams.get("limit")).toBeNull();
	});

	it("scopes an OPEN read to one event and never sends a window", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValue(json(page([row(1, { status: "REDEEMABLE" })])));
		const client = new PolymarketDataApiClient({ fetch: fetchImpl });
		const result = await client.listUserPositionsV2Page(wallet, {
			status: "OPEN",
			eventId: "12345",
		});
		// OPEN returns REDEEMABLE rows too; the page keeps them for the caller to filter.
		expect(result.positions.map((p) => p.status)).toEqual(["REDEEMABLE"]);
		const url = urlOf(fetchImpl, 0);
		expect(url.searchParams.get("status")).toBe("OPEN");
		expect(url.searchParams.get("event_id")).toBe("12345");
		expect(url.searchParams.get("start")).toBeNull();
		expect(url.searchParams.get("end")).toBeNull();
	});

	it("asks CLOSED without archived rows", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValue(json(page([row(1, { status: "CLOSED" })])));
		const client = new PolymarketDataApiClient({ fetch: fetchImpl });
		await client.listUserPositionsV2Page(wallet, {
			status: "CLOSED",
			start: 1,
			end: 2,
		});
		expect(urlOf(fetchImpl, 0).searchParams.get("status")).toBe("CLOSED");
		expect(urlOf(fetchImpl, 0).searchParams.get("include_archived")).toBe(
			"false",
		);
	});

	it("counts a row that fails non-identity validation in rejectedRows instead of dropping it silently", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValue(
				json(page([row(1), row(2, { avg_price: "not-a-number" })])),
			);
		const client = new PolymarketDataApiClient({ fetch: fetchImpl });
		const result = await client.listUserPositionsV2Page(wallet, {
			status: "REDEEMABLE",
			start: 1,
			end: 2,
		});
		expect(result.rejectedRows).toBe(1);
		expect(result.positions).toHaveLength(1);
	});

	it("rejects the whole page on an identity failure", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValue(json(page([row(1, { token_id: "" })])));
		const client = new PolymarketDataApiClient({ fetch: fetchImpl });
		await expect(
			client.listUserPositionsV2Page(wallet, {
				status: "REDEEMABLE",
				start: 1,
				end: 2,
			}),
		).rejects.toBeInstanceOf(PolyDataApiValidationError);
	});

	it("rejects a row outside the requested cohort or of another wallet", async () => {
		const client = (rows: unknown[]) =>
			new PolymarketDataApiClient({
				fetch: vi.fn().mockResolvedValue(json(page(rows))),
			});
		await expect(
			client([row(1, { status: "CLOSED" })]).listUserPositionsV2Page(wallet, {
				status: "REDEEMABLE",
				start: 1,
				end: 2,
			}),
		).rejects.toThrow(/outside the requested/);
		await expect(
			client([row(1, { status: "REDEEMABLE" })]).listUserPositionsV2Page(
				wallet,
				{ status: "CLOSED", start: 1, end: 2 },
			),
		).rejects.toThrow(/outside the requested CLOSED cohort/);
		await expect(
			client([row(1, { status: "OPEN" })]).listUserPositionsV2Page(wallet, {
				status: "REDEEMABLE",
				start: 1,
				end: 2,
			}),
		).rejects.toThrow(/outside the requested REDEEMABLE cohort/);
		await expect(
			client([
				row(1, { proxy_wallet: `0x${"1".repeat(40)}` }),
			]).listUserPositionsV2Page(wallet, {
				status: "REDEEMABLE",
				start: 1,
				end: 2,
			}),
		).rejects.toThrow(/did not match the requested wallet/);
	});

	it("refuses a lone start or end, which would silently be an unbounded read", async () => {
		const fetchImpl = vi.fn();
		const client = new PolymarketDataApiClient({ fetch: fetchImpl });
		await expect(
			client.listUserPositionsV2Page(wallet, { status: "CLOSED", start: 1 }),
		).rejects.toThrow(/start and end must be sent together/);
		await expect(
			client.listUserPositionsV2Page(wallet, { status: "CLOSED", end: 2 }),
		).rejects.toThrow(/start and end must be sent together/);
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});
