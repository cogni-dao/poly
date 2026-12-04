// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/tests/unit/features/wallet-watch/chain-source-every-exchange`
 * Purpose: Prove one per-target subscription watches every Polymarket exchange, and a real ExchangeV3 `OrderFilled` reaches the buffer with the right token, condition and protocol tag.
 * Scope: Fake viem public client + a real `PolymarketDataApiClient` over a fake fetch serving recorded Gamma data; the log is the real Polygon receipt log of tx 0x027cabf6… decoded by viem. No network or database.
 * Invariants: ONE_SUBSCRIPTION_PER_TARGET, FILL_CARRIES_EXCHANGE_AND_PROTOCOL.
 * Side-effects: none
 * Links: bug.5079, story.5033, https://poly.cognidao.org/knowledge/poly-protocol-v2-adoption
 * @internal
 */

import {
	POLYGON_POLYMARKET_EXCHANGE_V2,
	POLYGON_POLYMARKET_EXCHANGE_V3,
	POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2,
	POLYMARKET_ORDER_FILLED_EMITTERS,
	PolymarketDataApiClient,
	polymarketExchangeOrderFilledAbi,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { decodeEventLog, type Log } from "viem";
import { describe, expect, it, vi } from "vitest";

import { createPolymarketChainActivitySource } from "@/features/wallet-watch/polymarket-chain-source";
import { EVENT_NAMES } from "@/shared/observability/events";

import receiptFixture from "./exchange-v3-order-filled.receipt.json";

/** RN1 — `maker` of the BUY log (0x191) in the recorded V3 receipt. */
const RN1 = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea" as const;
const TX = "0x027cabf6a9d3b068626da7d1b1d75b2b5c2410be0ae0a2d1182dccd9af2c0aab";
const BUY_TOKEN_ID =
	"498164598846560470011758241778987293039437251180044681386226210665467478017";
/** Gamma's V2 condition id: bytes31 right-padded to 66 chars. */
const V2_CONDITION_ID =
	"0x0119f37ff0e303450a40b080fdb32cf110000000000000000000000000000000";

type RawFixtureLog = (typeof receiptFixture.logs)[number];

/** Shape viem hands to `onLogs`: decoded `args`, bigint block, numeric index. */
function watchedLog(
	raw: RawFixtureLog,
	overrides: { address?: string } = {},
): Log<bigint, number, false> {
	const decoded = decodeEventLog({
		abi: polymarketExchangeOrderFilledAbi,
		data: raw.data as `0x${string}`,
		topics: raw.topics as [`0x${string}`, ...`0x${string}`[]],
	});
	return {
		...raw,
		address: overrides.address ?? raw.address,
		blockNumber: BigInt(raw.blockNumber),
		transactionIndex: Number(raw.transactionIndex),
		logIndex: Number(raw.logIndex),
		args: decoded.args,
		eventName: "OrderFilled",
	} as unknown as Log<bigint, number, false>;
}

const rn1BuyLog = receiptFixture.logs.find(
	(l) => l.logIndex === "0x191",
) as RawFixtureLog;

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

function makeChain() {
	type WatchConfig = {
		address: readonly string[] | string;
		eventName: string;
		args: { maker: string[] };
		onLogs: (logs: unknown[]) => void;
	};
	const watches: WatchConfig[] = [];
	const unwatch = vi.fn();
	const getLogs = vi.fn();
	const getBlock = vi.fn(async () => ({ timestamp: 1_790_000_000n }));
	return {
		watches,
		unwatch,
		getLogs,
		getBlock,
		client: {
			watchContractEvent: vi.fn((config: WatchConfig) => {
				watches.push(config);
				return unwatch;
			}),
			getLogs,
			getBlock,
		} as never,
	};
}

/** Real client; only the Gamma fetch is faked (recorded V2 market payload). */
function makeDataApi() {
	const fetchImpl = vi.fn(async (url: string) => {
		if (!url.includes("/markets")) throw new Error(`unexpected fetch ${url}`);
		return new Response(JSON.stringify([receiptFixture.gammaMarket]), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	});
	const client = new PolymarketDataApiClient({
		fetch: fetchImpl as unknown as typeof fetch,
	});
	// The positions walk is not under test; the Gamma exact-token path is.
	client.listPositiveValueUserPositions = vi.fn(async () => []);
	return { client, fetchImpl };
}

function build(
	overrides: {
		heartbeatIntervalMs?: number;
		logger?: ReturnType<typeof makeLogger>;
	} = {},
) {
	const chain = makeChain();
	const dataApi = makeDataApi();
	const metrics = { incr: vi.fn(), observeDurationMs: vi.fn() };
	const source = createPolymarketChainActivitySource({
		publicClient: chain.client,
		client: dataApi.client,
		wallet: RN1,
		logger: (overrides.logger ?? makeLogger()) as never,
		metrics: metrics as never,
		heartbeatIntervalMs: overrides.heartbeatIntervalMs ?? 0,
	});
	return { chain, dataApi, metrics, source };
}

describe("polymarket chain source — one subscription watches every exchange", () => {
	it("opens exactly one watchContractEvent over every registry emitter, with the maker filter", () => {
		const { chain, source } = build();

		expect(chain.watches).toHaveLength(1);
		const [watch] = chain.watches;
		expect(watch?.eventName).toBe("OrderFilled");
		expect(watch?.args).toEqual({ maker: [RN1] });
		expect([...((watch?.address ?? []) as string[])].sort()).toEqual(
			[
				POLYGON_POLYMARKET_EXCHANGE_V2,
				POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2,
				POLYGON_POLYMARKET_EXCHANGE_V3,
			].sort(),
		);
		expect(watch?.address).toEqual([...POLYMARKET_ORDER_FILLED_EMITTERS]);
		// No getLogs polling: the push subscription is the only chain read path.
		expect(chain.getLogs).not.toHaveBeenCalled();
		source.stop();
		expect(chain.unwatch).toHaveBeenCalledTimes(1);
	});

	it("delivers a real ExchangeV3 fill with the V2 token, padded condition id and protocol tag", async () => {
		const { chain, dataApi, source } = build();
		const woke = new Promise<void>((resolve) => source.subscribeWake(resolve));

		chain.watches[0]?.onLogs([watchedLog(rn1BuyLog)]);
		await woke;
		const { fills } = await source.fetchSince();

		expect(fills).toHaveLength(1);
		const fill = fills[0];
		expect(fill).toMatchObject({
			fill_id: `chain:${TX}:401:BUY`,
			source: "chain",
			market_id: `prediction-market:polymarket:${V2_CONDITION_ID}`,
			outcome: "SAW",
			side: "BUY",
			price: 0.48,
			size_usdc: 2.4,
			attributes: {
				asset: BUY_TOKEN_ID,
				condition_id: V2_CONDITION_ID,
				transaction_hash: TX,
				exchange: POLYGON_POLYMARKET_EXCHANGE_V3.toLowerCase(),
				protocol: "pm_v2",
			},
		});
		expect(V2_CONDITION_ID).toHaveLength(66);
		expect(fill?.attributes?.condition_id).toHaveLength(66);
		// RPC budget: no per-fill call beyond the one memoized getBlock.
		expect(chain.getBlock).toHaveBeenCalledTimes(1);
		expect(chain.getLogs).not.toHaveBeenCalled();
		// The only network read is the exact-token Gamma lookup for the new V2 id.
		expect(dataApi.fetchImpl).toHaveBeenCalledTimes(1);
		expect(String(dataApi.fetchImpl.mock.calls[0]?.[0])).toContain(
			`clob_token_ids=${BUY_TOKEN_ID}`,
		);
		source.stop();
	});

	it("tags the same decoded fill ctf when a CTF exchange emitted it", async () => {
		const { chain, source } = build();
		const woke = new Promise<void>((resolve) => source.subscribeWake(resolve));

		chain.watches[0]?.onLogs([
			watchedLog(rn1BuyLog, {
				address: POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2.toUpperCase().replace(
					"0X",
					"0x",
				),
			}),
		]);
		await woke;
		const { fills } = await source.fetchSince();

		expect(fills[0]?.attributes).toMatchObject({
			exchange: POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2.toLowerCase(),
			protocol: "ctf",
		});
		source.stop();
	});

	it("skips an emitter outside the registry instead of defaulting a protocol", async () => {
		const logger = makeLogger();
		const { chain, metrics, source } = build({ logger });

		chain.watches[0]?.onLogs([
			watchedLog(rn1BuyLog, {
				address: "0x1111111111111111111111111111111111111111",
			}),
		]);
		await vi.waitFor(() =>
			expect(metrics.incr).toHaveBeenCalledWith(
				"poly_mirror_chain_skip_total",
				{ reason: "unknown_exchange" },
			),
		);
		expect(logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({ phase: "unknown_exchange" }),
			expect.stringContaining("outside the protocol registry"),
		);
		expect((await source.fetchSince()).fills).toEqual([]);
		source.stop();
	});

	it("reports subscriptions: 1 in the started line and every heartbeat", async () => {
		const logger = makeLogger();
		const { source } = build({ heartbeatIntervalMs: 5, logger });

		expect(logger.info).toHaveBeenCalledWith(
			expect.objectContaining({
				event: EVENT_NAMES.POLY_WALLET_WATCH_CHAIN_STARTED,
				subscriptions: 1,
			}),
			expect.any(String),
		);
		await vi.waitFor(() =>
			expect(logger.info).toHaveBeenCalledWith(
				expect.objectContaining({
					event: EVENT_NAMES.POLY_WALLET_WATCH_WS_HEARTBEAT,
					subscriptions: 1,
				}),
				expect.any(String),
			),
		);
		source.stop();
	});
});
