// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5080 — protocol routing through the live per-tenant executor.
 *
 *  - A fill-driven close forwards the target fill's protocol/exchange (and the
 *    position's condition id) onto the SELL intent; an owner exit passes the
 *    position's condition id to the adapter.
 *  - An unreported ExchangeV3 allowance (null) passes the authorized BUY
 *    placement and reaches the adapter.
 *  - `orderRouting` is handed to the adapter as ONE config; the market-protocol
 *    resolver is a process singleton shared by every tenant's adapter.
 *  - The SDK `Signer` is audited.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
	const adapters: {
		config: Record<string, unknown>;
		placeOrder: ReturnType<typeof vi.fn>;
		getCollateralBalanceAllowance: ReturnType<typeof vi.fn>;
		sellPositionAtMarket: ReturnType<typeof vi.fn>;
	}[] = [];
	const signerSeen: unknown[] = [];
	return { adapters, signerSeen };
});

const COND = `0x${"ab".repeat(32)}`;
const TOKEN = "123456789";
const V3 = "0xe3333700ca9d93003f00f0f71f8515005f6c00aa";
const receipt = {
	order_id: "0xorder",
	client_order_id: "0xcid",
	status: "filled",
	filled_size_usdc: 1,
	submitted_at: "2026-12-04T00:00:00.000Z",
};

vi.mock("@cogni/poly-market-provider/adapters/polymarket", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("@cogni/poly-market-provider/adapters/polymarket")
		>();
	class FakeAdapter {
		placeOrder = vi.fn(async () => receipt);
		getCollateralBalanceAllowance = vi.fn(async () => ({
			balanceAtomic: 100_000_000n,
			allowanceAtomic: null,
			spender: V3,
			protocol: "pm_v2",
		}));
		sellPositionAtMarket = vi.fn(async () => receipt);
		getMarketConstraints = vi.fn(async () => ({ minShares: 1 }));
		cancelOrder = vi.fn();
		getOrder = vi.fn();
		listOpenOrders = vi.fn(async () => []);
		constructor(public config: Record<string, unknown>) {
			h.adapters.push(this);
		}
	}
	class FakeDataApi {
		listAllUserPositions = vi.fn(async () => [
			{
				asset: "123456789",
				size: 10,
				curPrice: 0.5,
				conditionId: `0x${"ab".repeat(32)}`,
				outcome: "YES",
			},
		]);
	}
	return {
		...actual,
		PolymarketClobAdapter: FakeAdapter,
		PolymarketDataApiClient: FakeDataApi,
	};
});
vi.mock("@polymarket/client", () => ({
	createSecureClient: vi.fn(async (options: { signer: unknown }) => {
		h.signerSeen.push(options.signer);
		return {};
	}),
	forkEnvironmentConfig: vi.fn(),
	production: {},
}));
vi.mock("@polymarket/client/viem", () => ({
	signerFrom: () => ({
		getAddress: async () => "0x1111111111111111111111111111111111111111",
		signMessage: async () => "0xsig",
		signTypedData: vi.fn(async () => "0xsig"),
		sendTransaction: vi.fn(async () => ({ hash: "0xtx" })),
	}),
}));
vi.mock("@polymarket/clob-client-v2", () => ({
	SignatureTypeV2: { EOA: 0, POLY_1271: 3 },
}));

import { noopMetrics } from "@cogni/poly-market-provider";
import { createPolyTradeExecutorFactory } from "@/bootstrap/capabilities/poly-trade-executor";
import { resetProcessSingletons } from "@/shared/util/process-singleton";

const FUNDER = "0x2222222222222222222222222222222222222222";

function fakeLogger(): never {
	const log: Record<string, unknown> = {};
	for (const level of ["info", "warn", "error", "debug", "trace", "fatal"]) {
		log[level] = vi.fn();
	}
	log.child = () => log;
	return log as never;
}

function factory(
	orderRouting: { readonly v2PlacementEnabled: boolean } = {
		v2PlacementEnabled: true,
	},
) {
	const walletPort = {
		resolve: vi.fn(async () => ({
			account: { address: "0x3333333333333333333333333333333333333333", type: "local" },
			funderAddress: FUNDER,
			clobCreds: { key: "k", secret: "s", passphrase: "p" },
		})),
		authorizeIntent: vi.fn(async () => ({
			ok: true,
			context: { grantId: "grant-1" },
		})),
		getConnectionSummary: vi.fn(async () => ({
			tradingApprovalsReadyAt: new Date(),
		})),
	};
	return createPolyTradeExecutorFactory({
		walletPort: walletPort as never,
		logger: fakeLogger(),
		metrics: noopMetrics,
		resolveExecutionVenue: async () => "live" as const,
		orderRouting,
	});
}

beforeEach(() => {
	h.adapters.length = 0;
	h.signerSeen.length = 0;
	resetProcessSingletons();
});
afterEach(() => {
	resetProcessSingletons();
});

