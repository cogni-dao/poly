// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/tests/unit/features/wallet-watch/chain-source-exchanges`
 * Purpose: Prove the chain source subscribes to EVERY exchange in `POLYMARKET_ORDERFILLED_EXCHANGES` and that a log delivered by the ExchangeV3 subscription reaches the fill buffer (bug.5079).
 * Scope: Fake chain subscription + Data API client; no network or database.
 * Invariants: ALL_EXCHANGES_SUBSCRIBED, EXCHANGE_V3_IS_WATCHED.
 * Side-effects: none
 * Links: bug.5079
 * @internal
 */

import {
	POLYGON_POLYMARKET_EXCHANGE_V3,
	POLYMARKET_ORDERFILLED_EXCHANGES,
	type PolymarketDataApiClient,
	polymarketExchangeOrderFilledAbi,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { decodeEventLog } from "viem";
import { describe, expect, it, vi } from "vitest";

import {
	createPolymarketChainActivitySource,
	decodeOrderFilledForTarget,
} from "@/features/wallet-watch/polymarket-chain-source";

const WALLET = "0x5005d16a84ceefa912d4e380cd32e7ff827875ea" as const;
const TOKEN_ID = "686203923426123";

const position = {
	asset: TOKEN_ID,
	conditionId: `0x${"cd".repeat(32)}`,
	outcome: "Yes",
	endDate: "2027-01-01T00:00:00Z",
	title: "A vs B",
	slug: "a-v-b",
};

type Subscription = {
	address: string;
	args: { maker: string[] };
	onLogs: (logs: unknown[]) => void;
};

function build() {
	const subscriptions: Subscription[] = [];
	const logger = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		child: vi.fn(() => logger),
	};
	const source = createPolymarketChainActivitySource({
		publicClient: {
			watchContractEvent: vi.fn((config: Subscription) => {
				subscriptions.push(config);
				return () => undefined;
			}),
			getBlock: vi.fn(async () => ({ timestamp: 1_790_000_000n })),
		} as never,
		client: {
			listPositiveValueUserPositions: vi.fn(async () => [position]),
			resolveTokenMetadata: vi.fn(async () => null),
		} as unknown as PolymarketDataApiClient,
		wallet: WALLET,
		logger: logger as never,
		metrics: { incr: vi.fn(), observeDurationMs: vi.fn() } as never,
		heartbeatIntervalMs: 0,
	});
	return { source, subscriptions };
}

function orderFilledLog() {
	return {
		removed: false,
		transactionHash: `0x${"02".repeat(32)}`,
		logIndex: 0x191,
		blockNumber: 300n,
		args: {
			maker: WALLET,
			side: 0,
			tokenId: BigInt(TOKEN_ID),
			makerAmountFilled: 2_000_000n,
			takerAmountFilled: 5_000_000n,
		},
	};
}

describe("polymarket chain source — exchange coverage (bug.5079)", () => {
	it("decodes a real ExchangeV3 receipt log (tx 0x027cab…, log 0x191) with the existing decoder", () => {
		const topics = [
			"0xd543adfd945773f1a62f74f0ee55a5e3b9b1a28262980ba90b1a89f2ea84d8ee",
			"0x2483c98d29937b1d4f41c08e25d55932700708b86b83cf44b9c4b3e0d55f74bd",
			"0x0000000000000000000000002005d16a84ceefa912d4e380cd32e7ff827875ea",
			"0x000000000000000000000000e3333700ca9d93003f00f0f71f8515005f6c00aa",
		] as const;
		const data =
			"0x00000000000000000000000000000000000000000000000000000000000000000119f37ff0e303450a40b080fdb32cf1100000000000000000000000000000010000000000000000000000000000000000000000000000000000000000249f0000000000000000000000000000000000000000000000000000000000004c4b40000000000000000000000000000000000000000000000000000000000000f3c000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";
		const decodedEvent = decodeEventLog({
			abi: polymarketExchangeOrderFilledAbi,
			topics: [...topics] as [`0x${string}`, ...`0x${string}`[]],
			data,
		});
		const rn1 = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea" as const;
		const decoded = decodeOrderFilledForTarget(
			{
				args: decodedEvent.args,
				transactionHash:
					"0x027cabf6a9d3b068626da7d1b1d75b2b5c2410be0ae0a2d1182dccd9af2c0aab",
				logIndex: 0x191,
			} as never,
			rn1,
		);
		expect(decoded).not.toBeNull();
		expect(decoded?.side).toBe("BUY");
		expect(decoded?.logIndex).toBe(0x191);
	});

	it("lists ExchangeV3 alongside the V2 pair, with unique addresses", () => {
		const addresses = POLYMARKET_ORDERFILLED_EXCHANGES.map((c) =>
			c.address.toLowerCase(),
		);
		expect(addresses).toContain(POLYGON_POLYMARKET_EXCHANGE_V3.toLowerCase());
		expect(POLYGON_POLYMARKET_EXCHANGE_V3.toLowerCase()).toBe(
			"0xe3333700ca9d93003f00f0f71f8515005f6c00aa",
		);
		expect(new Set(addresses).size).toBe(addresses.length);
	});

	it("subscribes to every exchange in the list, filtered to the target as maker", () => {
		const { source, subscriptions } = build();
		expect(subscriptions.map((s) => s.address).sort()).toEqual(
			POLYMARKET_ORDERFILLED_EXCHANGES.map((c) => c.address).sort(),
		);
		for (const s of subscriptions) {
			expect(s.args).toEqual({ maker: [WALLET] });
		}
		source.stop();
	});

	it("delivers a log from the ExchangeV3 subscription into the buffer", async () => {
		const { source, subscriptions } = build();
		const v3 = subscriptions.find(
			(s) => s.address === POLYGON_POLYMARKET_EXCHANGE_V3,
		);
		expect(v3).toBeDefined();
		await new Promise((resolve) => setTimeout(resolve, 10));
		v3?.onLogs([orderFilledLog()]);
		await vi.waitFor(async () => {
			const { fills } = await source.fetchSince();
			expect(fills).toHaveLength(1);
			expect(fills[0]).toMatchObject({
				target_wallet: WALLET,
				side: "BUY",
				price: 0.4,
			});
		});
		source.stop();
	});
});
