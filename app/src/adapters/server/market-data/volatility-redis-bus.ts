// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/volatility-redis-bus`
 * Purpose: Redis hash + Pub/Sub fan-out bus for multi-venue `/volatility`
 *   quotes with fail-soft in-memory fallback (`REDIS_IS_STREAM_PLANE`).
 * Scope: Server-side stream adapter. Uses two SEPARATE `ioredis` clients
 *   (never `duplicate()`, which drops error listeners) with
 *   `enableOfflineQueue: false` and `commandTimeout: 1000` so Redis outages
 *   fail immediately into in-memory state instead of stalling requests.
 * Invariants:
 *   - REDIS_IS_STREAM_PLANE: Redis errors degrade gracefully to in-memory Map/Set
 *     and retry lazily after 30s. Never throws on read/publish.
 *   - ZERO_SECRET_LOGS: never emits Redis URL credentials or native stacks.
 * Side-effects: lazy Redis TCP connections, hash/PubSub operations, timers.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/task.1791071344
 * @public
 */

import type {
	PolyVolatilitySnapshotResponse,
	PredictionVenueQuoteEnvelope,
} from "@cogni/poly-node-contracts";
import Redis from "ioredis";

export const VOLATILITY_KALSHI_HASH_KEY = "poly:volatility:kalshi:quotes:v1";
export const VOLATILITY_VENUE_STREAM_CHANNEL =
	"poly:volatility:venue-stream:v1";
export const VOLATILITY_SNAPSHOT_KEY_PREFIX = "poly:volatility:snapshot:v1:";
const HASH_TTL_SECONDS = 120;
const SNAPSHOT_TTL_SECONDS = 300;
const REDIS_RETRY_COOLDOWN_MS = 30_000;
const PUBLISH_THROTTLE_MS = 250; // 4 Hz max per conditionId

export type VenueEnvelopeListener = (
	conditionId: string,
	envelope: PredictionVenueQuoteEnvelope,
) => void;

export interface RedisKvLike {
	status?: string;
	on(event: string, listener: (...args: unknown[]) => void): unknown;
	connect(): Promise<void>;
	get(key: string): Promise<string | null>;
	set(
		key: string,
		value: string,
		mode: "EX",
		seconds: number,
	): Promise<unknown>;
	hset(key: string, field: string, value: string): Promise<unknown>;
	hmget(key: string, ...fields: string[]): Promise<(string | null)[]>;
	hkeys(key: string): Promise<string[]>;
	hdel(key: string, ...fields: string[]): Promise<unknown>;
	expire(key: string, seconds: number): Promise<unknown>;
	publish(channel: string, message: string): Promise<unknown>;
	disconnect(): void;
}

export interface RedisSubLike {
	status?: string;
	on(event: string, listener: (...args: unknown[]) => void): unknown;
	connect(): Promise<void>;
	subscribe(channel: string): Promise<unknown>;
	unsubscribe(channel: string): Promise<unknown>;
	disconnect(): void;
}

export interface VolatilityRedisBusConfig {
	readonly redisUrl?: string | null;
	readonly now?: () => number;
	readonly publishThrottleMs?: number;
	readonly createKvClient?: (url: string) => RedisKvLike;
	readonly createSubClient?: (url: string) => RedisSubLike;
}

function defaultCreateClient(url: string): Redis {
	const client = new Redis(url, {
		lazyConnect: true,
		enableOfflineQueue: false,
		commandTimeout: 1_000,
		maxRetriesPerRequest: 1,
	});
	// Attach synchronously BEFORE any connect/subscribe so outages never crash Node.
	client.on("error", () => {});
	return client;
}

export interface VolatilityRedisBus {
	publishQuote(
		conditionId: string,
		envelope: PredictionVenueQuoteEnvelope,
		options?: { readonly bypassThrottle?: boolean },
	): Promise<boolean>;
	getQuotes(
		conditionIds: readonly string[],
	): Promise<Map<string, PredictionVenueQuoteEnvelope>>;
	pruneMissing(activeConditionIds: ReadonlySet<string>): Promise<void>;
	getCachedSnapshot(
		versionId: string,
	): Promise<PolyVolatilitySnapshotResponse | null>;
	setCachedSnapshot(
		versionId: string,
		snapshot: PolyVolatilitySnapshotResponse,
	): Promise<void>;
	subscribe(listener: VenueEnvelopeListener): () => void;
	isUsingFallback(): boolean;
	close(): void;
}

