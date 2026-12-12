// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

import type { OrderIntent, OrderReceipt } from "@cogni/poly-market-provider";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PolyTradeExecutorFactoryDeps } from "@/bootstrap/capabilities/poly-trade-executor";
import {
	createPolyTradeExecutorFactory,
	evaluateClobCollateralPreflight,
	requiredBuyCollateralAtomic,
} from "@/bootstrap/capabilities/poly-trade-executor";
import { placementNonExecutionProof } from "@/features/trading/clob-executor";

describe("requiredBuyCollateralAtomic", () => {
	it("reserves 10% above the visible BUY intent", () => {
		expect(requiredBuyCollateralAtomic(5)).toBe(5_500_000n);
	});

	it("rounds fractional atomic units up", () => {
		expect(requiredBuyCollateralAtomic(0.0000011)).toBe(2n);
	});

	it("returns zero for invalid or non-positive input", () => {
		expect(requiredBuyCollateralAtomic(0)).toBe(0n);
		expect(requiredBuyCollateralAtomic(Number.NaN)).toBe(0n);
	});
});

describe("evaluateClobCollateralPreflight", () => {
	it("rejects balance before allowance", () => {
		expect(
			evaluateClobCollateralPreflight({
				requiredAtomic: 5_500_000n,
				balanceAtomic: 702_010n,
				allowanceAtomic: 0n,
			}),
		).toBe("insufficient_balance");
	});

	it("rejects an insufficient applicable allowance", () => {
		expect(
			evaluateClobCollateralPreflight({
				requiredAtomic: 5_500_000n,
				balanceAtomic: 6_000_000n,
				allowanceAtomic: 0n,
			}),
		).toBe("insufficient_allowance");
	});

	it("accepts only when both are sufficient", () => {
		expect(
			evaluateClobCollateralPreflight({
				requiredAtomic: 5_500_000n,
				balanceAtomic: 6_000_000n,
				allowanceAtomic: 6_000_000n,
			}),
		).toBeNull();
	});
});