describe("live executor — protocol routing (bug.5080)", () => {
	it("a fill-driven close stamps the fill's protocol, exchange and the position's condition id on the SELL intent", async () => {
		const executor = await factory().getPolyTradeExecutorForVenue("acct-1", "live");

		await executor.closePosition({
			tokenId: TOKEN,
			max_size_usdc: 5,
			limit_price: 0.5,
			client_order_id: "0xcid",
			protocol: "pm_v2",
			exchange: V3,
		});

		const placed = h.adapters[0]?.placeOrder.mock.calls[0]?.[0] as {
			side: string;
			attributes: Record<string, unknown>;
		};
		expect(placed.side).toBe("SELL");
		expect(placed.attributes).toMatchObject({
			token_id: TOKEN,
			condition_id: COND,
			protocol: "pm_v2",
			exchange: V3,
		});
	});

	it("an owner exit hands the position's condition id to the adapter", async () => {
		const executor = await factory().getPolyTradeExecutorForVenue("acct-1", "live");

		await executor.exitPosition({ tokenId: TOKEN, client_order_id: "0xcid" });

		expect(h.adapters[0]?.sellPositionAtMarket).toHaveBeenCalledWith(
			expect.objectContaining({ tokenId: TOKEN, conditionId: COND, shares: 10 }),
		);
	});

	it("an unreported ExchangeV3 allowance (null) passes the authorized BUY and reaches the adapter", async () => {
		const executor = await factory().getPolyTradeExecutorForVenue("acct-1", "live");
		const intent = {
			provider: "polymarket" as const,
			market_id: `prediction-market:polymarket:${COND}`,
			outcome: "YES",
			side: "BUY" as const,
			size_usdc: 5,
			limit_price: 0.5,
			client_order_id: "0xcid" as `0x${string}`,
			attributes: { token_id: TOKEN, protocol: "pm_v2", exchange: V3 },
		};

		await expect(executor.placeIntent(intent)).resolves.toMatchObject({
			order_id: "0xorder",
		});

		// The preflight names the order so the adapter picks ExchangeV3.
		expect(h.adapters[0]?.getCollateralBalanceAllowance).toHaveBeenCalledWith(
			TOKEN,
			intent,
		);
		expect(h.adapters[0]?.placeOrder).toHaveBeenCalledOnce();
	});

	it("still refuses a BUY when the reported allowance is below the order (and balance is fine)", async () => {
		const executor = await factory().getPolyTradeExecutorForVenue("acct-1", "live");
		h.adapters[0]?.getCollateralBalanceAllowance.mockResolvedValueOnce({
			balanceAtomic: 100_000_000n,
			allowanceAtomic: 0n,
			spender: V3,
			protocol: "pm_v2",
		});

		await expect(
			executor.placeIntent({
				provider: "polymarket",
				market_id: `prediction-market:polymarket:${COND}`,
				outcome: "YES",
				side: "BUY",
				size_usdc: 5,
				limit_price: 0.5,
				client_order_id: "0xcid",
				attributes: { token_id: TOKEN },
			}),
		).rejects.toMatchObject({ reason: "insufficient_allowance" });
		expect(h.adapters[0]?.placeOrder).not.toHaveBeenCalled();
	});
});

describe("live executor — one routing config, one resolver, audited signer (bug.5080)", () => {
	it("hands orderRouting to the adapter as v2PlacementEnabled", async () => {
		await factory({ v2PlacementEnabled: false }).getPolyTradeExecutorForVenue(
			"a",
			"live",
		);
		await factory({ v2PlacementEnabled: true }).getPolyTradeExecutorForVenue(
			"b",
			"live",
		);

		expect(h.adapters[0]?.config.v2PlacementEnabled).toBe(false);
		expect(h.adapters[1]?.config.v2PlacementEnabled).toBe(true);
	});

	it("shares ONE market-protocol resolver across tenants (processSingleton)", async () => {
		const f = factory();
		await f.getPolyTradeExecutorForVenue("a", "live");
		await f.getPolyTradeExecutorForVenue("b", "live");

		const first = h.adapters[0]?.config.marketProtocolResolver;
		expect(first).toBeDefined();
		expect(h.adapters[1]?.config.marketProtocolResolver).toBe(first);
	});

	it("hands the SDK an audited signer", async () => {
		await factory().getPolyTradeExecutorForVenue("a", "live");

		const signer = h.signerSeen[0] as {
			sendTransaction: (request: unknown) => Promise<unknown>;
		};
		// The audit wrapper still delegates: the inner signer's result comes back.
		await expect(
			signer.sendTransaction({
				to: "0x1",
				chainId: 137,
				data: "0x095ea7b3",
			}),
		).resolves.toEqual({ hash: "0xtx" });
	});
});
