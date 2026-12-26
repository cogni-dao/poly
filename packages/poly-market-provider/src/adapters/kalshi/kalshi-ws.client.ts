// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/kalshi/kalshi-ws.client`
 * Purpose: Strictly read-only Kalshi WS v2 ticker stream client implementing
 *   exact `id` / `sid` / `update_subscription` / `unsubscribe` protocol over
 *   Node 22/24 built-in `globalThis.WebSocket(url, { headers })`.
 * Scope: Subpath export only (imports `signKalshiRequest` which uses
 *   `node:crypto` — NEVER re-exported from root barrel). Zero env vars.
 * Invariants:
 *   - READ_ONLY: only emits `subscribe`, `update_subscription`, `unsubscribe`.
 *   - ZERO_SECRET_LOGS: emits state, ticker_count, reconnect_attempt, error_code only.
 *   - BOUNDED: caps subscriptions at MAX_SUBSCRIBED_TICKERS (25).
 * Side-effects: outbound WebSocket connection and reconnect/idle timers.
 * Links: https://poly.cognidao.org/knowledge/kalshi-market-data-grant,
 *   work/items/task.1791071344
 * @public
 */

import type {
	VenueQuoteUpdateListener,
	VenueStreamPort,
	VenueStreamState,
	VenueTickerUpdate,
} from "../../port/venue-stream.port.js";
import { signKalshiRequest } from "./kalshi.adapter.js";

export const DEFAULT_KALSHI_WS_URL =
	"wss://api.elections.kalshi.com/trade-api/ws/v2";
export const MAX_KALSHI_SUBSCRIBED_TICKERS = 25;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const FRAME_IDLE_WATCHDOG_MS = 60_000;

export interface KalshiWsLike {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(
		type: "open" | "message" | "error" | "close",
		listener: (event: unknown) => void,
	): void;
}

export type KalshiWsFactory = (
	url: string,
	headers: Record<string, string>,
) => KalshiWsLike;

export interface KalshiWsStateEvent {
	readonly state: VenueStreamState;
	readonly tickerCount: number;
	readonly reconnectAttempt: number;
	readonly errorCode: string | null;
}

export interface KalshiWsClientConfig {
	readonly apiKey: string;
	readonly apiSecret: string;
	readonly wsUrl?: string;
	readonly maxTickers?: number;
	readonly idleWatchdogMs?: number;
	readonly now?: () => number;
	readonly random?: () => number;
	readonly webSocketFactory?: KalshiWsFactory;
	readonly onStateChange?: (event: KalshiWsStateEvent) => void;
}

interface KalshiTickerFrame {
	readonly type?: unknown;
	readonly sid?: unknown;
	readonly msg?: {
		readonly channel?: unknown;
		readonly sid?: unknown;
		readonly market_ticker?: unknown;
		readonly yes_bid_dollars?: unknown;
		readonly yes_ask_dollars?: unknown;
		readonly price_dollars?: unknown;
		readonly volume_fp?: unknown;
		readonly liquidity_dollars?: unknown;
		readonly ts?: unknown;
	};
}

function defaultWebSocketFactory(
	url: string,
	headers: Record<string, string>,
): KalshiWsLike {
	// Narrow cast avoids DOM lib collapsing Node/undici WebSocketInit to `{}`.
	const WsCtor = globalThis.WebSocket as unknown as new (
		wsUrl: string,
		init: { headers: Record<string, string> },
	) => KalshiWsLike;
	return new WsCtor(url, { headers });
}

