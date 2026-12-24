// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/tests/paper-adapter`
 * Purpose: Unit tests for `PaperAdapter`'s sidecar IPC + readSource delegation.
 *   Stubs `fetch` so no network is touched — tests verify the wire shape sent
 *   to the sidecar, Zod parsing of responses, 404 → not_found discrimination
 *   on getOrder, and idempotent cancel (404 swallowed).
 * Scope: Unit tests only. Sidecar end-to-end + executor-dispatcher integration
 *   land in the app's test suite under `nodes/poly/app/tests/`.
 * Invariants tested:
 *   - PAPER_DELEGATES_READS_TO_LIVE — getMarketConstraints + listMarkets route to readSource.
 *   - PAPER_POPULATES_FILLED_USDC — receipt round-trips filled_size_usdc faithfully.
 *   - PAPER_GETORDER_NEVER_NULL — 404 → { status: "not_found" }, never null.
 *   - PACKAGES_NO_ENV — adapter takes no env; fetch impl is constructor-injected.
 * Links: nodes/poly/packages/market-provider/src/adapters/paper/paper.adapter.ts,
 *   proj.poly-paper-trading
 * @internal
 */

import { describe, expect, it, vi } from "vitest";

import {
	PaperAdapter,
	PaperAdapterError,
} from "../src/adapters/paper/paper.adapter.js";
import type { OrderIntent } from "../src/domain/order.js";
import type { MarketProviderPort } from "../src/port/market-provider.port.js";

