// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/tests/unit/features/wallet-watch/chain-source-positions-callback`
 * Purpose: Prove the chain source feeds the injected positions callback exactly once per successful walk, stamps walk-start capture time, stays silent after stop(), swallows a throwing consumer, and marks wall-clock fills.
 * Scope: Fake chain subscription + Data API client; no network or database.
 * Invariants: POSITIONS_WALK_FEEDS_ONE_CALLBACK, WALLCLOCK_FILL_IS_MARKED.
 * Side-effects: none
 * Links: bug.5074
 * @internal
 */

import {
	POLYGON_POLYMARKET_EXCHANGE_V2,
	type PolymarketDataApiClient,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createPolymarketChainActivitySource } from "@/features/wallet-watch/polymarket-chain-source";

const TOKEN_ID = "686203923426123";
const CONDITION_ID = `0x${"cd".repeat(32)}`;

const position = {
	asset: TOKEN_ID,
	conditionId: CONDITION_ID,
	outcome: "Yes",
	endDate: "2027-01-01T00:00:00Z",
	title: "A vs B",
	slug: "a-v-b",
};

function makeLogger() {
	const logger = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		child: vi.fn(() => logger),
	};
	return logger;
}

function makePublicClient(getBlock: () => Promise<{ timestamp: bigint }>) {
	const subscriptions: Array<{ onLogs: (logs: unknown[]) => void }> = [];
	return {
		subscriptions,
		client: {
			watchContractEvent: vi.fn(
				(config: { onLogs: (logs: unknown[]) => void }) => {
					subscriptions.push(config);
					return () => undefined;
				},
			),
			getBlock: vi.fn(getBlock),
		} as never,
	};
}

function orderFilledLog(wallet: string) {
	return {
		removed: false,
		address: POLYGON_POLYMARKET_EXCHANGE_V2,
		transactionHash: `0x${"34".repeat(32)}`,
		logIndex: 2,
		blockNumber: 200n,
		args: {
			maker: wallet,
			side: 0,
			tokenId: BigInt(TOKEN_ID),
			makerAmountFilled: 2_000_000n,
			takerAmountFilled: 5_000_000n,
		},
	};
}

function build(args: {
	wallet: `0x${string}`;
	walk: () => Promise<unknown[]>;
	onPositionsRefreshed?: (s: {
		positions: unknown[];
		captured_ms: number;
	}) => void;
	getBlock?: () => Promise<{ timestamp: bigint }>;
	logger?: ReturnType<typeof makeLogger>;
}) {
	const chain = makePublicClient(
		args.getBlock ?? (async () => ({ timestamp: 1_790_000_000n })),
	);
	const logger = args.logger ?? makeLogger();
	const source = createPolymarketChainActivitySource({
		publicClient: chain.client,
		client: {
			listPositiveValueUserPositions: vi.fn(args.walk),
			resolveTokenMetadata: vi.fn(async () => null),
		} as unknown as PolymarketDataApiClient,
		wallet: args.wallet,
		logger: logger as never,
		metrics: { incr: vi.fn(), observeDurationMs: vi.fn() } as never,
		heartbeatIntervalMs: 0,
		...(args.onPositionsRefreshed
			? { onPositionsRefreshed: args.onPositionsRefreshed as never }
			: {}),
	});
	return { source, chain, logger };
}

afterEach(() => {
	vi.useRealTimers();
});

