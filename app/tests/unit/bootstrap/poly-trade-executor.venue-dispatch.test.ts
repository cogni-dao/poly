// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/poly-trade-executor.venue-dispatch.test`
 * Purpose: Prove VENUE_RESOLVED_FROM_ACCOUNT — one executor factory, in one
 *   process, sends a paper account to the paper builder and a live account to
 *   the live builder. Under the deleted `PAPER_ENFORCE_MODE` switch this was
 *   structurally impossible: the venue was a process-wide constant.
 * Scope: Unit. The two builders are detected by which injected dependency they
 *   touch first (`paperVenue.resolveAccount` vs `walletPort.resolve`), so no
 *   CLOB SDK, viem client, or network is loaded.
 *   Also covers `planPaperCloseIntent` — the pure sizing behind the paper
 *   venue's SELL-close — which is the arithmetic a paper twin must share with
 *   live for its exits to mean anything.
 * Invariants:
 *   - venue per account, not per process
 *   - NO_DEFAULT_VENUE: an unresolvable account fails and enters neither builder
 *   - a live account on a deployment with no custody port FAILS; it does not
 *     quietly fall back to simulation
 * Side-effects: none
 * Links: src/bootstrap/capabilities/poly-trade-executor.ts
 * @internal
 */

import type { PolyTraderWalletPort } from "@cogni/poly-wallet";
import type { Logger } from "pino";
import { describe, expect, it, vi } from "vitest";

import {
	createPolyTradeExecutorFactory,
	PolyTradeExecutorError,
	planPaperCloseIntent,
} from "@/bootstrap/capabilities/poly-trade-executor";
import {
	ExecutionVenueUnresolvedError,
	type PaperVenuePort,
} from "@/features/paper-accounts";

const PAPER_ACCOUNT = "acct-paper";
const LIVE_ACCOUNT = "acct-live";
const UNPROVISIONED_ACCOUNT = "acct-nothing";

/** Sentinel thrown from inside the paper builder, so entry is unambiguous. */
const PAPER_BUILDER_REACHED = "paper builder reached";

function silentLogger(): Logger {
	const logger = {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		child: () => logger,
	};
	return logger as unknown as Logger;
}

function harness(
	options: { withWalletPort?: boolean; paperBuildSucceeds?: boolean } = {},
) {
	let paperAccountVenue: "paper" | "live" = "paper";
	const resolveAccount = vi.fn(async () => {
		if (!options.paperBuildSucceeds) throw new Error(PAPER_BUILDER_REACHED);
		return {
			connectionId: "paper-connection-1",
			funderAddress: "0x1111111111111111111111111111111111111111" as const,
			seedUsdc: "1000.00000000",
		};
	});
	const paperVenue = {
		resolveAccount,
		authorizeIntent: vi.fn(async () => ({
			ok: true as const,
			grantId: "grant-1",
		})),
	} satisfies PaperVenuePort;

	// `resolve` returning null is the live builder's first branch, and it throws
	// before any dynamic import — a cheap, unambiguous "the live path ran".
	const resolve = vi.fn(async () => null);
	const walletPort = { resolve } as unknown as PolyTraderWalletPort;

	const resolveExecutionVenue = vi.fn(async (billingAccountId: string) => {
		if (billingAccountId === PAPER_ACCOUNT) return paperAccountVenue;
		if (billingAccountId === LIVE_ACCOUNT) return "live" as const;
		throw new ExecutionVenueUnresolvedError(billingAccountId, "no_connection");
	});

	const factory = createPolyTradeExecutorFactory({
		...(options.withWalletPort === false ? {} : { walletPort }),
		logger: silentLogger(),
		metrics: { incr: () => {}, observe: () => {}, observeDurationMs: () => {} } as never,
		resolveExecutionVenue,
		paperVenue,
	});

	return {
		factory,
		paperVenue,
		resolveAccount,
		resolve,
		resolveExecutionVenue,
		setPaperAccountVenue: (venue: "paper" | "live") => {
			paperAccountVenue = venue;
		},
	};
}