function makeIntent(overrides?: Partial<OrderIntent>): OrderIntent {
	return {
		provider: "polymarket",
		market_id: "prediction-market:polymarket:0xabc",
		outcome: "YES",
		side: "BUY",
		size_usdc: 5,
		limit_price: 0.42,
		client_order_id: "0x" + "a".repeat(64),
		attributes: { token_id: "tok-1", mode: "paper", placement: "limit" },
		...overrides,
	};
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

const PAPER_ACCOUNT_CONFIG = {
	accountId: "paper-account-test",
	startingBalanceUsdc: 10_000,
} as const;

describe("PaperAdapter — sidecar IPC", () => {
	it("placeOrder posts to /place-order and parses the OrderReceipt", async () => {
		const fetchImpl = vi.fn().mockResolvedValue(
			jsonResponse({
				order_id: "paper-1",
				client_order_id: "0x" + "a".repeat(64),
				status: "filled",
				filled_size_usdc: 5,
				submitted_at: "2026-05-14T12:00:00Z",
				attributes: { simulated: true },
			}),
		);
		const adapter = new PaperAdapter({
			sidecarBaseUrl: "http://sidecar:9100",
			...PAPER_ACCOUNT_CONFIG,
			fetchImpl,
		});
		const receipt = await adapter.placeOrder(makeIntent());

		expect(receipt.order_id).toBe("paper-1");
		expect(receipt.status).toBe("filled");
		expect(receipt.filled_size_usdc).toBe(5);

		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
		expect(url).toBe("http://sidecar:9100/place-order");
		expect(init.method).toBe("POST");
		const body = JSON.parse(init.body as string) as Record<string, unknown>;
		expect(body).toMatchObject({
			client_order_id: "0x" + "a".repeat(64),
			market_id: "prediction-market:polymarket:0xabc",
			token_id: "tok-1",
			account_id: "paper-account-test",
			starting_balance_usdc: 10_000,
			side: "BUY",
			size_usdc: 5,
			limit_price: 0.42,
		});
	});

	it("placeOrder rejects when sidecar returns non-2xx — with structured details (bug.5060)", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValue(new Response("boom", { status: 500 }));
		const adapter = new PaperAdapter({
			sidecarBaseUrl: "http://sidecar:9100",
			...PAPER_ACCOUNT_CONFIG,
			fetchImpl,
		});
		try {
			await adapter.placeOrder(makeIntent());
			throw new Error("expected throw");
		} catch (err) {
			expect(err).toBeInstanceOf(PaperAdapterError);
			const e = err as PaperAdapterError;
			expect(e.message).toMatch(/place-order failed: 500/);
			expect(e.details).toEqual({
				error_code: "paper_sidecar_http_error",
				reason: "boom",
				error_class: "PaperAdapterError",
				operation: "placeOrder",
				http_status: 500,
				response_body: "boom",
			});
		}
	});

	it("placeOrder throws paper_intent_invalid with Zod reason when intent fails the request schema (bug.5060)", async () => {
		const fetchImpl = vi.fn();
		const adapter = new PaperAdapter({
			sidecarBaseUrl: "http://sidecar:9100",
			...PAPER_ACCOUNT_CONFIG,
			fetchImpl,
		});
		// size_usdc=0 violates `z.number().positive()` — must throw BEFORE
		// hitting the network and surface a typed reason.
		try {
			await adapter.placeOrder(makeIntent({ size_usdc: 0 }));
			throw new Error("expected throw");
		} catch (err) {
			expect(err).toBeInstanceOf(PaperAdapterError);
			const e = err as PaperAdapterError;
			expect(e.details.error_code).toBe("paper_intent_invalid");
			expect(e.details.operation).toBe("placeOrder");
			expect(e.details.reason).toMatch(/size_usdc/);
			expect(fetchImpl).not.toHaveBeenCalled();
		}
	});

	it("placeOrder throws paper_sidecar_unavailable when fetch rejects (network error, bug.5060)", async () => {
		const fetchImpl = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
		const adapter = new PaperAdapter({
			sidecarBaseUrl: "http://sidecar:9100",
			...PAPER_ACCOUNT_CONFIG,
			fetchImpl,
		});
		try {
			await adapter.placeOrder(makeIntent());
			throw new Error("expected throw");
		} catch (err) {
			expect(err).toBeInstanceOf(PaperAdapterError);
			const e = err as PaperAdapterError;
			expect(e.details.error_code).toBe("paper_sidecar_unavailable");
			expect(e.details.reason).toBe("ECONNREFUSED");
		}
	});

	it("getOrder returns { found } on 200 and { status: 'not_found' } on 404", async () => {
		const fetchImpl = vi.fn().mockImplementation(async (url) => {
			if ((url as string).includes("/orders/missing?")) {
				return new Response(null, { status: 404 });
			}
			return jsonResponse({
				order_id: "paper-1",
				client_order_id: "0x" + "a".repeat(64),
				status: "open",
				filled_size_usdc: 0,
				submitted_at: "2026-05-14T12:00:00Z",
			});
		});
		const adapter = new PaperAdapter({
			sidecarBaseUrl: "http://sidecar:9100",
			...PAPER_ACCOUNT_CONFIG,
			fetchImpl,
		});

		const found = await adapter.getOrder("paper-1");
		expect("found" in found && found.found.order_id).toBe("paper-1");

		const missing = await adapter.getOrder("missing");
		expect(missing).toEqual({ status: "not_found" });
		expect(fetchImpl.mock.calls[0]?.[0]).toContain(
			"account_id=paper-account-test",
		);
	});

	it("listOpenOrders reads the tenant-scoped sidecar book", async () => {
		const fetchImpl = vi.fn().mockResolvedValue(
			jsonResponse([
				{
					order_id: "paper-open-1",
					client_order_id: "0x" + "b".repeat(64),
					status: "open",
					filled_size_usdc: 0,
					submitted_at: "2026-05-14T12:00:00Z",
					attributes: { tokenId: "tok-1" },
				},
			]),
		);
		const adapter = new PaperAdapter({
			sidecarBaseUrl: "http://sidecar:9100",
			...PAPER_ACCOUNT_CONFIG,
			fetchImpl,
		});

		await expect(adapter.listOpenOrders()).resolves.toHaveLength(1);
		expect(fetchImpl.mock.calls[0]?.[0]).toBe(
			"http://sidecar:9100/orders?account_id=paper-account-test&starting_balance_usdc=10000",
		);
	});

	it("maps 503 feed_gap_unknown to paper_feed_gap_unknown on getOrder and listOpenOrders", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(jsonResponse({ detail: "feed_gap_unknown" }, 503))
			.mockResolvedValueOnce(jsonResponse({ detail: "feed_gap_unknown" }, 503))
			.mockResolvedValueOnce(
				jsonResponse({ detail: "paper_account_faulted" }, 503),
			)
			.mockResolvedValueOnce(
				new Response("temporarily unavailable", { status: 503 }),
			)
			.mockResolvedValueOnce(
				jsonResponse({ detail: "paper_account_faulted" }, 503),
			)
			.mockResolvedValueOnce(
				new Response("temporarily unavailable", { status: 503 }),
			);
		const adapter = new PaperAdapter({
			sidecarBaseUrl: "http://sidecar:9100",
			...PAPER_ACCOUNT_CONFIG,
			fetchImpl,
		});

		await expect(adapter.getOrder("paper-gap")).rejects.toMatchObject({
			details: {
				error_code: "paper_feed_gap_unknown",
				operation: "getOrder",
				http_status: 503,
			},
		});
		await expect(adapter.listOpenOrders()).rejects.toMatchObject({
			details: {
				error_code: "paper_feed_gap_unknown",
				operation: "listOpenOrders",
				http_status: 503,
			},
		});
		await expect(adapter.getOrder("paper-fault")).rejects.toMatchObject({
			details: {
				error_code: "paper_sidecar_http_error",
				operation: "getOrder",
				http_status: 503,
			},
		});
		await expect(adapter.getOrder("paper-text")).rejects.toMatchObject({
			details: {
				error_code: "paper_sidecar_http_error",
				operation: "getOrder",
				http_status: 503,
			},
		});
		await expect(adapter.listOpenOrders()).rejects.toMatchObject({
			details: {
				error_code: "paper_sidecar_http_error",
				operation: "listOpenOrders",
				http_status: 503,
			},
		});
		await expect(adapter.listOpenOrders()).rejects.toMatchObject({
			details: {
				error_code: "paper_sidecar_http_error",
				operation: "listOpenOrders",
				http_status: 503,
			},
		});
	});

	it("cancelOrder swallows 404s but throws on other non-2xx", async () => {
		const fetchImpl = vi.fn().mockImplementation(async (url) => {
			const u = url as string;
			if (u.includes("/orders/missing/cancel"))
				return new Response(null, { status: 404 });
			if (u.includes("/orders/broken/cancel"))
				return new Response("nope", { status: 500 });
			return new Response(null, { status: 204 });
		});
		const adapter = new PaperAdapter({
			sidecarBaseUrl: "http://sidecar:9100",
			...PAPER_ACCOUNT_CONFIG,
			fetchImpl,
		});

		await expect(adapter.cancelOrder("paper-1")).resolves.toBeUndefined();
		await expect(adapter.cancelOrder("missing")).resolves.toBeUndefined();
		await expect(adapter.cancelOrder("broken")).rejects.toThrow(
			/cancel-order failed: 500/,
		);
	});

	it("cancelOrderWithOutcome maps 204 to canceled, 404 to not_found, and throws on 500 (bug.5136)", async () => {
		const fetchImpl = vi.fn().mockImplementation(async (url) => {
			const u = url as string;
			if (u.includes("/orders/missing/cancel"))
				return new Response(null, { status: 404 });
			if (u.includes("/orders/broken/cancel"))
				return new Response("boom", { status: 500 });
			return new Response(null, { status: 204 });
		});
		const adapter = new PaperAdapter({
			sidecarBaseUrl: "http://sidecar:9100",
			...PAPER_ACCOUNT_CONFIG,
			fetchImpl,
		});

		await expect(adapter.cancelOrderWithOutcome("paper-1")).resolves.toEqual({
			status: "canceled",
		});
		await expect(adapter.cancelOrderWithOutcome("missing")).resolves.toEqual({
			status: "not_found",
		});
		await expect(adapter.cancelOrderWithOutcome("broken")).rejects.toThrow(
			/cancel-order failed: 500/,
		);
	});
});

