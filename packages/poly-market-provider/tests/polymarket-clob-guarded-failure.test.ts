// SPDX-License-Identifier: LicenseRef-PolyProprietary
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * bug.5246 — a guarded `POST /order` that comes back non-2xx must log the
 * venue's own code, status and text on `poly.clob.place`, while control flow
 * stays ambiguous (plain Error, result "error"; slot release is bug.5170).
 */

import { describe, expect, it, vi } from "vitest";
import {
	ClobRejectionError,
	PolymarketClobAdapter,
	type PolymarketV2OrderClient,
} from "../src/adapters/polymarket/polymarket.clob.adapter.js";
import type { OrderIntent } from "../src/domain/order.js";
import {
	type LoggerPort,
	noopLogger,
	noopMetrics,
} from "../src/port/observability.port.js";

const INTENT: OrderIntent = {
	provider: "polymarket",
	market_id: "prediction-market:polymarket:0xabc",
	outcome: "YES",
	side: "BUY",
	size_usdc: 2,
	limit_price: 0.4,
	client_order_id: "0xclientid",
	attributes: { token_id: "7132104567...token", placement: "limit" },
	dispatch_signal: new AbortController().signal,
};

type LogCall = { level: string; obj: Record<string, unknown>; msg?: string };

function makeAdapter(fetchImpl: (url: string, init: RequestInit) => unknown) {
	const calls: LogCall[] = [];
	const logger: LoggerPort = {
		...noopLogger,
		error: (obj, msg) => calls.push({ level: "error", obj, msg }),
		child: () => logger,
	};
	const v2OrderClient = {
		account: { signer: "0x2222222222222222222222222222222222222222" },
		createLimitOrder: vi.fn().mockResolvedValue({
			builder: "0x0",
			expiration: "0",
			maker: "0x1",
			makerAmount: "2000000",
			metadata: "0x0",
			salt: "123",
			side: "BUY",
			signature: "0xsig",
			signatureType: 0,
			signer: "0x2",
			takerAmount: "5000000",
			timestamp: "1",
			tokenId: "7132104567",
			orderType: "GTC",
			postOnly: true,
		}),
		placeLimitOrder: vi.fn(),
		placeMarketOrder: vi.fn(),
	} as unknown as PolymarketV2OrderClient;
	const stub = {
		getTickSize: vi.fn().mockResolvedValue("0.01"),
		getNegRisk: vi.fn().mockResolvedValue(false),
		getFeeRateBps: vi.fn().mockResolvedValue(0),
		getOrderBook: vi
			.fn()
			.mockResolvedValue({ min_order_size: "1", tick_size: "0.01" }),
	};
	const adapter = Object.create(
		PolymarketClobAdapter.prototype,
	) as PolymarketClobAdapter;
	const inject = adapter as unknown as Record<string, unknown>;
	inject.provider = "polymarket";
	inject.client = stub;
	inject.funderAddress = "0x1111111111111111111111111111111111111111";
	inject.chainId = 137;
	inject.log = logger;
	inject.metrics = noopMetrics;
	inject.v2OrderClient = v2OrderClient;
	inject.dispatchConfig = {
		creds: {
			key: "k",
			secret: Buffer.from("secret").toString("base64"),
			passphrase: "p",
		},
		fetchImpl,
	};
	return { adapter, calls };
}

const json = (status: number, body: unknown) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => body,
});

async function place(fetchImpl: (u: string, i: RequestInit) => unknown) {
	const { adapter, calls } = makeAdapter(fetchImpl);
	const err = await adapter.placeOrder(INTENT).then(
		() => null,
		(e: unknown) => e,
	);
	const line = calls.find((c) => c.obj.event === "poly.clob.place");
	return { err, line };
}

describe("guarded placement HTTP failure (bug.5246)", () => {
	it("logs the venue code, status and text; stays an ambiguous plain error", async () => {
		const { err, line } = await place(async () =>
			json(400, { error: "invalid tick size" }),
		);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(ClobRejectionError);
		expect((err as Error).message).toBe("Guarded order HTTP failure (400)");
		expect(line?.obj).toMatchObject({
			phase: "error",
			error_code: "invalid_price_or_tick",
			http_status: 400,
			response_keys: ["error"],
			error_text: "invalid tick size",
		});
	});

	it("logs a post-only cross as taker_refused but does not convert the error", async () => {
		const { err, line } = await place(async () =>
			json(400, { error: "invalid post-only order: order crosses book" }),
		);
		expect(err).not.toBeInstanceOf(ClobRejectionError);
		expect(line?.obj).toMatchObject({
			phase: "error",
			error_code: "taker_refused",
			http_status: 400,
		});
	});

	it("keeps the status of a non-JSON edge block", async () => {
		const { err, line } = await place(async () => ({
			ok: false,
			status: 403,
			json: async () => {
				throw new SyntaxError("Unexpected token <");
			},
		}));
		expect(err).not.toBeInstanceOf(ClobRejectionError);
		expect(line?.obj).toMatchObject({
			phase: "error",
			error_code: "http_error",
			http_status: 403,
			reason: "unparseable_body",
		});
	});

	it("leaves a network failure and a 2xx with a bad body ambiguous and statusless", async () => {
		const net = await place(async () => {
			throw new Error("ECONNRESET");
		});
		expect(net.line?.obj.http_status).toBeUndefined();
		expect(net.line?.obj.error_code).toBe("unknown");
		const bad = await place(async () => ({
			ok: true,
			status: 200,
			json: async () => {
				throw new SyntaxError("Unexpected end of JSON input");
			},
		}));
		expect(bad.err).toBeInstanceOf(SyntaxError);
		expect(bad.line?.obj.http_status).toBeUndefined();
		expect(bad.line?.obj.error_code).toBe("unknown");
	});
});
