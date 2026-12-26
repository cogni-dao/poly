// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/hooks/usePolymarketLiveFeed`
 * Purpose: Direct browser WebSocket client subscribing to Polymarket's public
 *   unauthenticated Market channel (`wss://ws-subscriptions-clob.polymarket.com/ws/market`)
 *   for the active Hero + Top-5 runner-up markets. Zero server fan-out load.
 * Scope: Client hook only. Handles refcounted dynamic subscribe/unsubscribe
 *   diffs, 10s PING heartbeat, exponential backoff (1s→15s), tab-visibility
 *   pausing, outcome-B (`tokenIds[1]`) `1 - price` mirroring, and ~10Hz React
 *   state flushing so high-frequency bursts animate smoothly without thrashing.
 * Side-effects: browser WebSocket connection while visible with tracked markets.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/story.5066, work/items/task.1791071330
 * @public
 */

"use client";

import { useEffect, useMemo, useRef, useState } from "react";

const POLYMARKET_WS_URL =
	"wss://ws-subscriptions-clob.polymarket.com/ws/market";
const PING_INTERVAL_MS = 10_000;
const INITIAL_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 15_000;
const FLUSH_INTERVAL_MS = 100;
const MAX_LIVE_TICKS = 180;
const TICK_COLLAPSE_MS = 250;
const MAX_TRADE_PRINTS = 20;
const TRADE_PRINT_TTL_MS = 14_000;

export type PolymarketWsStatus =
	| "live"
	| "connecting"
	| "reconnecting"
	| "offline";

export interface LiveMarketQuote {
	readonly bestBid: number;
	readonly bestAsk: number;
	readonly mid: number;
	readonly updatedAtMs: number;
	readonly lastPrice?: number;
}

export interface LivePriceTick {
	readonly tsMs: number;
	readonly mid: number;
}

export interface LiveTradePrint {
	readonly id: string;
	readonly tsMs: number;
	readonly notionalUsd: number;
	readonly side: "BUY" | "SELL";
	readonly priceA: number;
}

export interface PolymarketLiveFeedState {
	readonly wsStatus: PolymarketWsStatus;
	readonly quotesByConditionId: Readonly<Record<string, LiveMarketQuote>>;
	readonly liveTicksByConditionId: Readonly<
		Record<string, readonly LivePriceTick[]>
	>;
	readonly tradePrintsByConditionId: Readonly<
		Record<string, readonly LiveTradePrint[]>
	>;
}

interface TokenMeta {
	readonly conditionId: string;
	readonly isSecondary: boolean;
}

function parseFinitePrice(raw: unknown): number | null {
	if (typeof raw === "string" && raw.trim() === "") return null;
	const num =
		typeof raw === "number"
			? raw
			: typeof raw === "string"
				? Number(raw)
				: Number.NaN;
	if (!Number.isFinite(num) || num < 0 || num > 1) return null;
	return num;
}

function parseFiniteNumber(raw: unknown): number | null {
	if (typeof raw === "string" && raw.trim() === "") return null;
	const num =
		typeof raw === "number"
			? raw
			: typeof raw === "string"
				? Number(raw)
				: Number.NaN;
	return Number.isFinite(num) ? num : null;
}

function extractBookTopFromLevels(
	bidsRaw: unknown,
	asksRaw: unknown,
): { bid: number | null; ask: number | null } {
	let bid: number | null = null;
	let ask: number | null = null;
	if (Array.isArray(bidsRaw)) {
		for (const level of bidsRaw) {
			if (typeof level !== "object" || level === null) continue;
			const size = parseFiniteNumber((level as { size?: unknown }).size);
			const price = parseFinitePrice((level as { price?: unknown }).price);
			if (size !== null && size > 0 && price !== null) {
				if (bid === null || price > bid) bid = price;
			}
		}
	}
	if (Array.isArray(asksRaw)) {
		for (const level of asksRaw) {
			if (typeof level !== "object" || level === null) continue;
			const size = parseFiniteNumber((level as { size?: unknown }).size);
			const price = parseFinitePrice((level as { price?: unknown }).price);
			if (size !== null && size > 0 && price !== null) {
				if (ask === null || price < ask) ask = price;
			}
		}
	}
	return { bid, ask };
}