describe("PaperAdapter — prior-boot orders (bug.5201)", () => {
	const lost = {
		code: "simulator_state_lost",
		issuedBoot: "0123456789ab",
		currentBoot: "ba9876543210",
	};
	const gone = (detail: unknown) =>
		new Response(JSON.stringify({ detail }), {
			status: 410,
			headers: { "content-type": "application/json" },
		});

	it("maps a well-formed 410 to not_found with simulatorLost on get and cancel", async () => {
		const fetchImpl = vi.fn().mockImplementation(async () => gone(lost));
		const adapter = new PaperAdapter({
			sidecarBaseUrl: "http://sidecar:9100",
			...PAPER_ACCOUNT_CONFIG,
			fetchImpl,
		});
		const expected = {
			status: "not_found",
			simulatorLost: {
				issuedBoot: "0123456789ab",
				currentBoot: "ba9876543210",
			},
		};
		await expect(adapter.getOrder("k-0123456789ab-1")).resolves.toEqual(
			expected,
		);
		await expect(
			adapter.cancelOrderWithOutcome("k-0123456789ab-1"),
		).resolves.toEqual(expected);
	});

	it("throws on a 410 that does not prove two distinct boots", async () => {
		for (const detail of [
			{ ...lost, currentBoot: lost.issuedBoot },
			{ ...lost, code: "gone" },
			{ ...lost, issuedBoot: "nothex" },
			"simulator_state_lost",
		]) {
			const fetchImpl = vi.fn().mockImplementation(async () => gone(detail));
			const adapter = new PaperAdapter({
				sidecarBaseUrl: "http://sidecar:9100",
				...PAPER_ACCOUNT_CONFIG,
				fetchImpl,
			});
			await expect(adapter.getOrder("x")).rejects.toThrow(
				/get-order failed: 410/,
			);
			await expect(adapter.cancelOrderWithOutcome("x")).rejects.toThrow(
				/cancel-order failed: 410/,
			);
		}
	});
});

