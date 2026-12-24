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
});