describe("polymarket chain source — positions callback (bug.5074)", () => {
	it("calls back once per successful walk with the walk START time and its rows", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(1_000_000);
		let finish!: (rows: unknown[]) => void;
		const onPositionsRefreshed = vi.fn();
		const { source } = build({
			wallet: "0x5005d16a84ceefa912d4e380cd32e7ff827875ea",
			walk: () =>
				new Promise<unknown[]>((resolve) => {
					finish = resolve;
				}),
			onPositionsRefreshed,
		});
		// The cold-start walk began at t=1_000_000; the walk resolves 4s later.
		vi.setSystemTime(1_004_000);
		finish([position]);
		await vi.waitFor(() =>
			expect(onPositionsRefreshed).toHaveBeenCalledTimes(1),
		);
		expect(onPositionsRefreshed).toHaveBeenCalledWith({
			positions: [position],
			captured_ms: 1_000_000,
		});
		source.stop();
	});

	it("does not call back when the walk fails", async () => {
		const onPositionsRefreshed = vi.fn();
		const logger = makeLogger();
		const { source } = build({
			wallet: "0x6005d16a84ceefa912d4e380cd32e7ff827875ea",
			walk: async () => {
				throw new Error("429 cooldown");
			},
			onPositionsRefreshed,
			logger,
		});
		await vi.waitFor(() =>
			expect(logger.warn).toHaveBeenCalledWith(
				expect.objectContaining({ phase: "metadata_refresh_failed" }),
				expect.any(String),
			),
		);
		expect(onPositionsRefreshed).not.toHaveBeenCalled();
		source.stop();
	});

	it("delivers nothing after stop()", async () => {
		let finish!: (rows: unknown[]) => void;
		const onPositionsRefreshed = vi.fn();
		const walkStarted = vi.fn();
		const { source } = build({
			wallet: "0x7005d16a84ceefa912d4e380cd32e7ff827875ea",
			walk: () => {
				walkStarted();
				return new Promise<unknown[]>((resolve) => {
					finish = resolve;
				});
			},
			onPositionsRefreshed,
		});
		await vi.waitFor(() => expect(walkStarted).toHaveBeenCalled());
		source.stop();
		finish([position]);
		// Let the resolved walk run its continuation.
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(onPositionsRefreshed).not.toHaveBeenCalled();
	});

	it("swallows a throwing consumer and keeps the source working", async () => {
		const logger = makeLogger();
		const onPositionsRefreshed = vi.fn(() => {
			throw new Error("consumer blew up");
		});
		const wallet = "0x8005d16a84ceefa912d4e380cd32e7ff827875ea";
		const { source, chain } = build({
			wallet,
			walk: async () => [position],
			onPositionsRefreshed,
			logger,
		});
		await vi.waitFor(() =>
			expect(logger.warn).toHaveBeenCalledWith(
				expect.objectContaining({
					phase: "positions_refreshed_callback_threw",
					err: "consumer blew up",
				}),
				expect.any(String),
			),
		);
		chain.subscriptions[0]?.onLogs([orderFilledLog(wallet)]);
		await vi.waitFor(async () =>
			expect((await source.fetchSince()).fills.length).toBe(1),
		);
		source.stop();
	});

	it("marks a fill whose block time fell back to wall clock, and only that fill", async () => {
		const wallet = "0x9005d16a84ceefa912d4e380cd32e7ff827875ea";
		const failing = build({
			wallet,
			walk: async () => [position],
			getBlock: async () => {
				throw new Error("rpc down");
			},
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		failing.chain.subscriptions[0]?.onLogs([orderFilledLog(wallet)]);
		await vi.waitFor(async () => {
			const { fills } = await failing.source.fetchSince();
			expect(fills).toHaveLength(1);
			expect(fills[0]?.attributes).toMatchObject({
				observed_at_source: "wallclock",
				block_number: "200",
				log_index: 2,
			});
		});
		failing.source.stop();

		const otherWallet = "0xa005d16a84ceefa912d4e380cd32e7ff827875ea";
		const healthy = build({
			wallet: otherWallet,
			walk: async () => [position],
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		healthy.chain.subscriptions[0]?.onLogs([orderFilledLog(otherWallet)]);
		await vi.waitFor(async () => {
			const { fills } = await healthy.source.fetchSince();
			expect(fills).toHaveLength(1);
			expect(fills[0]?.attributes).not.toHaveProperty("observed_at_source");
		});
		healthy.source.stop();
	});
});