const seams = vi.hoisted(() => ({
	authorize: vi.fn(),
	collateral: vi.fn(),
	place: vi.fn(),
}));
vi.mock("@polymarket/client", () => ({
	createSecureClient: async () => ({}),
	forkEnvironmentConfig: vi.fn(),
	production: {},
}));
vi.mock("@polymarket/client/viem", () => ({ signerFrom: () => ({}) }));
vi.mock("@polymarket/clob-client-v2", () => ({
	SignatureTypeV2: { EOA: 0, POLY_1271: 3 },
}));
vi.mock(
	"@cogni/poly-market-provider/adapters/polymarket",
	async (original) => ({
		...(await original<
			typeof import("@cogni/poly-market-provider/adapters/polymarket")
		>()),
		PolymarketClobAdapter: class {
			placeOrder = seams.place;
			getCollateralBalanceAllowance = seams.collateral;
			getMarketConstraints = vi.fn();
			getOrder = vi.fn();
		},
	}),
);
vi.mock("@cogni/poly-market-provider/adapters/paper", () => ({
	PaperAdapter: class {
		placeOrder = seams.place;
		getOrder = vi.fn();
		cancelOrder = vi.fn();
		listOpenOrders = vi.fn();
	},
}));
const intent: OrderIntent = {
	provider: "polymarket",
	market_id: "prediction-market:polymarket:condition",
	outcome: "Yes",
	side: "BUY",
	size_usdc: 2,
	limit_price: 0.4,
	client_order_id: "0xabc",
	attributes: { token_id: "1001", placement: "limit" },
};
async function executor(venue: "live" | "paper" = "live") {
	const logger = {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		child() {
			return this;
		},
	};
	const deps = {
		logger,
		metrics: { incr: vi.fn(), observeDurationMs: vi.fn() },
		resolveExecutionVenue: async () => venue,
		walletPort: {
			resolve: async () => ({
				account: { address: "0x0000000000000000000000000000000000000001" },
				funderAddress: "0x0000000000000000000000000000000000000001",
				clobCreds: { key: "", secret: "", passphrase: "" },
			}),
			authorizeIntent: seams.authorize,
		},
		paperVenue: {
			resolveAccount: async () => ({
				funderAddress: "0x0000000000000000000000000000000000000001",
				connectionId: "paper-1",
				seedUsdc: "100",
			}),
			authorizeIntent: seams.authorize,
		},
	} as unknown as PolyTradeExecutorFactoryDeps;
	return createPolyTradeExecutorFactory(deps).getPolyTradeExecutorFor("tenant");
}
beforeEach(() => {
	vi.clearAllMocks();
	seams.authorize.mockResolvedValue({
		ok: true,
		context: { grantId: "grant" },
		grantId: "grant",
	});
	seams.collateral.mockResolvedValue({
		balanceAtomic: 100_000_000n,
		allowanceAtomic: 100_000_000n,
	});
	seams.place.mockImplementation(
		async (i: OrderIntent): Promise<OrderReceipt> => ({
			order_id: "venue-1",
			client_order_id: i.client_order_id,
			status: "open",
			filled_size_usdc: 0,
			submitted_at: new Date(0).toISOString(),
		}),
	);
});
describe("placement phase evidence at the tenant executor", () => {
	it.each(["authorize", "collateral"] as const)(
		"proves a failed %s await was never dispatched and allows retry",
		async (phase) => {
			const e = await executor();
			const original = new Error(`${phase} network failure`, {
				cause: "original diagnostic",
			});
			seams[phase].mockRejectedValueOnce(original);
			const error = await e
				.placeIntent(intent)
				.catch((error: unknown) => error);
			expect(seams.place).not.toHaveBeenCalled();
			expect(error).toMatchObject({
				message: original.message,
				cause: original,
			});
			expect(
				placementNonExecutionProof(error, new Date(0).toISOString()),
			).toMatchObject({ source: "pre_dispatch_retirement" });
			await expect(e.placeIntent(intent)).resolves.toMatchObject({
				order_id: "venue-1",
			});
			expect(seams.place).toHaveBeenCalledTimes(1);
			expect(seams.authorize).toHaveBeenCalledTimes(2);
		},
	);
	it("proves a paper authorization read failure before entering its venue", async () => {
		const e = await executor("paper");
		const original = new Error("paper grant read failed");
		seams.authorize.mockRejectedValueOnce(original);
		const error = await e.placeIntent(intent).catch((error: unknown) => error);
		expect(error).toMatchObject({ cause: original });
		expect(
			placementNonExecutionProof(error, new Date(0).toISOString())?.source,
		).toBe("pre_dispatch_retirement");
	});
	it("keeps delayed placement transport failure outside pre-dispatch proof", async () => {
		const e = await executor();
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered = () => {};
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const original = new Error("delayed placement outcome unknown");
		seams.place.mockImplementationOnce(async () => {
			entered();
			await gate;
			throw original;
		});
		const pending = e.placeIntent(intent).catch((error: unknown) => error);
		await started;
		expect(seams.place).toHaveBeenCalledTimes(1);
		release();
		const error = await pending;
		expect(error).toBe(original);
		expect(
			placementNonExecutionProof(error, new Date(0).toISOString()),
		).toBeUndefined();
	});
	it.each(["live", "paper"] as const)(
		"does not retire after dispatch in %s mode",
		async (venue) => {
			const e = await executor(venue);
			const message = "unknown signing or transport failure";
			const original = new Error(message);
			seams.place.mockRejectedValueOnce(original);
			const error = await e
				.placeIntent(intent)
				.catch((error: unknown) => error);
			expect(error).toBe(original);
			expect(
				placementNonExecutionProof(error, new Date(0).toISOString()),
			).toBeUndefined();
		},
	);
});

