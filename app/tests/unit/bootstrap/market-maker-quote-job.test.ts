// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { LoggerPort } from "@cogni/poly-market-provider";
import { describe, expect, it, vi } from "vitest";
import {
	type MarketMakerQuoteJobDeps,
	startMarketMakerQuoteJob,
} from "@/bootstrap/jobs/market-maker-quote.job";
import { DEFAULT_MARKET_MAKER_CONFIG } from "@/features/algorithms/market-maker";
import type { QuoteSessionHandle } from "@/features/trading";

const sessionHolder = vi.hoisted(() => ({
	current: null as QuoteSessionHandle | null,
}));

vi.mock("@/features/trading", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/features/trading")>();
	return {
		...actual,
		startQuoteSession: vi.fn(() => {
			if (!sessionHolder.current) {
				throw new Error("expected mocked QuoteSessionHandle");
			}
			return sessionHolder.current;
		}),
	};
});

function createFakeLogger(): LoggerPort {
	const logger: LoggerPort = {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		child: () => logger,
	};
	return logger;
}

describe("startMarketMakerQuoteJob (bug.5294)", () => {
	it("forwards stopReason from the underlying QuoteSessionHandle (null when omitted)", () => {
		const start = (session: QuoteSessionHandle) => {
			sessionHolder.current = session;
			return startMarketMakerQuoteJob({
				assignment: {
					assignmentId: "assign-1",
					billingAccountId: "2aa53f4c-0000-4000-8000-000000000001",
					createdByUserId: "user-1",
					conditionId: "0xabc",
					tokens: [
						{ tokenId: "tok-a", outcome: "Yes" },
						{ tokenId: "tok-b", outcome: "No" },
					],
					config: DEFAULT_MARKET_MAKER_CONFIG,
				},
				facts: {
					current: () => null,
					subscribe: () => () => {},
					stop: () => {},
				},
				ledger: {} as MarketMakerQuoteJobDeps["ledger"],
				decisionWriter: {} as MarketMakerQuoteJobDeps["decisionWriter"],
				venue: {} as MarketMakerQuoteJobDeps["venue"],
				executionMode: "paper",
				implementationRevision: "a".repeat(40),
				plannerDigest: "b".repeat(40),
				logger: createFakeLogger(),
			});
		};
		const baseSession: QuoteSessionHandle = {
			wake: () => {},
			state: () => "stopped",
			ownOrders: () => [],
			holdings: () => ({
				state: "stopped",
				ownedOrders: 0,
				placingOrders: 0,
				unsettledOrders: 0,
				recentFills: 0,
				lastDecision: null,
			}),
			idle: async () => {},
			firstBatchPending: () => false,
			stop: async () => {},
		};

		expect(
			start({
				...baseSession,
				stopReason: () => "paper_feed_gap_unknown",
			}).stopReason?.(),
		).toBe("paper_feed_gap_unknown");
		expect(
			start({
				...baseSession,
				stopReason: () => null,
			}).stopReason?.(),
		).toBeNull();
		expect(start(baseSession).stopReason?.()).toBeNull();
	});

	it("passes with_lots and with_sell_retirements when sellStrictTpCapGuard is true standalone (story.5069)", async () => {
		const baseSession: QuoteSessionHandle = {
			wake: () => {},
			state: () => "stopped",
			ownOrders: () => [],
			holdings: () => ({
				state: "stopped",
				ownedOrders: 0,
				placingOrders: 0,
				unsettledOrders: 0,
				recentFills: 0,
				lastDecision: null,
			}),
			idle: async () => {},
			firstBatchPending: () => false,
			stop: async () => {},
		};
		const { startQuoteSession } = await import("@/features/trading");
		const startQuoteSessionMock = vi.mocked(startQuoteSession);

		const runWith = async (
			config: MarketMakerQuoteJobDeps["assignment"]["config"],
			useBatchRead: boolean,
		) => {
			startQuoteSessionMock.mockClear();
			sessionHolder.current = baseSession;
			const readMakerMarketExposure = vi.fn(async () => []);
			const marketExposure = vi.fn(async () => []);
			const ledger = useBatchRead
				? ({
						readMakerMarketExposure,
					} as unknown as MarketMakerQuoteJobDeps["ledger"])
				: ({
						forTenant: () => ({ marketExposure }),
					} as unknown as MarketMakerQuoteJobDeps["ledger"]);
			startMarketMakerQuoteJob({
				assignment: {
					assignmentId: "assign-strict",
					billingAccountId: "2aa53f4c-0000-4000-8000-000000000001",
					createdByUserId: "user-1",
					conditionId: "0xabc",
					tokens: [
						{ tokenId: "tok-a", outcome: "Yes" },
						{ tokenId: "tok-b", outcome: "No" },
					],
					config,
				},
				facts: {
					current: () => null,
					subscribe: () => () => {},
					stop: () => {},
				},
				ledger,
				decisionWriter: {} as MarketMakerQuoteJobDeps["decisionWriter"],
				venue: {} as MarketMakerQuoteJobDeps["venue"],
				executionMode: "paper",
				implementationRevision: "a".repeat(40),
				plannerDigest: "b".repeat(40),
				logger: createFakeLogger(),
			});
			const call = startQuoteSessionMock.mock.calls[0]?.[0];
			await call?.refreshAccount?.();
			return { readMakerMarketExposure, marketExposure };
		};

		const strictConfig: MarketMakerQuoteJobDeps["assignment"]["config"] = {
			...DEFAULT_MARKET_MAKER_CONFIG,
			engineVersion: "v3",
			sellUnwindEnabled: true,
			sellStrictTpCapGuard: true,
			netExposureCap: false,
		};
		delete (strictConfig as { hedgeCapBasis?: string }).hedgeCapBasis;

		const batchStrict = await runWith(strictConfig, true);
		expect(batchStrict.readMakerMarketExposure).toHaveBeenCalledWith({
			billing_account_id: "2aa53f4c-0000-4000-8000-000000000001",
			created_by_user_id: "user-1",
			market_id: "prediction-market:polymarket:0xabc",
			with_lots: true,
			with_sell_retirements: true,
		});

		const tenantStrict = await runWith(strictConfig, false);
		expect(tenantStrict.marketExposure).toHaveBeenCalledWith(
			"prediction-market:polymarket:0xabc",
			{ with_lots: true, with_sell_retirements: true },
		);

		const offConfig: MarketMakerQuoteJobDeps["assignment"]["config"] = {
			...DEFAULT_MARKET_MAKER_CONFIG,
			engineVersion: "v3",
			sellUnwindEnabled: true,
			netExposureCap: false,
		};
		delete (offConfig as { hedgeCapBasis?: string }).hedgeCapBasis;

		const batchOff = await runWith(offConfig, true);
		expect(batchOff.readMakerMarketExposure).toHaveBeenCalledWith({
			billing_account_id: "2aa53f4c-0000-4000-8000-000000000001",
			created_by_user_id: "user-1",
			market_id: "prediction-market:polymarket:0xabc",
		});

		const tenantOff = await runWith(offConfig, false);
		expect(tenantOff.marketExposure).toHaveBeenCalledWith(
			"prediction-market:polymarket:0xabc",
		);
	});
});
