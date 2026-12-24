// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/tests/polymarket-clob-adapter`
 * Purpose: Unit tests for `PolymarketClobAdapter` — verifies OrderIntent↔CLOB mapping and status normalization without hitting the network.
 * Scope: Pure mapping helpers (exported) + adapter methods driven by a mocked ClobClient. Does not exercise real HTTPS, Privy, or viem signing.
 * Invariants: IDEMPOTENT_BY_CLIENT_ID (client_order_id echoes intent verbatim), status mapping is total.
 * Side-effects: none
 * @internal
 */

import { describe, expect, it, vi } from "vitest";

import {
	aggregateRealizedFillForOrder,
	ClobRejectionError,
	classifyClientError,
	classifyClobFailure,
	coerceNegRiskApiValue,
	extractClobPlacedOrderId,
	FillAccountingPendingError,
	isPostOnlyIntent,
	mapOpenOrderToReceipt,
	mapOrderResponseToReceipt,
	normalizePolymarketStatus,
	POLY_CLOB_ERROR_CODES,
	POLY_CLOB_METRICS,
	PolymarketClobAdapter,
	type PolymarketV2OrderClient,
	sanitizeClobDiagnosticText,
	withSuppressedClobSdkDiagnostics,
} from "../src/adapters/polymarket/polymarket.clob.adapter.js";
import type { OrderIntent } from "../src/domain/order.js";
import { BELOW_MARKET_MIN_CODE } from "../src/port/market-provider.port.js";
import {
	createRecordingMetrics,
	type LoggerPort,
	type MetricsPort,
	noopLogger,
	noopMetrics,
} from "../src/port/observability.port.js";

const BASE_INTENT: OrderIntent = {
	provider: "polymarket",
	market_id: "prediction-market:polymarket:0xabc",
	outcome: "YES",
	side: "BUY",
	size_usdc: 1,
	limit_price: 0.5,
	client_order_id: "0xclientid",
	// maker-only-placement: legacy market-order tests opt in explicitly.
	// The refusal without this flag is covered in "maker-only-placement" below.
	attributes: { token_id: "7132104567...token", allow_taker: true },
};

describe("normalizePolymarketStatus", () => {
	it("maps known statuses to canonical values", () => {
		expect(normalizePolymarketStatus("live")).toBe("open");
		expect(normalizePolymarketStatus("placed")).toBe("open");
		expect(normalizePolymarketStatus("unmatched")).toBe("open");
		expect(normalizePolymarketStatus("matched")).toBe("filled");
		expect(normalizePolymarketStatus("filled")).toBe("filled");
		expect(normalizePolymarketStatus("canceled")).toBe("canceled");
		expect(normalizePolymarketStatus("cancelled")).toBe("canceled");
		expect(normalizePolymarketStatus("error")).toBe("error");
		expect(normalizePolymarketStatus("partial_fill")).toBe("partial");
	});

	it("defaults unknown statuses to pending", () => {
		expect(normalizePolymarketStatus("SOMETHING_NEW")).toBe("pending");
	});
});

describe("coerceNegRiskApiValue (bug.0329)", () => {
	it("maps API string/numeric toggles to boolean", () => {
		expect(coerceNegRiskApiValue(true)).toBe(true);
		expect(coerceNegRiskApiValue(false)).toBe(false);
		expect(coerceNegRiskApiValue(1)).toBe(true);
		expect(coerceNegRiskApiValue(0)).toBe(false);
		expect(coerceNegRiskApiValue("1")).toBe(true);
		expect(coerceNegRiskApiValue("0")).toBe(false);
		expect(coerceNegRiskApiValue("true")).toBe(true);
		expect(coerceNegRiskApiValue("false")).toBe(false);
	});
});