describe("PaperAdapter — boot pin (bug.5203)", () => {
	const BOOT_A = "0123456789ab";
	const BOOT_B = "ba9876543210";
	const receipt = (boot: string) => ({
		order_id: `k-${boot}-1`,
		client_order_id: "0x" + "a".repeat(64),
		status: "open",
		filled_size_usdc: 0,
		submitted_at: "2026-12-19T00:00:00Z",
		bootId: boot,
	});
	const withBoot = (body: unknown, boot: string, status = 200) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json", "x-paper-boot-id": boot },
		});
	const make = (fetchImpl: typeof fetch, accountId = "acct-pin") => {
		const lost: unknown[] = [];
		const adapter = new PaperAdapter({
			sidecarBaseUrl: "http://sidecar:9100",
			accountId,
			startingBalanceUsdc: 10_000,
			fetchImpl,
			bootPins: new Map(),
			onSimulatorLost: (s) => lost.push(s),
		});
		return { adapter, lost };
	};

	it("pins the first boot, stamps receipts, and stays quiet while the boot holds", async () => {
		const fetchImpl = vi
			.fn()
			.mockImplementation(async () => withBoot([], BOOT_A));
		const { adapter, lost } = make(fetchImpl);
		await adapter.listOpenOrders();
		await adapter.listOpenOrders();
		expect(lost).toEqual([]);
	});

	it("a changed boot opens one paper_simulator_lost segment and refuses the splicing list once", async () => {
		let boot = BOOT_A;
		const fetchImpl = vi
			.fn()
			.mockImplementation(async () => withBoot([receipt(boot)], boot));
		const { adapter, lost } = make(fetchImpl);
		const first = await adapter.listOpenOrders();
		expect(first[0]?.attributes).toMatchObject({
			paper_boot_id: BOOT_A,
			paper_segment: 0,
		});
		expect(first[0]?.attributes?.paper_simulator_lost).toBeUndefined();

		boot = BOOT_B; // sidecar restarted: fresh simulator, fresh seed
		await expect(adapter.listOpenOrders()).rejects.toMatchObject({
			details: {
				error_code: "paper_simulator_lost",
				operation: "listOpenOrders",
			},
		});
		expect(lost).toHaveLength(1);
		expect(lost[0]).toMatchObject({
			accountId: "acct-pin",
			segment: 1,
			issuedBoot: BOOT_A,
			currentBoot: BOOT_B,
			source: "boot_changed",
		});

		const after = await adapter.listOpenOrders();
		expect(lost).toHaveLength(1);
		expect(after[0]?.attributes).toMatchObject({
			paper_boot_id: BOOT_B,
			paper_segment: 1,
			paper_simulator_lost: { issued_boot: BOOT_A, current_boot: BOOT_B },
		});
	});

	it("a recorded 410 simulator_state_lost opens the segment exactly once", async () => {
		const gone = {
			detail: {
				code: "simulator_state_lost",
				issuedBoot: BOOT_A,
				currentBoot: BOOT_B,
			},
		};
		const fetchImpl = vi
			.fn()
			.mockImplementation(async () => withBoot(gone, BOOT_B, 410));
		const { adapter, lost } = make(fetchImpl);
		await expect(adapter.getOrder(`k-${BOOT_A}-1`)).resolves.toEqual({
			status: "not_found",
			simulatorLost: { issuedBoot: BOOT_A, currentBoot: BOOT_B },
		});
		await adapter.cancelOrderWithOutcome(`k-${BOOT_A}-1`);
		expect(lost).toHaveLength(1);
		expect(lost[0]).toMatchObject({ segment: 1, source: "http_410" });
	});

	it("a placement after the restart is labelled, never a plain continuation", async () => {
		let boot = BOOT_A;
		const fetchImpl = vi
			.fn()
			.mockImplementation(async () => withBoot(receipt(boot), boot));
		const { adapter } = make(fetchImpl);
		const intent = {
			provider: "polymarket" as const,
			market_id: "prediction-market:polymarket:0xabc",
			outcome: "YES",
			side: "BUY" as const,
			size_usdc: 5,
			limit_price: 0.42,
			client_order_id: "0x" + "a".repeat(64),
			attributes: { token_id: "tok-1", mode: "paper", placement: "limit" },
		};
		await adapter.placeOrder(intent);
		boot = BOOT_B;
		const placed = await adapter.placeOrder(intent);
		expect(placed.attributes).toMatchObject({
			paper_segment: 1,
			paper_simulator_lost: { issued_boot: BOOT_A, current_boot: BOOT_B },
		});
	});

	it("pins are per account", async () => {
		const pins = new Map();
		let boot = BOOT_A;
		const fetchImpl = vi
			.fn()
			.mockImplementation(async () => withBoot([], boot));
		const mk = (accountId: string) =>
			new PaperAdapter({
				sidecarBaseUrl: "http://sidecar:9100",
				accountId,
				startingBalanceUsdc: 10_000,
				fetchImpl,
				bootPins: pins,
			});
		await mk("a").listOpenOrders();
		boot = BOOT_B;
		await mk("b").listOpenOrders(); // first sight of b: pins, no loss
		await expect(mk("a").listOpenOrders()).rejects.toThrow(/simulator lost/);
	});
});

