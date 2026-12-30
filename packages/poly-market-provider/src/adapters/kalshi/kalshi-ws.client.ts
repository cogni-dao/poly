// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/kalshi/kalshi-ws.client`
 * Purpose: Strictly read-only Kalshi WS v2 stream client (`ticker` or
 *   `orderbook_delta`) implementing exact `id` / `sid` / `update_subscription`
 *   / `unsubscribe` protocol over `ws` (Node RFC 6455 `.ping()`/`.on("pong")`/
 *   `.terminate()`) or an injected socket with optional RFC 6455 ping/pong.
 * Scope: Subpath export only (imports `ws` and `signKalshiRequest` which uses
 *   `node:crypto` — NEVER re-exported from root barrel). Zero env vars.
 * Invariants:
 *   - READ_ONLY: only emits `subscribe`, `update_subscription`, `unsubscribe`.
 *   - ZERO_SECRET_LOGS: emits state, ticker_count, reconnect_attempt, error_code,
 *     expected_seq, got_seq, sid, frame_type, update_in_flight only.
 *   - BOUNDED: caps subscriptions at MAX_SUBSCRIBED_TICKERS (25) and inbound
 *     frames at MAX_KALSHI_WS_FRAME_BYTES (1 MiB).
 * Side-effects: outbound WebSocket connection and reconnect/idle/keepalive timers.
 * Links: https://poly.cognidao.org/knowledge/kalshi-market-data-grant,
 *   work/items/task.1791071344, work/items/task.1791071406
 * @public
 */

import NodeWebSocket from "ws";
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
export const MAX_KALSHI_WS_FRAME_BYTES = 1_048_576;
const INITIAL_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const ORDERBOOK_IDLE_WATCHDOG_MS = 60_000;
const TICKER_NO_PING_IDLE_WATCHDOG_MS = 120_000;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 20_000;
const DEFAULT_PONG_TIMEOUT_MS = 10_000;
const ORDERBOOK_KEEPALIVE_INTERVAL_MS = 2_000;
const ORDERBOOK_PONG_TIMEOUT_MS = 2_000;
const MIN_KEEPALIVE_MS = 500;
const UPDATE_ACK_TIMEOUT_MS = 5_000;
const UPDATE_ERROR_COOLDOWN_MS = 5_000;
const RESYNC_FALLBACK_TIMEOUT_MS = 2_000;
const SEQ_GAP_ESCALATION_COUNT = 3;
const SEQ_GAP_ESCALATION_WINDOW_MS = 30_000;

export type KalshiWsChannel = "ticker" | "orderbook_delta";
export type KalshiWsResyncReason =
	| "seq_gap"
	| "socket_close"
	| "socket_error"
	| "empty_subscriptions";

export interface KalshiWsLiveness {
	readonly connectionEpoch: number;
	readonly lastLiveAtMs: number;
}

export interface KalshiOrderbookFrame {
	readonly type: "orderbook_snapshot" | "orderbook_delta";
	readonly marketTicker: string;
	readonly sid: number | null;
	readonly seq: number | null;
	readonly msg: Readonly<Record<string, unknown>>;
	readonly rawFrame: Readonly<Record<string, unknown>>;
	readonly receiptTimeMs: number;
	readonly connectionEpoch?: number;
}

export interface KalshiWsLike {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	terminate?(): void;
	ping?(): void;
	on?(event: "pong", listener: () => void): void;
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
	readonly expectedSeq?: number;
	readonly gotSeq?: number;
	readonly sid?: number | null;
	readonly frameType?: string;
	readonly updateInFlight?: "add_markets" | "delete_markets" | null;
}

export interface KalshiWsClientConfig {
	readonly apiKey: string;
	readonly apiSecret: string;
	readonly wsUrl?: string;
	readonly channel?: KalshiWsChannel;
	readonly maxTickers?: number;
	readonly idleWatchdogMs?: number;
	readonly maxFrameBytes?: number;
	readonly maxBackoffMs?: number;
	readonly keepaliveIntervalMs?: number;
	readonly pongTimeoutMs?: number;
	readonly now?: () => number;
	readonly random?: () => number;
	readonly webSocketFactory?: KalshiWsFactory;
	readonly onStateChange?: (event: KalshiWsStateEvent) => void;
	readonly onOrderbookFrame?: (frame: KalshiOrderbookFrame) => void;
	readonly onResync?: (reason: KalshiWsResyncReason) => void;
}