describe("CLOB diagnostic suppression", () => {
	it("redacts Polymarket auth fields from diagnostic strings", () => {
		const raw =
			'{"headers":{"POLY_SIGNATURE":"sig_live","POLY_API_KEY":"key_live","POLY_PASSPHRASE":"pass_live","authorization":"Bearer token_live"}}';

		const safe = sanitizeClobDiagnosticText(raw);

		expect(safe).not.toContain("sig_live");
		expect(safe).not.toContain("key_live");
		expect(safe).not.toContain("pass_live");
		expect(safe).not.toContain("token_live");
		expect(safe).toContain("[REDACTED]");
	});

	it("drops clob-client console diagnostics instead of emitting sanitized dumps", async () => {
		const original = console.error;
		const spy = vi.fn();
		console.error = spy;
		try {
			await withSuppressedClobSdkDiagnostics(async () => {
				console.error(
					"[CLOB Client] request error",
					JSON.stringify({
						status: 400,
						config: {
							headers: {
								POLY_SIGNATURE: "sig_live",
								POLY_API_KEY: "key_live",
								POLY_PASSPHRASE: "pass_live",
							},
						},
					}),
				);
			});
		} finally {
			console.error = original;
		}

		const emitted = JSON.stringify(spy.mock.calls);
		expect(spy).not.toHaveBeenCalled();
		expect(emitted).not.toContain("sig_live");
		expect(emitted).not.toContain("key_live");
		expect(emitted).not.toContain("pass_live");
		expect(emitted).not.toContain("config");
	});

	it("drops clob-client warn/log/stdout/stderr diagnostics", async () => {
		const originalWarn = console.warn;
		const originalLog = console.log;
		const originalStdoutWrite = process.stdout.write;
		const originalStderrWrite = process.stderr.write;
		const warnSpy = vi.fn();
		const logSpy = vi.fn();
		const stdoutSpy = vi.fn(() => true);
		const stderrSpy = vi.fn(() => true);
		console.warn = warnSpy;
		console.log = logSpy;
		process.stdout.write = stdoutSpy as typeof process.stdout.write;
		process.stderr.write = stderrSpy as typeof process.stderr.write;
		try {
			await withSuppressedClobSdkDiagnostics(async () => {
				console.warn("[CLOB Client] request error", {
					config: { headers: { POLY_API_KEY: "key_live" } },
				});
				console.log("[CLOB Client-v2] request error", {
					body: "<html>cloudflare</html>",
				});
				process.stdout.write(
					'[CLOB Client] request error {"config":{"headers":{"POLY_SIGNATURE":"sig_live"}}}',
				);
				process.stderr.write(
					'[CLOB Client-v2] request error {"body":"<html>cloudflare</html>"}',
				);
			});
		} finally {
			console.warn = originalWarn;
			console.log = originalLog;
			process.stdout.write = originalStdoutWrite;
			process.stderr.write = originalStderrWrite;
		}

		expect(warnSpy).not.toHaveBeenCalled();
		expect(logSpy).not.toHaveBeenCalled();
		expect(stdoutSpy).not.toHaveBeenCalled();
		expect(stderrSpy).not.toHaveBeenCalled();
	});

	it("drops delayed clob-client diagnostics after the awaited SDK call returns", async () => {
		const original = console.error;
		const spy = vi.fn();
		console.error = spy;
		try {
			await withSuppressedClobSdkDiagnostics(async () => {
				setTimeout(() => {
					console.error("[CLOB Client] request error", {
						config: {
							headers: {
								POLY_SIGNATURE: "sig_live",
								POLY_API_KEY: "key_live",
							},
						},
						body: "<html>cloudflare</html>",
					});
				}, 0);
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
		} finally {
			console.error = original;
		}

		const emitted = JSON.stringify(spy.mock.calls);
		expect(spy).not.toHaveBeenCalled();
		expect(emitted).not.toContain("sig_live");
		expect(emitted).not.toContain("key_live");
		expect(emitted).not.toContain("cloudflare");
	});

	it("classifies thrown request-config errors without leaking auth headers", () => {
		const details = classifyClientError(
			new Error(
				'Request failed with config {"headers":{"POLY_SIGNATURE":"sig_live","POLY_API_KEY":"key_live","POLY_PASSPHRASE":"pass_live"}}',
			),
		);

		const emitted = JSON.stringify(details);
		expect(emitted).not.toContain("sig_live");
		expect(emitted).not.toContain("key_live");
		expect(emitted).not.toContain("pass_live");
		expect(emitted).not.toContain("headers");
		expect(details.reason).toBe(POLY_CLOB_ERROR_CODES.invalidSignature);
	});
});

describe("extractClobPlacedOrderId", () => {
	it("reads orderID, orderId, then order_id", () => {
		expect(extractClobPlacedOrderId({ orderID: "a" })).toBe("a");
		expect(extractClobPlacedOrderId({ orderId: "b" })).toBe("b");
		expect(extractClobPlacedOrderId({ order_id: "c" })).toBe("c");
		expect(
			extractClobPlacedOrderId({ orderId: "wins", orderID: "first" }),
		).toBe("first");
	});
});

describe("mapOrderResponseToReceipt", () => {
	it("accepts camelCase orderId when orderID is absent", () => {
		const receipt = mapOrderResponseToReceipt(
			{ orderId: "0xcamel", status: "live" },
			BASE_INTENT,
		);
		expect(receipt.order_id).toBe("0xcamel");
	});

	it("echoes client_order_id from the intent verbatim", () => {
		const receipt = mapOrderResponseToReceipt(
			{ orderID: "0xorder1", status: "live" },
			BASE_INTENT,
		);
		expect(receipt.client_order_id).toBe(BASE_INTENT.client_order_id);
		expect(receipt.order_id).toBe("0xorder1");
		expect(receipt.status).toBe("open");
		expect(receipt.filled_size_usdc).toBe(0);
	});

	it("treats BUY makingAmount as decimal USDC dollars (B6)", () => {
		// Polymarket returns decimal USDC on the placement response
		// (e.g. "4.98473" — NOT atomic 4984730). Observed live 2026-04-17.
		const receipt = mapOrderResponseToReceipt(
			{
				orderID: "0xorder2",
				status: "matched",
				makingAmount: "4.98473",
				takingAmount: "10",
			},
			BASE_INTENT,
		);
		expect(receipt.filled_size_usdc).toBeCloseTo(4.98473, 6);
		expect(receipt.status).toBe("filled");
	});

	it("treats SELL takingAmount as decimal USDC dollars (B6)", () => {
		const sellIntent: OrderIntent = { ...BASE_INTENT, side: "SELL" };
		const receipt = mapOrderResponseToReceipt(
			{
				orderID: "0xorder3",
				status: "matched",
				makingAmount: "1",
				takingAmount: "0.5",
			},
			sellIntent,
		);
		expect(receipt.filled_size_usdc).toBe(0.5);
	});

	it("keeps a response without order identity uncertain", () => {
		expect(() =>
			mapOrderResponseToReceipt(
				{ status: "error", errorMsg: "rejected" },
				BASE_INTENT,
			),
		).toThrow(
			/CLOB submission outcome unknown: response missing order identity/,
		);
	});

	it.each([null, {}, { error: "some upstream refusal", status: 403 }])(
		"keeps an unconfirmed response uncertain: %s",
		(response) => {
			expect(() => mapOrderResponseToReceipt(response, BASE_INTENT)).toThrow(
				/CLOB submission outcome unknown/,
			);
		},
	);

	it("throws when CLOB returns success=false even with an orderID populated (B2)", () => {
		let caught: unknown;
		try {
			mapOrderResponseToReceipt(
				{
					orderID: "0xpresent",
					success: false,
					status: "error",
					errorMsg: "insufficient allowance",
				},
				BASE_INTENT,
			);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(ClobRejectionError);
		expect((caught as ClobRejectionError).details.error_code).toBe(
			POLY_CLOB_ERROR_CODES.insufficientAllowance,
		);
	});

	it("preserves rawStatus in attributes for debugging", () => {
		const receipt = mapOrderResponseToReceipt(
			{ orderID: "0xorder4", status: "live" },
			BASE_INTENT,
		);
		expect(receipt.attributes?.rawStatus).toBe("live");
	});
});

describe("classifyClobFailure (bug.0335 diagnostics)", () => {
	it("flags a bare empty object as empty_response", () => {
		const details = classifyClobFailure({});
		expect(details.error_code).toBe(POLY_CLOB_ERROR_CODES.emptyResponse);
		expect(details.response_keys).toEqual([]);
	});

	it("classifies the empty-string-errorMsg production signature without dropping the field shape", () => {
		// Matches the Loki signature observed on candidate-a 2026-04-19T23:52Z:
		//   `{success: undefined, orderID: <missing>, errorMsg: ""}` — the shape
		//   had NO usable fields and we lost the whole signal.
		const details = classifyClobFailure({
			success: undefined,
			orderID: undefined,
			errorMsg: "",
		});
		expect(details.error_code).toBe(POLY_CLOB_ERROR_CODES.emptyResponse);
		expect(details.response_keys).toEqual(
			expect.arrayContaining(["success", "orderID", "errorMsg"]),
		);
		expect(details.reason).toMatch(/empty_error_fields/);
	});

	it("keeps the raw CLOB text + http status from the v2 `{error,status}` envelope (bug.5256)", () => {
		// `clob-client-v2` swallows a non-2xx into `{error: <body>, status: <code>}`
		// (its `http-helpers` `errorHandling`). Prod 2026-09-26 logged
		// `response_keys=[error,status] reason="unknown"` for every prod rejection —
		// the one string that says WHY was classified and then dropped.
		const details = classifyClobFailure({
			error: "a CLOB message we have no pattern for",
			status: 403,
		});
		expect(details.error_code).toBe(POLY_CLOB_ERROR_CODES.unknown);
		expect(details.error_text).toBe("a CLOB message we have no pattern for");
		expect(details.http_status).toBe(403);
		expect(details.response_keys).toEqual(["error", "status"]);
	});

	it("carries the CLOB text into the thrown message so it reaches the ledger row", () => {
		// The message — not `details` — is what `mirror-pipeline` logs as
		// `errorMessage` and what `markError` writes to
		// `poly_copy_trade_fills.error`. An operator reading either surface must
		// see the CLOB's own words. bug.5256.
		expect(() =>
			mapOrderResponseToReceipt(
				{ success: false, error: "some upstream refusal", status: 403 },
				BASE_INTENT,
			),
		).toThrow(/clob_error="some upstream refusal"/);
	});

	it("serializes an object-shaped `error` body instead of dropping it", () => {
		const details = classifyClobFailure({
			error: { detail: "upstream said no", code: 42 },
			status: 500,
		});
		expect(details.error_text).toBe('{"detail":"upstream said no","code":42}');
		expect(details.http_status).toBe(500);
	});

	it("truncates error_text so a stray HTML edge-block body can't flood the log", () => {
		const details = classifyClobFailure({ error: "x".repeat(5000) });
		expect(details.error_text).toHaveLength(300);
	});

	it("maps 'not enough balance' → insufficient_balance", () => {
		const details = classifyClobFailure({
			success: false,
			errorMsg: "not enough balance",
		});
		expect(details.error_code).toBe(POLY_CLOB_ERROR_CODES.insufficientBalance);
		expect(details.reason).toBe(POLY_CLOB_ERROR_CODES.insufficientBalance);
	});

	it("maps an 'allowance' errorMsg → insufficient_allowance", () => {
		const details = classifyClobFailure({
			success: false,
			errorMsg: "allowance exceeded",
		});
		expect(details.error_code).toBe(
			POLY_CLOB_ERROR_CODES.insufficientAllowance,
		);
	});

	it("reads `error` field when `errorMsg` is absent (unknown response shape)", () => {
		const details = classifyClobFailure({ error: "invalid api key" });
		expect(details.error_code).toBe(POLY_CLOB_ERROR_CODES.staleApiKey);
		expect(details.response_keys).toEqual(["error"]);
	});

	it("uses a stable reason code for unclassified provider text", () => {
		const details = classifyClobFailure({
			errorMsg: "x".repeat(500),
		});
		expect(details.reason).toBe(POLY_CLOB_ERROR_CODES.unknown);
	});

	// Live signatures from candidate-a 2026-04-21 — bug.0342 surface.
	// Before the classifier extension these landed as error_code: "unknown".
	it("maps share-min signature → below_min_order_size", () => {
		const details = classifyClobFailure({
			error: "order 0xabc is invalid. Size (1.58) lower than the minimum: 5",
			status: "error",
		});
		expect(details.error_code).toBe(POLY_CLOB_ERROR_CODES.belowMinOrderSize);
		expect(details.response_keys).toEqual(["error", "status"]);
	});

	it("maps USDC-amount-min signature → below_min_order_size", () => {
		const details = classifyClobFailure({
			error:
				"invalid amount for a marketable BUY order ($0.9996), min size: $1",
			status: "error",
		});
		expect(details.error_code).toBe(POLY_CLOB_ERROR_CODES.belowMinOrderSize);
	});
});

describe("classifyClientError (axios / network)", () => {
	it("classifies the adapter's below-floor refusal, not as unknown", () => {
		const err = Object.assign(new Error("intent below market floor"), {
			name: "BelowMarketMinError",
			code: BELOW_MARKET_MIN_CODE,
		});
		const details = classifyClientError(err);
		expect(details.error_code).toBe(POLY_CLOB_ERROR_CODES.belowMinOrderSize);
		expect(details.reason).toBe("below_market_floor");
	});

	it("surfaces http_status and routes 401 → stale_api_key", () => {
		const axiosErr = {
			message: "Request failed with status code 401",
			response: { status: 401, data: {} },
		};
		const details = classifyClientError(axiosErr);
		expect(details.http_status).toBe(401);
		expect(details.error_code).toBe(POLY_CLOB_ERROR_CODES.staleApiKey);
	});

	it("extracts keys from axios response.data when present", () => {
		const axiosErr = {
			message: "boom",
			response: { status: 400, data: { error: "not enough balance" } },
		};
		const details = classifyClientError(axiosErr);
		expect(details.http_status).toBe(400);
		expect(details.error_code).toBe(POLY_CLOB_ERROR_CODES.insufficientBalance);
		expect(details.response_keys).toEqual(["error"]);
	});

	it("separates allowance failures from the shared balance prefix", () => {
		const details = classifyClientError(
			new Error(
				"not enough balance / allowance: the allowance is not enough -> allowance: 0",
			),
		);
		expect(details.error_code).toBe(
			POLY_CLOB_ERROR_CODES.insufficientAllowance,
		);
	});

	it("keeps true balance failures classified as insufficient balance", () => {
		const details = classifyClientError(
			new Error(
				"not enough balance / allowance: the balance is not enough -> balance: 702010",
			),
		);
		expect(details.error_code).toBe(POLY_CLOB_ERROR_CODES.insufficientBalance);
	});

	it("falls back to http_error for non-4xx without a parseable body", () => {
		const axiosErr = {
			message: "Request failed with status code 502",
			response: { status: 502 },
		};
		const details = classifyClientError(axiosErr);
		expect(details.http_status).toBe(502);
		expect(details.error_code).toBe(POLY_CLOB_ERROR_CODES.httpError);
	});

	it("classifies plain errors by message when no axios shape present", () => {
		const details = classifyClientError(new Error("invalid signature"));
		expect(details.http_status).toBeUndefined();
		expect(details.error_code).toBe(POLY_CLOB_ERROR_CODES.invalidSignature);
	});
});

describe("mapOpenOrderToReceipt", () => {
	it("does not relabel limit price as realized fill cost", () => {
		const receipt = mapOpenOrderToReceipt({
			id: "0xopen",
			status: "live",
			side: "BUY",
			original_size: "2",
			size_matched: "2",
			price: "0.5",
		});
		expect(receipt.order_id).toBe("0xopen");
		expect(receipt.filled_size_usdc).toBe(0);
		expect(receipt.fill_price).toBeUndefined();
		expect(receipt.total_shares).toBeUndefined();
		expect(receipt.attributes?.realizedFillSource).toBe("unavailable");
		expect(receipt.status).toBe("open");
	});
});

describe("aggregateRealizedFillForOrder", () => {
	const trade = (overrides: Record<string, unknown>) =>
		({
			id: "trade-base",
			taker_order_id: "other-order",
			market: "condition-1",
			asset_id: "token-1",
			side: "BUY",
			size: "1",
			fee_rate_bps: "0",
			price: "0.5",
			status: "CONFIRMED",
			match_time: "0",
			last_update: "0",
			outcome: "YES",
			bucket_index: 0,
			owner: "owner",
			maker_address: "maker",
			maker_orders: [],
			trader_side: "MAKER",
			...overrides,
		}) as never;

	it("uses the exact maker row when the order is not the taker", () => {
		const fill = aggregateRealizedFillForOrder("our-order", [
			trade({
				maker_orders: [
					{
						order_id: "our-order",
						matched_amount: "2.5",
						price: "0.12",
						fee_rate_bps: "0",
					},
				],
			}),
		]);
		expect(fill?.totalShares).toBe(2.5);
		expect(fill?.filledSizeUsdc).toBeCloseTo(0.3, 12);
	});

	it("returns one trade per execution with our leg's rate, side, token and time (task.1791071157)", () => {
		const fill = aggregateRealizedFillForOrder("our-order", [
			trade({
				id: "t-maker",
				side: "BUY",
				asset_id: "token-1",
				match_time: "1700000000",
				transaction_hash: "0xdead",
				fee_rate_bps: "30",
				maker_orders: [
					{
						order_id: "our-order",
						matched_amount: "2.5",
						price: "0.12",
						fee_rate_bps: "0",
						asset_id: "token-1",
					},
				],
			}),
			trade({
				id: "t-taker",
				taker_order_id: "our-order",
				side: "SELL",
				asset_id: "token-2",
				size: "1",
				price: "0.5",
				fee_rate_bps: "30",
				match_time: "1700000001",
			}),
		]);
		expect(fill?.trades).toEqual([
			{
				tradeId: "t-maker",
				tokenId: "token-1",
				side: "SELL",
				price: 0.12,
				shares: 2.5,
				role: "maker",
				feeRateBps: 0,
				matchTime: "2023-11-14T22:13:20.000Z",
				txHash: "0xdead",
			},
			{
				tradeId: "t-taker",
				tokenId: "token-2",
				side: "SELL",
				price: 0.5,
				shares: 1,
				role: "taker",
				feeRateBps: 30,
				matchTime: "2023-11-14T22:13:21.000Z",
				txHash: null,
			},
		]);
		expect(fill?.trades.reduce((sum, t) => sum + t.shares, 0)).toBe(
			fill?.totalShares,
		);
	});

	it.each([
		["failed", [trade({ status: "FAILED" })]],
		["wire failed", [trade({ status: "TRADE_STATUS_FAILED" })]],
		["duplicate", [trade({}), trade({})]],
		["unattributed", [trade({ maker_orders: [] })]],
	])("rejects %s associated-trade evidence", (_case, trades) => {
		expect(aggregateRealizedFillForOrder("our-order", trades)).toBeNull();
	});
});

describe("PolymarketClobAdapter", () => {
	// Helper — construct the adapter with its underlying ClobClient replaced
	// by a stub. We avoid spinning up a real signer by asserting on the stub
	// directly after placement.
	function makeAdapter(
		stub: {
			createAndPostOrder?: ReturnType<typeof vi.fn>;
			createAndPostMarketOrder?: ReturnType<typeof vi.fn>;
			cancelOrder?: ReturnType<typeof vi.fn>;
			cancelOrders?: ReturnType<typeof vi.fn>;
			getOrder?: ReturnType<typeof vi.fn>;
			getTrades?: ReturnType<typeof vi.fn>;
			getTradesPaginated?: ReturnType<typeof vi.fn>;
			getBalanceAllowance?: ReturnType<typeof vi.fn>;
			getTickSize?: ReturnType<typeof vi.fn>;
			getNegRisk?: ReturnType<typeof vi.fn>;
			getFeeRateBps?: ReturnType<typeof vi.fn>;
			getOrderBook?: ReturnType<typeof vi.fn>;
			getOpenOrders?: ReturnType<typeof vi.fn>;
		},
		observability?: { logger?: LoggerPort; metrics?: MetricsPort },
		v2OrderClient?: PolymarketV2OrderClient,
	) {
		stub.getTickSize ??= vi.fn().mockResolvedValue("0.01");
		stub.getNegRisk ??= vi.fn().mockResolvedValue(false);
		stub.getFeeRateBps ??= vi.fn().mockResolvedValue(0);
		// Default orderBook: minShares=1 so legacy tests (BASE_INTENT size_usdc=1
		// at price 0.5 = 2 shares ≥ 1) pass through without triggering the
		// bug.0342 defense-in-depth guard. Tests that exercise the guard override
		// min_order_size explicitly.
		stub.getOrderBook ??= vi
			.fn()
			.mockResolvedValue({ min_order_size: "1", tick_size: "0.01" });
		const adapter = Object.create(
			PolymarketClobAdapter.prototype,
		) as PolymarketClobAdapter;
		// @ts-expect-error — test injection
		adapter.provider = "polymarket";
		// @ts-expect-error — test injection
		adapter.client = stub;
		// @ts-expect-error — test injection
		adapter.funderAddress = "0x1111111111111111111111111111111111111111";
		// @ts-expect-error — test injection
		adapter.chainId = 137;
		// @ts-expect-error — test injection
		adapter.log = observability?.logger ?? noopLogger;
		// @ts-expect-error — test injection
		adapter.metrics = observability?.metrics ?? noopMetrics;
		// @ts-expect-error — test injection
		adapter.v2OrderClient = v2OrderClient;
		return adapter;
	}

	it("getOrder surfaces an SDK HTTP-error object as a thrown read failure, not not_found (bug.5060)", async () => {
		const getOrder = vi
			.fn()
			.mockResolvedValue({ error: "Unauthorized", status: 401 });
		const adapter = makeAdapter({ getOrder });
		await expect(adapter.getOrder("0xorder")).rejects.toThrow(
			/http_status=401/,
		);
	});

	it("getOrder still maps a genuine 404 error object to not_found (bug.5060)", async () => {
		const getOrder = vi
			.fn()
			.mockResolvedValue({ error: "order not found", status: 404 });
		const adapter = makeAdapter({ getOrder });
		await expect(adapter.getOrder("0xorder")).resolves.toEqual({
			status: "not_found",
		});
	});

	it("reads wallet collateral without token_id and selects the regular exchange allowance", async () => {
		const getBalanceAllowance = vi.fn().mockResolvedValue({
			balance: "702010",
			allowances: {
				"0xE111180000d2663C0091e4f400237545B87B996B": "9000000",
				"0xe2222d279d744050d28e00520010520000310F59": "0",
			},
		});
		const getNegRisk = vi.fn().mockResolvedValue(false);
		const adapter = makeAdapter({ getBalanceAllowance, getNegRisk });

		const result = await adapter.getCollateralBalanceAllowance("token-1");

		expect(getBalanceAllowance).toHaveBeenCalledWith({
			asset_type: "COLLATERAL",
		});
		expect(getNegRisk).toHaveBeenCalledWith("token-1");
		expect(result).toEqual({
			balanceAtomic: 702010n,
			allowanceAtomic: 9000000n,
			spender: "0xE111180000d2663C0091e4f400237545B87B996B",
		});
	});

	it("supports the singular allowance response observed on production", async () => {
		const adapter = makeAdapter({
			getBalanceAllowance: vi.fn().mockResolvedValue({
				balance: "6000000",
				allowance: "0",
			}),
			getNegRisk: vi.fn().mockResolvedValue(true),
		});

		const result = await adapter.getCollateralBalanceAllowance("token-2");

		expect(result.allowanceAtomic).toBe(0n);
		expect(result.spender).toBe("0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296");
	});

	it("fails a neg-risk BUY preflight on the production adapter allowance even when exchange allowance is max", async () => {
		const adapter = makeAdapter({
			getBalanceAllowance: vi.fn().mockResolvedValue({
				balance: "99212850",
				allowances: {
					"0xe2222d279d744050d28e00520010520000310F59":
						"115792089237316195423570985008687907853269984665640564039457584007913129639935",
					"0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296": "0",
				},
			}),
			getNegRisk: vi.fn().mockResolvedValue(true),
		});

		const result = await adapter.getCollateralBalanceAllowance(
			"545523-production-token",
		);

		expect(result).toEqual({
			balanceAtomic: 99_212_850n,
			allowanceAtomic: 0n,
			spender: "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296",
		});
	});

	it("requires the neg-risk exchange and adapter allowances together", async () => {
		const adapter = makeAdapter({
			getBalanceAllowance: vi.fn().mockResolvedValue({
				balance: "6000000",
				allowances: {
					"0xe2222d279d744050d28e00520010520000310F59": "0",
					"0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296": "9000000",
				},
			}),
			getNegRisk: vi.fn().mockResolvedValue(true),
		});

		const result = await adapter.getCollateralBalanceAllowance("token-2b");

		expect(result.allowanceAtomic).toBe(0n);
		expect(result.spender).toBe("0xe2222d279d744050d28e00520010520000310F59");
	});

	it("fails closed when the applicable allowance is absent", async () => {
		const adapter = makeAdapter({
			getBalanceAllowance: vi.fn().mockResolvedValue({
				balance: "6000000",
				allowances: {},
			}),
			getNegRisk: vi.fn().mockResolvedValue(false),
		});

		const result = await adapter.getCollateralBalanceAllowance("token-3");

		expect(result.allowanceAtomic).toBe(0n);
	});

	it("fails closed with a classified error when the SDK returns an HTTP error body", async () => {
		const adapter = makeAdapter({
			getBalanceAllowance: vi.fn().mockResolvedValue({
				error: "rate limit exceeded",
				status: 429,
			}),
			getNegRisk: vi.fn().mockResolvedValue(false),
		});

		await expect(
			adapter.getCollateralBalanceAllowance("token-4"),
		).rejects.toMatchObject({
			name: "ClobRejectionError",
			details: {
				error_code: "collateral_preflight_unavailable",
				http_status: 429,
				response_keys: ["error", "status"],
			},
		});
	});

	it("fails closed when the SDK returns no collateral response", async () => {
		const adapter = makeAdapter({
			getBalanceAllowance: vi.fn().mockResolvedValue(null),
			getNegRisk: vi.fn().mockResolvedValue(false),
		});

		await expect(
			adapter.getCollateralBalanceAllowance("token-null"),
		).rejects.toMatchObject({
			details: {
				error_code: "collateral_preflight_unavailable",
				response_keys: [],
			},
		});
	});

	it("fails closed when an allowance is not an atomic integer string", async () => {
		const adapter = makeAdapter({
			getBalanceAllowance: vi.fn().mockResolvedValue({
				balance: "6000000",
				allowance: undefined,
			}),
			getNegRisk: vi.fn().mockResolvedValue(false),
		});

		const result = await adapter.getCollateralBalanceAllowance("token-5");

		expect(result.allowanceAtomic).toBe(0n);
	});

	it("routes a post-only limit order through the official V2 client", async () => {
		const placeLimitOrder = vi.fn().mockResolvedValue({
			ok: true,
			orderId: "0xv2limit",
			status: "live",
			makingAmount: "0",
			takingAmount: "0",
		});
		const v2OrderClient = {
			placeLimitOrder,
			placeMarketOrder: vi.fn(),
		} satisfies PolymarketV2OrderClient;
		const legacyLimit = vi.fn();
		const adapter = makeAdapter(
			{ createAndPostOrder: legacyLimit },
			undefined,
			v2OrderClient,
		);

		const receipt = await adapter.placeOrder({
			...BASE_INTENT,
			attributes: { ...BASE_INTENT.attributes, post_only: true },
		});

		expect(placeLimitOrder).toHaveBeenCalledWith({
			assetId: BASE_INTENT.attributes?.token_id,
			price: 0.5,
			size: 2,
			side: "BUY",
			postOnly: true,
		});
		expect(legacyLimit).not.toHaveBeenCalled();
		expect(receipt).toMatchObject({ order_id: "0xv2limit", status: "open" });
	});

	it("routes a market SELL through the official V2 client with shares and floor", async () => {
		const placeMarketOrder = vi.fn().mockResolvedValue({
			ok: true,
			orderId: "0xv2sell",
			status: "matched",
			makingAmount: "2",
			takingAmount: "1",
		});
		const v2OrderClient = {
			placeLimitOrder: vi.fn(),
			placeMarketOrder,
		} satisfies PolymarketV2OrderClient;
		const legacyMarket = vi.fn();
		const adapter = makeAdapter(
			{ createAndPostMarketOrder: legacyMarket },
			undefined,
			v2OrderClient,
		);

		const receipt = await adapter.placeOrder({
			...BASE_INTENT,
			side: "SELL",
		});

		expect(placeMarketOrder).toHaveBeenCalledWith({
			assetId: BASE_INTENT.attributes?.token_id,
			minPrice: 0.5,
			orderType: "FOK",
			shares: 2,
			side: "SELL",
		});
		expect(legacyMarket).not.toHaveBeenCalled();
		expect(receipt).toMatchObject({
			order_id: "0xv2sell",
			status: "filled",
			filled_size_usdc: 1,
		});
	});

	it("placeOrder uses market FOK by default (BUY: amount=USDC) and echoes client_order_id (bug.0405)", async () => {
		const createAndPostMarketOrder = vi.fn().mockResolvedValue({
			orderID: "0xresp",
			status: "matched",
			makingAmount: "1",
			takingAmount: "2",
		});
		const adapter = makeAdapter({ createAndPostMarketOrder });

		const receipt = await adapter.placeOrder({
			...BASE_INTENT,
			size_usdc: 1,
			limit_price: 0.5,
			side: "BUY",
		});

		expect(createAndPostMarketOrder).toHaveBeenCalledOnce();
		const [userOrder, opts, orderType] = createAndPostMarketOrder.mock
			.calls[0] as [
			{ tokenID: string; price: number; amount: number; side: string },
			{ tickSize: string; negRisk: boolean },
			string,
		];
		expect(userOrder.tokenID).toBe(BASE_INTENT.attributes?.token_id);
		// FILL_NEVER_BELOW_FLOOR: BUY market FOK uses USDC amount with price as cap.
		expect(userOrder.price).toBe(0.5);
		expect(userOrder.amount).toBe(1); // size_usdc=1 forwards as-is
		expect(userOrder.side).toBe("BUY");
		expect(opts.negRisk).toBe(false);
		expect(orderType).toBe("FOK");
		expect(receipt.order_id).toBe("0xresp");
		expect(receipt.client_order_id).toBe(BASE_INTENT.client_order_id);
		expect(receipt.filled_size_usdc).toBe(1);
	});

	it("placeOrder uses market FOK on SELL (amount=shares) per bug.0405", async () => {
		const createAndPostMarketOrder = vi.fn().mockResolvedValue({
			orderID: "0xsell",
			status: "matched",
			takingAmount: "1",
		});
		const adapter = makeAdapter({ createAndPostMarketOrder });
		await adapter.placeOrder({
			...BASE_INTENT,
			size_usdc: 1,
			limit_price: 0.5,
			side: "SELL",
		});
		const [userOrder, , orderType] = createAndPostMarketOrder.mock.calls[0] as [
			{ amount: number; side: string },
			unknown,
			string,
		];
		expect(userOrder.side).toBe("SELL");
		expect(userOrder.amount).toBe(2); // SELL: 1 USDC / 0.5 = 2 shares
		expect(orderType).toBe("FOK");
	});

	it("placeOrder fetches per-market tickSize + negRisk and forwards them (B1)", async () => {
		const getTickSize = vi.fn().mockResolvedValue("0.001");
		const getNegRisk = vi.fn().mockResolvedValue(true);
		const createAndPostMarketOrder = vi.fn().mockResolvedValue({
			orderID: "0xresp",
			status: "matched",
			makingAmount: "1",
		});
		const adapter = makeAdapter({
			createAndPostMarketOrder,
			getTickSize,
			getNegRisk,
		});
		await adapter.placeOrder(BASE_INTENT);
		expect(getTickSize).toHaveBeenCalledWith(BASE_INTENT.attributes?.token_id);
		expect(getNegRisk).toHaveBeenCalledWith(BASE_INTENT.attributes?.token_id);
		const [, opts] = createAndPostMarketOrder.mock.calls[0] as [
			unknown,
			{ tickSize: string; negRisk: boolean },
			string,
		];
		expect(opts.tickSize).toBe("0.001");
		expect(opts.negRisk).toBe(true);
	});

	it("placeOrder fetches per-market feeRateBps and forwards it (B1b)", async () => {
		const getFeeRateBps = vi.fn().mockResolvedValue(1000);
		const createAndPostMarketOrder = vi.fn().mockResolvedValue({
			orderID: "0xfee",
			status: "matched",
			makingAmount: "1",
		});
		const adapter = makeAdapter({ createAndPostMarketOrder, getFeeRateBps });
		await adapter.placeOrder(BASE_INTENT);
		expect(getFeeRateBps).toHaveBeenCalledWith(
			BASE_INTENT.attributes?.token_id,
		);
		const [userOrder] = createAndPostMarketOrder.mock.calls[0] as [
			{ feeRateBps: number },
			unknown,
			string,
		];
		expect(userOrder.feeRateBps).toBe(1000);
	});

	it("placeOrder forwards attributes.post_only=true via limit GTC (postOnly is incompatible with market FOK)", async () => {
		const createAndPostOrder = vi.fn().mockResolvedValue({
			orderID: "0xpo",
			status: "live",
		});
		const adapter = makeAdapter({ createAndPostOrder });
		await adapter.placeOrder({
			...BASE_INTENT,
			attributes: { ...BASE_INTENT.attributes, post_only: true },
		});
		// postOnly path uses createAndPostOrder (limit) with GTC + postOnly=true.
		// clob-client-v2 positional args: (userOrder, options, orderType, postOnly, deferExec).
		const call = createAndPostOrder.mock.calls[0] as unknown[];
		expect(call[2]).toBe("GTC");
		expect(call[3]).toBe(true);
	});

	it("routes a position-gap v3 BUY exclusively through limit GTC", async () => {
		const createAndPostOrder = vi.fn().mockResolvedValue({
			orderID: "0xpositiongap",
			status: "live",
			makingAmount: "0",
		});
		const createAndPostMarketOrder = vi.fn();
		const adapter = makeAdapter({
			createAndPostOrder,
			createAndPostMarketOrder,
		});

		await adapter.placeOrder({
			...BASE_INTENT,
			attributes: {
				...BASE_INTENT.attributes,
				orderType: "GTC",
				placement: "limit",
				position_gap_version: "3",
				position_gap_cohort_key: "activation:yes",
			},
		});

		expect(createAndPostOrder).toHaveBeenCalledOnce();
		expect(createAndPostOrder.mock.calls[0]?.[2]).toBe("GTC");
		expect(createAndPostMarketOrder).not.toHaveBeenCalled();
	});

	describe("maker-only-placement (task.1791071040)", () => {
		// No allow_taker: what every autonomous Poly caller sends.
		const MAKER_ATTRIBUTES = { token_id: "7132104567...token" };

		it("refuses a market order without allow_taker before any venue call", async () => {
			const createAndPostMarketOrder = vi.fn();
			const getTickSize = vi.fn();
			const adapter = makeAdapter({ createAndPostMarketOrder, getTickSize });

			await expect(
				adapter.placeOrder({ ...BASE_INTENT, attributes: MAKER_ATTRIBUTES }),
			).rejects.toThrow(/maker-only-placement/);
			expect(createAndPostMarketOrder).not.toHaveBeenCalled();
			expect(getTickSize).not.toHaveBeenCalled();
		});

		it("posts a limit order post-only when allow_taker is absent", async () => {
			const createAndPostOrder = vi.fn().mockResolvedValue({
				orderID: "0xmaker",
				status: "live",
			});
			const adapter = makeAdapter({ createAndPostOrder });

			const receipt = await adapter.placeOrder({
				...BASE_INTENT,
				attributes: { ...MAKER_ATTRIBUTES, placement: "limit" },
			});

			const call = createAndPostOrder.mock.calls[0] as unknown[];
			expect(call[2]).toBe("GTC");
			expect(call[3]).toBe(true);
			// task.1791071044 — the receipt carries the flag the venue order was sent with.
			expect(receipt.attributes?.post_only).toBe(true);
		});

		it("isPostOnlyIntent is the one post-only rule (task.1791071044)", () => {
			const intent = (attributes: Record<string, unknown>): OrderIntent => ({
				...BASE_INTENT,
				attributes,
			});
			expect(isPostOnlyIntent(intent({ placement: "limit" }))).toBe(true);
			expect(
				isPostOnlyIntent(intent({ post_only: true, allow_taker: true })),
			).toBe(true);
			expect(
				isPostOnlyIntent(intent({ placement: "limit", allow_taker: true })),
			).toBe(false);
			expect(isPostOnlyIntent(intent({ placement: "market_fok" }))).toBe(false);
			expect(isPostOnlyIntent(intent({}))).toBe(false);
		});

		it("posts a V2 limit order post-only when allow_taker is absent", async () => {
			const placeLimitOrder = vi.fn().mockResolvedValue({
				ok: true,
				orderId: "0xv2maker",
				status: "live",
				makingAmount: "0",
				takingAmount: "0",
			});
			const placeMarketOrder = vi.fn();
			const adapter = makeAdapter({}, undefined, {
				placeLimitOrder,
				placeMarketOrder,
			} satisfies PolymarketV2OrderClient);

			await adapter.placeOrder({
				...BASE_INTENT,
				attributes: { ...MAKER_ATTRIBUTES, placement: "limit" },
			});

			expect(placeLimitOrder).toHaveBeenCalledWith(
				expect.objectContaining({ postOnly: true }),
			);
			expect(placeMarketOrder).not.toHaveBeenCalled();
		});

		it("refuses a market sell without allowTaker before any venue call", async () => {
			const createAndPostMarketOrder = vi.fn();
			const getOrderBook = vi.fn();
			const adapter = makeAdapter({ createAndPostMarketOrder, getOrderBook });

			await expect(
				adapter.sellPositionAtMarket({
					tokenId: "0xtoken",
					shares: 5,
					client_order_id: "0xclientid",
				}),
			).rejects.toThrow(/maker-only-placement/);
			expect(createAndPostMarketOrder).not.toHaveBeenCalled();
			expect(getOrderBook).not.toHaveBeenCalled();
		});

		it("surfaces a V2 post-only cross rejection body as a ClobRejectionError taker_refused", async () => {
			const placeLimitOrder = vi.fn().mockResolvedValue({
				ok: false,
				code: "INVALID_ORDER",
				message: "invalid post-only order: order crosses book",
			});
			const adapter = makeAdapter({}, undefined, {
				placeLimitOrder,
				placeMarketOrder: vi.fn(),
			} satisfies PolymarketV2OrderClient);

			const caught = await adapter
				.placeOrder({
					...BASE_INTENT,
					attributes: { ...MAKER_ATTRIBUTES, placement: "limit" },
				})
				.catch((err: unknown) => err);

			expect(caught).toBeInstanceOf(ClobRejectionError);
			expect((caught as ClobRejectionError).details.error_code).toBe(
				POLY_CLOB_ERROR_CODES.takerRefused,
			);
		});

		it("surfaces a thrown HTTP post-only cross refusal as a ClobRejectionError taker_refused", async () => {
			const httpError = Object.assign(
				new Error("Request failed with status code 400"),
				{
					response: {
						status: 400,
						data: "invalid post-only order: order crosses book",
					},
				},
			);
			const createAndPostOrder = vi.fn().mockRejectedValue(httpError);
			const adapter = makeAdapter({ createAndPostOrder });

			const caught = await adapter
				.placeOrder({
					...BASE_INTENT,
					attributes: { ...MAKER_ATTRIBUTES, placement: "limit" },
				})
				.catch((err: unknown) => err);

			expect(caught).toBeInstanceOf(ClobRejectionError);
			expect((caught as ClobRejectionError).details.error_code).toBe(
				POLY_CLOB_ERROR_CODES.takerRefused,
			);
		});

		it("classifies a CLOB post-only cross rejection as taker_refused", () => {
			expect(
				classifyClobFailure({
					errorMsg: "invalid post-only order: order crosses book",
				}).error_code,
			).toBe("taker_refused");
		});
	});

	it("placeOrder rejects when token_id attribute is missing", async () => {
		const adapter = makeAdapter({});
		await expect(
			adapter.placeOrder({ ...BASE_INTENT, attributes: {} }),
		).rejects.toThrow(/token_id/);
	});

	it("cancelOrder forwards the orderID to ClobClient.cancelOrder", async () => {
		const cancelOrder = vi.fn().mockResolvedValue({ canceled: ["0xorder"] });
		const adapter = makeAdapter({ cancelOrder });
		await adapter.cancelOrder("0xorder");
		expect(cancelOrder).toHaveBeenCalledWith({ orderID: "0xorder" });
	});

	it("cancelOrder uses the official V2 client when configured", async () => {
		const legacyCancel = vi.fn();
		const v2Cancel = vi.fn().mockResolvedValue({ canceled: ["0xorder"] });
		const adapter = makeAdapter({ cancelOrder: legacyCancel }, undefined, {
			cancelOrder: v2Cancel,
			placeLimitOrder: vi.fn(),
			placeMarketOrder: vi.fn(),
		});

		await adapter.cancelOrder("0xorder");

		expect(v2Cancel).toHaveBeenCalledWith({ orderId: "0xorder" });
		expect(legacyCancel).not.toHaveBeenCalled();
	});

	it("cancelOrderWithOutcome maps V2 canceled, notCanceled, RequestRejectedError 404, and legacy {error,status} (bug.5136)", async () => {
		const legacyCancel = vi.fn();
		const v2Cancel = vi
			.fn()
			.mockResolvedValueOnce({ canceled: ["0xok"], notCanceled: {} })
			.mockResolvedValueOnce({
				canceled: [],
				notCanceled: { "0xmatched": "already matched" },
			})
			.mockRejectedValueOnce(
				Object.assign(new Error("Request rejected (POST /order)"), {
					name: "RequestRejectedError",
					status: 404,
				}),
			);
		const v2Adapter = makeAdapter({ cancelOrder: legacyCancel }, undefined, {
			cancelOrder: v2Cancel,
			placeLimitOrder: vi.fn(),
			placeMarketOrder: vi.fn(),
		});

		await expect(v2Adapter.cancelOrderWithOutcome("0xok")).resolves.toEqual({
			status: "canceled",
		});
		await expect(
			v2Adapter.cancelOrderWithOutcome("0xmatched"),
		).resolves.toEqual({
			status: "not_canceled",
			reason: "already matched",
		});
		await expect(
			v2Adapter.cancelOrderWithOutcome("0xmissing"),
		).resolves.toEqual({
			status: "not_found",
		});

		const legacyObjCancel = vi
			.fn()
			.mockResolvedValueOnce({ error: "order missing", status: 404 })
			.mockResolvedValueOnce({ error: "engine down", status: 500 })
			.mockResolvedValueOnce({ error: "route 404 on upstream", status: 502 });
		const legacyAdapter = makeAdapter({ cancelOrder: legacyObjCancel });

		await expect(
			legacyAdapter.cancelOrderWithOutcome("0xlegacy-404"),
		).resolves.toEqual({
			status: "not_found",
		});
		await expect(
			legacyAdapter.cancelOrderWithOutcome("0xlegacy-500"),
		).rejects.toThrow(/http_status=500.*engine down/);
		await expect(
			legacyAdapter.cancelOrderWithOutcome("0xlegacy-502"),
		).rejects.toThrow(/http_status=502.*route 404/);
	});

	it("sellPositionAtMarket posts a market SELL using the exact share balance", async () => {
		const createAndPostMarketOrder = vi.fn().mockResolvedValue({
			orderID: "0xmarket",
			status: "matched",
			makingAmount: "5",
			takingAmount: "1.25",
		});
		const getTickSize = vi.fn().mockResolvedValue("0.001");
		const getNegRisk = vi.fn().mockResolvedValue(true);
		const getFeeRateBps = vi.fn().mockResolvedValue(1000);
		const adapter = makeAdapter({
			createAndPostMarketOrder,
			getTickSize,
			getNegRisk,
			getFeeRateBps,
		});

		const receipt = await adapter.sellPositionAtMarket({
			tokenId: "0xtoken",
			shares: 5,
			client_order_id: "0xclientid",
			orderType: "FAK",
			allowTaker: true,
		});

		expect(createAndPostMarketOrder).toHaveBeenCalledOnce();
		const [userOrder, opts, orderType] = createAndPostMarketOrder.mock
			.calls[0] as [
			{ tokenID: string; amount: number; side: string; feeRateBps: number },
			{ tickSize: string; negRisk: boolean },
			string,
		];
		expect(userOrder).toEqual({
			tokenID: "0xtoken",
			amount: 5,
			side: "SELL",
			feeRateBps: 1000,
		});
		expect(opts).toEqual({ tickSize: "0.001", negRisk: true });
		expect(orderType).toBe("FAK");
		expect(receipt.order_id).toBe("0xmarket");
		expect(receipt.client_order_id).toBe("0xclientid");
		expect(receipt.filled_size_usdc).toBe(1.25);
	});

	it("sellPositionAtMarket rejects a share balance below the market minimum", async () => {
		const createAndPostMarketOrder = vi.fn();
		const getOrderBook = vi.fn().mockResolvedValue({
			min_order_size: "5",
			tick_size: "0.01",
		});
		const adapter = makeAdapter({ createAndPostMarketOrder, getOrderBook });

		let caught: unknown;
		try {
			await adapter.sellPositionAtMarket({
				tokenId: "0xtoken",
				shares: 2,
				client_order_id: "0xclientid",
				allowTaker: true,
			});
		} catch (err) {
			caught = err;
		}

		expect(caught).toBeInstanceOf(Error);
		expect((caught as { code?: string }).code).toBe("BELOW_MARKET_MIN");
		expect(createAndPostMarketOrder).not.toHaveBeenCalled();
	});

	it("uses multi-trade execution prices, not the live order's limit", async () => {
		const getOrder = vi.fn().mockResolvedValue({
			id: "0xb1d281",
			status: "matched",
			side: "BUY",
			original_size: "9.306",
			size_matched: "9.3",
			price: "0.386",
			associate_trades: ["trade-1", "trade-2"],
		});
		const getTrades = vi.fn().mockImplementation(({ id }: { id: string }) =>
			Promise.resolve([
				{
					id,
					taker_order_id: "0xb1d281",
					market: "condition-1",
					asset_id: "token-1",
					side: "BUY",
					size: "4.65",
					fee_rate_bps: "1000",
					price: id === "trade-1" ? "0.001" : "0.000978494623655914",
					status: "CONFIRMED",
					match_time: "0",
					last_update: "0",
					outcome: "YES",
					bucket_index: 0,
					owner: "owner",
					maker_address: "maker",
					maker_orders: [],
					trader_side: "TAKER",
				},
			]),
		);
		const adapter = makeAdapter({ getOrder, getTrades });
		const result = await adapter.getOrder("0xb1d281");
		expect(getOrder).toHaveBeenCalledWith("0xb1d281");
		expect(getTrades).toHaveBeenCalledWith({ id: "trade-1" }, true);
		expect("found" in result).toBe(true);
		if ("found" in result) {
			expect(result.found.status).toBe("filled");
			expect(result.found.filled_size_usdc).toBeCloseTo(0.0092, 10);
			expect(result.found.filled_size_usdc).not.toBeCloseTo(3.5898, 3);
			expect(result.found.fill_price).toBeCloseTo(0.0092 / 9.3, 10);
			expect(result.found.total_shares).toBe(9.3);
			expect(result.found.attributes?.realizedFillSource).toBe(
				"clob_associated_trades",
			);
		}
	});

	it("fails closed when matched shares have no authoritative trade receipts", async () => {
		const getOrder = vi.fn().mockResolvedValue({
			id: "0xmatched",
			status: "matched",
			side: "BUY",
			original_size: "9.306",
			size_matched: "9.3",
			price: "0.386",
			associate_trades: [],
		});
		const adapter = makeAdapter({ getOrder });

		await expect(adapter.getOrder("0xmatched")).rejects.toMatchObject({
			name: "FillAccountingPendingError",
			matchedShares: 9.3,
			limitPrice: 0.386,
		});
	});

	it("keeps incomplete or mismatched associated trades accounting-pending", async () => {
		const getOrder = vi.fn().mockResolvedValue({
			id: "0xmatched",
			status: "matched",
			side: "BUY",
			original_size: "9.306",
			size_matched: "9.3",
			price: "0.386",
			associate_trades: ["trade-1"],
		});
		const getTrades = vi.fn().mockResolvedValue([]);
		const adapter = makeAdapter({ getOrder, getTrades });
		await expect(adapter.getOrder("0xmatched")).rejects.toBeInstanceOf(
			FillAccountingPendingError,
		);
	});

	describe("getOrder market-tape fallback (bug.5319)", () => {
		// Prod 2026-12-23: a matched maker order kept `associate_trades` empty
		// until the venue purged it; the market tape named it by order id.
		const CREATED_AT = 1_800_000_000;
		const matchedOrder = (overrides: Record<string, unknown> = {}) => ({
			id: "0xmaker",
			status: "CANCELED",
			side: "BUY",
			original_size: "5",
			size_matched: "3.703704",
			price: "0.46",
			associate_trades: [],
			market: "0xcond",
			asset_id: "token-1",
			created_at: CREATED_AT,
			...overrides,
		});
		const makerTrade = (matched: string) => ({
			id: "t-maker",
			taker_order_id: "someone-else",
			market: "0xcond",
			asset_id: "token-1",
			side: "SELL",
			size: matched,
			fee_rate_bps: "0",
			price: "0.46",
			status: "CONFIRMED",
			match_time: "0",
			last_update: "0",
			outcome: "YES",
			bucket_index: 0,
			owner: "owner",
			maker_address: "maker",
			maker_orders: [
				{ order_id: "0xmaker", matched_amount: matched, price: "0.46" },
			],
			trader_side: "TAKER",
		});
		const tape = (trades: unknown[]) =>
			vi.fn().mockResolvedValue({
				trades,
				next_cursor: "LTE=",
				limit: 100,
				count: trades.length,
			});

		it("settles a matched order with no associated trades from the market tape", async () => {
			const getOrder = vi.fn().mockResolvedValue(matchedOrder());
			const getTradesPaginated = tape([makerTrade("3.703704")]);
			const adapter = makeAdapter({ getOrder, getTradesPaginated });

			const result = await adapter.getOrder("0xmaker");

			expect(getTradesPaginated).toHaveBeenCalledWith(
				{ market: "0xcond", after: String(CREATED_AT - 300) },
				undefined,
			);
			expect("found" in result).toBe(true);
			if ("found" in result) {
				expect(result.found.status).toBe("canceled");
				expect(result.found.total_shares).toBeCloseTo(3.703704, 9);
				expect(result.found.filled_size_usdc).toBeCloseTo(3.703704 * 0.46, 9);
				expect(result.found.fill_price).toBeCloseTo(0.46, 9);
				expect(result.found.attributes?.realizedFillSource).toBe(
					"clob_associated_trades",
				);
				expect(result.found.attributes?.venueFillRole).toBe("maker");
				expect(result.found.attributes?.realizedTradeIds).toEqual(["t-maker"]);
			}
		});

		it("settles from the tape when associated trade reads come back short", async () => {
			const getOrder = vi
				.fn()
				.mockResolvedValue(matchedOrder({ associate_trades: ["t-maker"] }));
			const getTrades = vi.fn().mockResolvedValue([]);
			const getTradesPaginated = tape([makerTrade("3.703704")]);
			const adapter = makeAdapter({ getOrder, getTrades, getTradesPaginated });

			const result = await adapter.getOrder("0xmaker");

			expect("found" in result && result.found.total_shares).toBeCloseTo(
				3.703704,
				9,
			);
		});

		it("stays accounting-pending when the tape covers fewer shares than matched", async () => {
			const getOrder = vi.fn().mockResolvedValue(matchedOrder());
			const getTradesPaginated = tape([makerTrade("2")]);
			const adapter = makeAdapter({ getOrder, getTradesPaginated });

			await expect(adapter.getOrder("0xmaker")).rejects.toMatchObject({
				name: "FillAccountingPendingError",
				matchedShares: 3.703704,
				limitPrice: 0.46,
			});
		});

		it("stays accounting-pending when the tape names no trade for the order", async () => {
			const getOrder = vi.fn().mockResolvedValue(matchedOrder());
			const getTradesPaginated = tape([]);
			const adapter = makeAdapter({ getOrder, getTradesPaginated });

			await expect(adapter.getOrder("0xmaker")).rejects.toBeInstanceOf(
				FillAccountingPendingError,
			);
		});

		it("raises accounting-pending with its hints, not the read error, when the tape read fails", async () => {
			const getOrder = vi.fn().mockResolvedValue(matchedOrder());
			const getTradesPaginated = vi
				.fn()
				.mockRejectedValue(new Error("socket hang up"));
			const adapter = makeAdapter({ getOrder, getTradesPaginated });

			await expect(adapter.getOrder("0xmaker")).rejects.toMatchObject({
				name: "FillAccountingPendingError",
				matchedShares: 3.703704,
			});
		});

		it("does not read the tape without the order's market", async () => {
			const getOrder = vi
				.fn()
				.mockResolvedValue(matchedOrder({ market: undefined }));
			const getTradesPaginated = tape([makerTrade("3.703704")]);
			const adapter = makeAdapter({ getOrder, getTradesPaginated });

			await expect(adapter.getOrder("0xmaker")).rejects.toBeInstanceOf(
				FillAccountingPendingError,
			);
			expect(getTradesPaginated).not.toHaveBeenCalled();
		});
	});

	describe("getOrderFillsFromTrades (bug.5135)", () => {
		const tradeRow = (overrides: Record<string, unknown>) => ({
			id: "trade-x",
			taker_order_id: "other-taker",
			market: "0xcond",
			asset_id: "token-1",
			side: "BUY",
			size: "10",
			fee_rate_bps: "0",
			price: "0.97",
			status: "CONFIRMED",
			match_time: "0",
			last_update: "0",
			outcome: "YES",
			bucket_index: 0,
			owner: "owner",
			maker_address: "maker",
			maker_orders: [],
			trader_side: "MAKER",
			...overrides,
		});
		const page = (trades: unknown[], next_cursor: string) => ({
			trades,
			next_cursor,
			limit: 100,
			count: trades.length,
		});

		it("pages to the end cursor and attributes only trades naming the exact order id", async () => {
			const getTradesPaginated = vi
				.fn()
				.mockResolvedValueOnce(
					page(
						[
							tradeRow({ id: "t-other", taker_order_id: "someone" }),
							tradeRow({
								id: "t-1",
								maker_orders: [
									{ order_id: "0xours", matched_amount: "4", price: "0.97" },
								],
							}),
						],
						"MTAw",
					),
				)
				.mockResolvedValueOnce(
					page(
						[
							tradeRow({
								id: "t-2",
								taker_order_id: "0xours",
								size: "1",
								price: "0.98",
							}),
						],
						"LTE=",
					),
				);
			const adapter = makeAdapter({ getTradesPaginated });
			const fills = await adapter.getOrderFillsFromTrades("0xours", {
				market: "0xcond",
				afterSec: 1_800_000_000,
			});
			expect(getTradesPaginated).toHaveBeenNthCalledWith(
				1,
				{ market: "0xcond", after: "1800000000" },
				undefined,
			);
			expect(getTradesPaginated).toHaveBeenNthCalledWith(
				2,
				{ market: "0xcond", after: "1800000000" },
				"MTAw",
			);
			expect(fills.filledShares).toBe(5);
			expect(fills.filledUsdc).toBeCloseTo(4 * 0.97 + 0.98, 10);
			expect(fills.tradeIds).toEqual(["t-1", "t-2"]);
		});

		it("attributes a cross-outcome (mint/merge) match whose top-level asset is the other token", async () => {
			const getTradesPaginated = vi.fn().mockResolvedValue(
				page(
					[
						tradeRow({
							id: "t-mint",
							asset_id: "token-OTHER",
							outcome: "NO",
							taker_order_id: "their-buy-of-no",
							maker_orders: [
								{
									order_id: "0xours",
									asset_id: "token-1",
									outcome: "YES",
									matched_amount: "5",
									price: "0.99",
								},
							],
						}),
					],
					"LTE=",
				),
			);
			const adapter = makeAdapter({ getTradesPaginated });
			const fills = await adapter.getOrderFillsFromTrades("0xours", {
				market: "0xcond",
			});
			// The read is by market only; an asset filter would have hidden this trade.
			expect(getTradesPaginated).toHaveBeenCalledWith(
				{ market: "0xcond" },
				undefined,
			);
			expect(fills.filledShares).toBe(5);
			expect(fills.filledUsdc).toBeCloseTo(4.95, 10);
			expect(fills.tradeIds).toEqual(["t-mint"]);
		});

		it("answers zero when a complete history names no trade for the order", async () => {
			const getTradesPaginated = vi
				.fn()
				.mockResolvedValue(
					page([tradeRow({ taker_order_id: "someone" })], "LTE="),
				);
			const adapter = makeAdapter({ getTradesPaginated });
			await expect(
				adapter.getOrderFillsFromTrades("0xours", { market: "0xcond" }),
			).resolves.toEqual({
				orderId: "0xours",
				filledShares: 0,
				filledUsdc: 0,
				fillPrice: null,
				trades: expect.any(Array),
				tradeIds: [],
				executionRole: null,
			});
		});

		it.each([
			[
				"a malformed page",
				vi
					.fn()
					.mockResolvedValue({ next_cursor: "LTE=", count: 3, trades: [] }),
			],
			["a page without a cursor", vi.fn().mockResolvedValue({ trades: [] })],
			["a cursor that never ends", vi.fn().mockResolvedValue(page([], "MTAw"))],
			[
				"the page cap",
				vi
					.fn()
					.mockImplementation(async (_p: unknown, c?: string) =>
						page([], `${c ?? ""}x`),
					),
			],
			[
				"a failed attributed trade",
				vi
					.fn()
					.mockResolvedValue(
						page(
							[tradeRow({ taker_order_id: "0xours", status: "FAILED" })],
							"LTE=",
						),
					),
			],
			[
				"a transport error",
				vi.fn().mockRejectedValue(new Error("socket hang up")),
			],
		])("never answers zero from %s", async (_case, getTradesPaginated) => {
			const adapter = makeAdapter({ getTradesPaginated });
			await expect(
				adapter.getOrderFillsFromTrades("0xours", { market: "0xcond" }),
			).rejects.toThrow();
		});

		it("classifies maker, taker, mixed roles and refuses same-trade taker+maker collision (bug.5162)", async () => {
			const makerOnly = aggregateRealizedFillForOrder("0xmaker", [
				tradeRow({
					id: "t-m1",
					taker_order_id: "someone-else",
					maker_orders: [
						{ order_id: "0xmaker", matched_amount: "3", price: "0.4" },
					],
				}) as never,
			]);
			expect(makerOnly?.executionRole).toBe("maker");

			const takerOnly = aggregateRealizedFillForOrder("0xtaker", [
				tradeRow({
					id: "t-t1",
					taker_order_id: "0xtaker",
					size: "2",
					price: "0.55",
				}) as never,
			]);
			expect(takerOnly?.executionRole).toBe("taker");

			const mixed = aggregateRealizedFillForOrder("0xmixed", [
				tradeRow({
					id: "t-m2",
					taker_order_id: "other",
					maker_orders: [
						{ order_id: "0xmixed", matched_amount: "2", price: "0.4" },
					],
				}) as never,
				tradeRow({
					id: "t-t2",
					taker_order_id: "0xmixed",
					size: "3",
					price: "0.5",
				}) as never,
			]);
			expect(mixed?.executionRole).toBe("mixed");

			// Missing or non-string trade status fails closed (null).
			expect(
				aggregateRealizedFillForOrder("0xmissingstatus", [
					tradeRow({
						id: "t-nostatus",
						status: undefined as unknown as string,
						taker_order_id: "0xmissingstatus",
					}) as never,
				]),
			).toBeNull();

			// Self-cross ambiguity inside one single trade must fail closed (null).
			const collision = aggregateRealizedFillForOrder("0xboth", [
				tradeRow({
					id: "t-collision",
					taker_order_id: "0xboth",
					size: "2",
					price: "0.5",
					maker_orders: [
						{ order_id: "0xboth", matched_amount: "2", price: "0.5" },
					],
				}) as never,
			]);
			expect(collision).toBeNull();
		});

		it("stamps attributes.venueFillRole on mapOpenOrderToReceipt without setting fees_usdc (bug.5162)", () => {
			const receipt = mapOpenOrderToReceipt(
				{
					id: "0xord",
					status: "matched",
					side: "BUY",
					original_size: "5",
					size_matched: "5",
					price: "0.45",
				},
				{
					filledSizeUsdc: 2.25,
					totalShares: 5,
					fillPrice: 0.45,
					tradeIds: ["t-1"],
					executionRole: "maker",
				},
			);
			expect(receipt.fees_usdc).toBeUndefined();
			expect(receipt.attributes?.realizedFillSource).toBe(
				"clob_associated_trades",
			);
			expect(receipt.attributes?.venueFillRole).toBe("maker");
		});

		it("batches multiple orders per market in getOrdersFillsFromTrades and isolates per-order unattributable trades (bug.5162)", async () => {
			const getTradesPaginated = vi.fn().mockResolvedValueOnce(
				page(
					[
						tradeRow({
							id: "t-m1",
							taker_order_id: "external",
							maker_orders: [
								{ order_id: "0xmaker1", matched_amount: "4", price: "0.5" },
								{ order_id: "0xmixed1", matched_amount: "2", price: "0.4" },
							],
						}),
						tradeRow({
							id: "t-t1",
							taker_order_id: "0xmixed1",
							size: "1",
							price: "0.6",
						}),
						tradeRow({
							id: "t-bad",
							taker_order_id: "0xselfcross",
							size: "2",
							price: "0.5",
							maker_orders: [
								{ order_id: "0xselfcross", matched_amount: "2", price: "0.5" },
							],
						}),
					],
					"LTE=",
				),
			);
			const adapter = makeAdapter({ getTradesPaginated });
			const res = await adapter.getOrdersFillsFromTrades(
				["0xmaker1", "0xmixed1", "0xselfcross", "0xnone"],
				{ market: "0xcond", afterSec: 1_700_000_000 },
			);

			expect(getTradesPaginated).toHaveBeenCalledTimes(1);
			expect(res.get("0xmaker1")).toEqual({
				status: "ok",
				fills: {
					orderId: "0xmaker1",
					filledShares: 4,
					filledUsdc: 2,
					fillPrice: 0.5,
					trades: expect.any(Array),
					tradeIds: ["t-m1"],
					executionRole: "maker",
				},
			});
			expect(res.get("0xmixed1")).toEqual({
				status: "ok",
				fills: {
					orderId: "0xmixed1",
					filledShares: 3,
					filledUsdc: 1.4,
					fillPrice: 1.4 / 3,
					trades: expect.any(Array),
					tradeIds: ["t-m1", "t-t1"],
					executionRole: "mixed",
				},
			});
			expect(res.get("0xselfcross")).toEqual({
				status: "unattributable",
				orderId: "0xselfcross",
			});
			expect(res.get("0xnone")).toEqual({
				status: "ok",
				fills: {
					orderId: "0xnone",
					filledShares: 0,
					filledUsdc: 0,
					fillPrice: null,
					trades: [],
					tradeIds: [],
					executionRole: null,
				},
			});
		});
	});

	it("does not collapse an invalid nonzero matched size to authoritative zero", async () => {
		const getOrder = vi.fn().mockResolvedValue({
			id: "0xinvalid-matched",
			status: "matched",
			side: "BUY",
			original_size: "9.306",
			size_matched: "not-a-number",
			price: "0.386",
			associate_trades: [],
		});
		const adapter = makeAdapter({ getOrder });
		await expect(adapter.getOrder("0xinvalid-matched")).rejects.toBeInstanceOf(
			FillAccountingPendingError,
		);
	});

	it("getOrder returns { status: 'not_found' } when CLOB returns null/empty body", async () => {
		const getOrder = vi.fn().mockResolvedValue(null);
		const adapter = makeAdapter({ getOrder });
		const result = await adapter.getOrder("0xgone");
		expect(result).toEqual({ status: "not_found" });
	});

	it("listOpenOrders maps array responses", async () => {
		const getOpenOrders = vi.fn().mockResolvedValue([
			{
				id: "0xopen",
				status: "live",
				side: "BUY",
				original_size: "2",
				size_matched: "1",
				price: "0.5",
			},
		]);
		const adapter = makeAdapter({ getOpenOrders });

		const orders = await adapter.listOpenOrders({ tokenId: "asset-1" });

		expect(getOpenOrders).toHaveBeenCalledWith({ asset_id: "asset-1" });
		expect(orders).toEqual([
			expect.objectContaining({
				order_id: "0xopen",
				status: "open",
				filled_size_usdc: 0,
				attributes: expect.objectContaining({
					realizedFillSource: "unavailable",
				}),
			}),
		]);
	});

	it("listOpenOrders returns [] when CLOB returns an error object", async () => {
		const metrics = createRecordingMetrics();
		const getOpenOrders = vi
			.fn()
			.mockResolvedValue({ error: "service not ready", status: 503 });
		const adapter = makeAdapter({ getOpenOrders }, { metrics });

		await expect(adapter.listOpenOrders()).resolves.toEqual([]);
		expect(metrics.emissions).toContainEqual({
			kind: "counter",
			name: POLY_CLOB_METRICS.listOpenOrdersUnavailableTotal,
			labels: { reason: POLY_CLOB_ERROR_CODES.unknown },
		});
	});

	it("listOpenOrders returns [] when CLOB returns null", async () => {
		const getOpenOrders = vi.fn().mockResolvedValue(null);
		const adapter = makeAdapter({ getOpenOrders });

		await expect(adapter.listOpenOrders()).resolves.toEqual([]);
	});

	it("listOpenOrders returns [] when the SDK throws during degraded CLOB reads", async () => {
		const getOpenOrders = vi
			.fn()
			.mockRejectedValue(new TypeError("n.data is not iterable"));
		const adapter = makeAdapter({ getOpenOrders });

		await expect(adapter.listOpenOrders()).resolves.toEqual([]);
	});

	it("listMarkets rejects — CLOB adapter is trade-only", async () => {
		const adapter = makeAdapter({});
		await expect(adapter.listMarkets()).rejects.toThrow(/listMarkets/);
	});

	// bug.0342 ----------------------------------------------------------------

	it("getMarketConstraints returns minShares + tickSize + Polymarket $1 USDC-notional floor", async () => {
		const getOrderBook = vi.fn().mockResolvedValue({
			min_order_size: "5",
			tick_size: "0.01",
		});
		const getTickSize = vi.fn().mockResolvedValue("0.001");
		const adapter = makeAdapter({ getOrderBook, getTickSize });

		const constraints = await adapter.getMarketConstraints("0xtoken");

		expect(getOrderBook).toHaveBeenCalledWith("0xtoken");
		expect(getTickSize).toHaveBeenCalledWith("0xtoken");
		expect(constraints).toEqual({
			minShares: 5,
			tickSize: 0.001,
			minUsdcNotional: 1,
			topOfBook: { bestBid: null, bestAsk: null },
		});
	});

	it("getMarketConstraints reads the best bid and ask from any level order (maker-only-placement)", async () => {
		const adapter = makeAdapter({
			getOrderBook: vi.fn().mockResolvedValue({
				min_order_size: "5",
				bids: [{ price: "0.41" }, { price: "0.44" }, { price: "0.43" }],
				asks: [{ price: "0.49" }, { price: "0.46" }, { price: "0.47" }],
			}),
			getTickSize: vi.fn().mockResolvedValue("0.01"),
		});

		const constraints = await adapter.getMarketConstraints("0xtoken");

		expect(constraints.topOfBook).toEqual({ bestBid: 0.44, bestAsk: 0.46 });
	});

	it("getMarketConstraints omits the market-FOK notional floor for limit-GTC", async () => {
		const adapter = makeAdapter({
			getOrderBook: vi.fn().mockResolvedValue({ min_order_size: "5" }),
			getTickSize: vi.fn().mockResolvedValue("0.01"),
		});

		await expect(
			adapter.getMarketConstraints("0xtoken", "limit"),
		).resolves.toEqual({
			minShares: 5,
			tickSize: 0.01,
			topOfBook: { bestBid: null, bestAsk: null },
		});
	});

	it("placeOrder rounds limit_price to market tick before submission (bug.5160)", async () => {
		const createAndPostOrder = vi.fn().mockResolvedValue({
			orderID: "0xrounded",
			status: "live",
			makingAmount: "0",
		});
		const adapter = makeAdapter({
			createAndPostOrder,
			getTickSize: vi.fn().mockResolvedValue("0.01"),
		});

		await adapter.placeOrder({
			...BASE_INTENT,
			attributes: { ...BASE_INTENT.attributes, placement: "limit" },
			size_usdc: 1,
			limit_price: 0.991000089100001,
			side: "BUY",
		});

		const [userOrder] = createAndPostOrder.mock.calls[0] as [
			{ price: number; size: number },
			unknown,
			string,
		];
		expect(userOrder.price).toBe(0.99);
		expect(userOrder.size).toBeCloseTo(1 / 0.99);
	});

	it("placeOrder rejects prices too far outside the market tick grid before hitting CLOB", async () => {
		const createAndPostOrder = vi.fn();
		const adapter = makeAdapter({
			createAndPostOrder,
			getTickSize: vi.fn().mockResolvedValue("0.01"),
		});

		await expect(
			adapter.placeOrder({
				...BASE_INTENT,
				attributes: { ...BASE_INTENT.attributes, placement: "limit" },
				limit_price: 0.002,
			}),
		).rejects.toMatchObject({
			details: { error_code: POLY_CLOB_ERROR_CODES.invalidPriceOrTick },
		});
		expect(createAndPostOrder).not.toHaveBeenCalled();
	});

	it("placeOrder throws BELOW_MARKET_MIN on sub-$1 USDC-notional BUY (1-share-min cheap market)", async () => {
		const createAndPostOrder = vi.fn(); // must NOT be called
		// 1-share-min market, price 0.49, size_usdc 1 → shareSize 2.04 ≥ 1
		// (share-min OK), but effectiveUsdc = 2.04 × 0.49 = 1.000 → right at
		// boundary. Use a size that yields $0.9996.
		const getOrderBook = vi.fn().mockResolvedValue({
			min_order_size: "1",
			tick_size: "0.01",
		});
		const adapter = makeAdapter({ createAndPostOrder, getOrderBook });

		let caught: unknown;
		try {
			// 1.02 × 0.98 = 0.9996 USDC — share-min passes (1.04 ≥ 1) but usdc-min fails
			await adapter.placeOrder({
				...BASE_INTENT,
				size_usdc: 0.9996,
				limit_price: 0.98,
				side: "BUY",
			});
		} catch (err) {
			caught = err;
		}
		const errObj = caught as { code?: string };
		expect(errObj.code).toBe("BELOW_MARKET_MIN");
		expect(createAndPostOrder).not.toHaveBeenCalled();
	});

	it("placeOrder throws a classified BELOW_MARKET_MIN error when shareSize < min_order_size", async () => {
		const createAndPostOrder = vi.fn(); // must NOT be called
		// $1 @ 0.64 → 1.5625 shares, market min 5 shares → rejected
		const getOrderBook = vi.fn().mockResolvedValue({
			min_order_size: "5",
			tick_size: "0.01",
		});
		const adapter = makeAdapter({ createAndPostOrder, getOrderBook });

		let caught: unknown;
		try {
			await adapter.placeOrder({
				...BASE_INTENT,
				size_usdc: 1,
				limit_price: 0.64,
			});
		} catch (err) {
			caught = err;
		}

		// Classify via `err.code` not `instanceof` (cross-package bundling safety).
		expect(caught).toBeInstanceOf(Error);
		const errObj = caught as { code?: string; name?: string; message?: string };
		expect(errObj.code).toBe("BELOW_MARKET_MIN");
		expect(errObj.name).toBe("BelowMarketMinError");
		expect(errObj.message).toMatch(/below market floor/);
		expect(createAndPostOrder).not.toHaveBeenCalled();
	});

	it("placeOrder tolerates float-lossy round-trip at the USDC-notional floor (bug.0342 regression)", async () => {
		// size_usdc=1, price=0.09 → shareSize=11.11…, effectiveUsdc=0.9999999999999999.
		// The round-trip loses precision but the intent clears the floor by
		// design; without epsilon tolerance the adapter bounced prod mirror
		// placements.
		const createAndPostMarketOrder = vi.fn().mockResolvedValue({
			orderID: "0xresp",
			status: "matched",
			makingAmount: "1",
		});
		const getOrderBook = vi.fn().mockResolvedValue({
			min_order_size: "5",
			tick_size: "0.01",
		});
		const adapter = makeAdapter({ createAndPostMarketOrder, getOrderBook });

		await expect(
			adapter.placeOrder({
				...BASE_INTENT,
				size_usdc: 1,
				limit_price: 0.09,
				side: "BUY",
			}),
		).resolves.toMatchObject({ order_id: "0xresp" });
		expect(createAndPostMarketOrder).toHaveBeenCalled();
	});

	it("placeOrder proceeds when shareSize >= min_order_size", async () => {
		const createAndPostMarketOrder = vi.fn().mockResolvedValue({
			orderID: "0xresp",
			status: "matched",
			makingAmount: "5",
		});
		// $5 @ 0.50 → 10 shares ≥ 5-share min
		const getOrderBook = vi.fn().mockResolvedValue({
			min_order_size: "5",
			tick_size: "0.01",
		});
		const adapter = makeAdapter({ createAndPostMarketOrder, getOrderBook });

		const receipt = await adapter.placeOrder({
			...BASE_INTENT,
			size_usdc: 5,
			limit_price: 0.5,
		});

		expect(createAndPostMarketOrder).toHaveBeenCalledOnce();
		expect(receipt.order_id).toBe("0xresp");
	});
});

// ---------------------------------------------------------------------------
// Observability (task.0315 CP3.2 — observability pass)
// ---------------------------------------------------------------------------

describe("PolymarketClobAdapter — observability", () => {
	type LogCall = {
		level: "debug" | "info" | "warn" | "error";
		obj: Record<string, unknown>;
		msg?: string;
	};

	function makeRecordingLogger(): { logger: LoggerPort; calls: LogCall[] } {
		const calls: LogCall[] = [];
		function mk(bindings: Record<string, unknown>): LoggerPort {
			const bind = { ...bindings };
			return {
				debug(obj, msg) {
					calls.push({ level: "debug", obj: { ...bind, ...obj }, msg });
				},
				info(obj, msg) {
					calls.push({ level: "info", obj: { ...bind, ...obj }, msg });
				},
				warn(obj, msg) {
					calls.push({ level: "warn", obj: { ...bind, ...obj }, msg });
				},
				error(obj, msg) {
					calls.push({ level: "error", obj: { ...bind, ...obj }, msg });
				},
				child(extra) {
					return mk({ ...bind, ...extra });
				},
			};
		}
		return { logger: mk({}), calls };
	}

	// Re-declared here so the observability suite is self-contained.
	function makeAdapter(
		stub: {
			createAndPostOrder?: ReturnType<typeof vi.fn>;
			createAndPostMarketOrder?: ReturnType<typeof vi.fn>;
			cancelOrder?: ReturnType<typeof vi.fn>;
			cancelOrders?: ReturnType<typeof vi.fn>;
			getOrder?: ReturnType<typeof vi.fn>;
			getTickSize?: ReturnType<typeof vi.fn>;
			getNegRisk?: ReturnType<typeof vi.fn>;
			getFeeRateBps?: ReturnType<typeof vi.fn>;
			getOrderBook?: ReturnType<typeof vi.fn>;
			getOpenOrders?: ReturnType<typeof vi.fn>;
		},
		observability: { logger?: LoggerPort; metrics?: MetricsPort } = {},
		v2OrderClient?: PolymarketV2OrderClient,
	) {
		stub.getTickSize ??= vi.fn().mockResolvedValue("0.01");
		stub.getNegRisk ??= vi.fn().mockResolvedValue(false);
		stub.getFeeRateBps ??= vi.fn().mockResolvedValue(0);
		stub.getOrderBook ??= vi
			.fn()
			.mockResolvedValue({ min_order_size: "1", tick_size: "0.01" });
		const adapter = Object.create(
			PolymarketClobAdapter.prototype,
		) as PolymarketClobAdapter;
		// @ts-expect-error — test injection
		adapter.provider = "polymarket";
		// @ts-expect-error — test injection
		adapter.client = stub;
		// @ts-expect-error — test injection
		adapter.funderAddress = "0x1111111111111111111111111111111111111111";
		// @ts-expect-error — test injection
		adapter.chainId = 137;
		// The real constructor binds provider/chain_id/funder on a child logger; we
		// mirror that here so the tests exercise the same shape.
		// @ts-expect-error — test injection
		adapter.log = (observability.logger ?? noopLogger).child({
			component: "poly-clob-adapter",
			provider: "polymarket",
			chain_id: 137,
			funder: "0x1111111111111111111111111111111111111111",
		});
		// @ts-expect-error — test injection
		adapter.metrics = observability.metrics ?? noopMetrics;
		// @ts-expect-error — test injection
		adapter.v2OrderClient = v2OrderClient;
		return adapter;
	}

	it("placeOrder emits start + ok logs with correlation fields and result=ok metrics", async () => {
		const { logger, calls } = makeRecordingLogger();
		const metrics = createRecordingMetrics();
		const createAndPostMarketOrder = vi.fn().mockResolvedValue({
			orderID: "0xok",
			status: "matched",
			makingAmount: "1",
		});
		const adapter = makeAdapter(
			{ createAndPostMarketOrder },
			{ logger, metrics },
		);

		await adapter.placeOrder(BASE_INTENT);

		const starts = calls.filter((c) => c.obj.phase === "start");
		const oks = calls.filter((c) => c.obj.phase === "ok");
		expect(starts).toHaveLength(1);
		expect(oks).toHaveLength(1);

		// Correlation fields present on start.
		expect(starts[0]?.obj).toMatchObject({
			event: "poly.clob.place",
			component: "poly-clob-adapter",
			provider: "polymarket",
			chain_id: 137,
			funder: "0x1111111111111111111111111111111111111111",
			client_order_id: BASE_INTENT.client_order_id,
			token_id: BASE_INTENT.attributes?.token_id,
			side: "BUY",
			size_usdc: BASE_INTENT.size_usdc,
			limit_price: BASE_INTENT.limit_price,
		});

		// Ok log carries order_id + duration.
		expect(oks[0]?.obj).toMatchObject({
			event: "poly.clob.place",
			phase: "ok",
			order_id: "0xok",
		});
		expect(typeof oks[0]?.obj.duration_ms).toBe("number");

		// Metrics: one counter with result=ok, one duration with result=ok.
		const okCounters = metrics.emissions.filter(
			(e) =>
				e.kind === "counter" &&
				e.name === POLY_CLOB_METRICS.placeTotal &&
				e.labels.result === "ok",
		);
		expect(okCounters).toHaveLength(1);
		const okDurations = metrics.emissions.filter(
			(e) =>
				e.kind === "duration" &&
				e.name === POLY_CLOB_METRICS.placeDurationMs &&
				e.labels.result === "ok",
		);
		expect(okDurations).toHaveLength(1);
	});

	it("placeOrder classifies success=false response as result=rejected and logs error", async () => {
		const { logger, calls } = makeRecordingLogger();
		const metrics = createRecordingMetrics();
		const createAndPostMarketOrder = vi.fn().mockResolvedValue({
			orderID: "0xrej",
			success: false,
			errorMsg: "fee rate for the market must be 1000",
		});
		const adapter = makeAdapter(
			{ createAndPostMarketOrder },
			{ logger, metrics },
		);

		await expect(adapter.placeOrder(BASE_INTENT)).rejects.toThrow(
			/CLOB rejected order/,
		);

		// Counter labeled result=rejected (not error), carries error_code sub-label
		// so dashboards can split silent rejects by class (bug.0335).
		const rejects = metrics.emissions.filter(
			(e) =>
				e.kind === "counter" &&
				e.name === POLY_CLOB_METRICS.placeTotal &&
				e.labels.result === "rejected",
		);
		expect(rejects).toHaveLength(1);
		expect(rejects[0]?.labels.error_code).toBe(POLY_CLOB_ERROR_CODES.unknown);

		const errLog = calls.find((c) => c.level === "error");
		expect(errLog?.obj).toMatchObject({
			event: "poly.clob.place",
			phase: "rejected",
			client_order_id: BASE_INTENT.client_order_id,
			error_code: POLY_CLOB_ERROR_CODES.unknown,
			reason: POLY_CLOB_ERROR_CODES.unknown,
		});
		expect(typeof errLog?.obj.duration_ms).toBe("number");
	});

	it("placeOrder classifies thrown network errors as result=error", async () => {
		const { logger, calls } = makeRecordingLogger();
		const metrics = createRecordingMetrics();
		const createAndPostMarketOrder = vi
			.fn()
			.mockRejectedValue(new Error("ECONNRESET"));
		const adapter = makeAdapter(
			{ createAndPostMarketOrder },
			{ logger, metrics },
		);

		await expect(adapter.placeOrder(BASE_INTENT)).rejects.toThrow(/ECONNRESET/);

		const errs = metrics.emissions.filter(
			(e) =>
				e.kind === "counter" &&
				e.name === POLY_CLOB_METRICS.placeTotal &&
				e.labels.result === "error",
		);
		expect(errs).toHaveLength(1);
		expect(errs[0]?.labels.error_code).toBe(POLY_CLOB_ERROR_CODES.unknown);
		const errLog = calls.find((c) => c.level === "error");
		expect(errLog?.obj.phase).toBe("error");
		expect(errLog?.obj.reason).toBe(POLY_CLOB_ERROR_CODES.unknown);
	});

	it("placeOrder attaches classified details to non-ClobRejectionError throws", async () => {
		const { logger } = makeRecordingLogger();
		const metrics = createRecordingMetrics();
		const axiosErr = Object.assign(
			new Error("Request failed with status 502"),
			{
				response: { status: 502 },
			},
		);
		const createAndPostMarketOrder = vi.fn().mockRejectedValue(axiosErr);
		const adapter = makeAdapter(
			{ createAndPostMarketOrder },
			{ logger, metrics },
		);

		let caught: unknown;
		try {
			await adapter.placeOrder(BASE_INTENT);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBe(axiosErr);
		expect((caught as { details?: unknown }).details).toBeDefined();
		expect(
			(caught as { details: { error_code: string; http_status?: number } })
				.details.error_code,
		).toBe(POLY_CLOB_ERROR_CODES.httpError);
		expect(
			(caught as { details: { http_status?: number } }).details.http_status,
		).toBe(502);
	});

	it("placeOrder keeps an empty FOK response uncertain", async () => {
		const { logger, calls } = makeRecordingLogger();
		const metrics = createRecordingMetrics();
		// An empty transport response cannot prove that the FOK was rejected.
		const createAndPostMarketOrder = vi.fn().mockResolvedValue({});
		const adapter = makeAdapter(
			{ createAndPostMarketOrder },
			{ logger, metrics },
		);

		await expect(adapter.placeOrder(BASE_INTENT)).rejects.toThrow(
			/CLOB submission outcome unknown/,
		);

		const rejects = metrics.emissions.filter(
			(e) =>
				e.kind === "counter" &&
				e.name === POLY_CLOB_METRICS.placeTotal &&
				e.labels.result === "error",
		);
		expect(rejects).toHaveLength(1);
		expect(rejects[0]?.labels.error_code).toBe(POLY_CLOB_ERROR_CODES.unknown);
		const errLog = calls.find((c) => c.level === "error");
		expect(errLog?.obj.error_code).toBe(POLY_CLOB_ERROR_CODES.unknown);
	});

	it("keeps accepted FOK with incomplete zero-fill accounting pending", async () => {
		const { logger, calls } = makeRecordingLogger();
		const metrics = createRecordingMetrics();
		// A zero makingAmount alone does not establish the matched share quantity.
		const createAndPostMarketOrder = vi.fn().mockResolvedValue({
			success: true,
			orderID: "0x220cd5d9",
			status: "matched",
			makingAmount: "0",
		});
		const adapter = makeAdapter(
			{ createAndPostMarketOrder },
			{ logger, metrics },
		);

		const receipt = await adapter.placeOrder(BASE_INTENT);
		expect(receipt).toMatchObject({
			order_id: "0x220cd5d9",
			status: "open",
			filled_size_usdc: 0,
			attributes: { fillAccountingPending: true },
		});
		expect(receipt.fill_price).toBeUndefined();
		expect(receipt.total_shares).toBeUndefined();
		expect(
			metrics.emissions.filter(
				(e) =>
					e.kind === "counter" &&
					e.name === POLY_CLOB_METRICS.placeTotal &&
					e.labels.result === "rejected",
			),
		).toHaveLength(0);
		expect(calls.some((c) => c.level === "error")).toBe(false);
	});

	it("placeOrder with missing token_id emits error metric and log before throwing", async () => {
		const { logger, calls } = makeRecordingLogger();
		const metrics = createRecordingMetrics();
		const adapter = makeAdapter({}, { logger, metrics });

		const badIntent: OrderIntent = {
			...BASE_INTENT,
			attributes: {},
		};

		await expect(adapter.placeOrder(badIntent)).rejects.toThrow(/token_id/);

		const errs = metrics.emissions.filter(
			(e) =>
				e.kind === "counter" &&
				e.name === POLY_CLOB_METRICS.placeTotal &&
				e.labels.result === "error",
		);
		expect(errs).toHaveLength(1);
		const errLog = calls.find((c) => c.level === "error");
		expect(errLog?.obj.reason).toBe("missing_token_id");
	});

	it("cancelOrder emits start + ok logs and cancel counter", async () => {
		const { logger, calls } = makeRecordingLogger();
		const metrics = createRecordingMetrics();
		const cancelOrder = vi.fn().mockResolvedValue(undefined);
		const adapter = makeAdapter({ cancelOrder }, { logger, metrics });

		await adapter.cancelOrder("0xabc");

		expect(
			calls.filter((c) => c.obj.event === "poly.clob.cancel"),
		).toHaveLength(2);
		const okCounter = metrics.emissions.find(
			(e) =>
				e.kind === "counter" &&
				e.name === POLY_CLOB_METRICS.cancelTotal &&
				e.labels.result === "ok",
		);
		expect(okCounter).toBeDefined();
	});

	it("cancelOrder error path increments cancel_total{result=error}", async () => {
		const { logger } = makeRecordingLogger();
		const metrics = createRecordingMetrics();
		const cancelOrder = vi.fn().mockRejectedValue(new Error("ECONNRESET"));
		const adapter = makeAdapter({ cancelOrder }, { logger, metrics });

		await expect(adapter.cancelOrder("0xabc")).rejects.toThrow(/ECONNRESET/);
		const errCounter = metrics.emissions.find(
			(e) =>
				e.kind === "counter" &&
				e.name === POLY_CLOB_METRICS.cancelTotal &&
				e.labels.result === "error",
		);
		expect(errCounter).toBeDefined();
	});

	it("cancelOrdersWithOutcome returns empty map for 0 ids without HTTP calls", async () => {
		const legacyCancel = vi.fn();
		const legacyCancelOrders = vi.fn();
		const v2Cancel = vi.fn();
		const v2CancelOrders = vi.fn();
		const adapter = makeAdapter(
			{ cancelOrder: legacyCancel, cancelOrders: legacyCancelOrders },
			{},
			{
				cancelOrder: v2Cancel,
				cancelOrders: v2CancelOrders,
				placeLimitOrder: vi.fn(),
				placeMarketOrder: vi.fn(),
			},
		);

		const res = await adapter.cancelOrdersWithOutcome([]);
		expect(res.size).toBe(0);
		expect(v2Cancel).not.toHaveBeenCalled();
		expect(v2CancelOrders).not.toHaveBeenCalled();
		expect(legacyCancel).not.toHaveBeenCalled();
		expect(legacyCancelOrders).not.toHaveBeenCalled();
	});

	it("cancelOrdersWithOutcome delegates 1 id (including deduped) to cancelOrderWithOutcome and preserves 404 not_found", async () => {
		const v2Cancel = vi.fn().mockRejectedValue(
			Object.assign(new Error("not found"), {
				name: "RequestRejectedError",
				status: 404,
			}),
		);
		const v2CancelOrders = vi.fn();
		const adapter = makeAdapter(
			{ cancelOrder: vi.fn(), cancelOrders: vi.fn() },
			{},
			{
				cancelOrder: v2Cancel,
				cancelOrders: v2CancelOrders,
				placeLimitOrder: vi.fn(),
				placeMarketOrder: vi.fn(),
			},
		);

		const res = await adapter.cancelOrdersWithOutcome(["0xSolo", "0xSolo"]);
		expect([...res.entries()]).toEqual([["0xSolo", { status: "not_found" }]]);
		expect(v2Cancel).toHaveBeenCalledTimes(1);
		expect(v2Cancel).toHaveBeenCalledWith({ orderId: "0xSolo" });
		expect(v2CancelOrders).not.toHaveBeenCalled();
	});

	it("cancelOrdersWithOutcome batches >=2 ids via v2OrderClient.cancelOrders, deduplicates preserving order/casing, and avoids batch_size metric label", async () => {
		const { logger, calls } = makeRecordingLogger();
		const metrics = createRecordingMetrics();
		const v2CancelOrders = vi.fn().mockResolvedValue({
			canceled: ["0xaa"],
			notCanceled: { "0xbb": "already matched" },
		});
		const adapter = makeAdapter(
			{ cancelOrders: vi.fn() },
			{ logger, metrics },
			{
				cancelOrders: v2CancelOrders,
				placeLimitOrder: vi.fn(),
				placeMarketOrder: vi.fn(),
			},
		);

		const res = await adapter.cancelOrdersWithOutcome([
			"0xAa",
			"0xBb",
			"0xAa",
			"0xCc",
		]);
		expect(v2CancelOrders).toHaveBeenCalledTimes(1);
		expect(v2CancelOrders).toHaveBeenCalledWith({
			orderIds: ["0xAa", "0xBb", "0xCc"],
		});
		expect([...res.entries()]).toEqual([
			["0xAa", { status: "canceled" }],
			["0xBb", { status: "not_canceled", reason: "already matched" }],
			["0xCc", { status: "unconfirmed" }],
		]);

		const cancelLogs = calls.filter((c) => c.obj.event === "poly.clob.cancel");
		expect(cancelLogs.filter((c) => c.obj.phase === "start")).toHaveLength(3);
		expect(cancelLogs.filter((c) => c.obj.phase === "ok")).toHaveLength(2);
		expect(
			cancelLogs.filter((c) => c.obj.phase === "not_canceled"),
		).toHaveLength(1);
		expect(cancelLogs.every((c) => c.obj.batch_size === 3)).toBe(true);
		const cancelMetrics = metrics.emissions.filter(
			(e) =>
				e.name === POLY_CLOB_METRICS.cancelTotal ||
				e.name === POLY_CLOB_METRICS.cancelDurationMs,
		);
		expect(cancelMetrics.length).toBeGreaterThan(0);
		expect(cancelMetrics.every((e) => !("batch_size" in e.labels))).toBe(true);
	});

	it("cancelOrdersWithOutcome uses legacy client.cancelOrders when v2OrderClient is absent", async () => {
		const legacyCancelOrders = vi.fn().mockResolvedValue({
			canceled: ["0x1", "0x2"],
			not_canceled: {},
		});
		const adapter = makeAdapter({ cancelOrders: legacyCancelOrders });

		const res = await adapter.cancelOrdersWithOutcome(["0x1", "0x2"]);
		expect(legacyCancelOrders).toHaveBeenCalledTimes(1);
		expect(legacyCancelOrders).toHaveBeenCalledWith(["0x1", "0x2"]);
		expect([...res.entries()]).toEqual([
			["0x1", { status: "canceled" }],
			["0x2", { status: "canceled" }],
		]);
	});

	it("cancelOrdersWithOutcome falls back to single cancelOrder when v2OrderClient lacks cancelOrders, avoids double logging, and fails closed", async () => {
		const { logger, calls } = makeRecordingLogger();
		const v2CancelOk = vi.fn().mockResolvedValue({ canceled: ["0x1", "0x2"] });
		const okAdapter = makeAdapter(
			{ cancelOrders: vi.fn() },
			{ logger },
			{
				cancelOrder: v2CancelOk,
				placeLimitOrder: vi.fn(),
				placeMarketOrder: vi.fn(),
			},
		);

		const res = await okAdapter.cancelOrdersWithOutcome(["0x1", "0x2"]);
		expect(v2CancelOk).toHaveBeenCalledTimes(2);
		expect(res.get("0x1")).toEqual({ status: "canceled" });
		expect(res.get("0x2")).toEqual({ status: "canceled" });
		expect(
			calls.filter(
				(c) => c.obj.event === "poly.clob.cancel" && c.obj.phase === "start",
			),
		).toHaveLength(2);

		const v2CancelFail = vi
			.fn()
			.mockResolvedValueOnce({ canceled: ["0x1"] })
			.mockRejectedValueOnce(new Error("rate limited 429"));
		const failAdapter = makeAdapter(
			{},
			{},
			{
				cancelOrder: v2CancelFail,
				placeLimitOrder: vi.fn(),
				placeMarketOrder: vi.fn(),
			},
		);
		await expect(
			failAdapter.cancelOrdersWithOutcome(["0x1", "0x2"]),
		).rejects.toThrow(/rate limited 429/);
	});

	it("cancelOrdersWithOutcome fails closed on batch-level 404 (thrown and error object) and emits paired error logs", async () => {
		const { logger, calls } = makeRecordingLogger();
		const metrics = createRecordingMetrics();
		const thrown404 = Object.assign(new Error("not found"), {
			name: "RequestRejectedError",
			status: 404,
		});
		const v2CancelOrders = vi.fn().mockRejectedValueOnce(thrown404);
		const v2Adapter = makeAdapter(
			{},
			{ logger, metrics },
			{
				cancelOrders: v2CancelOrders,
				placeLimitOrder: vi.fn(),
				placeMarketOrder: vi.fn(),
			},
		);
		await expect(
			v2Adapter.cancelOrdersWithOutcome(["0x1", "0x2"]),
		).rejects.toThrow(/not found/);
		expect(
			calls.filter(
				(c) => c.obj.event === "poly.clob.cancel" && c.obj.phase === "error",
			),
		).toHaveLength(2);
		expect(
			metrics.emissions.filter(
				(e) =>
					e.kind === "counter" &&
					e.name === POLY_CLOB_METRICS.cancelTotal &&
					e.labels.result === "error" &&
					!("batch_size" in e.labels),
			),
		).toHaveLength(2);

		const { logger: logger2, calls: calls2 } = makeRecordingLogger();
		const legacyCancelOrders = vi
			.fn()
			.mockResolvedValueOnce({ status: 404, error: "not found" });
		const legacyAdapter = makeAdapter(
			{ cancelOrders: legacyCancelOrders },
			{ logger: logger2 },
		);
		await expect(
			legacyAdapter.cancelOrdersWithOutcome(["0x1", "0x2"]),
		).rejects.toThrow(/http_status=404.*not found/);
		expect(
			calls2.filter(
				(c) => c.obj.event === "poly.clob.cancel" && c.obj.phase === "error",
			),
		).toHaveLength(2);
	});

	it("cancelOrdersWithOutcome chunks requests above 3000 IDs", async () => {
		const ids = Array.from({ length: 3001 }, (_, idx) => `0x${idx}`);
		const v2CancelOrders = vi
			.fn()
			.mockImplementation(async ({ orderIds }: { orderIds: string[] }) => ({
				canceled: orderIds,
			}));
		const adapter = makeAdapter(
			{},
			{},
			{
				cancelOrders: v2CancelOrders,
				placeLimitOrder: vi.fn(),
				placeMarketOrder: vi.fn(),
			},
		);

		const res = await adapter.cancelOrdersWithOutcome(ids);
		expect(v2CancelOrders).toHaveBeenCalledTimes(2);
		expect(v2CancelOrders.mock.calls[0]?.[0].orderIds).toHaveLength(3000);
		expect(v2CancelOrders.mock.calls[1]?.[0].orderIds).toHaveLength(1);
		expect(res.size).toBe(3001);
		expect(res.get("0x0")).toEqual({ status: "canceled" });
		expect(res.get("0x3000")).toEqual({ status: "canceled" });
	});

	it("getOrder emits get_order metrics with result=ok", async () => {
		const { logger } = makeRecordingLogger();
		const metrics = createRecordingMetrics();
		const getOrder = vi.fn().mockResolvedValue({
			id: "0xq",
			status: "live",
			side: "BUY",
			original_size: "1",
			size_matched: "0",
			price: "0.5",
		});
		const adapter = makeAdapter({ getOrder }, { logger, metrics });

		const result = await adapter.getOrder("0xq");
		expect("found" in result).toBe(true);

		const okCounter = metrics.emissions.find(
			(e) =>
				e.kind === "counter" &&
				e.name === POLY_CLOB_METRICS.getOrderTotal &&
				e.labels.result === "ok",
		);
		expect(okCounter).toBeDefined();
	});

	it("getOrder emits get_order metrics with result=not_found for null CLOB response", async () => {
		const { logger } = makeRecordingLogger();
		const metrics = createRecordingMetrics();
		const getOrder = vi.fn().mockResolvedValue(null);
		const adapter = makeAdapter({ getOrder }, { logger, metrics });

		const result = await adapter.getOrder("0xgone");
		expect(result).toEqual({ status: "not_found" });

		const nfCounter = metrics.emissions.find(
			(e) =>
				e.kind === "counter" &&
				e.name === POLY_CLOB_METRICS.getOrderTotal &&
				e.labels.result === "not_found",
		);
		expect(nfCounter).toBeDefined();
	});
});
