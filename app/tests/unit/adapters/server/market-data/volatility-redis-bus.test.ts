// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type {
	PolyVolatilitySnapshotResponse,
	PredictionVenueQuoteEnvelope,
} from "@cogni/poly-node-contracts";
import { describe, expect, it, vi } from "vitest";
import {
	createVolatilityRedisBus,
	type RedisKvLike,
	type RedisSubLike,
	VOLATILITY_KALSHI_HASH_KEY,
	VOLATILITY_SNAPSHOT_KEY_PREFIX,
	VOLATILITY_VENUE_STREAM_CHANNEL,
} from "@/adapters/server/market-data/volatility-redis-bus";

function makeEnvelope(
	conditionId: string,
	mid: number,
): PredictionVenueQuoteEnvelope {
	return {
		envelopeVersion: "poly.venue-quote.v1",
		venue: "kalshi",
		conditionId,
		venueMarketId: `KX-${conditionId}`,
		status: "live",
		outcomes: ["Yes", "No"],
		mid,
		bestBid: Math.max(0, mid - 0.01),
		bestAsk: Math.min(1, mid + 0.01),
		spreadCents: 2,
		volumeUsd: 100,
		liquidityUsd: null,
		asOfMs: 1_700_000_000_000,
		invertedFromVenue: false,
		matchConfidence: 0.95,
		matchKey: `k:${conditionId}`,
		attribution: {
			label: "Kalshi",
			url: "https://kalshi.com/markets/kxbtc15m",
			jurisdictionScope: "us",
			isExactMarketUrl: true,
		},
		unavailabilityReason: null,
	};
}