function parseOptionalFloat(raw: unknown): number | null {
	if (typeof raw === "number") {
		return Number.isFinite(raw) ? raw : null;
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) return null;
		const parsed = Number.parseFloat(trimmed);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function extractMessageText(event: unknown): string | null {
	if (typeof event === "string") return event;
	if (event && typeof event === "object" && "data" in event) {
		const data = (event as { data?: unknown }).data;
		if (typeof data === "string") return data;
		if (data instanceof ArrayBuffer) {
			return new TextDecoder().decode(data);
		}
		if (ArrayBuffer.isView(data)) {
			return new TextDecoder().decode(data);
		}
	}
	return null;
}

export class KalshiWsClient implements VenueStreamPort {
	readonly venue = "kalshi" as const;
	private readonly apiKey: string;
	private readonly apiSecret: string;
	private readonly wsUrl: string;
	private readonly maxTickers: number;
	private readonly idleWatchdogMs: number;
	private readonly now: () => number;
	private readonly random: () => number;
	private readonly webSocketFactory: KalshiWsFactory;
	private readonly onStateChange:
		| ((event: KalshiWsStateEvent) => void)
		| undefined;

	private state: VenueStreamState = "disabled";
	private socket: KalshiWsLike | null = null;
	private stopped = true;
	private reconnectAttempt = 0;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private idleTimer: ReturnType<typeof setTimeout> | null = null;

	private nextCmdId = 1;
	private sid: number | null = null;
	private subscribeInFlight = false;
	private desiredTickers = new Set<string>();
	private subscribedTickers = new Set<string>();
	private readonly latestQuotes = new Map<string, VenueTickerUpdate>();
	private readonly listeners = new Set<VenueQuoteUpdateListener>();

	constructor(config: KalshiWsClientConfig) {
		if (!config.apiKey || !config.apiSecret) {
			throw new Error("KalshiWsClient requires apiKey and apiSecret");
		}
		this.apiKey = config.apiKey;
		this.apiSecret = config.apiSecret;
		this.wsUrl = config.wsUrl ?? DEFAULT_KALSHI_WS_URL;
		this.maxTickers = Math.min(
			MAX_KALSHI_SUBSCRIBED_TICKERS,
			Math.max(1, config.maxTickers ?? MAX_KALSHI_SUBSCRIBED_TICKERS),
		);
		this.idleWatchdogMs = config.idleWatchdogMs ?? FRAME_IDLE_WATCHDOG_MS;
		this.now = config.now ?? (() => Date.now());
		this.random = config.random ?? (() => Math.random());
		this.webSocketFactory = config.webSocketFactory ?? defaultWebSocketFactory;
		this.onStateChange = config.onStateChange;
	}

	getState(): VenueStreamState {
		return this.state;
	}

	getSnapshot(venueMarketId: string): VenueTickerUpdate | null {
		return this.latestQuotes.get(venueMarketId) ?? null;
	}

	onUpdate(listener: VenueQuoteUpdateListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	subscribeTickers(tickers: readonly string[]): void {
		const next = new Set<string>();
		for (const raw of tickers) {
			const trimmed = raw.trim();
			if (!trimmed) continue;
			next.add(trimmed);
			if (next.size >= this.maxTickers) break;
		}
		this.desiredTickers = next;
		for (const existing of [...this.latestQuotes.keys()]) {
			if (!next.has(existing)) {
				this.latestQuotes.delete(existing);
			}
		}
		if (this.socket && this.socket.readyState === 1) {
			this.reconcileSubscriptions();
		} else if (!this.stopped && this.desiredTickers.size > 0 && !this.socket) {
			this.connect();
		}
		// Never reset an active idle timer on catalog refresh — only arm when idle or clear when empty.
		if (this.desiredTickers.size === 0) {
			if (this.idleTimer) {
				clearTimeout(this.idleTimer);
				this.idleTimer = null;
			}
		} else if (!this.idleTimer) {
			this.resetIdleWatchdog();
		}
	}

	start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.reconnectAttempt = 0;
		this.connect();
	}

	stop(): void {
		this.stopped = true;
		this.clearTimers();
		const sock = this.socket;
		if (sock && sock.readyState === 1 && this.sid !== null) {
			try {
				sock.send(
					JSON.stringify({
						id: this.nextCmdId++,
						cmd: "unsubscribe",
						params: { sids: [this.sid] },
					}),
				);
			} catch {
				// Ignore close-time send failure.
			}
		}
		this.socket = null;
		this.resetSubscriptionState();
		if (sock) {
			try {
				sock.close(1000, "client_stop");
			} catch {
				// Ignore close failure.
			}
		}
		this.setState("disabled", null);
	}

	private setState(next: VenueStreamState, errorCode: string | null): void {
		if (this.state === next && errorCode === null) return;
		this.state = next;
		this.onStateChange?.({
			state: next,
			tickerCount: this.desiredTickers.size,
			reconnectAttempt: this.reconnectAttempt,
			errorCode,
		});
	}

	private clearTimers(): void {
		if (this.reconnectTimer) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
	}

	private resetSubscriptionState(): void {
		this.sid = null;
		this.subscribeInFlight = false;
		this.subscribedTickers.clear();
	}

	private resetIdleWatchdog(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
		if (this.stopped || !this.socket || this.desiredTickers.size === 0) {
			return;
		}
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null;
			if (!this.stopped && this.socket) {
				try {
					this.socket.close(4000, "idle_watchdog");
				} catch {
					// Force disconnect handling on next cycle.
				}
			}
		}, this.idleWatchdogMs);
		this.idleTimer.unref?.();
	}

	private buildWsHeaders(): Record<string, string> {
		const parsedUrl = new URL(this.wsUrl);
		const timestampMs = this.now().toString();
		const signature = signKalshiRequest(
			this.apiSecret,
			timestampMs,
			"GET",
			parsedUrl.pathname,
		);
		return {
			"KALSHI-ACCESS-KEY": this.apiKey,
			"KALSHI-ACCESS-TIMESTAMP": timestampMs,
			"KALSHI-ACCESS-SIGNATURE": signature,
		};
	}

	private connect(): void {
		if (this.stopped || this.socket) return;
		this.clearTimers();
		this.resetSubscriptionState();
		this.setState(
			this.reconnectAttempt > 0 ? "reconnecting" : "connecting",
			null,
		);

		let sock: KalshiWsLike;
		try {
			sock = this.webSocketFactory(this.wsUrl, this.buildWsHeaders());
		} catch {
			this.setState("error", "ws_construct_failed");
			this.scheduleReconnect();
			return;
		}
		this.socket = sock;

		sock.addEventListener("open", () => {
			if (this.socket !== sock || this.stopped) return;
			this.reconnectAttempt = 0;
			this.setState("live", null);
			this.reconcileSubscriptions();
			this.resetIdleWatchdog();
		});

		sock.addEventListener("message", (event) => {
			if (this.socket !== sock || this.stopped) return;
			this.resetIdleWatchdog();
			const text = extractMessageText(event);
			if (text) this.handleFrame(text);
		});

		sock.addEventListener("error", () => {
			if (this.socket !== sock || this.stopped) return;
			this.setState("error", "ws_error");
		});

		sock.addEventListener("close", () => {
			if (this.socket !== sock) return;
			this.socket = null;
			this.resetSubscriptionState();
			if (this.idleTimer) {
				clearTimeout(this.idleTimer);
				this.idleTimer = null;
			}
			if (!this.stopped) {
				this.scheduleReconnect();
			}
		});
	}

	private scheduleReconnect(): void {
		if (this.stopped || this.reconnectTimer) return;
		const exp = Math.min(this.reconnectAttempt, 5);
		const baseDelay = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * 2 ** exp);
		const jitter = Math.round(baseDelay * 0.2 * this.random());
		const delayMs = baseDelay + jitter;
		this.reconnectAttempt += 1;
		this.setState("reconnecting", null);
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			this.connect();
		}, delayMs);
		this.reconnectTimer.unref?.();
	}

	private sendCommand(payload: Record<string, unknown>): void {
		if (this.socket?.readyState !== 1) return;
		try {
			this.socket.send(JSON.stringify(payload));
		} catch {
			// Ignore close-race send errors; close handler resets subscription state.
		}
	}

	private reconcileSubscriptions(): void {
		if (this.socket?.readyState !== 1) return;

		if (this.sid === null) {
			if (this.subscribeInFlight || this.desiredTickers.size === 0) return;
			const initial = [...this.desiredTickers];
			this.subscribeInFlight = true;
			this.subscribedTickers = new Set(initial);
			this.sendCommand({
				id: this.nextCmdId++,
				cmd: "subscribe",
				params: {
					channels: ["ticker"],
					market_tickers: initial,
				},
			});
			return;
		}

		if (this.desiredTickers.size === 0) {
			this.sendCommand({
				id: this.nextCmdId++,
				cmd: "unsubscribe",
				params: { sids: [this.sid] },
			});
			this.resetSubscriptionState();
			return;
		}

		const toAdd: string[] = [];
		for (const ticker of this.desiredTickers) {
			if (!this.subscribedTickers.has(ticker)) toAdd.push(ticker);
		}
		const toRemove: string[] = [];
		for (const ticker of this.subscribedTickers) {
			if (!this.desiredTickers.has(ticker)) toRemove.push(ticker);
		}

		if (toAdd.length > 0) {
			this.sendCommand({
				id: this.nextCmdId++,
				cmd: "update_subscription",
				params: {
					sid: this.sid,
					action: "add_markets",
					market_tickers: toAdd,
				},
			});
			for (const ticker of toAdd) this.subscribedTickers.add(ticker);
		}
		if (toRemove.length > 0) {
			this.sendCommand({
				id: this.nextCmdId++,
				cmd: "update_subscription",
				params: {
					sid: this.sid,
					action: "delete_markets",
					market_tickers: toRemove,
				},
			});
			for (const ticker of toRemove) this.subscribedTickers.delete(ticker);
		}
	}

	private handleFrame(rawText: string): void {
		let frame: KalshiTickerFrame;
		try {
			frame = JSON.parse(rawText) as KalshiTickerFrame;
		} catch {
			return;
		}
		if (!frame || typeof frame !== "object") return;

		if (frame.type === "subscribed" && frame.msg?.channel === "ticker") {
			const ackSid =
				typeof frame.msg.sid === "number"
					? frame.msg.sid
					: typeof frame.sid === "number"
						? frame.sid
						: null;
			this.subscribeInFlight = false;
			if (ackSid !== null) {
				this.sid = ackSid;
				this.reconcileSubscriptions();
			}
			return;
		}

		if (frame.type !== "ticker" || !frame.msg) return;
		const ticker =
			typeof frame.msg.market_ticker === "string"
				? frame.msg.market_ticker.trim()
				: "";
		if (!ticker) return;

		const bestBid = parseOptionalFloat(frame.msg.yes_bid_dollars);
		const bestAsk = parseOptionalFloat(frame.msg.yes_ask_dollars);
		const lastPrice = parseOptionalFloat(frame.msg.price_dollars);
		const hasValidPair =
			bestBid !== null &&
			bestAsk !== null &&
			bestBid >= 0 &&
			bestAsk <= 1 &&
			bestAsk >= bestBid &&
			!(bestBid === bestAsk && (bestBid === 0 || bestBid === 1));
		const hasValidLast = lastPrice !== null && lastPrice > 0 && lastPrice < 1;
		if (!hasValidPair && !hasValidLast) {
			return;
		}
		const volumeUsd = parseOptionalFloat(frame.msg.volume_fp);
		const liquidityUsd = parseOptionalFloat(frame.msg.liquidity_dollars);
		const rawTs = parseOptionalFloat(frame.msg.ts);
		const asOfMs =
			rawTs !== null
				? rawTs < 1e12
					? Math.round(rawTs * 1_000)
					: Math.round(rawTs)
				: this.now();

		const update: VenueTickerUpdate = {
			venue: "kalshi",
			venueMarketId: ticker,
			bestBid: hasValidPair ? bestBid : null,
			bestAsk: hasValidPair ? bestAsk : null,
			lastPrice: hasValidLast ? lastPrice : null,
			volumeUsd,
			liquidityUsd,
			asOfMs,
		};
		this.latestQuotes.set(ticker, update);
		for (const listener of this.listeners) {
			try {
				listener(update);
			} catch {
				// Isolate listener failures.
			}
		}
	}
}
