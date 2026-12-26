// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/hooks/useKalshiLiveFeed`
 * Purpose: Single shared browser EventSource subscribing to Poly's public
 *   multi-venue SSE route (`/api/v1/public/poly/volatility/stream`) for
 *   tracked Hero + Top-5 markets. Seeds from SSR `market.venues` so first
 *   paint never waits on SSE (`PAINT_SAVED_FIRST`).
 * Scope: Client hook only. Strictly validates every SSE frame with
 *   `PolyVolatilityVenueStreamEventSchema`, filters `venue === "kalshi"`,
 *   pauses in hidden tabs, debounces key-change reopens (300ms), always
 *   calls `es.close()` before scheduling reconnects, and batches React
 *   state flushes at ~10Hz.
 * Side-effects: browser EventSource connection while visible with tracked IDs.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/story.5066, work/items/task.1791071346
 * @public
 */

"use client";

import {
	type PolyVolatilityMarket,
	PolyVolatilityVenueStreamEventSchema,
	type PredictionVenueQuoteEnvelope,
} from "@cogni/poly-node-contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LivePriceTick } from "./usePolymarketLiveFeed";

const STREAM_ENDPOINT = "/api/v1/public/poly/volatility/stream";
const CONDITION_ID_PATTERN = /^[a-zA-Z0-9:_-]{1,128}$/;
const MAX_CONDITION_IDS = 10;
const REOPEN_DEBOUNCE_MS = 300;
const INITIAL_RECONNECT_MS = 2_000;
const MAX_RECONNECT_MS = 30_000;
const MAX_AGE_REOPEN_MIN_MS = 500;
const MAX_AGE_REOPEN_SPAN_MS = 1_000;
const FLUSH_INTERVAL_MS = 100;
const MAX_LIVE_TICKS = 180;
const TICK_COLLAPSE_MS = 250;

export type KalshiSseStatus =
	| "live"
	| "connecting"
	| "reconnecting"
	| "offline";

export interface KalshiLiveFeedState {
	readonly sseStatus: KalshiSseStatus;
	readonly envelopesByConditionId: Readonly<
		Record<string, PredictionVenueQuoteEnvelope>
	>;
	readonly liveTicksByConditionId: Readonly<
		Record<string, readonly LivePriceTick[]>
	>;
	readonly lastTickMs: number | null;
}

/**
 * Sanitize, deduplicate, sort, and cap conditionIds to match the server route's
 * `/^[a-zA-Z0-9:_-]{1,128}$/` and `MAX_CONDITION_IDS = 10` contract.
 */
export function sanitizeStreamConditionIds(
	conditionIds: readonly string[],
): string[] {
	const unique = new Set<string>();
	for (const raw of conditionIds) {
		const id = raw.trim();
		if (CONDITION_ID_PATTERN.test(id)) {
			unique.add(id);
		}
	}
	return [...unique].sort().slice(0, MAX_CONDITION_IDS);
}

/**
 * Accept an incoming envelope unless both timestamps are known and the incoming
 * quote is strictly older than the existing one. Allows `asOfMs: null`
 * transitions (`live` -> `unavailable` / `unmatched`) to clear stale quotes.
 */
export function shouldAcceptEnvelope(
	existing: PredictionVenueQuoteEnvelope | undefined,
	incoming: PredictionVenueQuoteEnvelope,
): boolean {
	if (!existing) return true;
	if (existing.asOfMs !== null && incoming.asOfMs !== null) {
		return incoming.asOfMs >= existing.asOfMs;
	}
	return true;
}

/**
 * Append a live Kalshi tick into a bounded ring buffer, ignoring out-of-order
 * or duplicate `tsMs` points and collapsing sub-250ms bursts cleanly.
 */
export function appendVenueTick(
	existing: readonly LivePriceTick[],
	tsMs: number,
	mid: number,
): LivePriceTick[] {
	if (!Number.isFinite(tsMs) || !Number.isFinite(mid) || mid < 0 || mid > 1) {
		return [...existing];
	}
	const next = [...existing];
	const last = next[next.length - 1];
	if (last) {
		if (tsMs < last.tsMs) return next;
		if (tsMs === last.tsMs) {
			next[next.length - 1] = { tsMs, mid };
			return next;
		}
		if (tsMs - last.tsMs < TICK_COLLAPSE_MS) {
			next[next.length - 1] = { tsMs: last.tsMs, mid };
			return next;
		}
	}
	next.push({ tsMs, mid });
	if (next.length > MAX_LIVE_TICKS) {
		next.splice(0, next.length - MAX_LIVE_TICKS);
	}
	return next;
}