describe("volatility-redis-bus", () => {
	it("uses separate KV and subscriber clients, throttles at 4Hz, and prunes stale fields", async () => {
		let nowMs = 10_000;
		const kvStore = new Map<string, string>();
		const kvStrings = new Map<string, string>();
		const kvErrors: (() => void)[] = [];
		const subErrors: (() => void)[] = [];
		let subMsgHandler: ((ch: unknown, msg: unknown) => void) | null = null;
		const kv: RedisKvLike = {
			status: "wait",
			on(ev, fn) {
				if (ev === "error") kvErrors.push(fn as () => void);
			},
			async connect() {
				this.status = "ready";
			},
			async get(k) {
				return kvStrings.get(k) ?? null;
			},
			set: vi.fn(async (k: string, v: string, _mode: "EX", _s: number) => {
				kvStrings.set(k, v);
				return "OK";
			}),
			async hset(_k, f, v) {
				kvStore.set(f, v);
			},
			async hmget(_k, ...fields) {
				return fields.map((f) => kvStore.get(f) ?? null);
			},
			async hkeys() {
				return [...kvStore.keys()];
			},
			async hdel(_k, ...fields) {
				for (const f of fields) kvStore.delete(f);
			},
			expire: vi.fn(async () => 1),
			async publish(ch, msg) {
				expect(ch).toBe(VOLATILITY_VENUE_STREAM_CHANNEL);
				subMsgHandler?.(ch, msg);
			},
			disconnect: vi.fn(),
		};
		const sub: RedisSubLike = {
			status: "wait",
			on(ev, fn) {
				if (ev === "error") subErrors.push(fn as () => void);
				if (ev === "message") subMsgHandler = fn as typeof subMsgHandler;
			},
			async connect() {
				this.status = "ready";
			},
			subscribe: vi.fn(async () => 1),
			unsubscribe: vi.fn(async () => 1),
			disconnect: vi.fn(),
		};

		const bus = createVolatilityRedisBus({
			redisUrl: "redis://localhost:6379",
			now: () => nowMs,
			createKvClient: () => kv,
			createSubClient: () => sub,
		});
		const received: PredictionVenueQuoteEnvelope[] = [];
		const unsub = bus.subscribe((_cid, env) => received.push(env));

		expect(await bus.publishQuote("c1", makeEnvelope("c1", 0.5))).toBe(true);
		expect(await bus.publishQuote("c1", makeEnvelope("c1", 0.55))).toBe(false);
		nowMs += 300;
		expect(await bus.publishQuote("c1", makeEnvelope("c1", 0.6))).toBe(true);
		expect(await bus.publishQuote("c2", makeEnvelope("c2", 0.4))).toBe(true);

		expect(kvErrors.length).toBeGreaterThan(0);
		expect(subErrors.length).toBeGreaterThan(0);
		expect(kv.expire).toHaveBeenCalledWith(VOLATILITY_KALSHI_HASH_KEY, 120);
		// Exactly 3 published messages (c1@0.5, c1@0.6, c2@0.4), zero double-delivery.
		expect(received.length).toBe(3);

		await bus.pruneMissing(new Set(["c1"]));
		expect(kvStore.has("c2")).toBe(false);
		expect((await bus.getQuotes(["c1", "c2"])).has("c1")).toBe(true);
		// Authoritative Redis empty result must not return stale local memory.
		kvStore.clear();
		expect((await bus.getQuotes(["c1"])).size).toBe(0);

		const snap = {
			version: "poly.volatility.v1",
			selectorVersion: "volatility-ranker/v2",
			asOfMs: 1_700_000_000_000,
			status: "ok",
			staleAfterMs: 60_000,
			heroConditionId: "c1",
			challenger: null,
			markets: [{ conditionId: "c1" }],
			universeCounts: { sportsEsports: 1, cryptoShort: 0, eligible: 1 },
			warnings: [],
		} as unknown as PolyVolatilitySnapshotResponse;
		await bus.setCachedSnapshot("volatility-ranker/v2", snap);
		expect(kv.set).toHaveBeenCalledTimes(1);
		expect(kv.set).toHaveBeenCalledWith(
			`${VOLATILITY_SNAPSHOT_KEY_PREFIX}volatility-ranker/v2`,
			JSON.stringify(snap),
			"EX",
			300,
		);
		expect(await bus.getCachedSnapshot("volatility-ranker/v2")).toEqual(snap);
		// Empty and warming snapshots must not overwrite a valid cached snapshot.
		await bus.setCachedSnapshot("volatility-ranker/v2", {
			...snap,
			markets: [],
		});
		await bus.setCachedSnapshot("volatility-ranker/v2", {
			...snap,
			status: "warming",
		});
		expect(kv.set).toHaveBeenCalledTimes(1);
		expect(
			(await bus.getCachedSnapshot("volatility-ranker/v2"))?.markets,
		).toHaveLength(1);
		// Corrupt cached JSON must return null WITHOUT tripping the Redis circuit breaker.
		kvStrings.set(
			`${VOLATILITY_SNAPSHOT_KEY_PREFIX}volatility-ranker/v2`,
			"{not-json",
		);
		expect(await bus.getCachedSnapshot("volatility-ranker/v2")).toBeNull();
		expect(bus.isUsingFallback()).toBe(false);
		// Authoritative Redis miss must return null instead of falling back to stale memorySnapshots.
		kvStrings.delete(`${VOLATILITY_SNAPSHOT_KEY_PREFIX}volatility-ranker/v2`);
		expect(await bus.getCachedSnapshot("volatility-ranker/v2")).toBeNull();
		// close() clears memorySnapshots as well.
		await bus.setCachedSnapshot("volatility-ranker/v2", snap);
		unsub();
		bus.close();
		expect(await bus.getCachedSnapshot("volatility-ranker/v2")).toBeNull();
	});

	it("fails soft to in-memory map when Redis throws", async () => {
		const failingKv: RedisKvLike = {
			status: "wait",
			on() {},
			async connect() {
				throw new Error("redis down");
			},
			async get() {
				throw new Error("redis down");
			},
			async set() {
				throw new Error("redis down");
			},
			async hset() {
				throw new Error("redis down");
			},
			async hmget() {
				throw new Error("redis down");
			},
			async hkeys() {
				return [];
			},
			async hdel() {},
			async expire() {},
			async publish() {},
			disconnect() {},
		};
		const bus = createVolatilityRedisBus({
			redisUrl: "redis://localhost:6379",
			createKvClient: () => failingKv,
			createSubClient: () => ({
				status: "wait",
				on() {},
				async connect() {
					throw new Error("redis down");
				},
				async subscribe() {},
				async unsubscribe() {},
				disconnect() {},
			}),
		});
		const received: string[] = [];
		bus.subscribe((cid) => received.push(cid));
		expect(await bus.publishQuote("c1", makeEnvelope("c1", 0.52))).toBe(true);
		expect(bus.isUsingFallback()).toBe(true);
		expect(received).toEqual(["c1"]);
		expect((await bus.getQuotes(["c1"])).get("c1")?.mid).toBe(0.52);
		bus.close();
	});

	it("handles close() during in-flight connect() without null-deref rejections", async () => {
		let resolveKv!: () => void;
		let resolveSub!: () => void;
		const bus = createVolatilityRedisBus({
			redisUrl: "redis://localhost:6379",
			createKvClient: () => ({
				status: "wait",
				on() {},
				connect: () =>
					new Promise<void>((r) => {
						resolveKv = r;
					}),
				async get() {
					return null;
				},
				async set() {
					return "OK";
				},
				async hset() {},
				async hmget() {
					return [];
				},
				async hkeys() {
					return [];
				},
				async hdel() {},
				async expire() {},
				async publish() {},
				disconnect() {},
			}),
			createSubClient: () => ({
				status: "wait",
				on() {},
				connect: () =>
					new Promise<void>((r) => {
						resolveSub = r;
					}),
				async subscribe() {},
				async unsubscribe() {},
				disconnect() {},
			}),
		});
		bus.subscribe(() => {});
		const pubPromise = bus.publishQuote("c1", makeEnvelope("c1", 0.5));
		bus.close();
		resolveKv();
		resolveSub();
		await expect(pubPromise).resolves.toBe(true);
	});
});