export function createVolatilityRedisBus(
	config: VolatilityRedisBusConfig = {},
): VolatilityRedisBus {
	const now = config.now ?? (() => Date.now());
	const throttleMs = config.publishThrottleMs ?? PUBLISH_THROTTLE_MS;
	const redisUrl = config.redisUrl?.trim() ?? "";
	const createKv = config.createKvClient ?? defaultCreateClient;
	const createSub = config.createSubClient ?? defaultCreateClient;

	const memoryQuotes = new Map<string, PredictionVenueQuoteEnvelope>();
	const memorySnapshots = new Map<string, PolyVolatilitySnapshotResponse>();
	const lastPublishAtMs = new Map<string, number>();
	const listeners = new Set<VenueEnvelopeListener>();

	let kvClient: RedisKvLike | null = null;
	let subClient: RedisSubLike | null = null;
	let subSubscribed = false;
	let subInFlight = false;
	let redisDisabledUntilMs = 0;
	let closed = false;

	function markRedisDown(): void {
		redisDisabledUntilMs = now() + REDIS_RETRY_COOLDOWN_MS;
	}

	function canTryRedis(): boolean {
		return !closed && redisUrl.length > 0 && now() >= redisDisabledUntilMs;
	}

	function fanOutLocal(
		conditionId: string,
		envelope: PredictionVenueQuoteEnvelope,
	): void {
		for (const listener of listeners) {
			try {
				listener(conditionId, envelope);
			} catch {
				// Isolate slow/broken SSE listeners.
			}
		}
	}

	async function ensureKv(): Promise<RedisKvLike | null> {
		if (!canTryRedis()) return null;
		if (!kvClient) {
			try {
				const client = createKv(redisUrl);
				client.on("error", () => markRedisDown());
				kvClient = client;
			} catch {
				markRedisDown();
				return null;
			}
		}
		const client = kvClient;
		if (client.status === "wait") {
			try {
				await client.connect();
			} catch {
				markRedisDown();
				return null;
			}
			if (closed || kvClient !== client) return null;
		}
		if (closed || kvClient !== client) return null;
		return client.status === "ready" || client.status === undefined
			? client
			: null;
	}

	async function ensureSub(): Promise<void> {
		if (!canTryRedis() || listeners.size === 0 || subInFlight) return;
		if (!subClient) {
			try {
				const client = createSub(redisUrl);
				client.on("error", () => {
					subSubscribed = false;
					markRedisDown();
				});
				client.on("ready", () => {
					if (listeners.size > 0 && !subSubscribed) {
						void ensureSub();
					}
				});
				client.on("message", (_channel: unknown, rawMessage: unknown) => {
					if (typeof rawMessage !== "string") return;
					try {
						const parsed = JSON.parse(rawMessage) as {
							type?: unknown;
							conditionId?: unknown;
							envelope?: PredictionVenueQuoteEnvelope;
						};
						if (
							parsed?.type === "quote" &&
							typeof parsed.conditionId === "string" &&
							parsed.envelope
						) {
							memoryQuotes.set(parsed.conditionId, parsed.envelope);
							fanOutLocal(parsed.conditionId, parsed.envelope);
						}
					} catch {
						// Ignore malformed pub/sub frames.
					}
				});
				subClient = client;
			} catch {
				markRedisDown();
				return;
			}
		}
		const client = subClient;
		if (client.status === "wait") {
			subInFlight = true;
			try {
				await client.connect();
			} catch {
				markRedisDown();
				return;
			} finally {
				subInFlight = false;
			}
			if (closed || subClient !== client) return;
		}
		if (
			!closed &&
			subClient === client &&
			!subSubscribed &&
			listeners.size > 0 &&
			(client.status === "ready" || client.status === undefined)
		) {
			subInFlight = true;
			try {
				await client.subscribe(VOLATILITY_VENUE_STREAM_CHANNEL);
				if (closed || subClient !== client) return;
				subSubscribed = listeners.size > 0;
				if (!subSubscribed) {
					void client
						.unsubscribe(VOLATILITY_VENUE_STREAM_CHANNEL)
						.catch(() => {});
				}
			} catch {
				subSubscribed = false;
				markRedisDown();
			} finally {
				subInFlight = false;
			}
		}
	}

	async function publishQuote(
		conditionId: string,
		envelope: PredictionVenueQuoteEnvelope,
		options?: { readonly bypassThrottle?: boolean },
	): Promise<boolean> {
		const ts = now();
		const last = lastPublishAtMs.get(conditionId) ?? 0;
		if (!options?.bypassThrottle && ts - last < throttleMs) {
			return false;
		}
		lastPublishAtMs.set(conditionId, ts);
		memoryQuotes.set(conditionId, envelope);

		const kv = await ensureKv();
		if (kv) {
			try {
				await kv.hset(
					VOLATILITY_KALSHI_HASH_KEY,
					conditionId,
					JSON.stringify(envelope),
				);
				await kv.expire(VOLATILITY_KALSHI_HASH_KEY, HASH_TTL_SECONDS);
				await kv.publish(
					VOLATILITY_VENUE_STREAM_CHANNEL,
					JSON.stringify({ type: "quote", conditionId, envelope }),
				);
				// Avoid double-delivery if Redis sub is actively subscribed in-process.
				if (!subSubscribed) {
					fanOutLocal(conditionId, envelope);
				}
				return true;
			} catch {
				markRedisDown();
			}
		}
		fanOutLocal(conditionId, envelope);
		return true;
	}

	async function getQuotes(
		conditionIds: readonly string[],
	): Promise<Map<string, PredictionVenueQuoteEnvelope>> {
		const result = new Map<string, PredictionVenueQuoteEnvelope>();
		if (conditionIds.length === 0) return result;

		const kv = await ensureKv();
		if (kv) {
			try {
				const rawList = await kv.hmget(
					VOLATILITY_KALSHI_HASH_KEY,
					...conditionIds,
				);
				for (let i = 0; i < conditionIds.length; i += 1) {
					const cid = conditionIds[i];
					const raw = rawList[i];
					if (!cid || !raw) continue;
					try {
						const parsed = JSON.parse(raw) as PredictionVenueQuoteEnvelope;
						result.set(cid, parsed);
						memoryQuotes.set(cid, parsed);
					} catch {
						// Ignore corrupted field.
					}
				}
				return result;
			} catch {
				markRedisDown();
			}
		}

		for (const cid of conditionIds) {
			const cached = memoryQuotes.get(cid);
			if (cached) result.set(cid, cached);
		}
		return result;
	}

	async function pruneMissing(
		activeConditionIds: ReadonlySet<string>,
	): Promise<void> {
		for (const key of [...memoryQuotes.keys()]) {
			if (!activeConditionIds.has(key)) {
				memoryQuotes.delete(key);
				lastPublishAtMs.delete(key);
			}
		}
		const kv = await ensureKv();
		if (!kv) return;
		try {
			const keys = await kv.hkeys(VOLATILITY_KALSHI_HASH_KEY);
			const stale = keys.filter((k) => !activeConditionIds.has(k));
			if (stale.length > 0) {
				await kv.hdel(VOLATILITY_KALSHI_HASH_KEY, ...stale);
			}
		} catch {
			markRedisDown();
		}
	}

	function subscribe(listener: VenueEnvelopeListener): () => void {
		listeners.add(listener);
		void ensureSub();
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0 && subClient && subSubscribed) {
				subSubscribed = false;
				void subClient
					.unsubscribe(VOLATILITY_VENUE_STREAM_CHANNEL)
					.catch(() => {});
			}
		};
	}

	function close(): void {
		closed = true;
		listeners.clear();
		memorySnapshots.clear();
		subSubscribed = false;
		if (kvClient) {
			try {
				kvClient.disconnect();
			} catch {
				// Ignore shutdown error.
			}
			kvClient = null;
		}
		if (subClient) {
			try {
				subClient.disconnect();
			} catch {
				// Ignore shutdown error.
			}
			subClient = null;
		}
	}

	function isUsableCachedSnapshot(
		value: unknown,
	): value is PolyVolatilitySnapshotResponse {
		if (typeof value !== "object" || value === null) return false;
		const rec = value as Partial<PolyVolatilitySnapshotResponse>;
		return (
			rec.version === "poly.volatility.v1" &&
			rec.status !== "warming" &&
			Array.isArray(rec.markets) &&
			rec.markets.length > 0
		);
	}

	async function getCachedSnapshot(
		versionId: string,
	): Promise<PolyVolatilitySnapshotResponse | null> {
		const kv = await ensureKv();
		if (kv) {
			try {
				const raw = await kv.get(
					`${VOLATILITY_SNAPSHOT_KEY_PREFIX}${versionId}`,
				);
				if (!raw) return null;
				try {
					const parsed: unknown = JSON.parse(raw);
					if (isUsableCachedSnapshot(parsed)) {
						memorySnapshots.set(versionId, parsed);
						return parsed;
					}
				} catch {
					// Corrupt cached payload must not trip the Redis circuit breaker.
				}
				return null;
			} catch {
				markRedisDown();
			}
		}
		return memorySnapshots.get(versionId) ?? null;
	}

	async function setCachedSnapshot(
		versionId: string,
		snapshot: PolyVolatilitySnapshotResponse,
	): Promise<void> {
		if (!isUsableCachedSnapshot(snapshot)) return;
		memorySnapshots.set(versionId, snapshot);
		const kv = await ensureKv();
		if (!kv) return;
		try {
			await kv.set(
				`${VOLATILITY_SNAPSHOT_KEY_PREFIX}${versionId}`,
				JSON.stringify(snapshot),
				"EX",
				SNAPSHOT_TTL_SECONDS,
			);
		} catch {
			markRedisDown();
		}
	}

	return {
		publishQuote,
		getQuotes,
		pruneMissing,
		getCachedSnapshot,
		setCachedSnapshot,
		subscribe,
		isUsingFallback: () => !canTryRedis(),
		close,
	};
}