function findKalshiEnvelope(
	market: PolyVolatilityMarket,
): PredictionVenueQuoteEnvelope | undefined {
	return market.venues?.find((v) => v.venue === "kalshi");
}

function isQuotableEnvelope(
	envelope: PredictionVenueQuoteEnvelope,
): envelope is PredictionVenueQuoteEnvelope & {
	readonly mid: number;
	readonly asOfMs: number;
} {
	return (
		(envelope.status === "live" || envelope.status === "stale") &&
		envelope.mid !== null &&
		envelope.asOfMs !== null &&
		Number.isFinite(envelope.mid) &&
		Number.isFinite(envelope.asOfMs)
	);
}

function seedFromMarkets(markets: readonly PolyVolatilityMarket[]): {
	envelopes: Record<string, PredictionVenueQuoteEnvelope>;
	ticks: Record<string, LivePriceTick[]>;
	lastTickMs: number | null;
} {
	const envelopes: Record<string, PredictionVenueQuoteEnvelope> = {};
	const ticks: Record<string, LivePriceTick[]> = {};
	let lastTickMs: number | null = null;
	for (const market of markets) {
		const env = findKalshiEnvelope(market);
		if (!env) continue;
		envelopes[market.conditionId] = env;
		if (isQuotableEnvelope(env)) {
			ticks[market.conditionId] = [{ tsMs: env.asOfMs, mid: env.mid }];
			if (lastTickMs === null || env.asOfMs > lastTickMs) {
				lastTickMs = env.asOfMs;
			}
		}
	}
	return { envelopes, ticks, lastTickMs };
}