// Exercise the real quote caller and shared reservation predicate with the real
// tenant executor; only the venue/authority IO and persistence ports are fakes.
describe("quote retry through the tenant executor", () => {
	it.each(["preflight", "unknown placement"] as const)(
		"keeps truthful slot ownership after %s failure",
		async (phase) => {
			const { startQuoteSession } = await import(
				"@/features/trading/quote-session"
			);
			const { isLedgerRestingOrder } = await import(
				"@/features/trading/ledger-lifecycle"
			);
			const { AlreadyRestingError } = await import(
				"@/features/trading/order-ledger.types"
			);
			type Ledger = import("@/features/trading/order-ledger.types").OrderLedger;
			type Row = import("@/features/trading/order-ledger.types").LedgerRow;
			const e = await executor();
			let now = 1_000_000;
			const rows: Row[] = [];
			const errors: Parameters<Ledger["markError"]>[0][] = [];
			const insert = vi.fn(async ({ intent: i }: { intent: OrderIntent }) => {
				if (rows.some(isLedgerRestingOrder))
					throw new AlreadyRestingError("tenant", "target", intent.market_id);
				rows.push({
					client_order_id: i.client_order_id,
					order_id: null,
					status: "pending",
					mode: "live",
					attributes: { ...i.attributes },
					executed_shares: 0,
				} as Row);
				return "live" as const;
			});
			const ledger = {
				forTenant: () => ({
					insertPending: insert,
					findOpenForMarket: async () => [],
					marketExposure: async () => [],
					recordDecision: async () => {},
				}),
				markError: async (input: Parameters<Ledger["markError"]>[0]) => {
					errors.push(input);
					const row = rows.find(
						(r) => r.client_order_id === input.client_order_id,
					);
					if (row) {
						row.status = "error";
						row.attributes = {
							...row.attributes,
							...(input.non_execution_proof
								? { non_execution_proof: input.non_execution_proof }
								: {}),
						};
					}
				},
				markOrderId: async () => {},
			} as unknown as Ledger;
			const failure = new Error("network read failed");
			if (phase === "preflight")
				seams.collateral.mockRejectedValueOnce(failure);
			else seams.place.mockRejectedValueOnce(failure);
			const session = startQuoteSession({
				logger: {
					debug: vi.fn(),
					info: vi.fn(),
					warn: vi.fn(),
					error: vi.fn(),
					child() {
						return this;
					},
				},
				sessionId: "preflight-retry",
				tenant: { billing_account_id: "tenant", created_by_user_id: "user" },
				targetId: "target",
				marketId: intent.market_id,
				conditionId: "condition",
				tokenIds: ["1001"],
				ledger,
				venue: {
					placeOrder: e.placeIntent,
					cancelOrder: async () => ({ status: "unconfirmed" }),
					getOrder: async () => ({ status: "not_found" }),
				},
				decide: async (input) => ({
					status: "ready",
					reason: "quoted",
					quoting: true,
					signature: input.trigger.reason,
					orders: [
						{
							tokenId: "1001",
							level: 0,
							outcome: "Yes",
							limitPrice: 0.4,
							shares: 5,
							sizeUsdc: 2,
						},
					],
					cancellations: [],
					lineage: {
						algorithm_id: "poly.market-maker.two-sided",
						algorithm_version_id: "version",
						config_hash: "config",
						input_snapshot_id: "snapshot",
						assignment_id: "assignment",
						correlation_id: "correlation",
					},
					inputSnapshot: {
						input_snapshot_id: "snapshot",
						algorithm_id: "poly.market-maker.two-sided",
						input_contract_version: "market-maker-facts-v1",
						canonical_input: {},
						quality: { validation: "validated" },
					},
					record: {},
				}),
				now: () => now,
				setInterval: (() => 0) as unknown as typeof globalThis.setInterval,
				clearInterval: (() => {}) as unknown as typeof globalThis.clearInterval,
			});
			await session.idle();
			expect(errors).toHaveLength(1);
			expect(errors[0]?.non_execution_proof?.source).toBe(
				phase === "preflight" ? "pre_dispatch_retirement" : undefined,
			);
			expect(rows.filter(isLedgerRestingOrder)).toHaveLength(
				phase === "preflight" ? 0 : 1,
			);
			now += 6_000;
			session.wake({ reason: "valid_retry", observedAtMs: now });
			await session.idle();
			expect(insert).toHaveBeenCalledTimes(2);
			expect(seams.place).toHaveBeenCalledTimes(1);
			expect(rows).toHaveLength(phase === "preflight" ? 2 : 1);
			expect(session.ownOrders()).toHaveLength(phase === "preflight" ? 1 : 0);
		},
	);
});