interface KalshiWireFrame {
	readonly id?: unknown;
	readonly type?: unknown;
	readonly channel?: unknown;
	readonly sid?: unknown;
	readonly seq?: unknown;
	readonly msg?: Readonly<Record<string, unknown>>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function strictPosInt(raw: unknown): number | null {
	return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0
		? raw
		: null;
}

function strictInt(raw: unknown): number | null {
	return typeof raw === "number" && Number.isSafeInteger(raw) ? raw : null;
}

function extractCloseCode(event: unknown): number | null {
	if (!event || typeof event !== "object" || !("code" in event)) return null;
	const code = (event as { code?: unknown }).code;
	return typeof code === "number" && Number.isSafeInteger(code) && code > 0
		? code
		: null;
}

type ExtractedMessage =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "too_large" }
	| { readonly kind: "empty" };

function defaultWebSocketFactory(
	url: string,
	headers: Record<string, string>,
): KalshiWsLike {
	return new NodeWebSocket(url, { headers }) as unknown as KalshiWsLike;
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

function extractMessageText(
	event: unknown,
	maxFrameBytes: number,
): ExtractedMessage {
	let rawText: string | null = null;
	if (typeof event === "string") {
		rawText = event;
	} else if (event && typeof event === "object" && "data" in event) {
		const data = (event as { data?: unknown }).data;
		if (typeof data === "string") {
			rawText = data;
		} else if (data instanceof ArrayBuffer) {
			if (data.byteLength > maxFrameBytes) return { kind: "too_large" };
			return { kind: "text", text: textDecoder.decode(data) };
		} else if (ArrayBuffer.isView(data)) {
			if (data.byteLength > maxFrameBytes) return { kind: "too_large" };
			return { kind: "text", text: textDecoder.decode(data) };
		}
	}
	if (!rawText) return { kind: "empty" };
	if (
		rawText.length > maxFrameBytes / 4 &&
		textEncoder.encode(rawText).byteLength > maxFrameBytes
	) {
		return { kind: "too_large" };
	}
	return { kind: "text", text: rawText };
}

export class KalshiWsClient implements VenueStreamPort {
	readonly venue = "kalshi" as const;
	private readonly apiKey: string;
	private readonly apiSecret: string;
	private readonly wsUrl: string;
	private readonly channel: KalshiWsChannel;
	private readonly maxTickers: number;
	private readonly explicitIdleWatchdogMs: number | undefined;
	private readonly maxFrameBytes: number;
	private readonly maxBackoffMs: number;
	private readonly keepaliveIntervalMs: number;
	private readonly pongTimeoutMs: number;
	private readonly now: () => number;
	private readonly random: () => number;
	private readonly webSocketFactory: KalshiWsFactory;
	private readonly onStateChange:
		| ((event: KalshiWsStateEvent) => void)
		| undefined;
	private readonly onOrderbookFrame:
		| ((frame: KalshiOrderbookFrame) => void)
		| undefined;
	private readonly onResync:
		| ((reason: KalshiWsResyncReason) => void)
		| undefined;

	private state: VenueStreamState = "disabled";
	private socket: KalshiWsLike | null = null;
	private stopped = true;
	private reconnectAttempt = 0;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private pingTimer: ReturnType<typeof setInterval> | null = null;
	private pongTimer: ReturnType<typeof setTimeout> | null = null;
	private pendingCloseCode: string | null = null;
	private connectionEpoch = 0;
	private lastLiveAtMs: number | null = null;

	private nextCmdId = 1;
	private sid: number | null = null;
	private lastSeq: number | null = null;
	private subscribeInFlight = false;
	private pendingUpdate: {
		readonly id: number;
		readonly action: "add_markets" | "delete_markets";
		readonly tickers: readonly string[];
		readonly sid: number;
	} | null = null;
	private pendingUpdateTimer: ReturnType<typeof setTimeout> | null = null;
	private resyncingSid: number | null = null;
	private resyncUnsubCmdId: number | null = null;
	private resyncFallbackTimer: ReturnType<typeof setTimeout> | null = null;
	private seqGapTimesMs: number[] = [];
	private addErrorCooldownUntilMs = new Map<string, number>();
	private deleteErrorCooldownUntilMs = new Map<string, number>();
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
		this.channel = config.channel ?? "ticker";
		this.maxTickers = Math.min(
			MAX_KALSHI_SUBSCRIBED_TICKERS,
			Math.max(1, config.maxTickers ?? MAX_KALSHI_SUBSCRIBED_TICKERS),
		);
		this.explicitIdleWatchdogMs = config.idleWatchdogMs;
		this.maxFrameBytes = Math.max(
			1_024,
			config.maxFrameBytes ?? MAX_KALSHI_WS_FRAME_BYTES,
		);
		this.maxBackoffMs = Math.max(
			INITIAL_BACKOFF_MS,
			config.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
		);
		const defaultKeepaliveMs =
			this.channel === "orderbook_delta"
				? ORDERBOOK_KEEPALIVE_INTERVAL_MS
				: DEFAULT_KEEPALIVE_INTERVAL_MS;
		const defaultPongTimeoutMs =
			this.channel === "orderbook_delta"
				? ORDERBOOK_PONG_TIMEOUT_MS
				: DEFAULT_PONG_TIMEOUT_MS;
		this.keepaliveIntervalMs = Math.max(
			MIN_KEEPALIVE_MS,
			config.keepaliveIntervalMs ?? defaultKeepaliveMs,
		);
		this.pongTimeoutMs = Math.max(
			MIN_KEEPALIVE_MS,
			config.pongTimeoutMs ?? defaultPongTimeoutMs,
		);
		this.now = config.now ?? (() => Date.now());
		this.random = config.random ?? (() => Math.random());
		this.webSocketFactory = config.webSocketFactory ?? defaultWebSocketFactory;
		this.onStateChange = config.onStateChange;
		this.onOrderbookFrame = config.onOrderbookFrame;
		this.onResync = config.onResync;
	}

	getState(): VenueStreamState {
		return this.state;
	}

	getLiveness(): KalshiWsLiveness | null {
		if (
			this.stopped ||
			this.state !== "live" ||
			this.socket === null ||
			this.socket.readyState !== 1 ||
			this.sid === null ||
			this.resyncingSid !== null ||
			this.pendingCloseCode !== null ||
			this.lastLiveAtMs === null
		) {
			return null;
		}
		return {
			connectionEpoch: this.connectionEpoch,
			lastLiveAtMs: this.lastLiveAtMs,
		};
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
		for (const existing of [...this.addErrorCooldownUntilMs.keys()]) {
			if (!next.has(existing)) {
				this.addErrorCooldownUntilMs.delete(existing);
			}
		}
		for (const existing of [...this.deleteErrorCooldownUntilMs.keys()]) {
			if (next.has(existing)) {
				this.deleteErrorCooldownUntilMs.delete(existing);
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
			if (this.pingTimer) {
				clearInterval(this.pingTimer);
				this.pingTimer = null;
			}
			this.clearPongTimer();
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
		this.pendingCloseCode = null;
		this.lastLiveAtMs = null;
		this.seqGapTimesMs = [];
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

	private emitDiagnostic(
		errorCode: string,
		details?: Pick<
			KalshiWsStateEvent,
			"expectedSeq" | "gotSeq" | "sid" | "frameType" | "updateInFlight"
		>,
	): void {
		this.onStateChange?.({
			state: this.state,
			tickerCount: this.desiredTickers.size,
			reconnectAttempt: this.reconnectAttempt,
			errorCode,
			...(details?.expectedSeq !== undefined
				? { expectedSeq: details.expectedSeq }
				: {}),
			...(details?.gotSeq !== undefined ? { gotSeq: details.gotSeq } : {}),
			...(details?.sid !== undefined ? { sid: details.sid } : {}),
			...(details?.frameType !== undefined
				? { frameType: details.frameType }
				: {}),
			...(details?.updateInFlight !== undefined
				? { updateInFlight: details.updateInFlight }
				: {}),
		});
	}

	private effectiveIdleWatchdogMs(sock: KalshiWsLike | null): number {
		if (this.explicitIdleWatchdogMs !== undefined) {
			return this.explicitIdleWatchdogMs;
		}
		if (this.channel === "orderbook_delta") {
			return ORDERBOOK_IDLE_WATCHDOG_MS;
		}
		return typeof sock?.ping === "function"
			? ORDERBOOK_IDLE_WATCHDOG_MS
			: TICKER_NO_PING_IDLE_WATCHDOG_MS;
	}

	private clearPongTimer(): void {
		if (this.pongTimer) {
			clearTimeout(this.pongTimer);
			this.pongTimer = null;
		}
	}

	private clearPendingUpdate(): void {
		if (this.pendingUpdateTimer) {
			clearTimeout(this.pendingUpdateTimer);
			this.pendingUpdateTimer = null;
		}
		this.pendingUpdate = null;
	}

	private clearResyncState(): void {
		if (this.resyncFallbackTimer) {
			clearTimeout(this.resyncFallbackTimer);
			this.resyncFallbackTimer = null;
		}
		this.resyncingSid = null;
		this.resyncUnsubCmdId = null;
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
		if (this.pingTimer) {
			clearInterval(this.pingTimer);
			this.pingTimer = null;
		}
		if (this.pendingUpdateTimer) {
			clearTimeout(this.pendingUpdateTimer);
			this.pendingUpdateTimer = null;
		}
		if (this.resyncFallbackTimer) {
			clearTimeout(this.resyncFallbackTimer);
			this.resyncFallbackTimer = null;
		}
		this.clearPongTimer();
	}

	private resetSubscriptionState(): void {
		this.sid = null;
		this.lastSeq = null;
		this.subscribeInFlight = false;
		this.clearPendingUpdate();
		this.clearResyncState();
		this.addErrorCooldownUntilMs.clear();
		this.deleteErrorCooldownUntilMs.clear();
		this.subscribedTickers.clear();
	}

	private closeOrTerminate(
		sock: KalshiWsLike,
		code: number,
		reason: string,
		forceTerminate: boolean,
	): void {
		try {
			if (forceTerminate && typeof sock.terminate === "function") {
				sock.terminate();
			} else {
				sock.close(code, reason);
			}
		} catch {
			// Force disconnect handling on next cycle.
		}
	}

	private startKeepalive(sock: KalshiWsLike): void {
		if (typeof sock.ping !== "function") return;
		if (this.pingTimer) {
			clearInterval(this.pingTimer);
			this.pingTimer = null;
		}
		this.clearPongTimer();
		this.pingTimer = setInterval(() => {
			if (this.stopped || this.socket !== sock || sock.readyState !== 1) return;
			if (!this.pongTimer) {
				this.pongTimer = setTimeout(() => {
					this.pongTimer = null;
					if (!this.stopped && this.socket === sock) {
						this.pendingCloseCode = "pong_timeout";
						this.lastLiveAtMs = null;
						this.closeOrTerminate(sock, 4000, "pong_timeout", true);
					}
				}, this.pongTimeoutMs);
				this.pongTimer.unref?.();
			}
			try {
				sock.ping?.();
			} catch {
				// Close handler covers dead sockets.
			}
		}, this.keepaliveIntervalMs);
		this.pingTimer.unref?.();
	}

	private resetIdleWatchdog(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
		if (this.stopped || !this.socket || this.desiredTickers.size === 0) {
			return;
		}
		const timeoutMs = this.effectiveIdleWatchdogMs(this.socket);
		this.idleTimer = setTimeout(() => {
			this.idleTimer = null;
			if (!this.stopped && this.socket) {
				this.pendingCloseCode = "idle_watchdog";
				this.lastLiveAtMs = null;
				this.closeOrTerminate(this.socket, 4000, "idle_watchdog", true);
			}
		}, timeoutMs);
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
		this.lastLiveAtMs = null;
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
			this.pendingCloseCode = null;
			this.connectionEpoch += 1;
			this.lastLiveAtMs = null;
			this.reconnectAttempt = 0;
			this.setState("live", null);
			this.reconcileSubscriptions();
			this.resetIdleWatchdog();
			this.startKeepalive(sock);
		});

		if (typeof sock.ping === "function") {
			const onPong = () => {
				if (this.socket !== sock || this.stopped) return;
				this.clearPongTimer();
				this.resetIdleWatchdog();
				if (this.pendingCloseCode === null && this.resyncingSid === null) {
					this.lastLiveAtMs = this.now();
				}
			};
			if (typeof sock.on === "function") {
				// ws v8 EventTarget.addEventListener silently ignores "pong"; bind via EventEmitter.
				sock.on("pong", onPong);
			} else {
				try {
					(
						sock as {
							addEventListener: (
								type: string,
								listener: (event: unknown) => void,
							) => void;
						}
					).addEventListener("pong", onPong);
				} catch {
					// Ignore sockets that expose ping() without DOM-style "pong" events.
				}
			}
		}

		sock.addEventListener("message", (event) => {
			if (this.socket !== sock || this.stopped) return;
			this.resetIdleWatchdog();
			const extracted = extractMessageText(event, this.maxFrameBytes);
			if (extracted.kind === "too_large") {
				this.emitDiagnostic("ws_frame_too_large");
				return;
			}
			if (extracted.kind === "text") {
				this.handleFrame(extracted.text);
			}
		});

		sock.addEventListener("error", () => {
			if (this.socket !== sock || this.stopped) return;
			this.lastLiveAtMs = null;
			this.setState("error", "ws_error");
			this.onResync?.("socket_error");
		});

		sock.addEventListener("close", (event) => {
			if (this.socket !== sock) return;
			const pending = this.pendingCloseCode;
			this.pendingCloseCode = null;
			this.lastLiveAtMs = null;
			this.socket = null;
			this.resetSubscriptionState();
			this.clearTimers();
			if (!this.stopped) {
				if (pending !== "seq_gap") {
					this.onResync?.("socket_close");
				}
				const code = extractCloseCode(event);
				const errorCode =
					pending ?? (code !== null ? `ws_close_${code}` : "ws_closed");
				this.scheduleReconnect(errorCode);
			}
		});
	}

	private scheduleReconnect(errorCode: string | null = null): void {
		if (this.stopped || this.reconnectTimer) return;
		const exp = Math.min(this.reconnectAttempt, 5);
		const baseDelay = Math.min(
			this.maxBackoffMs,
			INITIAL_BACKOFF_MS * 2 ** exp,
		);
		const jitter = Math.round(baseDelay * 0.2 * this.random());
		const delayMs = Math.min(this.maxBackoffMs, baseDelay + jitter);
		this.reconnectAttempt += 1;
		this.setState("reconnecting", errorCode);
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

	private beginInPlaceResyncOrClose(diag: {
		readonly errorCode: string;
		readonly expectedSeq?: number;
		readonly gotSeq?: number;
		readonly sid: number | null;
		readonly frameType?: string;
		readonly updateInFlight: "add_markets" | "delete_markets" | null;
	}): void {
		this.emitDiagnostic(diag.errorCode, {
			expectedSeq: diag.expectedSeq,
			gotSeq: diag.gotSeq,
			sid: diag.sid,
			frameType: diag.frameType,
			updateInFlight: diag.updateInFlight,
		});
		const nowMs = this.now();
		const cutoffMs = nowMs - SEQ_GAP_ESCALATION_WINDOW_MS;
		this.seqGapTimesMs = this.seqGapTimesMs.filter((t) => t >= cutoffMs);
		this.seqGapTimesMs.push(nowMs);

		const oldSid = this.sid;
		const sock = this.socket;
		this.lastLiveAtMs = null;
		if (
			oldSid === null ||
			sock === null ||
			sock.readyState !== 1 ||
			this.seqGapTimesMs.length >= SEQ_GAP_ESCALATION_COUNT
		) {
			this.lastSeq = null;
			this.clearPendingUpdate();
			this.clearResyncState();
			this.pendingCloseCode = "seq_gap";
			try {
				sock?.close(4001, "seq_gap");
			} catch {
				// Close handler covers dead sockets.
			}
			return;
		}

		this.clearPendingUpdate();
		this.clearResyncState();
		this.resyncingSid = oldSid;
		this.sid = null;
		this.lastSeq = null;
		this.subscribeInFlight = false;
		this.subscribedTickers.clear();
		const unsubCmdId = this.nextCmdId++;
		this.resyncUnsubCmdId = unsubCmdId;
		this.sendCommand({
			id: unsubCmdId,
			cmd: "unsubscribe",
			params: { sids: [oldSid] },
		});
		this.resyncFallbackTimer = setTimeout(() => {
			this.resyncFallbackTimer = null;
			if (
				this.stopped ||
				this.socket !== sock ||
				this.pendingCloseCode !== null ||
				this.resyncingSid !== oldSid
			) {
				return;
			}
			this.pendingCloseCode = "seq_gap";
			try {
				sock.close(4001, "seq_gap");
			} catch {
				// Close handler covers dead sockets.
			}
		}, RESYNC_FALLBACK_TIMEOUT_MS);
		this.resyncFallbackTimer.unref?.();
	}

	private reconcileSubscriptions(): void {
		if (this.socket?.readyState !== 1) return;
		if (this.pendingCloseCode !== null || this.resyncingSid !== null) return;

		if (this.sid === null) {
			if (this.subscribeInFlight || this.desiredTickers.size === 0) return;
			const initial = [...this.desiredTickers];
			this.subscribeInFlight = true;
			this.subscribedTickers = new Set(initial);
			this.sendCommand({
				id: this.nextCmdId++,
				cmd: "subscribe",
				params: {
					channels: [this.channel],
					market_tickers: initial,
				},
			});
			return;
		}

		if (this.desiredTickers.size === 0) {
			this.lastLiveAtMs = null;
			this.sendCommand({
				id: this.nextCmdId++,
				cmd: "unsubscribe",
				params: { sids: [this.sid] },
			});
			this.resetSubscriptionState();
			this.onResync?.("empty_subscriptions");
			return;
		}

		if (this.pendingUpdate !== null) return;

		const nowMs = this.now();
		const toAdd: string[] = [];
		for (const ticker of this.desiredTickers) {
			if (this.subscribedTickers.has(ticker)) continue;
			const cooldownUntil = this.addErrorCooldownUntilMs.get(ticker);
			if (cooldownUntil !== undefined) {
				if (cooldownUntil > nowMs) continue;
				this.addErrorCooldownUntilMs.delete(ticker);
			}
			toAdd.push(ticker);
		}
		const toRemove: string[] = [];
		for (const ticker of this.subscribedTickers) {
			if (this.desiredTickers.has(ticker)) continue;
			const cooldownUntil = this.deleteErrorCooldownUntilMs.get(ticker);
			if (cooldownUntil !== undefined) {
				if (cooldownUntil > nowMs) continue;
				this.deleteErrorCooldownUntilMs.delete(ticker);
			}
			toRemove.push(ticker);
		}

		if (toAdd.length === 0 && toRemove.length === 0) return;

		const sock = this.socket;
		const cmdId = this.nextCmdId++;
		const action: "add_markets" | "delete_markets" =
			toAdd.length > 0 ? "add_markets" : "delete_markets";
		const tickers = toAdd.length > 0 ? toAdd : toRemove;
		this.pendingUpdate = { id: cmdId, action, tickers, sid: this.sid };
		this.sendCommand({
			id: cmdId,
			cmd: "update_subscription",
			params: {
				sid: this.sid,
				action,
				market_tickers: tickers,
			},
		});
		this.pendingUpdateTimer = setTimeout(() => {
			this.pendingUpdateTimer = null;
			if (
				this.stopped ||
				this.socket !== sock ||
				this.pendingCloseCode !== null ||
				this.resyncingSid !== null ||
				this.sid === null ||
				this.pendingUpdate?.id !== cmdId
			) {
				return;
			}
			const pendingAction = this.pendingUpdate.action;
			const pendingSid = this.sid;
			try {
				this.onResync?.("seq_gap");
			} catch {
				// Isolate listener failures.
			}
			if (
				this.stopped ||
				this.pendingCloseCode !== null ||
				this.socket !== sock ||
				this.sid !== pendingSid ||
				this.resyncingSid !== null
			) {
				return;
			}
			this.beginInPlaceResyncOrClose({
				errorCode: "update_subscription_timeout",
				sid: pendingSid,
				updateInFlight: pendingAction,
			});
		}, UPDATE_ACK_TIMEOUT_MS);
		this.pendingUpdateTimer.unref?.();
	}

	private handleFrame(rawText: string): void {
		let frame: KalshiWireFrame;
		try {
			frame = JSON.parse(rawText) as KalshiWireFrame;
		} catch {
			return;
		}
		if (!frame || typeof frame !== "object") return;
		const msg =
			frame.msg && typeof frame.msg === "object" && !Array.isArray(frame.msg)
				? frame.msg
				: undefined;
		if (this.pendingCloseCode !== null) return;
		const frameId = strictPosInt(frame.id);
		const frameSid = strictPosInt(msg?.sid) ?? strictPosInt(frame.sid);

		if (frame.type === "unsubscribed") {
			if (
				this.resyncingSid !== null &&
				((frameId !== null && frameId === this.resyncUnsubCmdId) ||
					(frameSid !== null && frameSid === this.resyncingSid))
			) {
				this.clearResyncState();
				this.reconcileSubscriptions();
			}
			return;
		}

		if (frame.type === "ok") {
			if (this.resyncingSid === null) {
				this.lastLiveAtMs = this.now();
			}
			const matchingUpdate =
				this.pendingUpdate !== null && frameId === this.pendingUpdate.id
					? this.pendingUpdate
					: null;
			if (
				this.channel === "orderbook_delta" &&
				this.resyncingSid === null &&
				this.sid !== null &&
				frameSid === this.sid
			) {
				const seq = strictPosInt(frame.seq);
				if (seq !== null) {
					if (this.lastSeq === null || seq === this.lastSeq + 1) {
						this.lastSeq = seq;
					} else {
						this.emitDiagnostic("ok_seq_noncontiguous", {
							expectedSeq: this.lastSeq + 1,
							gotSeq: seq,
							sid: this.sid,
							frameType: "ok",
							updateInFlight: this.pendingUpdate?.action ?? null,
						});
					}
				}
			}
			if (matchingUpdate !== null) {
				this.clearPendingUpdate();
				if (matchingUpdate.action === "add_markets") {
					for (const ticker of matchingUpdate.tickers) {
						this.addErrorCooldownUntilMs.delete(ticker);
						this.subscribedTickers.add(ticker);
					}
				} else {
					for (const ticker of matchingUpdate.tickers) {
						this.deleteErrorCooldownUntilMs.delete(ticker);
						this.subscribedTickers.delete(ticker);
					}
				}
				this.reconcileSubscriptions();
			}
			return;
		}

		if (frame.type === "subscribed") {
			if (this.resyncingSid !== null) return;
			const ackChannel =
				typeof msg?.channel === "string"
					? msg.channel
					: typeof frame.channel === "string"
						? frame.channel
						: null;
			if (ackChannel !== this.channel) return;
			const ackSid = strictPosInt(msg?.sid) ?? strictPosInt(frame.sid);
			this.subscribeInFlight = false;
			if (ackSid !== null) {
				this.sid = ackSid;
				this.lastSeq = null;
				this.lastLiveAtMs = this.now();
				this.reconcileSubscriptions();
			}
			return;
		}

		if (frame.type === "error") {
			const code = strictInt(msg?.code);
			const errorCode =
				code !== null ? `kalshi_ws_error_${code}` : "kalshi_ws_error_unknown";
			if (
				this.resyncingSid !== null &&
				frameId !== null &&
				frameId === this.resyncUnsubCmdId
			) {
				this.emitDiagnostic(errorCode, { sid: this.resyncingSid });
				const sock = this.socket;
				this.lastSeq = null;
				this.clearPendingUpdate();
				this.clearResyncState();
				this.pendingCloseCode = "seq_gap";
				try {
					sock?.close(4001, "seq_gap");
				} catch {
					// Close handler covers dead sockets.
				}
				return;
			}
			const matchingUpdate =
				this.pendingUpdate !== null && frameId === this.pendingUpdate.id
					? this.pendingUpdate
					: null;
			// Non-fatal WS error frame: emit diagnostic without mutating this.state away from "live".
			this.emitDiagnostic(
				errorCode,
				matchingUpdate !== null
					? { sid: this.sid, updateInFlight: matchingUpdate.action }
					: undefined,
			);
			if (matchingUpdate !== null) {
				this.clearPendingUpdate();
				const cooldownUntil = this.now() + UPDATE_ERROR_COOLDOWN_MS;
				if (matchingUpdate.action === "add_markets") {
					for (const ticker of matchingUpdate.tickers) {
						if (this.desiredTickers.has(ticker)) {
							this.addErrorCooldownUntilMs.set(ticker, cooldownUntil);
						}
					}
				} else {
					for (const ticker of matchingUpdate.tickers) {
						if (
							!this.desiredTickers.has(ticker) &&
							this.subscribedTickers.has(ticker)
						) {
							this.deleteErrorCooldownUntilMs.set(ticker, cooldownUntil);
						}
					}
				}
				this.reconcileSubscriptions();
			}
			return;
		}

		if (this.channel === "orderbook_delta") {
			if (this.pendingCloseCode !== null || this.resyncingSid !== null) return;
			if (
				(frame.type !== "orderbook_snapshot" &&
					frame.type !== "orderbook_delta") ||
				!msg
			) {
				return;
			}
			if (this.sid !== null && frameSid !== null && frameSid !== this.sid) {
				return;
			}
			const seq = strictPosInt(frame.seq);
			if (seq !== null) {
				if (this.lastSeq !== null && seq !== this.lastSeq + 1) {
					const expectedSeq = this.lastSeq + 1;
					const sid = this.sid;
					const sock = this.socket;
					const updateInFlight = this.pendingUpdate?.action ?? null;
					const frameType = frame.type;
					try {
						this.onResync?.("seq_gap");
					} catch {
						// Isolate listener failures.
					}
					if (
						this.stopped ||
						this.pendingCloseCode !== null ||
						this.socket !== sock ||
						this.sid !== sid ||
						this.resyncingSid !== null
					) {
						return;
					}
					this.beginInPlaceResyncOrClose({
						errorCode: "seq_gap",
						expectedSeq,
						gotSeq: seq,
						sid,
						frameType,
						updateInFlight,
					});
					return;
				}
				this.lastSeq = seq;
			}
			const marketTicker =
				typeof msg.market_ticker === "string"
					? msg.market_ticker.trim().toUpperCase()
					: "";
			if (!marketTicker) return;
			const receiptTimeMs = this.now();
			this.lastLiveAtMs = receiptTimeMs;
			try {
				this.onOrderbookFrame?.({
					type: frame.type,
					marketTicker,
					sid: frameSid,
					seq,
					msg,
					rawFrame: frame as Readonly<Record<string, unknown>>,
					receiptTimeMs,
					connectionEpoch: this.connectionEpoch,
				});
			} catch {
				// Isolate listener failures.
			}
			return;
		}

		if (frame.type !== "ticker" || !msg) return;
		const ticker =
			typeof msg.market_ticker === "string" ? msg.market_ticker.trim() : "";
		if (!ticker) return;

		const bestBid = parseOptionalFloat(msg.yes_bid_dollars);
		const bestAsk = parseOptionalFloat(msg.yes_ask_dollars);
		const lastPrice = parseOptionalFloat(msg.price_dollars);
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
		const volumeUsd = parseOptionalFloat(msg.volume_fp);
		const liquidityUsd = parseOptionalFloat(msg.liquidity_dollars);
		const rawTs = parseOptionalFloat(msg.ts);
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
		this.lastLiveAtMs = this.now();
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