export function useKalshiLiveFeed(
	markets: readonly PolyVolatilityMarket[],
): KalshiLiveFeedState {
	const [sseStatus, setSseStatus] = useState<KalshiSseStatus>("offline");
	const sseStatusRef = useRef<KalshiSseStatus>("offline");
	const updateSseStatus = useCallback((next: KalshiSseStatus) => {
		sseStatusRef.current = next;
		setSseStatus(next);
	}, []);
	const [feedState, setFeedState] = useState<{
		envelopesByConditionId: Record<string, PredictionVenueQuoteEnvelope>;
		liveTicksByConditionId: Record<string, LivePriceTick[]>;
		lastTickMs: number | null;
	}>(() => {
		const seeded = seedFromMarkets(markets);
		return {
			envelopesByConditionId: seeded.envelopes,
			liveTicksByConditionId: seeded.ticks,
			lastTickMs: seeded.lastTickMs,
		};
	});

	const subscriptionSpec = useMemo(() => {
		const sortedIds = sanitizeStreamConditionIds(
			markets.map((m) => m.conditionId),
		);
		return {
			sortedIds,
			key: sortedIds.join(","),
			trackedSet: new Set(sortedIds),
		};
	}, [markets]);

	const envelopesRef = useRef<Map<string, PredictionVenueQuoteEnvelope>>(
		new Map(Object.entries(feedState.envelopesByConditionId)),
	);
	const ticksRef = useRef<Map<string, LivePriceTick[]>>(
		new Map(Object.entries(feedState.liveTicksByConditionId)),
	);
	const lastTickMsRef = useRef<number | null>(feedState.lastTickMs);
	const dirtyRef = useRef(false);
	const esRef = useRef<EventSource | null>(null);

	const recomputeLastTickMs = useCallback(() => {
		let maxMs: number | null = null;
		for (const series of ticksRef.current.values()) {
			const tail = series[series.length - 1];
			if (tail && (maxMs === null || tail.tsMs > maxMs)) {
				maxMs = tail.tsMs;
			}
		}
		lastTickMsRef.current = maxMs;
	}, []);

	// Re-seed newly seen or newer `market.venues` entries from 15s snapshot polls
	// and prune dropped markets so offline/reconnecting states stay honest.
	useEffect(() => {
		let changed = false;
		let deletedAny = false;
		const tracked = subscriptionSpec.trackedSet;

		for (const cid of [...envelopesRef.current.keys()]) {
			if (!tracked.has(cid)) {
				envelopesRef.current.delete(cid);
				ticksRef.current.delete(cid);
				changed = true;
				deletedAny = true;
			}
		}

		for (const market of markets) {
			if (!tracked.has(market.conditionId)) continue;
			const incoming = findKalshiEnvelope(market);
			if (!incoming) continue;
			const existing = envelopesRef.current.get(market.conditionId);
			if (
				existing &&
				incoming.asOfMs === null &&
				existing.asOfMs !== null &&
				sseStatusRef.current !== "offline"
			) {
				// Avoid letting a cached 15s poll built before a live SSE quote erase it during active/reconnecting SSE.
				continue;
			}
			if (shouldAcceptEnvelope(existing, incoming)) {
				const same =
					existing !== undefined &&
					existing.status === incoming.status &&
					existing.mid === incoming.mid &&
					existing.bestBid === incoming.bestBid &&
					existing.bestAsk === incoming.bestAsk &&
					existing.spreadCents === incoming.spreadCents &&
					existing.volumeUsd === incoming.volumeUsd &&
					existing.liquidityUsd === incoming.liquidityUsd &&
					existing.attribution.url === incoming.attribution.url &&
					existing.attribution.isExactMarketUrl ===
						incoming.attribution.isExactMarketUrl &&
					existing.asOfMs === incoming.asOfMs &&
					existing.venueMarketId === incoming.venueMarketId &&
					existing.unavailabilityReason === incoming.unavailabilityReason;
				if (!same) {
					envelopesRef.current.set(market.conditionId, incoming);
					if (incoming.asOfMs === null) {
						ticksRef.current.delete(market.conditionId);
						deletedAny = true;
					}
					changed = true;
				}
				if (isQuotableEnvelope(incoming)) {
					const prevTicks = ticksRef.current.get(market.conditionId) ?? [];
					const nextTicks = appendVenueTick(
						prevTicks,
						incoming.asOfMs,
						incoming.mid,
					);
					if (
						nextTicks.length !== prevTicks.length ||
						nextTicks[nextTicks.length - 1]?.mid !==
							prevTicks[prevTicks.length - 1]?.mid
					) {
						ticksRef.current.set(market.conditionId, nextTicks);
						changed = true;
					}
					if (
						lastTickMsRef.current === null ||
						incoming.asOfMs > lastTickMsRef.current
					) {
						lastTickMsRef.current = incoming.asOfMs;
						changed = true;
					}
				}
			}
		}

		if (deletedAny) {
			recomputeLastTickMs();
		}

		if (changed) {
			setFeedState({
				envelopesByConditionId: Object.fromEntries(envelopesRef.current),
				liveTicksByConditionId: Object.fromEntries(
					[...ticksRef.current.entries()].map(([k, v]) => [k, [...v]]),
				),
				lastTickMs: lastTickMsRef.current,
			});
		}
	}, [markets, subscriptionSpec.trackedSet, recomputeLastTickMs]);

	const conditionIdsKey = subscriptionSpec.key;

	// Manage single shared EventSource lifecycle keyed strictly on conditionIdsKey.
	useEffect(() => {
		if (
			typeof window === "undefined" ||
			typeof EventSource === "undefined" ||
			conditionIdsKey.length === 0
		) {
			updateSseStatus("offline");
			return;
		}

		let disposed = false;
		let reconnectAttempt = 0;
		let openTimer: ReturnType<typeof setTimeout> | null = null;
		let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
		let flushTimer: ReturnType<typeof setTimeout> | null = null;
		const wantedIds = new Set(
			conditionIdsKey.split(",").filter((id) => id.length > 0),
		);

		const clearTimers = () => {
			if (openTimer !== null) {
				clearTimeout(openTimer);
				openTimer = null;
			}
			if (reconnectTimer !== null) {
				clearTimeout(reconnectTimer);
				reconnectTimer = null;
			}
		};

		const closeActiveSource = () => {
			const current = esRef.current;
			esRef.current = null;
			if (current) {
				try {
					current.close();
				} catch {
					// Ignore close error on torn-down EventSource.
				}
			}
		};

		const scheduleFlush = () => {
			if (flushTimer !== null || disposed) return;
			dirtyRef.current = true;
			flushTimer = setTimeout(() => {
				flushTimer = null;
				if (disposed || !dirtyRef.current) return;
				dirtyRef.current = false;
				setFeedState({
					envelopesByConditionId: Object.fromEntries(envelopesRef.current),
					liveTicksByConditionId: Object.fromEntries(
						[...ticksRef.current.entries()].map(([k, v]) => [k, [...v]]),
					),
					lastTickMs: lastTickMsRef.current,
				});
			}, FLUSH_INTERVAL_MS);
		};

		const applyEnvelope = (envelope: PredictionVenueQuoteEnvelope) => {
			if (envelope.venue !== "kalshi") return;
			if (!wantedIds.has(envelope.conditionId)) return;
			const existing = envelopesRef.current.get(envelope.conditionId);
			if (!shouldAcceptEnvelope(existing, envelope)) return;
			envelopesRef.current.set(envelope.conditionId, envelope);
			if (envelope.asOfMs === null) {
				ticksRef.current.delete(envelope.conditionId);
				recomputeLastTickMs();
			} else if (isQuotableEnvelope(envelope)) {
				const prevTicks = ticksRef.current.get(envelope.conditionId) ?? [];
				ticksRef.current.set(
					envelope.conditionId,
					appendVenueTick(prevTicks, envelope.asOfMs, envelope.mid),
				);
				if (
					lastTickMsRef.current === null ||
					envelope.asOfMs > lastTickMsRef.current
				) {
					lastTickMsRef.current = envelope.asOfMs;
				}
			}
			scheduleFlush();
		};

		const scheduleReconnect = (delayMs: number) => {
			if (disposed || document.visibilityState === "hidden") return;
			if (reconnectTimer !== null) return;
			updateSseStatus("reconnecting");
			reconnectTimer = setTimeout(() => {
				reconnectTimer = null;
				connect();
			}, delayMs);
		};

		const connect = () => {
			if (disposed || document.visibilityState === "hidden") return;
			clearTimers();
			closeActiveSource();
			const ids = conditionIdsKey
				.split(",")
				.filter((id) => id.length > 0)
				.map((id) => encodeURIComponent(id));
			if (ids.length === 0) {
				updateSseStatus("offline");
				return;
			}
			updateSseStatus(reconnectAttempt > 0 ? "reconnecting" : "connecting");

			let es: EventSource;
			try {
				es = new EventSource(
					`${STREAM_ENDPOINT}?conditionIds=${ids.join(",")}`,
				);
			} catch {
				const delay = Math.min(
					MAX_RECONNECT_MS,
					INITIAL_RECONNECT_MS * 2 ** reconnectAttempt,
				);
				reconnectAttempt = Math.min(reconnectAttempt + 1, 5);
				scheduleReconnect(delay);
				return;
			}
			esRef.current = es;

			es.onopen = () => {
				if (disposed || esRef.current !== es) {
					try {
						es.close();
					} catch {
						// Ignore.
					}
					return;
				}
				reconnectAttempt = 0;
				updateSseStatus("live");
			};

			const handleStreamEvent = (event: MessageEvent<string>) => {
				if (disposed || esRef.current !== es) return;
				if (typeof event.data !== "string") return;
				let parsedJson: unknown;
				try {
					parsedJson = JSON.parse(event.data);
				} catch {
					return;
				}
				const parsed =
					PolyVolatilityVenueStreamEventSchema.safeParse(parsedJson);
				if (!parsed.success) return;
				if (parsed.data.type === "snapshot") {
					for (const env of parsed.data.envelopes) {
						applyEnvelope(env);
					}
				} else {
					applyEnvelope(parsed.data.envelope);
				}
			};

			es.addEventListener("snapshot", handleStreamEvent as EventListener);
			es.addEventListener("quote", handleStreamEvent as EventListener);

			es.addEventListener("close", () => {
				if (disposed || esRef.current !== es) return;
				// Close explicitly before scheduling reopen to prevent duplicate browser auto-reconnects.
				closeActiveSource();
				reconnectAttempt = 0;
				const jitterMs =
					MAX_AGE_REOPEN_MIN_MS +
					Math.floor(Math.random() * MAX_AGE_REOPEN_SPAN_MS);
				scheduleReconnect(jitterMs);
			});

			es.onerror = () => {
				if (disposed || esRef.current !== es) return;
				closeActiveSource();
				const delay = Math.min(
					MAX_RECONNECT_MS,
					INITIAL_RECONNECT_MS * 2 ** reconnectAttempt,
				);
				reconnectAttempt = Math.min(reconnectAttempt + 1, 5);
				scheduleReconnect(delay);
			};
		};

		const handleVisibility = () => {
			if (document.visibilityState === "hidden") {
				clearTimers();
				closeActiveSource();
				updateSseStatus("offline");
			} else if (!esRef.current) {
				clearTimers();
				reconnectAttempt = 0;
				connect();
			}
		};

		document.addEventListener("visibilitychange", handleVisibility);
		openTimer = setTimeout(() => {
			openTimer = null;
			connect();
		}, REOPEN_DEBOUNCE_MS);

		return () => {
			disposed = true;
			dirtyRef.current = false;
			document.removeEventListener("visibilitychange", handleVisibility);
			clearTimers();
			if (flushTimer !== null) clearTimeout(flushTimer);
			closeActiveSource();
		};
	}, [conditionIdsKey, updateSseStatus, recomputeLastTickMs]);

	return {
		sseStatus,
		envelopesByConditionId: feedState.envelopesByConditionId,
		liveTicksByConditionId: feedState.liveTicksByConditionId,
		lastTickMs: feedState.lastTickMs,
	};
}