function normalizeToOutcomeA(
	rawBid: number | null,
	rawAsk: number | null,
	isSecondary: boolean,
): { bestBid: number; bestAsk: number; mid: number } | null {
	if (rawBid === null || rawAsk === null) return null;
	const bestBid = isSecondary ? 1 - rawAsk : rawBid;
	const bestAsk = isSecondary ? 1 - rawBid : rawAsk;
	if (bestBid < 0 || bestAsk > 1 || bestAsk < bestBid) return null;
	const mid = Math.min(1, Math.max(0, (bestBid + bestAsk) / 2));
	return { bestBid, bestAsk, mid };
}

export interface LiveFeedMarketTarget {
	readonly conditionId: string;
	readonly tokenIds: readonly [string, string];
}

export function usePolymarketLiveFeed(
	markets: readonly LiveFeedMarketTarget[],
): PolymarketLiveFeedState {
	const [wsStatus, setWsStatus] = useState<PolymarketWsStatus>("offline");
	const [snapshot, setSnapshot] = useState<{
		quotesByConditionId: Record<string, LiveMarketQuote>;
		liveTicksByConditionId: Record<string, LivePriceTick[]>;
		tradePrintsByConditionId: Record<string, LiveTradePrint[]>;
	}>({
		quotesByConditionId: {},
		liveTicksByConditionId: {},
		tradePrintsByConditionId: {},
	});

	// Build deterministic subscription key from the tracked markets' tokenIds.
	const subscriptionSpec = useMemo(() => {
		const isSubscribableToken = (tok: string | undefined): tok is string =>
			typeof tok === "string" &&
			tok.trim().length > 0 &&
			!tok.startsWith("unknown-");
		const tokenToMeta = new Map<string, TokenMeta>();
		for (const m of markets) {
			const [tokenA, tokenB] = m.tokenIds;
			if (isSubscribableToken(tokenA)) {
				tokenToMeta.set(tokenA, {
					conditionId: m.conditionId,
					isSecondary: false,
				});
			}
			if (isSubscribableToken(tokenB)) {
				tokenToMeta.set(tokenB, {
					conditionId: m.conditionId,
					isSecondary: true,
				});
			}
		}
		const assetIds = [...tokenToMeta.keys()].sort();
		const trackedConditionIds = new Set(markets.map((m) => m.conditionId));
		return {
			key: assetIds.join("|"),
			assetIds,
			tokenToMeta,
			trackedConditionIds,
		};
	}, [markets]);

	const tokenMetaRef = useRef<Map<string, TokenMeta>>(new Map());
	const desiredAssetsRef = useRef<string[]>([]);
	const subscribedAssetsRef = useRef<Set<string>>(new Set());
	const socketRef = useRef<WebSocket | null>(null);
	const quotesRef = useRef<Map<string, LiveMarketQuote>>(new Map());
	const ticksRef = useRef<Map<string, LivePriceTick[]>>(new Map());
	const printsRef = useRef<Map<string, LiveTradePrint[]>>(new Map());
	const dirtyRef = useRef(false);
	const tradeSeqRef = useRef(0);

	tokenMetaRef.current = subscriptionSpec.tokenToMeta;
	desiredAssetsRef.current = subscriptionSpec.assetIds;

	// Effect 1: Dynamic diffing & state pruning when tracked markets change while WS is open.
	// biome-ignore lint/correctness/useExhaustiveDependencies: keyed on deterministic joined assetIds string
	useEffect(() => {
		const tracked = subscriptionSpec.trackedConditionIds;
		let prunedAny = false;
		for (const cid of [...quotesRef.current.keys()]) {
			if (!tracked.has(cid)) {
				quotesRef.current.delete(cid);
				prunedAny = true;
			}
		}
		for (const cid of [...ticksRef.current.keys()]) {
			if (!tracked.has(cid)) {
				ticksRef.current.delete(cid);
				prunedAny = true;
			}
		}
		for (const cid of [...printsRef.current.keys()]) {
			if (!tracked.has(cid)) {
				printsRef.current.delete(cid);
				prunedAny = true;
			}
		}
		if (prunedAny) {
			const quotesOut: Record<string, LiveMarketQuote> = {};
			for (const [k, v] of quotesRef.current) quotesOut[k] = v;
			const ticksOut: Record<string, LivePriceTick[]> = {};
			for (const [k, v] of ticksRef.current) ticksOut[k] = [...v];
			const printsOut: Record<string, LiveTradePrint[]> = {};
			for (const [k, v] of printsRef.current) printsOut[k] = [...v];
			setSnapshot({
				quotesByConditionId: quotesOut,
				liveTicksByConditionId: ticksOut,
				tradePrintsByConditionId: printsOut,
			});
		}

		const ws = socketRef.current;
		if (!ws || ws.readyState !== WebSocket.OPEN) return;

		const desiredSet = new Set(subscriptionSpec.assetIds);
		const prevSet = subscribedAssetsRef.current;
		const toAdd: string[] = [];
		const toRemove: string[] = [];

		for (const id of desiredSet) {
			if (!prevSet.has(id)) toAdd.push(id);
		}
		for (const id of prevSet) {
			if (!desiredSet.has(id)) toRemove.push(id);
		}

		try {
			if (toRemove.length > 0) {
				ws.send(
					JSON.stringify({ assets_ids: toRemove, operation: "unsubscribe" }),
				);
				for (const id of toRemove) prevSet.delete(id);
			}
			if (toAdd.length > 0) {
				ws.send(JSON.stringify({ assets_ids: toAdd, operation: "subscribe" }));
				for (const id of toAdd) prevSet.add(id);
			}
		} catch {
			// Socket close handler will trigger clean reconnect.
		}
	}, [subscriptionSpec.key]);

	// Effect 2: Manage WebSocket lifecycle, heartbeat, reconnect backoff & tab pause.
	const hasMarkets = subscriptionSpec.assetIds.length > 0;
	useEffect(() => {
		if (!hasMarkets || typeof window === "undefined") {
			setWsStatus("offline");
			return;
		}

		let disposed = false;
		let reconnectAttempt = 0;
		let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
		let pingTimer: ReturnType<typeof setInterval> | null = null;
		let flushTimer: ReturnType<typeof setTimeout> | null = null;

		const scheduleFlush = () => {
			if (flushTimer !== null || disposed) return;
			dirtyRef.current = true;
			flushTimer = setTimeout(() => {
				flushTimer = null;
				if (disposed || !dirtyRef.current) return;
				dirtyRef.current = false;
				const now = Date.now();
				const quotesOut: Record<string, LiveMarketQuote> = {};
				for (const [k, v] of quotesRef.current) quotesOut[k] = v;
				const ticksOut: Record<string, LivePriceTick[]> = {};
				for (const [k, v] of ticksRef.current) ticksOut[k] = [...v];
				const printsOut: Record<string, LiveTradePrint[]> = {};
				for (const [k, v] of printsRef.current) {
					const alive = v.filter((p) => now - p.tsMs <= TRADE_PRINT_TTL_MS);
					printsRef.current.set(k, alive);
					printsOut[k] = alive;
				}
				setSnapshot({
					quotesByConditionId: quotesOut,
					liveTicksByConditionId: ticksOut,
					tradePrintsByConditionId: printsOut,
				});
			}, FLUSH_INTERVAL_MS);
		};

		const recordQuote = (
			meta: TokenMeta,
			bestBid: number,
			bestAsk: number,
			mid: number,
			tsMs: number,
			lastPrice?: number,
		) => {
			const prev = quotesRef.current.get(meta.conditionId);
			const nextLastPrice = lastPrice ?? prev?.lastPrice;
			quotesRef.current.set(meta.conditionId, {
				bestBid,
				bestAsk,
				mid,
				updatedAtMs: tsMs,
				...(nextLastPrice !== undefined ? { lastPrice: nextLastPrice } : {}),
			});

			const existing = ticksRef.current.get(meta.conditionId) ?? [];
			const last = existing[existing.length - 1];
			if (last && tsMs - last.tsMs < TICK_COLLAPSE_MS) {
				existing[existing.length - 1] = { tsMs: last.tsMs, mid };
			} else {
				existing.push({ tsMs, mid });
				if (existing.length > MAX_LIVE_TICKS) {
					existing.splice(0, existing.length - MAX_LIVE_TICKS);
				}
			}
			ticksRef.current.set(meta.conditionId, existing);
			scheduleFlush();
		};

		const handleFrame = (msg: unknown) => {
			if (typeof msg !== "object" || msg === null) return;
			const frame = msg as Record<string, unknown>;
			const eventType = frame.event_type;
			const nowMs = Date.now();

			if (eventType === "book") {
				const assetId = frame.asset_id;
				if (typeof assetId !== "string") return;
				const meta = tokenMetaRef.current.get(assetId);
				if (!meta) return;
				const { bid, ask } = extractBookTopFromLevels(frame.bids, frame.asks);
				const norm = normalizeToOutcomeA(bid, ask, meta.isSecondary);
				if (norm)
					recordQuote(meta, norm.bestBid, norm.bestAsk, norm.mid, nowMs);
				return;
			}

			if (eventType === "price_change") {
				const changes = frame.price_changes;
				if (!Array.isArray(changes)) return;
				for (const item of changes) {
					if (typeof item !== "object" || item === null) continue;
					const ch = item as Record<string, unknown>;
					const assetId = ch.asset_id;
					if (typeof assetId !== "string") continue;
					const meta = tokenMetaRef.current.get(assetId);
					if (!meta) continue;
					const norm = normalizeToOutcomeA(
						parseFinitePrice(ch.best_bid),
						parseFinitePrice(ch.best_ask),
						meta.isSecondary,
					);
					if (norm) {
						recordQuote(meta, norm.bestBid, norm.bestAsk, norm.mid, nowMs);
					}
				}
				return;
			}

			if (eventType === "best_bid_ask") {
				const assetId = frame.asset_id;
				if (typeof assetId !== "string") return;
				const meta = tokenMetaRef.current.get(assetId);
				if (!meta) return;
				const norm = normalizeToOutcomeA(
					parseFinitePrice(frame.best_bid),
					parseFinitePrice(frame.best_ask),
					meta.isSecondary,
				);
				if (norm)
					recordQuote(meta, norm.bestBid, norm.bestAsk, norm.mid, nowMs);
				return;
			}

			if (eventType === "last_trade_price") {
				const assetId = frame.asset_id;
				if (typeof assetId !== "string") return;
				const meta = tokenMetaRef.current.get(assetId);
				if (!meta) return;
				const rawPrice = parseFinitePrice(frame.price);
				const rawSize = parseFiniteNumber(frame.size);
				if (rawPrice === null || rawSize === null || rawSize <= 0) return;
				const notionalUsd = rawPrice * rawSize;
				if (!Number.isFinite(notionalUsd) || notionalUsd < 0.5) return;
				const priceA = meta.isSecondary ? 1 - rawPrice : rawPrice;
				const rawSide = frame.side === "SELL" ? "SELL" : "BUY";
				const side: "BUY" | "SELL" = meta.isSecondary
					? rawSide === "BUY"
						? "SELL"
						: "BUY"
					: rawSide;

				const prev = quotesRef.current.get(meta.conditionId);
				if (prev) {
					quotesRef.current.set(meta.conditionId, {
						...prev,
						lastPrice: priceA,
						updatedAtMs: nowMs,
					});
				}
				const existingPrints = printsRef.current.get(meta.conditionId) ?? [];
				const alive = existingPrints.filter(
					(p) => nowMs - p.tsMs <= TRADE_PRINT_TTL_MS,
				);
				tradeSeqRef.current += 1;
				alive.push({
					id: `${meta.conditionId}-${tradeSeqRef.current}`,
					tsMs: nowMs,
					notionalUsd,
					side,
					priceA,
				});
				if (alive.length > MAX_TRADE_PRINTS) {
					alive.splice(0, alive.length - MAX_TRADE_PRINTS);
				}
				printsRef.current.set(meta.conditionId, alive);
				scheduleFlush();
			}
		};

		const cleanupSocket = () => {
			if (pingTimer !== null) {
				clearInterval(pingTimer);
				pingTimer = null;
			}
			const ws = socketRef.current;
			socketRef.current = null;
			subscribedAssetsRef.current.clear();
			if (ws) {
				ws.onopen = null;
				ws.onmessage = null;
				ws.onerror = null;
				ws.onclose = null;
				try {
					ws.close();
				} catch {
					// Ignore close error on torn-down socket.
				}
			}
		};

		const scheduleReconnect = () => {
			if (disposed || document.visibilityState === "hidden") return;
			if (reconnectTimer !== null) return;
			const delay = Math.min(
				MAX_RECONNECT_MS,
				INITIAL_RECONNECT_MS * 2 ** reconnectAttempt,
			);
			reconnectAttempt = Math.min(reconnectAttempt + 1, 6);
			setWsStatus("reconnecting");
			reconnectTimer = setTimeout(() => {
				reconnectTimer = null;
				connect();
			}, delay);
		};

		const connect = () => {
			if (disposed || document.visibilityState === "hidden") return;
			const assets = desiredAssetsRef.current;
			if (assets.length === 0) {
				setWsStatus("offline");
				return;
			}
			cleanupSocket();
			setWsStatus(reconnectAttempt > 0 ? "reconnecting" : "connecting");

			let ws: WebSocket;
			try {
				ws = new WebSocket(POLYMARKET_WS_URL);
			} catch {
				scheduleReconnect();
				return;
			}
			socketRef.current = ws;

			ws.onopen = () => {
				if (disposed || socketRef.current !== ws) {
					try {
						ws.close();
					} catch {
						// Ignore.
					}
					return;
				}
				reconnectAttempt = 0;
				setWsStatus("live");
				const initAssets = desiredAssetsRef.current;
				if (initAssets.length > 0) {
					try {
						ws.send(JSON.stringify({ type: "market", assets_ids: initAssets }));
						subscribedAssetsRef.current = new Set(initAssets);
					} catch {
						try {
							ws.close();
						} catch {
							// Ignore close failure on broken socket.
						}
						scheduleReconnect();
						return;
					}
				}
				pingTimer = setInterval(() => {
					if (ws.readyState === WebSocket.OPEN) {
						try {
							ws.send("PING");
						} catch {
							// Close listener will reconnect.
						}
					}
				}, PING_INTERVAL_MS);
			};

			ws.onmessage = (event) => {
				if (disposed) return;
				const data = event.data;
				if (typeof data !== "string") return;
				if (data === "PONG" || data === "pong") return;
				let payload: unknown;
				try {
					payload = JSON.parse(data);
				} catch {
					return;
				}
				if (Array.isArray(payload)) {
					for (const item of payload) handleFrame(item);
				} else {
					handleFrame(payload);
				}
			};

			ws.onerror = () => {
				// Let `onclose` trigger deterministic backoff reconnect.
			};

			ws.onclose = () => {
				if (socketRef.current === ws) {
					cleanupSocket();
				}
				scheduleReconnect();
			};
		};

		const handleVisibility = () => {
			if (document.visibilityState === "hidden") {
				if (reconnectTimer !== null) {
					clearTimeout(reconnectTimer);
					reconnectTimer = null;
				}
				cleanupSocket();
				setWsStatus("offline");
			} else if (!socketRef.current) {
				reconnectAttempt = 0;
				connect();
			}
		};

		document.addEventListener("visibilitychange", handleVisibility);
		connect();

		return () => {
			disposed = true;
			document.removeEventListener("visibilitychange", handleVisibility);
			if (reconnectTimer !== null) clearTimeout(reconnectTimer);
			if (flushTimer !== null) clearTimeout(flushTimer);
			cleanupSocket();
		};
	}, [hasMarkets]);

	return {
		wsStatus,
		quotesByConditionId: snapshot.quotesByConditionId,
		liveTicksByConditionId: snapshot.liveTicksByConditionId,
		tradePrintsByConditionId: snapshot.tradePrintsByConditionId,
	};
}