describe("PaperAdapter — readSource delegation", () => {
	it("getMarketConstraints delegates to readSource verbatim", async () => {
		const fetchImpl = vi.fn();
		const readSource = {
			provider: "polymarket" as const,
			listMarkets: vi.fn(),
			placeOrder: vi.fn(),
			cancelOrder: vi.fn(),
			getOrder: vi.fn(),
			getMarketConstraints: vi.fn().mockResolvedValue({
				minShares: 5,
				tickSize: 0.01,
				minUsdcNotional: 1,
			}),
		} satisfies MarketProviderPort;

		const adapter = new PaperAdapter({
			sidecarBaseUrl: "http://sidecar:9100",
			readSource,
			fetchImpl,
		});

		const constraints = await adapter.getMarketConstraints("tok-1", "limit");
		expect(constraints).toEqual({
			minShares: 5,
			tickSize: 0.01,
			minUsdcNotional: 1,
		});
		expect(readSource.getMarketConstraints).toHaveBeenCalledWith(
			"tok-1",
			"limit",
		);
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("listMarkets delegates to readSource verbatim", async () => {
		const fetchImpl = vi.fn();
		const readSource = {
			provider: "polymarket" as const,
			listMarkets: vi.fn().mockResolvedValue([]),
			placeOrder: vi.fn(),
			cancelOrder: vi.fn(),
			getOrder: vi.fn(),
			getMarketConstraints: vi.fn(),
		} satisfies MarketProviderPort;

		const adapter = new PaperAdapter({
			sidecarBaseUrl: "http://sidecar:9100",
			readSource,
			fetchImpl,
		});

		const markets = await adapter.listMarkets({ status: "open" });
		expect(markets).toEqual([]);
		expect(readSource.listMarkets).toHaveBeenCalledWith({ status: "open" });
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});

describe("two-sided paper maker capability", () => {
	it("refuses an old companion before dispatch and rejects contradictory tokens", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValue(jsonResponse({ buildSha: "old" }));
		const adapter = new PaperAdapter({ ...PAPER_ACCOUNT_CONFIG, fetchImpl });
		const maker = makeIntent({
			attributes: { token_id: "tok-1", quote_level: "0", placement: "limit" },
		});
		await expect(adapter.placeOrder(maker)).rejects.toBeInstanceOf(
			PaperAdapterError,
		);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(String(fetchImpl.mock.calls[0]?.[0])).toContain("/version");
		await expect(
			adapter.placeOrder(
				makeIntent({
					attributes: {
						token_id: "tok-1",
						asset: "other",
						quote_level: "0",
						placement: "limit",
					},
				}),
			),
		).rejects.toBeInstanceOf(PaperAdapterError);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});
});

describe("two-sided maker receipt and dispatch", () => {
	const maker = () =>
		makeIntent({
			attributes: { token_id: "tok-1", quote_level: "0", placement: "limit" },
		});
	it("checks the stop fence before capability discovery and again before placement", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValue(
				jsonResponse({ makerAdmission: "exact-token-post-only-v1" }),
			);
		const adapter = new PaperAdapter({ ...PAPER_ACCOUNT_CONFIG, fetchImpl });
		await expect(
			adapter.placeOrder({
				...maker(),
				dispatch_fence: () => false,
			} as OrderIntent),
		).rejects.toMatchObject({ reason: "dispatch_fence" });
		expect(fetchImpl).not.toHaveBeenCalled();
		const fence = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
		await expect(
			adapter.placeOrder({ ...maker(), dispatch_fence: fence } as OrderIntent),
		).rejects.toMatchObject({ reason: "dispatch_fence" });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});
	it("names a 422 maker admission refusal, and keeps every other failure unknown (bug.5320)", async () => {
		const cases: Array<[Response, string]> = [
			[
				jsonResponse({ detail: "paper_maker_admission_refused" }, 422),
				"paper_maker_admission_refused",
			],
			[
				jsonResponse({ detail: "paper_maker_admission_refused" }, 504),
				"paper_sidecar_http_error",
			],
			[jsonResponse({ detail: "other" }, 422), "paper_sidecar_http_error"],
			[new Response("not json", { status: 422 }), "paper_sidecar_http_error"],
		];
		for (const [answer, expected] of cases) {
			const fetchImpl = vi
				.fn()
				.mockResolvedValueOnce(
					jsonResponse({ makerAdmission: "exact-token-post-only-v1" }),
				)
				.mockResolvedValueOnce(answer);
			const adapter = new PaperAdapter({ ...PAPER_ACCOUNT_CONFIG, fetchImpl });
			await expect(adapter.placeOrder(maker())).rejects.toMatchObject({
				details: { error_code: expected, operation: "placeOrder" },
			});
		}
	});
	it("accepts only receipts binding client, token and post-only admission", async () => {
		const valid = {
			order_id: "1",
			client_order_id: maker().client_order_id,
			status: "open",
			filled_size_usdc: 0,
			submitted_at: "2026-05-14T12:00:00Z",
			attributes: { tokenId: "tok-1", post_only: true },
		};
		for (const receipt of [
			valid,
			{ ...valid, client_order_id: "other" },
			{ ...valid, attributes: { ...valid.attributes, tokenId: "other" } },
			{ ...valid, attributes: { ...valid.attributes, post_only: false } },
		]) {
			const fetchImpl = vi
				.fn()
				.mockResolvedValueOnce(
					jsonResponse({ makerAdmission: "exact-token-post-only-v1" }),
				)
				.mockResolvedValueOnce(jsonResponse(receipt));
			const adapter = new PaperAdapter({ ...PAPER_ACCOUNT_CONFIG, fetchImpl });
			if (receipt === valid)
				expect((await adapter.placeOrder(maker())).order_id).toBe("1");
			else
				await expect(adapter.placeOrder(maker())).rejects.toBeInstanceOf(
					PaperAdapterError,
				);
		}
	});
});

describe("two-sided maker order type", () => {
	it("rejects unsupported types and contradictory placements before network access", async () => {
		const fetchImpl = vi.fn();
		const adapter = new PaperAdapter({ ...PAPER_ACCOUNT_CONFIG, fetchImpl });
		for (const attrs of [
			{ placement: "limit", orderType: "FOK" },
			{ placement: "limit", orderType: "GTD" },
			{ placement: "limit", orderType: "unknown" },
			{ placement: "limit", orderType: null },
			{ placement: "market_fok", post_only: true, orderType: "GTC" },
		]) {
			await expect(
				adapter.placeOrder(
					makeIntent({
						attributes: { token_id: "tok-1", quote_level: "0", ...attrs },
					}),
				),
			).rejects.toMatchObject({
				details: { error_code: "paper_intent_invalid" },
			});
		}
		expect(fetchImpl).not.toHaveBeenCalled();
	});
	it.each([undefined, "GTC"])(
		"admits supported order type %s to capability discovery",
		async (orderType) => {
			const fetchImpl = vi
				.fn()
				.mockResolvedValue(jsonResponse({ buildSha: "old" }));
			const adapter = new PaperAdapter({ ...PAPER_ACCOUNT_CONFIG, fetchImpl });
			await expect(
				adapter.placeOrder(
					makeIntent({
						attributes: {
							token_id: "tok-1",
							quote_level: "0",
							placement: "limit",
							...(orderType === undefined ? {} : { orderType }),
						},
					}),
				),
			).rejects.toMatchObject({
				details: { error_code: "paper_sidecar_unavailable" },
			});
			expect(fetchImpl).toHaveBeenCalledTimes(1);
		},
	);
});

describe("paper taker fill-or-kill (task.1791071183)", () => {
	const takerAttrs = {
		token_id: "tok-1",
		condition_id: "0xabc",
		placement: "market_fok",
		orderType: "FOK",
		allow_taker: true,
	};
	const taker = (attributes: Record<string, unknown> = takerAttrs) =>
		makeIntent({ size_usdc: 5, limit_price: 0.55, attributes });
	const filled = {
		order_id: "paper-t1",
		client_order_id: "0x" + "a".repeat(64),
		status: "filled",
		filled_size_usdc: 5,
		fill_price: 0.5,
		total_shares: 10,
		fees_usdc: 0.02,
		submitted_at: "2026-05-14T12:00:00Z",
		attributes: { tokenId: "tok-1", placement: "market_fok", taker: true },
	};
	const capable = () => jsonResponse({ takerFok: "fok-max-price-v1" });

	it("routes to /place-taker-fok-v1 after a takerFok capability preflight", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(capable())
			.mockResolvedValueOnce(jsonResponse(filled));
		const authorize = vi.fn().mockResolvedValue(undefined);
		const adapter = new PaperAdapter({ ...PAPER_ACCOUNT_CONFIG, fetchImpl });
		const receipt = await adapter.placeOrder({
			...taker(),
			authorize_dispatch: authorize,
		} as OrderIntent);
		expect(receipt.status).toBe("filled");
		expect(String(fetchImpl.mock.calls[0]?.[0])).toContain("/version");
		expect(String(fetchImpl.mock.calls[1]?.[0])).toContain(
			"/place-taker-fok-v1",
		);
		const body = JSON.parse(
			(fetchImpl.mock.calls[1]?.[1] as RequestInit).body as string,
		) as Record<string, unknown>;
		expect(body).toMatchObject({
			token_id: "tok-1",
			side: "BUY",
			size_usdc: 5,
			limit_price: 0.55,
		});
		expect(authorize).toHaveBeenCalledTimes(1);
	});

	it("labels taker receipts with the pinned boot and a restart segment (bug.5203)", async () => {
		const boot = (body: unknown, id: string) =>
			new Response(JSON.stringify(body), {
				status: 200,
				headers: { "content-type": "application/json", "x-paper-boot-id": id },
			});
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(boot({ takerFok: "fok-max-price-v1" }, "0123456789ab"))
			.mockResolvedValueOnce(boot(filled, "0123456789ab"))
			.mockResolvedValueOnce(boot({ takerFok: "fok-max-price-v1" }, "ba9876543210"))
			.mockResolvedValueOnce(boot(filled, "ba9876543210"));
		const lost: unknown[] = [];
		const adapter = new PaperAdapter({
			...PAPER_ACCOUNT_CONFIG,
			fetchImpl,
			bootPins: new Map(),
			onSimulatorLost: (s) => lost.push(s),
		});
		const first = await adapter.placeOrder(taker());
		expect(first.attributes).toMatchObject({
			placement: "market_fok",
			taker: true,
			paper_boot_id: "0123456789ab",
			paper_segment: 0,
		});
		expect(first.attributes?.paper_simulator_lost).toBeUndefined();
		const second = await adapter.placeOrder(taker());
		expect(second.attributes).toMatchObject({
			taker: true,
			paper_boot_id: "ba9876543210",
			paper_segment: 1,
			paper_simulator_lost: {
				issued_boot: "0123456789ab",
				current_boot: "ba9876543210",
				source: "boot_changed",
			},
		});
		expect(lost).toHaveLength(1);
	});

	it("refuses an old sidecar, a stopped fence and a missing token before dispatch", async () => {
		const old = vi.fn().mockResolvedValue(jsonResponse({ buildSha: "old" }));
		await expect(
			new PaperAdapter({
				...PAPER_ACCOUNT_CONFIG,
				fetchImpl: old,
			}).placeOrder(taker()),
		).rejects.toMatchObject({
			details: { error_code: "paper_sidecar_unavailable" },
		});
		expect(old).toHaveBeenCalledTimes(1);
		const fetchImpl = vi.fn().mockResolvedValue(capable());
		const adapter = new PaperAdapter({ ...PAPER_ACCOUNT_CONFIG, fetchImpl });
		await expect(
			adapter.placeOrder({
				...taker(),
				dispatch_fence: () => false,
			} as OrderIntent),
		).rejects.toMatchObject({ reason: "dispatch_fence" });
		await expect(
			adapter.placeOrder(taker({ ...takerAttrs, token_id: undefined })),
		).rejects.toMatchObject({ details: { error_code: "paper_intent_invalid" } });
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("accepts only a filled receipt at or under the max price with a fee", async () => {
		for (const bad of [
			{ ...filled, client_order_id: "other" },
			{ ...filled, status: "open" },
			{ ...filled, total_shares: 0 },
			{ ...filled, fill_price: 0.56 },
			{ ...filled, fees_usdc: -0.01 },
			{ ...filled, fees_usdc: undefined },
		]) {
			const fetchImpl = vi
				.fn()
				.mockResolvedValueOnce(capable())
				.mockResolvedValueOnce(jsonResponse(bad));
			const adapter = new PaperAdapter({ ...PAPER_ACCOUNT_CONFIG, fetchImpl });
			await expect(adapter.placeOrder(taker())).rejects.toBeInstanceOf(
				PaperAdapterError,
			);
		}
		const edge = jsonResponse({ ...filled, fill_price: 0.55 });
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(capable())
			.mockResolvedValueOnce(edge);
		const adapter = new PaperAdapter({ ...PAPER_ACCOUNT_CONFIG, fetchImpl });
		expect((await adapter.placeOrder(taker())).fill_price).toBe(0.55);
	});

	it("maps a 409 fok_no_match to a PaperAdapterError and keeps other 409s generic", async () => {
		const fetchImpl = vi
			.fn()
			.mockResolvedValueOnce(capable())
			.mockResolvedValueOnce(jsonResponse({ detail: "fok_no_match" }, 409))
			.mockResolvedValueOnce(capable())
			.mockResolvedValueOnce(jsonResponse({ detail: "other" }, 409));
		const adapter = new PaperAdapter({ ...PAPER_ACCOUNT_CONFIG, fetchImpl });
		await expect(adapter.placeOrder(taker())).rejects.toMatchObject({
			details: { error_code: "fok_no_match", http_status: 409 },
		});
		await expect(adapter.placeOrder(taker())).rejects.toMatchObject({
			details: { error_code: "paper_sidecar_http_error", http_status: 409 },
		});
	});

	it("keeps a market_fok order without the opt-in on /place-order", async () => {
		const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(filled));
		const adapter = new PaperAdapter({ ...PAPER_ACCOUNT_CONFIG, fetchImpl });
		await adapter.placeOrder(
			taker({ token_id: "tok-1", placement: "market_fok", orderType: "FOK" }),
		);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(String(fetchImpl.mock.calls[0]?.[0])).toMatch(/\/place-order$/);
	});
});
