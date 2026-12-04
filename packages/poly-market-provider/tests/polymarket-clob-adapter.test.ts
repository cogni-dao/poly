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
  FillAccountingPendingError,
  classifyClientError,
  classifyClobFailure,
  coerceNegRiskApiValue,
  extractClobPlacedOrderId,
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
import {
  POLYGON_POLYMARKET_EXCHANGE_V2,
  POLYGON_POLYMARKET_EXCHANGE_V3,
  POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2,
} from "../src/adapters/polymarket/polymarket.exchange.js";
import type { OrderIntent } from "../src/domain/order.js";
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
  attributes: { token_id: "7132104567...token" },
};

/** A unified-SDK accepted-order response (what `v2OrderClient` returns). */
function v2Ok(
  orderId: string,
  extra: Partial<{ status: string; makingAmount: string; takingAmount: string }> = {}
) {
  return {
    ok: true as const,
    orderId,
    status: "matched",
    makingAmount: "0",
    takingAmount: "0",
    ...extra,
  };
}

/** ONE_ORDER_SIGNER: the only order client the adapter signs through. */
function v2Client(
  over: Partial<PolymarketV2OrderClient> = {}
): PolymarketV2OrderClient {
  return {
    placeLimitOrder: vi.fn(),
    placeMarketOrder: vi.fn(),
    ...over,
  };
}

/** A logger that records every call (shared by the protocol/exchange tests). */
function captureLogger(): {
  logger: LoggerPort;
  calls: { level: string; obj: Record<string, unknown>; msg?: string }[];
} {
  const calls: { level: string; obj: Record<string, unknown>; msg?: string }[] =
    [];
  const mk = (bind: Record<string, unknown>): LoggerPort => ({
    debug: (obj, msg) => calls.push({ level: "debug", obj: { ...bind, ...obj }, msg }),
    info: (obj, msg) => calls.push({ level: "info", obj: { ...bind, ...obj }, msg }),
    warn: (obj, msg) => calls.push({ level: "warn", obj: { ...bind, ...obj }, msg }),
    error: (obj, msg) => calls.push({ level: "error", obj: { ...bind, ...obj }, msg }),
    child: (extra) => mk({ ...bind, ...extra }),
  });
  return { logger: mk({}), calls };
}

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
          })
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
          '[CLOB Client] request error {"config":{"headers":{"POLY_SIGNATURE":"sig_live"}}}'
        );
        process.stderr.write(
          '[CLOB Client-v2] request error {"body":"<html>cloudflare</html>"}'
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
        'Request failed with config {"headers":{"POLY_SIGNATURE":"sig_live","POLY_API_KEY":"key_live","POLY_PASSPHRASE":"pass_live"}}'
      )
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
      extractClobPlacedOrderId({ orderId: "wins", orderID: "first" })
    ).toBe("first");
  });
});