describe("executor venue dispatch (VENUE_RESOLVED_FROM_ACCOUNT)", () => {
	it("checks a changed fence after paper authorization and before venue dispatch", async () => {
		const { factory, paperVenue } = harness({ paperBuildSucceeds: true });
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		paperVenue.authorizeIntent.mockImplementationOnce(async () => {
			await gate;
			return { ok: true as const, grantId: "grant-1" };
		});
		const executor = await factory.getPolyTradeExecutorFor(PAPER_ACCOUNT);
		let enabled = true;
		const fence = vi.fn(() => enabled);
		const intent = {
			provider: "polymarket" as const,
			market_id: "prediction-market:polymarket:1",
			outcome: "YES",
			side: "BUY" as const,
			size_usdc: 1,
			limit_price: 0.5,
			client_order_id: "maker-test",
		};
		const placement = executor.placeIntent(intent, fence);
		enabled = false;
		release();
		await expect(placement).rejects.toMatchObject({ reason: "dispatch_fence" });
		expect(paperVenue.authorizeIntent).toHaveBeenCalledOnce();
		expect(fence).toHaveBeenCalledOnce();
	});

	it("rechecks the live fence after collateral preflight and before venue submission", async () => {
		const { privateKeyToAccount } = await import("viem/accounts");
		const { PolymarketClobAdapter, ClobDispatchFenceError } = await import(
			"@cogni/poly-market-provider/adapters/polymarket"
		);
		const account = privateKeyToAccount(
			"0x0000000000000000000000000000000000000000000000000000000000000001",
		);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let preflightStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			preflightStarted = resolve;
		});
		const preflight = vi
			.spyOn(PolymarketClobAdapter.prototype, "getCollateralBalanceAllowance")
			.mockImplementation(async () => {
				preflightStarted();
				await gate;
				return { balanceAtomic: 1000000000n, allowanceAtomic: 1000000000n };
			});
		const submit = vi.spyOn(PolymarketClobAdapter.prototype, "placeOrder");
		try {
			const walletPort = {
				resolve: vi.fn(async () => ({
					account,
					funderAddress: account.address,
					clobCreds: { key: "key", secret: "secret", passphrase: "pass" },
				})),
				authorizeIntent: vi.fn(async () => ({
					ok: true,
					context: { grantId: "grant" },
				})),
			} as unknown as PolyTraderWalletPort;
			const factory = createPolyTradeExecutorFactory({
				walletPort,
				logger: silentLogger(),
				metrics: { incr: () => {}, observe: () => {}, observeDurationMs: () => {} } as never,
				resolveExecutionVenue: async () => "live",
			});
			const executor = await factory.getPolyTradeExecutorFor(LIVE_ACCOUNT);
			let enabled = true;
			const intent = {
				provider: "polymarket" as const,
				market_id: "prediction-market:polymarket:1",
				outcome: "YES",
				side: "BUY" as const,
				size_usdc: 1,
				limit_price: 0.5,
				client_order_id: "maker-live-test",
				attributes: { token_id: "1" },
			};
			const placement = executor.placeIntent(intent, () => enabled);
			await started;
			enabled = false;
			release();
			await expect(placement).rejects.toMatchObject({
				reason: "dispatch_fence",
			});
			expect(preflight).toHaveBeenCalledOnce();
			expect(submit).not.toHaveBeenCalled();
			submit.mockRejectedValueOnce(new ClobDispatchFenceError());
			await expect(executor.placeIntent(intent, () => true)).rejects.toMatchObject({ name: "PolyTradeExecutorError", reason: "dispatch_fence" });
			const networkError = new Error("network after POST");
			submit.mockRejectedValueOnce(networkError);
			await expect(executor.placeIntent(intent, () => true)).rejects.toBe(networkError);
		} finally {
			preflight.mockRestore();
			submit.mockRestore();
		}
	});

	it("overlaps read-only collateral preflight with authorizeIntent on live BUY and records both stage timings", async () => {
		const { privateKeyToAccount } = await import("viem/accounts");
		const { PolymarketClobAdapter } = await import(
			"@cogni/poly-market-provider/adapters/polymarket"
		);
		const account = privateKeyToAccount(
			"0x0000000000000000000000000000000000000000000000000000000000000001",
		);
		let releaseAuthz!: () => void;
		const authzGate = new Promise<void>((resolve) => {
			releaseAuthz = resolve;
		});
		let collateralStarted!: () => void;
		const collateralStartedPromise = new Promise<void>((resolve) => {
			collateralStarted = resolve;
		});
		let authzResolved = false;
		const preflight = vi
			.spyOn(PolymarketClobAdapter.prototype, "getCollateralBalanceAllowance")
			.mockImplementation(async () => {
				expect(authzResolved).toBe(false);
				collateralStarted();
				return {
					balanceAtomic: 1_000_000_000n,
					allowanceAtomic: 1_000_000_000n,
					spender: account.address,
				};
			});
		const submit = vi
			.spyOn(PolymarketClobAdapter.prototype, "placeOrder")
			.mockResolvedValue({
				order_id: "0xparallel-buy",
				status: "open",
				filled_size_usdc: 0,
				submitted_at: new Date().toISOString(),
				attributes: {},
			});
		try {
			const walletPort = {
				resolve: vi.fn(async () => ({
					account,
					funderAddress: account.address,
					clobCreds: { key: "key", secret: "secret", passphrase: "pass" },
				})),
				authorizeIntent: vi.fn(async () => {
					await authzGate;
					authzResolved = true;
					return { ok: true, context: { grantId: "grant-parallel" } };
				}),
			} as unknown as PolyTraderWalletPort;
			const factory = createPolyTradeExecutorFactory({
				walletPort,
				logger: silentLogger(),
				metrics: { incr: () => {}, observe: () => {}, observeDurationMs: () => {} } as never,
				resolveExecutionVenue: async () => "live",
			});
			const executor = await factory.getPolyTradeExecutorFor(LIVE_ACCOUNT);
			const placement = executor.placeIntent({
				provider: "polymarket",
				market_id: "prediction-market:polymarket:1",
				outcome: "YES",
				side: "BUY",
				size_usdc: 1,
				limit_price: 0.5,
				client_order_id: "maker-live-parallel-buy",
				attributes: { token_id: "tok-parallel" },
			});
			// Proves getCollateralBalanceAllowance started BEFORE authorizeIntent resolved.
			await collateralStartedPromise;
			expect(authzResolved).toBe(false);
			releaseAuthz();
			const receipt = await placement;
			expect(receipt.order_id).toBe("0xparallel-buy");
			const stageMs = receipt.attributes?.stage_ms as Record<string, number>;
			expect(typeof stageMs.authorize_ms).toBe("number");
			expect(typeof stageMs.collateral_ms).toBe("number");
			expect(preflight).toHaveBeenCalledOnce();
			expect(submit).toHaveBeenCalledOnce();
		} finally {
			preflight.mockRestore();
			submit.mockRestore();
		}
	});

	it("preserves authorize_denied precedence and avoids unhandled rejections when concurrent collateral preflight fails", async () => {
		const { privateKeyToAccount } = await import("viem/accounts");
		const { PolymarketClobAdapter } = await import(
			"@cogni/poly-market-provider/adapters/polymarket"
		);
		const account = privateKeyToAccount(
			"0x0000000000000000000000000000000000000000000000000000000000000001",
		);
		const preflight = vi
			.spyOn(PolymarketClobAdapter.prototype, "getCollateralBalanceAllowance")
			.mockRejectedValueOnce(new Error("clob collateral down"));
		const submit = vi.spyOn(PolymarketClobAdapter.prototype, "placeOrder");
		try {
			const walletPort = {
				resolve: vi.fn(async () => ({
					account,
					funderAddress: account.address,
					clobCreds: { key: "key", secret: "secret", passphrase: "pass" },
				})),
				authorizeIntent: vi.fn(async () => {
					await new Promise((resolve) => setTimeout(resolve, 10));
					return { ok: false, reason: "cap_exceeded_daily" };
				}),
			} as unknown as PolyTraderWalletPort;
			const factory = createPolyTradeExecutorFactory({
				walletPort,
				logger: silentLogger(),
				metrics: { incr: () => {}, observe: () => {}, observeDurationMs: () => {} } as never,
				resolveExecutionVenue: async () => "live",
			});
			const executor = await factory.getPolyTradeExecutorFor(LIVE_ACCOUNT);
			await expect(
				executor.placeIntent({
					provider: "polymarket",
					market_id: "prediction-market:polymarket:1",
					outcome: "YES",
					side: "BUY",
					size_usdc: 1,
					limit_price: 0.5,
					client_order_id: "maker-live-authz-wins",
					attributes: { token_id: "tok-authz-wins" },
				}),
			).rejects.toMatchObject({
				name: "PolyTradeExecutorError",
				code: "not_authorized",
				reason: "cap_exceeded_daily",
			});
			expect(preflight).toHaveBeenCalledOnce();
			expect(submit).not.toHaveBeenCalled();
		} finally {
			preflight.mockRestore();
			submit.mockRestore();
		}
	});

	it("does not invoke collateral preflight on live SELL", async () => {
		const { privateKeyToAccount } = await import("viem/accounts");
		const { PolymarketClobAdapter } = await import(
			"@cogni/poly-market-provider/adapters/polymarket"
		);
		const account = privateKeyToAccount(
			"0x0000000000000000000000000000000000000000000000000000000000000001",
		);
		const preflight = vi.spyOn(
			PolymarketClobAdapter.prototype,
			"getCollateralBalanceAllowance",
		);
		const submit = vi
			.spyOn(PolymarketClobAdapter.prototype, "placeOrder")
			.mockResolvedValue({
				order_id: "0xlive-sell",
				status: "open",
				filled_size_usdc: 0,
				submitted_at: new Date().toISOString(),
				attributes: {},
			});
		try {
			const walletPort = {
				resolve: vi.fn(async () => ({
					account,
					funderAddress: account.address,
					clobCreds: { key: "key", secret: "secret", passphrase: "pass" },
				})),
				authorizeIntent: vi.fn(async () => ({
					ok: true,
					context: { grantId: "grant-sell" },
				})),
			} as unknown as PolyTraderWalletPort;
			const factory = createPolyTradeExecutorFactory({
				walletPort,
				logger: silentLogger(),
				metrics: { incr: () => {}, observe: () => {}, observeDurationMs: () => {} } as never,
				resolveExecutionVenue: async () => "live",
			});
			const executor = await factory.getPolyTradeExecutorFor(LIVE_ACCOUNT);
			const receipt = await executor.placeIntent({
				provider: "polymarket",
				market_id: "prediction-market:polymarket:1",
				outcome: "YES",
				side: "SELL",
				size_usdc: 1,
				limit_price: 0.5,
				client_order_id: "maker-live-sell",
				attributes: { token_id: "tok-sell" },
			});
			expect(receipt.order_id).toBe("0xlive-sell");
			expect(preflight).not.toHaveBeenCalled();
			expect(submit).toHaveBeenCalledOnce();
		} finally {
			preflight.mockRestore();
			submit.mockRestore();
		}
	});

	it("rechecks the paper fence at the sidecar POST", async () => {
		const { factory } = harness({ paperBuildSucceeds: true });
		const send = vi.fn();
		vi.stubGlobal("fetch", send);
		try {
			const executor = await factory.getPolyTradeExecutorFor(PAPER_ACCOUNT);
			const fence = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
			await expect(executor.placeIntent({
				provider: "polymarket", market_id: "prediction-market:polymarket:1", outcome: "YES",
				side: "BUY", size_usdc: 1, limit_price: 0.5, client_order_id: "paper-final-fence",
			}, fence)).rejects.toThrow("dispatch_fence");
			expect(fence).toHaveBeenCalledTimes(2);
			expect(send).not.toHaveBeenCalled();
		} finally { vi.unstubAllGlobals(); }
	});

	it("refuses live dispatch when control turns off during metadata", async () => {
		const { PolymarketClobAdapter } = await import(
			"@cogni/poly-market-provider/adapters/polymarket"
		);
		let release!: () => void;
		let started!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const metadataStarted = new Promise<void>((resolve) => { started = resolve; });
		const send = vi.fn();
		const sign = vi.fn();
		const adapter = new PolymarketClobAdapter({
			signer: {} as never,
			creds: { key: "key", secret: "c2VjcmV0", passphrase: "pass" },
			funderAddress: "0x1111111111111111111111111111111111111111",
			fetchImpl: send,
			v2OrderClient: {
				account: { signer: "0x1111111111111111111111111111111111111111" },
				createLimitOrder: sign,
			} as never,
		});
		vi.spyOn(adapter as never, "placementMetadata" as never).mockImplementation(async () => {
			started();
			await gate;
			return { tickSize: "0.01", negRisk: false, feeRateBps: 0, minOrderSize: 1, hits: 0 } as never;
		});
		let enabled = true;
		const placement = adapter.placeOrder({
			provider: "polymarket", market_id: "m", outcome: "YES", side: "BUY",
			size_usdc: 2, limit_price: 0.5, client_order_id: "metadata-fence",
			attributes: { token_id: "1", post_only: true }, dispatch_fence: () => enabled,
		} as never);
		await metadataStarted;
		enabled = false;
		release();
		await expect(placement).rejects.toMatchObject({ details: { error_code: "dispatch_fence" } });
		expect(sign).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
	});

	it("refuses the final live POST when control turns off during signing", async () => {
		const { PolymarketClobAdapter } = await import(
			"@cogni/poly-market-provider/adapters/polymarket"
		);
		let release!: () => void;
		let started!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const signing = new Promise<void>((resolve) => {
			started = resolve;
		});
		const send = vi.fn();
		const adapter = new PolymarketClobAdapter({
			signer: {} as never,
			creds: { key: "key", secret: "c2VjcmV0", passphrase: "pass" },
			funderAddress: "0x1111111111111111111111111111111111111111",
			fetchImpl: send,
			v2OrderClient: {
				account: { signer: "0x1111111111111111111111111111111111111111" },
				createLimitOrder: async () => {
					started();
					await gate;
					return { salt: "1", orderType: "GTC", postOnly: true };
				},
			} as never,
		});
		vi.spyOn(adapter as never, "placementMetadata" as never).mockResolvedValue({
			tickSize: "0.01",
			negRisk: false,
			feeRateBps: 0,
			minOrderSize: 1,
			hits: 0,
		} as never);
		let enabled = true;
		const placement = adapter.placeOrder({
			provider: "polymarket",
			market_id: "m",
			outcome: "YES",
			side: "BUY",
			size_usdc: 2,
			limit_price: 0.5,
			client_order_id: "signing-fence",
			attributes: { token_id: "1", post_only: true },
			dispatch_fence: () => enabled,
		} as never);
		await signing;
		enabled = false;
		release();
		await expect(placement).rejects.toMatchObject({
			details: { error_code: "dispatch_fence" },
		});
		expect(send).not.toHaveBeenCalled();
	});

	it("records only a trusted adapter fence as non-execution for stop recovery", async () => {
		const { startQuoteSession } = await import("@/features/trading/quote-session");
		const { recoverMakerOrders } = await import("@/features/algorithms/market-maker/runtime");
		const { ledgerCountedIntentUsdc } = await import("@/features/trading/ledger-lifecycle");
		for (const refused of [true, false]) {
			const send = vi.fn().mockRejectedValue(new Error("network lost after send"));
			vi.stubGlobal("fetch", send);
			const { factory } = harness({ paperBuildSucceeds: true });
			const executor = await factory.getPolyTradeExecutorFor(PAPER_ACCOUNT);
			let record: Record<string, unknown> | undefined;
			const tenant = { insertPending: async () => "paper", findOpenForMarket: async () => [], recordDecision: async () => {}, marketExposure: async () => [] };
			const ledger = {
				forTenant: () => tenant,
				insertQuotePending: async () => {},
				markError: async (input: Record<string, unknown>) => { record = input; },
				listMakerRecoveryPage: async () => {
					if (!record) throw new Error("no ledger write");
					const row = { client_order_id: record.client_order_id, order_id: null, status: "error", attributes: { size_usdc: 2, non_execution_proof: record.non_execution_proof } };
					return ledgerCountedIntentUsdc(row as never) === 0 ? [] : [row];
				},
			};
			const fence = refused ? vi.fn().mockReturnValueOnce(true).mockReturnValue(false) : () => true;
			const session = startQuoteSession({
				sessionId: "s", tenant: { billing_account_id: PAPER_ACCOUNT, created_by_user_id: "user" },
				targetId: "7e0c3c2e-6a43-5f51-9d3a-0b8f3c1d2e4f", marketId: "prediction-market:polymarket:0xc0ffee",
				conditionId: "0xc0ffee", tokenIds: ["1", "2"], ledger: ledger as never,
				decisionWriter: { write: async () => {} },
				executionMode: "paper",
				venue: { placeOrder: (intent) => executor.placeIntent(intent, fence), cancelOrder: vi.fn(), getOrder: vi.fn() } as never,
				decide: async () => ({ status: "ready", reason: "quoted", quoting: true, signature: "s1", orders: [{ tokenId: "1", level: 0, outcome: "YES", limitPrice: 0.5, shares: 4, sizeUsdc: 2 }], cancellations: [], correlation_id: "s:1", carry: () => ({ lineage: { algorithm_id: "poly.market-maker.two-sided", algorithm_version_id: `sha256:${"b".repeat(64)}`, config_hash: `sha256:${"c".repeat(64)}`, input_snapshot_id: `sha256:${"a".repeat(64)}`, assignment_id: "assignment-1", correlation_id: "s:1" }, inputSnapshot: { input_snapshot_id: `sha256:${"a".repeat(64)}`, algorithm_id: "poly.market-maker.two-sided", input_contract_version: "market-maker-facts-v1", canonical_input: {}, quality: { validation: "validated" } }, runFacts: null }), record: { planner_digest: "d".repeat(40) } }) as never,
				now: () => 1000000, logger: silentLogger() as never,
				setInterval: (() => 0) as never, clearInterval: (() => {}) as never,
			});
			try {
				await session.idle();
				expect(record).toBeDefined();
				if (refused) {
					expect(record?.non_execution_proof).toMatchObject({ source: "pre_dispatch_retirement", reason: "dispatch_fence" });
					expect(send).not.toHaveBeenCalled();
				} else {
					expect(record?.non_execution_proof).toBeUndefined();
					expect(send).toHaveBeenCalledOnce();
				}
				expect(await recoverMakerOrders({ ledger: ledger as never, billingAccountId: PAPER_ACCOUNT, mode: "paper", report: vi.fn(), cancel: vi.fn(), read: vi.fn() })).toBe(refused);
			} finally { vi.unstubAllGlobals(); }
		}
	});

	it("routes a paper account and a live account differently in ONE factory", async () => {
		const { factory, resolveAccount, resolve } = harness();

		await expect(
			factory.getPolyTradeExecutorFor(PAPER_ACCOUNT),
		).rejects.toThrow(PAPER_BUILDER_REACHED);
		// The paper account must not have touched live custody at all.
		expect(resolve).not.toHaveBeenCalled();

		// Same factory instance, same process, different venue.
		await expect(factory.getPolyTradeExecutorFor(LIVE_ACCOUNT)).rejects.toThrow(
			PolyTradeExecutorError,
		);
		expect(resolve).toHaveBeenCalledWith(LIVE_ACCOUNT);
		expect(resolveAccount).toHaveBeenCalledTimes(1);
		expect(resolveAccount).toHaveBeenCalledWith(PAPER_ACCOUNT);
	});

	it("fails an account with no active connection instead of picking a venue", async () => {
		const { factory, resolveAccount, resolve } = harness();

		await expect(
			factory.getPolyTradeExecutorFor(UNPROVISIONED_ACCOUNT),
		).rejects.toBeInstanceOf(ExecutionVenueUnresolvedError);
		expect(resolveAccount).not.toHaveBeenCalled();
		expect(resolve).not.toHaveBeenCalled();
	});

	it("refuses a live account when no custody port is configured", async () => {
		const { factory, resolveAccount } = harness({ withWalletPort: false });

		const err = await factory.getPolyTradeExecutorFor(LIVE_ACCOUNT).then(
			() => null,
			(e: unknown) => e,
		);

		expect(err).toBeInstanceOf(PolyTradeExecutorError);
		expect((err as PolyTradeExecutorError).reason).toBe("no_connection");
		// Critically: it did NOT silently become a paper account.
		expect(resolveAccount).not.toHaveBeenCalled();
	});

	it("re-resolves the venue on every dispatch after a failed build", async () => {
		const { factory, resolveExecutionVenue } = harness();

		await expect(
			factory.getPolyTradeExecutorFor(PAPER_ACCOUNT),
		).rejects.toThrow(PAPER_BUILDER_REACHED);
		await expect(
			factory.getPolyTradeExecutorFor(PAPER_ACCOUNT),
		).rejects.toThrow(PAPER_BUILDER_REACHED);

		// A failed build is not cached (nothing to cache), so the resolver runs
		// again — what matters is that it is asked per account, never once per
		// process.
		expect(resolveExecutionVenue.mock.calls.flat()).toEqual([
			PAPER_ACCOUNT,
			PAPER_ACCOUNT,
		]);
	});

	it("does not reuse a cached paper executor after the account becomes live", async () => {
		const { factory, resolve, resolveAccount, setPaperAccountVenue } = harness({
			paperBuildSucceeds: true,
		});

		const paperExecutor = await factory.getPolyTradeExecutorFor(PAPER_ACCOUNT);
		expect(paperExecutor.billingAccountId).toBe(PAPER_ACCOUNT);
		expect(resolveAccount).toHaveBeenCalledTimes(1);

		setPaperAccountVenue("live");
		await expect(
			factory.getPolyTradeExecutorFor(PAPER_ACCOUNT),
		).rejects.toBeInstanceOf(PolyTradeExecutorError);
		expect(resolve).toHaveBeenCalledWith(PAPER_ACCOUNT);
	});

	it("keeps a ledger-bound paper order on paper after the account becomes live", async () => {
		const { factory, resolve, resolveExecutionVenue, setPaperAccountVenue } =
			harness({ paperBuildSucceeds: true });

		const paperExecutor = await factory.getPolyTradeExecutorForVenue(
			PAPER_ACCOUNT,
			"paper",
		);
		setPaperAccountVenue("live");
		const historicalExecutor = await factory.getPolyTradeExecutorForVenue(
			PAPER_ACCOUNT,
			"paper",
		);

		expect(historicalExecutor).toBe(paperExecutor);
		expect(resolveExecutionVenue).not.toHaveBeenCalled();
		expect(resolve).not.toHaveBeenCalled();
	});

	it("delegates paper cancelOrderWithOutcome to PaperAdapter (204→canceled, 404→not_found) and logs poly.mirror.cancel.tenant (bug.5136)", async () => {
		const logs: Record<string, unknown>[] = [];
		const logger = {
			debug: () => {},
			info: (obj: Record<string, unknown>) => logs.push(obj),
			warn: () => {},
			error: () => {},
			child() {
				return logger;
			},
		} as unknown as Logger;
		const factory = createPolyTradeExecutorFactory({
			logger,
			metrics: { incr: () => {}, observe: () => {}, observeDurationMs: () => {} } as never,
			resolveExecutionVenue: async () => "paper",
			paperSidecarUrl: "http://sidecar:9100",
			paperVenue: {
				resolveAccount: async () => ({
					connectionId: "paper-conn",
					funderAddress: "0x1111111111111111111111111111111111111111",
					seedUsdc: "1000",
				}),
				authorizeIntent: async () => ({ ok: true, grantId: "g1" }),
			},
		});
		const fetchMock = vi.fn().mockImplementation(async (url: string) => {
			if (url.includes("/orders/missing/cancel")) {
				return new Response(null, { status: 404 });
			}
			return new Response(null, { status: 204 });
		});
		vi.stubGlobal("fetch", fetchMock);
		try {
			const executor = await factory.getPolyTradeExecutorFor(PAPER_ACCOUNT);
			await expect(executor.cancelOrderWithOutcome("ord-204")).resolves.toEqual({
				status: "canceled",
			});
			await expect(executor.cancelOrderWithOutcome("missing")).resolves.toEqual({
				status: "not_found",
			});
			expect(
				logs.filter((l) => l.event === "poly.mirror.cancel.tenant"),
			).toEqual([
				expect.objectContaining({
					billing_account_id: PAPER_ACCOUNT,
					order_id: "ord-204",
					execution_mode: "paper",
				}),
				expect.objectContaining({
					billing_account_id: PAPER_ACCOUNT,
					order_id: "missing",
					execution_mode: "paper",
				}),
			]);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("paper SELL-close sizing (planPaperCloseIntent)", () => {
	const params = {
		tokenId: "tok-1",
		max_size_usdc: 100,
		client_order_id: "0xabc" as `0x${string}`,
	};
	const position = {
		conditionId: "0xcond",
		tokenId: "tok-1",
		shares: 100,
		// Marked at 0.50 by the projection.
		currentValueUsdc: 50,
		avgPrice: 0.4,
	};

	it("returns null when the account holds nothing for the token", () => {
		expect(planPaperCloseIntent(params, undefined)).toBeNull();
		expect(planPaperCloseIntent(params, { ...position, shares: 0 })).toBeNull();
	});

	it("caps the notional at the position's value AT THE LIMIT", () => {
		const intent = planPaperCloseIntent(
			{ ...params, limit_price: 0.3 },
			position,
		);
		expect(intent?.side).toBe("SELL");
		expect(intent?.limit_price).toBe(0.3);
		// 100 shares × 0.30 = 30, below the 100 cap.
		expect(intent?.size_usdc).toBe(30);
		expect(intent?.attributes?.token_id).toBe("tok-1");
		expect(intent?.market_id).toBe("prediction-market:polymarket:0xcond");
	});

	it("never exceeds the caller's max notional", () => {
		const intent = planPaperCloseIntent(
			{ ...params, max_size_usdc: 10, limit_price: 0.5 },
			position,
		);
		expect(intent?.size_usdc).toBe(10);
	});

	it("defaults the limit to one cent through the projection's mark", () => {
		const intent = planPaperCloseIntent(params, position);
		// currentValue/shares = 0.50 → 0.49.
		expect(intent?.limit_price).toBeCloseTo(0.49, 8);
	});

	it("floors the default limit at one cent", () => {
		const intent = planPaperCloseIntent(params, {
			...position,
			currentValueUsdc: 0,
		});
		expect(intent?.limit_price).toBe(0.01);
	});
});