describe("mapOrderResponseToReceipt", () => {
  it("accepts camelCase orderId when orderID is absent", () => {
    const receipt = mapOrderResponseToReceipt(
      { orderId: "0xcamel", status: "live" },
      BASE_INTENT
    );
    expect(receipt.order_id).toBe("0xcamel");
  });

  it("echoes client_order_id from the intent verbatim", () => {
    const receipt = mapOrderResponseToReceipt(
      { orderID: "0xorder1", status: "live" },
      BASE_INTENT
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
      { orderID: "0xorder2", status: "matched", makingAmount: "4.98473" },
      BASE_INTENT
    );
    expect(receipt.filled_size_usdc).toBeCloseTo(4.98473, 6);
    expect(receipt.status).toBe("filled");
  });

  it("treats SELL takingAmount as decimal USDC dollars (B6)", () => {
    const sellIntent: OrderIntent = { ...BASE_INTENT, side: "SELL" };
    const receipt = mapOrderResponseToReceipt(
      { orderID: "0xorder3", status: "matched", takingAmount: "0.5" },
      sellIntent
    );
    expect(receipt.filled_size_usdc).toBe(0.5);
  });

  it("throws ClobRejectionError when the CLOB response omits orderID", () => {
    expect(() =>
      mapOrderResponseToReceipt(
        { status: "error", errorMsg: "rejected" },
        BASE_INTENT
      )
    ).toThrow(ClobRejectionError);
  });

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
        BASE_INTENT
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ClobRejectionError);
    expect((caught as ClobRejectionError).details.error_code).toBe(
      POLY_CLOB_ERROR_CODES.insufficientAllowance
    );
  });

  it("preserves rawStatus in attributes for debugging", () => {
    const receipt = mapOrderResponseToReceipt(
      { orderID: "0xorder4", status: "live" },
      BASE_INTENT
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
      expect.arrayContaining(["success", "orderID", "errorMsg"])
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
      mapOrderResponseToReceipt({ error: "some upstream refusal", status: 403 }, BASE_INTENT)
    ).toThrow(/clob_error="some upstream refusal"/);
  });

  it("serializes an object-shaped `error` body instead of dropping it", () => {
    const details = classifyClobFailure({
      error: { detail: "upstream said no", code: 42 },
      status: 500,
    });
    expect(details.error_text).toBe(
      '{"detail":"upstream said no","code":42}'
    );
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
      POLY_CLOB_ERROR_CODES.insufficientAllowance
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
        "not enough balance / allowance: the allowance is not enough -> allowance: 0"
      )
    );
    expect(details.error_code).toBe(
      POLY_CLOB_ERROR_CODES.insufficientAllowance
    );
  });

  it("keeps true balance failures classified as insufficient balance", () => {
    const details = classifyClientError(
      new Error(
        "not enough balance / allowance: the balance is not enough -> balance: 702010"
      )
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
      cancelOrder?: ReturnType<typeof vi.fn>;
      getOrder?: ReturnType<typeof vi.fn>;
      getTrades?: ReturnType<typeof vi.fn>;
      getBalanceAllowance?: ReturnType<typeof vi.fn>;
      getTickSize?: ReturnType<typeof vi.fn>;
      getNegRisk?: ReturnType<typeof vi.fn>;
      getFeeRateBps?: ReturnType<typeof vi.fn>;
      getOrderBook?: ReturnType<typeof vi.fn>;
      getOpenOrders?: ReturnType<typeof vi.fn>;
    },
    observability?: { logger?: LoggerPort; metrics?: MetricsPort },
    v2OrderClient?: PolymarketV2OrderClient,
    protocolConfig?: {
      marketProtocolResolver?: { resolve: ReturnType<typeof vi.fn> };
      v2PlacementEnabled?: boolean;
    }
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
      PolymarketClobAdapter.prototype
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
    // @ts-expect-error — test injection
    adapter.marketProtocolResolver = protocolConfig?.marketProtocolResolver;
    // @ts-expect-error — test injection
    adapter.v2PlacementEnabled = protocolConfig?.v2PlacementEnabled;
    return adapter;
  }

  it("getOrder surfaces an SDK HTTP-error object as a thrown read failure, not not_found (bug.5060)", async () => {
    const getOrder = vi
      .fn()
      .mockResolvedValue({ error: "Unauthorized", status: 401 });
    const adapter = makeAdapter({ getOrder });
    await expect(adapter.getOrder("0xorder")).rejects.toThrow(/http_status=401/);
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
      "545523-production-token"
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
      adapter.getCollateralBalanceAllowance("token-4")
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
      adapter.getCollateralBalanceAllowance("token-null")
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
    const adapter = makeAdapter({}, undefined, v2OrderClient);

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
    const adapter = makeAdapter({}, undefined, v2OrderClient);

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
    expect(receipt).toMatchObject({
      order_id: "0xv2sell",
      status: "filled",
      filled_size_usdc: 1,
    });
  });

  it("placeOrder uses market FOK by default (BUY: amount=USDC) and echoes client_order_id (bug.0405)", async () => {
    const placeMarketOrder = vi
      .fn()
      .mockResolvedValue(v2Ok("0xresp", { makingAmount: "1" }));
    const adapter = makeAdapter({}, undefined, v2Client({ placeMarketOrder }));

    const receipt = await adapter.placeOrder({
      ...BASE_INTENT,
      size_usdc: 1,
      limit_price: 0.5,
      side: "BUY",
    });

    // FILL_NEVER_BELOW_FLOOR: BUY market FOK uses the USDC amount with price as cap.
    expect(placeMarketOrder).toHaveBeenCalledOnce();
    expect(placeMarketOrder).toHaveBeenCalledWith({
      assetId: BASE_INTENT.attributes?.token_id,
      amount: 1,
      maxPrice: 0.5,
      orderType: "FOK",
      side: "BUY",
    });
    expect(receipt.order_id).toBe("0xresp");
    expect(receipt.client_order_id).toBe(BASE_INTENT.client_order_id);
    expect(receipt.filled_size_usdc).toBe(1);
  });

  it("placeOrder uses market FOK on SELL (amount=shares) per bug.0405", async () => {
    const placeMarketOrder = vi
      .fn()
      .mockResolvedValue(v2Ok("0xsell", { takingAmount: "1" }));
    const adapter = makeAdapter({}, undefined, v2Client({ placeMarketOrder }));
    await adapter.placeOrder({
      ...BASE_INTENT,
      size_usdc: 1,
      limit_price: 0.5,
      side: "SELL",
    });
    expect(placeMarketOrder).toHaveBeenCalledWith({
      assetId: BASE_INTENT.attributes?.token_id,
      minPrice: 0.5,
      orderType: "FOK",
      shares: 2, // SELL: 1 USDC / 0.5 = 2 shares
      side: "SELL",
    });
  });

  it("placeOrder reads the per-market tick size and takes neg_risk from the order book (B1)", async () => {
    const getTickSize = vi.fn().mockResolvedValue("0.001");
    const getNegRisk = vi.fn();
    const getFeeRateBps = vi.fn();
    const getOrderBook = vi.fn().mockResolvedValue({
      min_order_size: "1",
      tick_size: "0.001",
      neg_risk: true,
    });
    const placeMarketOrder = vi
      .fn()
      .mockResolvedValue(v2Ok("0xresp", { makingAmount: "1" }));
    const { logger, calls } = captureLogger();
    const adapter = makeAdapter(
      { getTickSize, getNegRisk, getFeeRateBps, getOrderBook },
      { logger },
      v2Client({ placeMarketOrder })
    );
    await adapter.placeOrder(BASE_INTENT);
    expect(getTickSize).toHaveBeenCalledWith(BASE_INTENT.attributes?.token_id);
    // Lookups that only fed a log line are gone: the SDK signer reads the
    // market's own neg-risk flag and fee rate when it signs.
    expect(getNegRisk).not.toHaveBeenCalled();
    expect(getFeeRateBps).not.toHaveBeenCalled();
    const ok = calls.find((c) => c.obj.phase === "ok");
    expect(ok?.obj).toMatchObject({ tick_size: "0.001", neg_risk: true });
  });

  it("routes a position-gap v3 BUY exclusively through limit GTC", async () => {
    const placeLimitOrder = vi.fn().mockResolvedValue(
      v2Ok("0xpositiongap", { status: "live" })
    );
    const placeMarketOrder = vi.fn();
    const adapter = makeAdapter(
      {},
      undefined,
      v2Client({ placeLimitOrder, placeMarketOrder })
    );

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

    expect(placeLimitOrder).toHaveBeenCalledOnce();
    expect(placeMarketOrder).not.toHaveBeenCalled();
  });

  // bug.5080 — protocol routing, V2 preflight, kill switch, one signer --------

  const V2_CONDITION = `0x${"ab".repeat(31)}00`;
  const CTF_CONDITION = `0x${"cd".repeat(32)}`;
  const resolverReturning = (
    protocol: "ctf" | "pm_v2" | "fail",
    reason = "lookup_failed"
  ) => ({
    resolve: vi.fn().mockResolvedValue(
      protocol === "fail"
        ? { ok: false, reason, conditionId: V2_CONDITION }
        : { ok: true, protocol, conditionId: V2_CONDITION, source: "clob" }
    ),
  });
  const placedMarket = () =>
    vi.fn().mockResolvedValue(v2Ok("0xplaced", { makingAmount: "1", takingAmount: "2" }));

  it("EXCHANGE_FROM_FILL: a target-fill emitter sets the protocol with zero market lookups", async () => {
    const resolver = resolverReturning("fail");
    const placeMarketOrder = placedMarket();
    const { logger, calls } = captureLogger();
    const adapter = makeAdapter(
      {},
      { logger },
      v2Client({ placeMarketOrder }),
      { marketProtocolResolver: resolver }
    );

    await adapter.placeOrder({
      ...BASE_INTENT,
      attributes: {
        ...BASE_INTENT.attributes,
        // Lower-cased on purpose: the registry matches case-insensitively.
        exchange: POLYGON_POLYMARKET_EXCHANGE_V3.toLowerCase(),
      },
    });

    // A resolver that would fail never blocks an order whose emitter is known.
    expect(resolver.resolve).not.toHaveBeenCalled();
    expect(placeMarketOrder).toHaveBeenCalledOnce();
    expect(calls.find((c) => c.obj.phase === "ok")?.obj).toMatchObject({
      event: "poly.clob.place",
      protocol: "pm_v2",
      protocol_source: "fill",
      exchange: POLYGON_POLYMARKET_EXCHANGE_V3,
    });
  });

  it("EXCHANGE_FROM_FILL: a decided intent.attributes.protocol wins; a throwing resolver is never reached", async () => {
    const resolver = { resolve: vi.fn().mockRejectedValue(new Error("boom")) };
    const placeMarketOrder = placedMarket();
    const { logger, calls } = captureLogger();
    const adapter = makeAdapter(
      {},
      { logger },
      v2Client({ placeMarketOrder }),
      { marketProtocolResolver: resolver }
    );

    await adapter.placeOrder({
      ...BASE_INTENT,
      attributes: { ...BASE_INTENT.attributes, protocol: "pm_v2" },
    });

    expect(resolver.resolve).not.toHaveBeenCalled();
    expect(calls.find((c) => c.obj.phase === "ok")?.obj).toMatchObject({
      protocol: "pm_v2",
      protocol_source: "fill",
      exchange: POLYGON_POLYMARKET_EXCHANGE_V3,
    });
  });

  it("EXCHANGE_FROM_MARKET: a fill-less order resolves by the intent's condition id and logs its exchange", async () => {
    const resolver = resolverReturning("ctf");
    const placeMarketOrder = placedMarket();
    const { logger, calls } = captureLogger();
    const adapter = makeAdapter(
      {
        getOrderBook: vi.fn().mockResolvedValue({
          min_order_size: "1",
          tick_size: "0.01",
          neg_risk: true,
        }),
      },
      { logger },
      v2Client({ placeMarketOrder }),
      { marketProtocolResolver: resolver }
    );

    await adapter.placeOrder({
      ...BASE_INTENT,
      attributes: { ...BASE_INTENT.attributes, condition_id: CTF_CONDITION },
    });

    expect(resolver.resolve).toHaveBeenCalledWith(CTF_CONDITION, {
      tokenId: BASE_INTENT.attributes?.token_id,
    });
    expect(calls.find((c) => c.obj.phase === "ok")?.obj).toMatchObject({
      protocol: "ctf",
      protocol_source: "market",
      // A neg-risk CTF market goes to the neg-risk CTF exchange.
      exchange: POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2,
    });
  });

  it("a position-gap BUY takes its condition id from the market_id suffix when the attribute is absent", async () => {
    const resolver = resolverReturning("pm_v2");
    const adapter = makeAdapter(
      {},
      undefined,
      v2Client({ placeLimitOrder: vi.fn().mockResolvedValue(v2Ok("0xgap", { status: "live" })) }),
      { marketProtocolResolver: resolver }
    );

    await adapter.placeOrder({
      ...BASE_INTENT,
      market_id: `prediction-market:polymarket:${V2_CONDITION}`,
      attributes: { ...BASE_INTENT.attributes, placement: "limit" },
    });

    expect(resolver.resolve).toHaveBeenCalledWith(V2_CONDITION, {
      tokenId: BASE_INTENT.attributes?.token_id,
    });
  });

  it("falls back to the order book's market when the intent carries no condition id", async () => {
    const resolver = resolverReturning("ctf");
    const adapter = makeAdapter(
      {
        getOrderBook: vi.fn().mockResolvedValue({
          min_order_size: "1",
          tick_size: "0.01",
          market: CTF_CONDITION,
        }),
      },
      undefined,
      v2Client({ placeMarketOrder: placedMarket() }),
      { marketProtocolResolver: resolver }
    );

    await adapter.placeOrder(BASE_INTENT);

    expect(resolver.resolve).toHaveBeenCalledWith(CTF_CONDITION, {
      tokenId: BASE_INTENT.attributes?.token_id,
    });
  });

  it("UNKNOWN_PROTOCOL_IS_UNAVAILABLE: an unresolvable fill-less order fails closed before signing", async () => {
    const resolver = resolverReturning("fail", "unknown_version");
    const placeMarketOrder = placedMarket();
    const adapter = makeAdapter({}, undefined, v2Client({ placeMarketOrder }), {
      marketProtocolResolver: resolver,
    });

    await expect(
      adapter.placeOrder({
        ...BASE_INTENT,
        attributes: { ...BASE_INTENT.attributes, condition_id: V2_CONDITION },
      })
    ).rejects.toMatchObject({
      name: "ClobRejectionError",
      details: {
        error_code: POLY_CLOB_ERROR_CODES.protocolUnavailable,
        reason: "unknown_version",
      },
    });
    expect(placeMarketOrder).not.toHaveBeenCalled();
  });

  describe("exits fall back to the token-id layout when the market lookup is unavailable (J1)", () => {
    const CTF_TOKEN = "4242424242424242424242424242424242424242";
    const V2_TOKEN = (
      (1n << 248n) |
      (0xabcdef0123456789n << 120n) |
      (2n << 104n) |
      1n
    ).toString();
    const sellIntent = (token: string) => ({
      ...BASE_INTENT,
      side: "SELL" as const,
      attributes: { token_id: token, condition_id: CTF_CONDITION },
    });

    it("a fill-less SELL still places on a CTF token when the resolver errors (no new dependency)", async () => {
      const resolver = resolverReturning("fail", "lookup_failed");
      const placeMarketOrder = placedMarket();
      const { logger, calls } = captureLogger();
      const adapter = makeAdapter({}, { logger }, v2Client({ placeMarketOrder }), {
        marketProtocolResolver: resolver,
      });

      await expect(adapter.placeOrder(sellIntent(CTF_TOKEN))).resolves.toMatchObject({
        order_id: "0xplaced",
      });

      expect(resolver.resolve).toHaveBeenCalledOnce();
      expect(placeMarketOrder).toHaveBeenCalledOnce();
      expect(calls.find((c) => c.obj.phase === "ok")?.obj).toMatchObject({
        protocol: "ctf",
        protocol_source: "token_layout",
      });
    });

    it("an owner exit does the same, for a CTF and a V2 token, even with the switch off", async () => {
      for (const [token, protocol] of [
        [CTF_TOKEN, "ctf"],
        [V2_TOKEN, "pm_v2"],
      ] as const) {
        const placeMarketOrder = placedMarket();
        const { logger, calls } = captureLogger();
        const adapter = makeAdapter({}, { logger }, v2Client({ placeMarketOrder }), {
          marketProtocolResolver: resolverReturning("fail", "lookup_failed"),
          v2PlacementEnabled: false,
        });
        await adapter.sellPositionAtMarket({
          tokenId: token,
          shares: 5,
          client_order_id: "0xclientid",
        });
        expect(placeMarketOrder).toHaveBeenCalledOnce();
        expect(calls.find((c) => c.obj.phase === "ok")?.obj).toMatchObject({
          protocol,
          protocol_source: "token_layout",
        });
      }
    });

    it("a BUY gets no such fallback: it still fails closed", async () => {
      const placeMarketOrder = placedMarket();
      const adapter = makeAdapter({}, undefined, v2Client({ placeMarketOrder }), {
        marketProtocolResolver: resolverReturning("fail", "lookup_failed"),
      });
      await expect(
        adapter.placeOrder({
          ...sellIntent(CTF_TOKEN),
          side: "BUY",
        })
      ).rejects.toMatchObject({
        details: { error_code: POLY_CLOB_ERROR_CODES.protocolUnavailable },
      });
      expect(placeMarketOrder).not.toHaveBeenCalled();
    });

    it.each(["protocol_mismatch", "unknown_version"])(
      "an exit still fails closed on %s",
      async (reason) => {
        const placeMarketOrder = placedMarket();
        const adapter = makeAdapter({}, undefined, v2Client({ placeMarketOrder }), {
          marketProtocolResolver: resolverReturning("fail", reason),
        });
        await expect(
          adapter.sellPositionAtMarket({
            tokenId: CTF_TOKEN,
            conditionId: CTF_CONDITION,
            shares: 5,
            client_order_id: "0xclientid",
          })
        ).rejects.toMatchObject({
          details: { error_code: POLY_CLOB_ERROR_CODES.protocolUnavailable, reason },
        });
        expect(placeMarketOrder).not.toHaveBeenCalled();
      }
    );
  });

  it("V2_PLACEMENT_SWITCH: a NEW pm_v2 opening order (BUY) is refused before dispatch when the switch is off", async () => {
    const placeMarketOrder = placedMarket();
    const placeLimitOrder = vi.fn();
    const adapter = makeAdapter(
      {},
      undefined,
      v2Client({ placeMarketOrder, placeLimitOrder }),
      { v2PlacementEnabled: false }
    );

    const error = await adapter
      .placeOrder({
        ...BASE_INTENT,
        attributes: {
          ...BASE_INTENT.attributes,
          exchange: POLYGON_POLYMARKET_EXCHANGE_V3,
        },
      })
      .catch((err: unknown) => err);

    expect(error).toMatchObject({
      name: "ClobRejectionError",
      details: {
        error_code: POLY_CLOB_ERROR_CODES.protocolV2PlacementDisabled,
      },
    });
    // Same prefix as a CLOB rejection, so the executor buckets it as `rejected`.
    expect((error as Error).message).toMatch(/CLOB rejected order \(error_code=protocol_v2_placement_disabled/);
    expect(placeMarketOrder).not.toHaveBeenCalled();
    expect(placeLimitOrder).not.toHaveBeenCalled();
  });

  it("V2_PLACEMENT_SWITCH: a pm_v2 SELL (close / SELL-to-close) is never gated, so a held position is never trapped", async () => {
    const placeMarketOrder = placedMarket();
    const adapter = makeAdapter({}, undefined, v2Client({ placeMarketOrder }), {
      v2PlacementEnabled: false,
    });

    await expect(
      adapter.placeOrder({
        ...BASE_INTENT,
        side: "SELL",
        attributes: {
          ...BASE_INTENT.attributes,
          exchange: POLYGON_POLYMARKET_EXCHANGE_V3,
        },
      })
    ).resolves.toMatchObject({ order_id: "0xplaced" });
    expect(placeMarketOrder).toHaveBeenCalledOnce();
  });

  it("V2_PLACEMENT_SWITCH: the switch never touches a CTF order, and defaults to enabled", async () => {
    const off = makeAdapter({}, undefined, v2Client({ placeMarketOrder: placedMarket() }), {
      v2PlacementEnabled: false,
    });
    await expect(
      off.placeOrder({
        ...BASE_INTENT,
        attributes: {
          ...BASE_INTENT.attributes,
          exchange: POLYGON_POLYMARKET_EXCHANGE_V2,
        },
      })
    ).resolves.toMatchObject({ order_id: "0xplaced" });

    const defaulted = makeAdapter(
      {},
      undefined,
      v2Client({ placeMarketOrder: placedMarket() })
    );
    await expect(
      defaulted.placeOrder({
        ...BASE_INTENT,
        attributes: {
          ...BASE_INTENT.attributes,
          exchange: POLYGON_POLYMARKET_EXCHANGE_V3,
        },
      })
    ).resolves.toMatchObject({ order_id: "0xplaced" });
  });

  it("an owner exit resolves by the caller's condition id, then the order book, and is never gated by the switch", async () => {
    const resolver = resolverReturning("pm_v2");
    const placeMarketOrder = placedMarket();
    const { logger, calls } = captureLogger();
    const adapter = makeAdapter(
      {
        getOrderBook: vi.fn().mockResolvedValue({
          min_order_size: "1",
          tick_size: "0.01",
          market: CTF_CONDITION,
        }),
      },
      { logger },
      v2Client({ placeMarketOrder }),
      { marketProtocolResolver: resolver }
    );

    await adapter.sellPositionAtMarket({
      tokenId: "0xtoken",
      conditionId: V2_CONDITION,
      shares: 5,
      client_order_id: "0xclientid",
    });
    expect(resolver.resolve).toHaveBeenLastCalledWith(V2_CONDITION, {
      tokenId: "0xtoken",
    });
    expect(calls.find((c) => c.obj.phase === "ok")?.obj).toMatchObject({
      protocol: "pm_v2",
      exchange: POLYGON_POLYMARKET_EXCHANGE_V3,
    });

    await adapter.sellPositionAtMarket({
      tokenId: "0xtoken",
      shares: 5,
      client_order_id: "0xclientid",
    });
    expect(resolver.resolve).toHaveBeenLastCalledWith(CTF_CONDITION, {
      tokenId: "0xtoken",
    });

    const disabled = makeAdapter({}, undefined, v2Client({ placeMarketOrder }), {
      marketProtocolResolver: resolver,
      v2PlacementEnabled: false,
    });
    placeMarketOrder.mockClear();
    await expect(
      disabled.sellPositionAtMarket({
        tokenId: "0xtoken",
        conditionId: V2_CONDITION,
        shares: 5,
        client_order_id: "0xclientid",
      })
    ).resolves.toMatchObject({ order_id: "0xplaced" });
    expect(placeMarketOrder).toHaveBeenCalledOnce();
  });

  it("ONE_ORDER_SIGNER: without v2OrderClient a placement throws and never re-routes to clob-client-v2", async () => {
    const createAndPostOrder = vi.fn();
    const createAndPostMarketOrder = vi.fn();
    const adapter = makeAdapter({});
    // A legacy signer, if any code path still used it, would be reachable here.
    (adapter as unknown as { client: Record<string, unknown> }).client = {
      ...(adapter as unknown as { client: Record<string, unknown> }).client,
      createAndPostOrder,
      createAndPostMarketOrder,
    };

    await expect(adapter.placeOrder(BASE_INTENT)).rejects.toThrow(
      /no v2OrderClient configured/
    );
    await expect(
      adapter.placeOrder({
        ...BASE_INTENT,
        attributes: { ...BASE_INTENT.attributes, placement: "limit" },
      })
    ).rejects.toThrow(/no v2OrderClient configured/);
    await expect(
      adapter.sellPositionAtMarket({
        tokenId: "0xtoken",
        shares: 5,
        client_order_id: "0xclientid",
      })
    ).rejects.toThrow(/no v2OrderClient configured/);
    expect(createAndPostOrder).not.toHaveBeenCalled();
    expect(createAndPostMarketOrder).not.toHaveBeenCalled();
  });

  describe("V2_BUY_PREFLIGHT_FROM_CLOB", () => {
    const V3 = POLYGON_POLYMARKET_EXCHANGE_V3;
    const v2Intent = {
      market_id: `prediction-market:polymarket:${V2_CONDITION}`,
      attributes: { token_id: "token-v2", exchange: V3 },
    };

    it("reads the ExchangeV3 allowance from the CLOB response it already fetched", async () => {
      const getBalanceAllowance = vi.fn().mockResolvedValue({
        balance: "5000000",
        allowances: {
          [POLYGON_POLYMARKET_EXCHANGE_V2]: "0",
          [V3.toLowerCase()]: "8000000",
        },
      });
      const adapter = makeAdapter({ getBalanceAllowance });

      const result = await adapter.getCollateralBalanceAllowance(
        "token-v2",
        v2Intent
      );

      expect(getBalanceAllowance).toHaveBeenCalledOnce();
      expect(result).toEqual({
        balanceAtomic: 5_000_000n,
        allowanceAtomic: 8_000_000n,
        spender: V3,
        protocol: "pm_v2",
      });
    });

    it("a missing ExchangeV3 key is NOT REPORTED (null), never zero, and logs allowance_unreported with the response keys", async () => {
      const { logger, calls } = captureLogger();
      const adapter = makeAdapter(
        {
          getBalanceAllowance: vi.fn().mockResolvedValue({
            balance: "5000000",
            allowance: "0", // singular, spender unnamed: must not be read as the V3 allowance
            allowances: {
              [POLYGON_POLYMARKET_EXCHANGE_V2]: "9000000",
              [POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2]: "9000000",
            },
          }),
        },
        { logger }
      );

      const result = await adapter.getCollateralBalanceAllowance(
        "token-v2",
        v2Intent
      );

      expect(result.allowanceAtomic).toBeNull();
      expect(result.spender).toBe(V3);
      const unreported = calls.find(
        (c) => c.obj.phase === "allowance_unreported"
      );
      expect(unreported?.obj).toMatchObject({
        event: "poly.clob.collateral_preflight",
        protocol: "pm_v2",
        exchange: V3,
        reason: "exchange_key_missing",
        response_keys: ["balance", "allowance", "allowances"],
        allowance_keys: [
          POLYGON_POLYMARKET_EXCHANGE_V2,
          POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2,
        ],
      });
    });

    it("a MALFORMED ExchangeV3 value fails closed (zero); only a missing key is not reported", async () => {
      const adapter = makeAdapter({
        getBalanceAllowance: vi.fn().mockResolvedValue({
          balance: "5000000",
          allowances: { [V3]: "not-a-number" },
        }),
      });
      const result = await adapter.getCollateralBalanceAllowance(
        "token-v2",
        v2Intent
      );
      expect(result.allowanceAtomic).toBe(0n);
    });

    it("takes the protocol from the decided intent attribute without a lookup", async () => {
      const resolver = resolverReturning("fail");
      const adapter = makeAdapter(
        {
          getBalanceAllowance: vi
            .fn()
            .mockResolvedValue({ balance: "5000000", allowances: {} }),
        },
        undefined,
        undefined,
        { marketProtocolResolver: resolver }
      );
      const result = await adapter.getCollateralBalanceAllowance("token-v2", {
        market_id: "prediction-market:polymarket:anything",
        attributes: { token_id: "token-v2", protocol: "pm_v2" },
      });
      expect(resolver.resolve).not.toHaveBeenCalled();
      expect(result.protocol).toBe("pm_v2");
      expect(result.allowanceAtomic).toBeNull();
    });

    it("an absent allowances map is also not reported, not zero", async () => {
      const adapter = makeAdapter({
        getBalanceAllowance: vi.fn().mockResolvedValue({ balance: "5000000" }),
      });
      const result = await adapter.getCollateralBalanceAllowance(
        "token-v2",
        v2Intent
      );
      expect(result.allowanceAtomic).toBeNull();
    });

    it("a CTF BUY keeps today's fail-closed zero for a missing key", async () => {
      const adapter = makeAdapter({
        getBalanceAllowance: vi
          .fn()
          .mockResolvedValue({ balance: "5000000", allowances: {} }),
      });
      const result = await adapter.getCollateralBalanceAllowance("token-ctf", {
        market_id: `prediction-market:polymarket:${CTF_CONDITION}`,
        attributes: {
          token_id: "token-ctf",
          exchange: POLYGON_POLYMARKET_EXCHANGE_V2,
        },
      });
      expect(result.allowanceAtomic).toBe(0n);
      expect(result.protocol).toBe("ctf");
    });

    it("resolves a fill-less BUY's protocol from the intent's condition id", async () => {
      const resolver = resolverReturning("pm_v2");
      const adapter = makeAdapter(
        {
          getBalanceAllowance: vi
            .fn()
            .mockResolvedValue({ balance: "5000000", allowances: {} }),
        },
        undefined,
        undefined,
        { marketProtocolResolver: resolver }
      );
      const result = await adapter.getCollateralBalanceAllowance("token-v2", {
        market_id: `prediction-market:polymarket:${V2_CONDITION}`,
        attributes: { token_id: "token-v2", condition_id: V2_CONDITION },
      });
      expect(resolver.resolve).toHaveBeenCalledWith(V2_CONDITION, {
        tokenId: "token-v2",
      });
      expect(result.allowanceAtomic).toBeNull();
      expect(result.protocol).toBe("pm_v2");
    });
  });

  it("placeOrder rejects when token_id attribute is missing", async () => {
    const adapter = makeAdapter({});
    await expect(
      adapter.placeOrder({ ...BASE_INTENT, attributes: {} })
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
    const adapter = makeAdapter(
      { cancelOrder: legacyCancel },
      undefined,
      {
        cancelOrder: v2Cancel,
        placeLimitOrder: vi.fn(),
        placeMarketOrder: vi.fn(),
      }
    );

    await adapter.cancelOrder("0xorder");

    expect(v2Cancel).toHaveBeenCalledWith({ orderId: "0xorder" });
    expect(legacyCancel).not.toHaveBeenCalled();
  });

  it("sellPositionAtMarket posts a market SELL using the exact share balance", async () => {
    const placeMarketOrder = vi
      .fn()
      .mockResolvedValue(v2Ok("0xmarket", { takingAmount: "1.25" }));
    const adapter = makeAdapter({}, undefined, v2Client({ placeMarketOrder }));

    const receipt = await adapter.sellPositionAtMarket({
      tokenId: "0xtoken",
      shares: 5,
      client_order_id: "0xclientid",
      orderType: "FAK",
    });

    expect(placeMarketOrder).toHaveBeenCalledOnce();
    expect(placeMarketOrder).toHaveBeenCalledWith({
      assetId: "0xtoken",
      shares: 5,
      side: "SELL",
      orderType: "FAK",
    });
    expect(receipt.order_id).toBe("0xmarket");
    expect(receipt.client_order_id).toBe("0xclientid");
    expect(receipt.filled_size_usdc).toBe(1.25);
  });

  it("sellPositionAtMarket rejects a share balance below the market minimum", async () => {
    const placeMarketOrder = vi.fn();
    const getOrderBook = vi.fn().mockResolvedValue({
      min_order_size: "5",
      tick_size: "0.01",
    });
    const adapter = makeAdapter(
      { getOrderBook },
      undefined,
      v2Client({ placeMarketOrder })
    );

    let caught: unknown;
    try {
      await adapter.sellPositionAtMarket({
        tokenId: "0xtoken",
        shares: 2,
        client_order_id: "0xclientid",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as { code?: string }).code).toBe("BELOW_MARKET_MIN");
    expect(placeMarketOrder).not.toHaveBeenCalled();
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
      ])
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
        "clob_associated_trades"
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

    await expect(adapter.getOrder("0xmatched")).rejects.toThrow(
      FillAccountingPendingError
    );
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
      FillAccountingPendingError
    );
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
    await expect(
      adapter.getOrder("0xinvalid-matched")
    ).rejects.toBeInstanceOf(FillAccountingPendingError);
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
    });
  });

  it("getMarketConstraints omits the market-FOK notional floor for limit-GTC", async () => {
    const adapter = makeAdapter({
      getOrderBook: vi.fn().mockResolvedValue({ min_order_size: "5" }),
      getTickSize: vi.fn().mockResolvedValue("0.01"),
    });

    await expect(
      adapter.getMarketConstraints("0xtoken", "limit")
    ).resolves.toEqual({ minShares: 5, tickSize: 0.01 });
  });

  it("placeOrder rounds limit_price to market tick before submission (bug.5160)", async () => {
    const placeLimitOrder = vi
      .fn()
      .mockResolvedValue(v2Ok("0xrounded", { status: "live" }));
    const adapter = makeAdapter(
      { getTickSize: vi.fn().mockResolvedValue("0.01") },
      undefined,
      v2Client({ placeLimitOrder })
    );

    await adapter.placeOrder({
      ...BASE_INTENT,
      attributes: { ...BASE_INTENT.attributes, placement: "limit" },
      size_usdc: 1,
      limit_price: 0.991000089100001,
      side: "BUY",
    });

    const [request] = placeLimitOrder.mock.calls[0] as [
      { price: number; size: number },
    ];
    expect(request.price).toBe(0.99);
    expect(request.size).toBeCloseTo(1 / 0.99);
  });

  it("placeOrder rejects prices too far outside the market tick grid before hitting CLOB", async () => {
    const placeLimitOrder = vi.fn();
    const adapter = makeAdapter(
      { getTickSize: vi.fn().mockResolvedValue("0.01") },
      undefined,
      v2Client({ placeLimitOrder })
    );

    await expect(
      adapter.placeOrder({
        ...BASE_INTENT,
        attributes: { ...BASE_INTENT.attributes, placement: "limit" },
        limit_price: 0.002,
      })
    ).rejects.toMatchObject({
      details: { error_code: POLY_CLOB_ERROR_CODES.invalidPriceOrTick },
    });
    expect(placeLimitOrder).not.toHaveBeenCalled();
  });

  it("placeOrder throws BELOW_MARKET_MIN on sub-$1 USDC-notional BUY (1-share-min cheap market)", async () => {
    const placeMarketOrder = vi.fn(); // must NOT be called
    // 1-share-min market, price 0.49, size_usdc 1 → shareSize 2.04 ≥ 1
    // (share-min OK), but effectiveUsdc = 2.04 × 0.49 = 1.000 → right at
    // boundary. Use a size that yields $0.9996.
    const getOrderBook = vi.fn().mockResolvedValue({
      min_order_size: "1",
      tick_size: "0.01",
    });
    const adapter = makeAdapter(
      { getOrderBook },
      undefined,
      v2Client({ placeMarketOrder })
    );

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
    expect(placeMarketOrder).not.toHaveBeenCalled();
  });

  it("placeOrder throws a classified BELOW_MARKET_MIN error when shareSize < min_order_size", async () => {
    const placeMarketOrder = vi.fn(); // must NOT be called
    // $1 @ 0.64 → 1.5625 shares, market min 5 shares → rejected
    const getOrderBook = vi.fn().mockResolvedValue({
      min_order_size: "5",
      tick_size: "0.01",
    });
    const adapter = makeAdapter(
      { getOrderBook },
      undefined,
      v2Client({ placeMarketOrder })
    );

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
    expect(placeMarketOrder).not.toHaveBeenCalled();
  });

  it("placeOrder tolerates float-lossy round-trip at the USDC-notional floor (bug.0342 regression)", async () => {
    // size_usdc=1, price=0.09 → shareSize=11.11…, effectiveUsdc=0.9999999999999999.
    // The round-trip loses precision but the intent clears the floor by
    // design; without epsilon tolerance the adapter bounced prod mirror
    // placements.
    const placeMarketOrder = vi
      .fn()
      .mockResolvedValue(v2Ok("0xresp", { makingAmount: "1", takingAmount: "11" }));
    const getOrderBook = vi.fn().mockResolvedValue({
      min_order_size: "5",
      tick_size: "0.01",
    });
    const adapter = makeAdapter(
      { getOrderBook },
      undefined,
      v2Client({ placeMarketOrder })
    );

    await expect(
      adapter.placeOrder({
        ...BASE_INTENT,
        size_usdc: 1,
        limit_price: 0.09,
        side: "BUY",
      })
    ).resolves.toMatchObject({ order_id: "0xresp" });
    expect(placeMarketOrder).toHaveBeenCalled();
  });

  it("placeOrder proceeds when shareSize >= min_order_size", async () => {
    const placeMarketOrder = vi
      .fn()
      .mockResolvedValue(v2Ok("0xresp", { makingAmount: "5", takingAmount: "10" }));
    // $5 @ 0.50 → 10 shares ≥ 5-share min
    const getOrderBook = vi.fn().mockResolvedValue({
      min_order_size: "5",
      tick_size: "0.01",
    });
    const adapter = makeAdapter(
      { getOrderBook },
      undefined,
      v2Client({ placeMarketOrder })
    );

    const receipt = await adapter.placeOrder({
      ...BASE_INTENT,
      size_usdc: 5,
      limit_price: 0.5,
    });

    expect(placeMarketOrder).toHaveBeenCalledOnce();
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
      cancelOrder?: ReturnType<typeof vi.fn>;
      getOrder?: ReturnType<typeof vi.fn>;
      getTickSize?: ReturnType<typeof vi.fn>;
      getNegRisk?: ReturnType<typeof vi.fn>;
      getFeeRateBps?: ReturnType<typeof vi.fn>;
      getOrderBook?: ReturnType<typeof vi.fn>;
      getOpenOrders?: ReturnType<typeof vi.fn>;
    },
    observability: { logger?: LoggerPort; metrics?: MetricsPort } = {},
    v2OrderClient?: PolymarketV2OrderClient
  ) {
    stub.getTickSize ??= vi.fn().mockResolvedValue("0.01");
    stub.getNegRisk ??= vi.fn().mockResolvedValue(false);
    stub.getFeeRateBps ??= vi.fn().mockResolvedValue(0);
    stub.getOrderBook ??= vi
      .fn()
      .mockResolvedValue({ min_order_size: "1", tick_size: "0.01" });
    const adapter = Object.create(
      PolymarketClobAdapter.prototype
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
    const placeMarketOrder = vi
      .fn()
      .mockResolvedValue(v2Ok("0xok", { makingAmount: "1" }));
    const adapter = makeAdapter(
      {},
      { logger, metrics },
      v2Client({ placeMarketOrder })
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
        e.labels.result === "ok"
    );
    expect(okCounters).toHaveLength(1);
    const okDurations = metrics.emissions.filter(
      (e) =>
        e.kind === "duration" &&
        e.name === POLY_CLOB_METRICS.placeDurationMs &&
        e.labels.result === "ok"
    );
    expect(okDurations).toHaveLength(1);
  });

  it("placeOrder classifies success=false response as result=rejected and logs error", async () => {
    const { logger, calls } = makeRecordingLogger();
    const metrics = createRecordingMetrics();
    const placeMarketOrder = vi.fn().mockResolvedValue({
      ok: false,
      code: "rejected",
      message: "fee rate for the market must be 1000",
    });
    const adapter = makeAdapter(
      {},
      { logger, metrics },
      v2Client({ placeMarketOrder })
    );

    await expect(adapter.placeOrder(BASE_INTENT)).rejects.toThrow(
      /CLOB rejected order/
    );

    // Counter labeled result=rejected (not error), carries error_code sub-label
    // so dashboards can split silent rejects by class (bug.0335).
    const rejects = metrics.emissions.filter(
      (e) =>
        e.kind === "counter" &&
        e.name === POLY_CLOB_METRICS.placeTotal &&
        e.labels.result === "rejected"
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
    const placeMarketOrder = vi
      .fn()
      .mockRejectedValue(new Error("ECONNRESET"));
    const adapter = makeAdapter(
      {},
      { logger, metrics },
      v2Client({ placeMarketOrder })
    );

    await expect(adapter.placeOrder(BASE_INTENT)).rejects.toThrow(/ECONNRESET/);

    const errs = metrics.emissions.filter(
      (e) =>
        e.kind === "counter" &&
        e.name === POLY_CLOB_METRICS.placeTotal &&
        e.labels.result === "error"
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
    const axiosErr = Object.assign(new Error("Request failed with status 502"), {
      response: { status: 502 },
    });
    const placeMarketOrder = vi.fn().mockRejectedValue(axiosErr);
    const adapter = makeAdapter(
      {},
      { logger, metrics },
      v2Client({ placeMarketOrder })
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
        .details.error_code
    ).toBe(POLY_CLOB_ERROR_CODES.httpError);
    expect(
      (caught as { details: { http_status?: number } }).details.http_status
    ).toBe(502);
  });

  it("placeOrder reclassifies FOK empty-response rejects as fok_no_match (bug.0405)", async () => {
    const { logger, calls } = makeRecordingLogger();
    const metrics = createRecordingMetrics();
    // Polymarket CLOB returns `{}` (or `{success:false}` with no orderID) when
    // FOK can't fully match. Should bucket as `fok_no_match` so the coordinator
    // can skip cleanly without retry, distinct from real errors.
    const placeMarketOrder = vi
      .fn()
      .mockResolvedValue({ ok: false, code: "", message: "" });
    const adapter = makeAdapter(
      {},
      { logger, metrics },
      v2Client({ placeMarketOrder })
    );

    await expect(adapter.placeOrder(BASE_INTENT)).rejects.toThrow(
      /CLOB rejected order/
    );

    const rejects = metrics.emissions.filter(
      (e) =>
        e.kind === "counter" &&
        e.name === POLY_CLOB_METRICS.placeTotal &&
        e.labels.result === "rejected"
    );
    expect(rejects).toHaveLength(1);
    expect(rejects[0]?.labels.error_code).toBe(
      POLY_CLOB_ERROR_CODES.fokNoMatch
    );
    const errLog = calls.find((c) => c.level === "error");
    expect(errLog?.obj.error_code).toBe(POLY_CLOB_ERROR_CODES.fokNoMatch);
  });

  it("placeOrder reclassifies FOK success-with-zero-fill as fok_no_match (bug.0420)", async () => {
    const { logger, calls } = makeRecordingLogger();
    const metrics = createRecordingMetrics();
    // Observed live 2026-04-29 (PR #1118 follow-up): CLOB can return
    // `{success:true, orderID:"0x..", makingAmount:"0"}` when FOK accepts the
    // order shape but no liquidity matches at limit_price. Without this
    // reclassification the mirror logged outcome=placed for a fill that
    // acquired zero shares.
    const placeMarketOrder = vi
      .fn()
      .mockResolvedValue(v2Ok("0x220cd5d9", { makingAmount: "0" }));
    const adapter = makeAdapter(
      {},
      { logger, metrics },
      v2Client({ placeMarketOrder })
    );

    await expect(adapter.placeOrder(BASE_INTENT)).rejects.toThrow(
      /FOK matched zero shares/
    );

    const rejects = metrics.emissions.filter(
      (e) =>
        e.kind === "counter" &&
        e.name === POLY_CLOB_METRICS.placeTotal &&
        e.labels.result === "rejected"
    );
    expect(rejects).toHaveLength(1);
    expect(rejects[0]?.labels.error_code).toBe(
      POLY_CLOB_ERROR_CODES.fokNoMatch
    );
    const errLog = calls.find((c) => c.level === "error");
    expect(errLog?.obj.error_code).toBe(POLY_CLOB_ERROR_CODES.fokNoMatch);
    expect(errLog?.obj.reason).toBe("fok_zero_fill");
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
        e.labels.result === "error"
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
      calls.filter((c) => c.obj.event === "poly.clob.cancel")
    ).toHaveLength(2);
    const okCounter = metrics.emissions.find(
      (e) =>
        e.kind === "counter" &&
        e.name === POLY_CLOB_METRICS.cancelTotal &&
        e.labels.result === "ok"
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
        e.labels.result === "error"
    );
    expect(errCounter).toBeDefined();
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
        e.labels.result === "ok"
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
        e.labels.result === "not_found"
    );
    expect(nfCounter).toBeDefined();
  });
});
