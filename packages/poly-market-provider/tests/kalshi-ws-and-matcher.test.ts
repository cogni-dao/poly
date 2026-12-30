// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
	KalshiWsClient,
	type KalshiWsLike,
	matchPolymarketToKalshi,
	normalizeKalshiMarket,
	type PolyMatchCandidate,
	requiredKalshiSeriesForCandidates,
} from "../src/adapters/kalshi/index.js";
import {
	buildKalshiVenueEnvelope,
	buildPolymarketVenueEnvelope,
	KALSHI_FALLBACK_URL,
	normalizeBinaryBook,
} from "../src/index.js";

const { privateKey: TEST_RSA_PEM } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	privateKeyEncoding: { type: "pkcs8", format: "pem" },
	publicKeyEncoding: { type: "spki", format: "pem" },
});

class FakeWs implements KalshiWsLike {
	readyState = 0;
	readonly sent: Record<string, unknown>[] = [];
	readonly closed: { code?: number; reason?: string }[] = [];
	private readonly handlers = new Map<string, ((ev: unknown) => void)[]>();

	addEventListener(
		type: "open" | "message" | "error" | "close",
		listener: (ev: unknown) => void,
	): void {
		const list = this.handlers.get(type) ?? [];
		list.push(listener);
		this.handlers.set(type, list);
	}

	emit(type: "open" | "message" | "error" | "close", ev?: unknown): void {
		if (type === "open") this.readyState = 1;
		if (type === "close") this.readyState = 3;
		for (const h of this.handlers.get(type) ?? []) h(ev);
	}

	send(data: string): void {
		this.sent.push(JSON.parse(data) as Record<string, unknown>);
	}

	close(code?: number, reason?: string): void {
		this.closed.push({ code, reason });
		this.readyState = 3;
	}
}

describe("venue-stream port & envelope builders", () => {
	it("normalizes and flips inverted binary books safely and rejects crossed books", () => {
		const flipped = normalizeBinaryBook({
			bestBid: 0.38,
			bestAsk: 0.42,
			invert: true,
		});
		expect(flipped.valid).toBe(true);
		expect(flipped.bestBid).toBeCloseTo(0.58, 6);
		expect(flipped.bestAsk).toBeCloseTo(0.62, 6);
		expect(flipped.mid).toBeCloseTo(0.6, 6);
		expect(flipped.spreadCents).toBeCloseTo(4, 2);

		const crossed = normalizeBinaryBook({
			bestBid: 0.65,
			bestAsk: 0.55,
			invert: true,
		});
		expect(crossed.valid).toBe(false);
		expect(crossed.mid).toBeNull();

		const emptyZero = normalizeBinaryBook({
			bestBid: 0,
			bestAsk: 0,
			lastPrice: 0,
			invert: false,
		});
		expect(emptyZero.valid).toBe(false);
		expect(emptyZero.mid).toBeNull();
		const emptyFallback = normalizeBinaryBook({
			bestBid: 0,
			bestAsk: 0,
			lastPrice: 0.44,
			invert: true,
		});
		expect(emptyFallback.valid).toBe(true);
		expect(emptyFallback.mid).toBeCloseTo(0.56, 6);
		expect(emptyFallback.bestBid).toBeNull();
	});

	it("emits null prices and root kalshi fallback when unmatched", () => {
		const env = buildKalshiVenueEnvelope({
			conditionId: "0xabc",
			outcomes: ["Nuggets", "Warriors"],
			status: "unmatched",
			seriesTicker: "KXNBAGAME",
		});
		expect(env.envelopeVersion).toBe("poly.venue-quote.v1");
		expect(env.mid).toBeNull();
		expect(env.bestBid).toBeNull();
		expect(env.bestAsk).toBeNull();
		expect(env.attribution.url).toBe(KALSHI_FALLBACK_URL);
		expect(env.attribution.isExactMarketUrl).toBe(false);

		const unavail = buildKalshiVenueEnvelope({
			conditionId: "0xabc",
			outcomes: ["Nuggets", "Warriors"],
			status: "unavailable",
			seriesTicker: "KXNBAGAME",
			matchConfidence: 1.5,
		});
		expect(unavail.attribution.url).toBe(KALSHI_FALLBACK_URL);
		expect(unavail.attribution.isExactMarketUrl).toBe(false);
		expect(unavail.matchConfidence).toBeNull();

		const polyEnv = buildPolymarketVenueEnvelope({
			conditionId: "0xabc",
			outcomes: ["Nuggets", "Warriors"],
			mid: 0.52,
			bestBid: 0.51,
			bestAsk: 0.53,
			spreadCents: 2,
			volumeUsd: 1000,
			liquidityUsd: 500,
			asOfMs: 1_700_000_000_000,
			polymarketUrl: "https://polymarket.com/event/nuggets-warriors",
		});
		expect(polyEnv.status).toBe("live");
		expect(polyEnv.mid).toBeCloseTo(0.52, 6);
	});
});

describe("Kalshi normalizer & WS v2 wire protocol", () => {
	it("treats both status='active' and status='open' as active", () => {
		const base = {
			ticker: "KXBTC15M-26DEC260130-30",
			title: "BTC up 15m",
			event_ticker: "KXBTC15M-26DEC260130",
			expiration_time: "2026-12-26T06:30:00Z",
			yes_bid_dollars: "0.4900",
			yes_ask_dollars: "0.5100",
			no_bid_dollars: "0.4900",
			no_ask_dollars: "0.5100",
			volume_fp: "1234.50",
			volume_24h_fp: "1234.50",
		};
		expect(normalizeKalshiMarket({ ...base, status: "open" }).active).toBe(
			true,
		);
		expect(normalizeKalshiMarket({ ...base, status: "active" }).active).toBe(
			true,
		);
		expect(normalizeKalshiMarket({ ...base, status: "closed" }).active).toBe(
			false,
		);
	});

	it("uses exact id/sid/update_subscription/unsubscribe protocol and coalesces pre-ack diffs", () => {
		const sockets: FakeWs[] = [];
		const seenHeaders: Record<string, string>[] = [];
		const states: string[] = [];
		const updates: unknown[] = [];

		const client = new KalshiWsClient({
			apiKey: "key-test-123",
			apiSecret: TEST_RSA_PEM,
			now: () => 1_798_265_000_000,
			webSocketFactory: (_url, headers) => {
				seenHeaders.push(headers);
				const ws = new FakeWs();
				sockets.push(ws);
				return ws;
			},
			onStateChange: (ev) => {
				states.push(ev.state);
				expect(JSON.stringify(ev)).not.toContain("PRIVATE KEY");
				expect(JSON.stringify(ev)).not.toContain("key-test-123");
			},
		});
		client.onUpdate((u) => updates.push(u));
		client.start();
		client.subscribeTickers(["T1", "T2"]);

		expect(seenHeaders[0]?.["KALSHI-ACCESS-KEY"]).toBe("key-test-123");
		expect(seenHeaders[0]?.["KALSHI-ACCESS-SIGNATURE"]).toBeTruthy();

		const ws = sockets[0];
		if (!ws) throw new Error("expected socket");
		ws.emit("open");
		expect(ws.sent[0]).toMatchObject({
			id: 1,
			cmd: "subscribe",
			params: { channels: ["ticker"], market_tickers: ["T1", "T2"] },
		});

		// Update tickers BEFORE subscribed ack arrives — must coalesce until sid returns.
		client.subscribeTickers(["T2", "T3"]);
		expect(ws.sent).toHaveLength(1);

		ws.emit("message", {
			data: JSON.stringify({
				type: "subscribed",
				msg: { channel: "ticker", sid: 42 },
			}),
		});
		expect(ws.sent[1]).toMatchObject({
			id: 2,
			cmd: "update_subscription",
			params: { sid: 42, action: "add_markets", market_tickers: ["T3"] },
		});
		// Serialized update_subscription: delete_markets waits for ok ack on id=2.
		expect(ws.sent).toHaveLength(2);
		ws.emit("message", {
			data: JSON.stringify({ type: "ok", id: 2, sid: 42 }),
		});
		expect(ws.sent[2]).toMatchObject({
			id: 3,
			cmd: "update_subscription",
			params: { sid: 42, action: "delete_markets", market_tickers: ["T1"] },
		});

		ws.emit("message", {
			data: JSON.stringify({
				type: "ticker",
				msg: {
					market_ticker: "T2",
					yes_bid_dollars: "0.4500",
					yes_ask_dollars: "0.4700",
					price_dollars: "0.4600",
					volume_fp: "500.00",
					ts: 1_798_265_010,
				},
			}),
		});
		expect(updates).toHaveLength(1);
		expect(client.getSnapshot("T2")).toMatchObject({
			venue: "kalshi",
			venueMarketId: "T2",
			bestBid: 0.45,
			bestAsk: 0.47,
			lastPrice: 0.46,
			liquidityUsd: null,
		});

		ws.emit("message", {
			data: JSON.stringify({
				type: "ticker",
				msg: {
					market_ticker: "T2",
					yes_bid_dollars: "0.7000",
					yes_ask_dollars: "0.6000",
				},
			}),
		});
		ws.emit("message", {
			data: JSON.stringify({
				type: "ticker",
				msg: {
					market_ticker: "T2",
					yes_bid_dollars: "0.0000",
					yes_ask_dollars: "0.0000",
				},
			}),
		});
		// Invalid crossed and empty 0/0 frames must be dropped without overwriting T2.
		expect(updates).toHaveLength(1);
		client.stop();
		expect(ws.sent[3]).toMatchObject({
			id: 4,
			cmd: "unsubscribe",
			params: { sids: [42] },
		});
		expect(states).toContain("live");
		expect(states[states.length - 1]).toBe("disabled");
	});

	it("reconnects on idle watchdog when desiredTickers non-empty", () => {
		vi.useFakeTimers();
		const sockets: FakeWs[] = [];
		const client = new KalshiWsClient({
			apiKey: "key-test-123",
			apiSecret: TEST_RSA_PEM,
			idleWatchdogMs: 100,
			random: () => 0,
			webSocketFactory: () => {
				const ws = new FakeWs();
				sockets.push(ws);
				return ws;
			},
		});
		client.start();
		client.subscribeTickers(["T1"]);
		sockets[0]?.emit("open");
		vi.advanceTimersByTime(50);
		// Refreshing tickers must not reset the active idle watchdog.
		client.subscribeTickers(["T1"]);
		vi.advanceTimersByTime(60);
		expect(sockets[0]?.closed[0]).toMatchObject({ code: 4000 });
		client.stop();
		vi.useRealTimers();
	});

	it("sends RFC 6455 pings every 2s on orderbook_delta, binds .on('pong'), tracks getLiveness(), and terminates on missed pong", () => {
		vi.useFakeTimers();
		let nowMs = 1_798_265_000_000;
		class FakeNodeWs extends FakeWs {
			pings = 0;
			terminated = 0;
			private readonly pongHandlers: (() => void)[] = [];

			ping(): void {
				this.pings += 1;
			}

			terminate(): void {
				this.terminated += 1;
				this.readyState = 3;
				this.emit("close", { code: 1006 });
			}

			on(event: "pong", listener: () => void): void {
				if (event === "pong") this.pongHandlers.push(listener);
			}

			emitPong(): void {
				for (const h of this.pongHandlers) h();
			}
		}

		const sockets: FakeNodeWs[] = [];
		const states: { state: string; errorCode: string | null }[] = [];
		const client = new KalshiWsClient({
			apiKey: "key-test-123",
			apiSecret: TEST_RSA_PEM,
			channel: "orderbook_delta",
			now: () => nowMs,
			random: () => 0,
			webSocketFactory: () => {
				const ws = new FakeNodeWs();
				sockets.push(ws);
				return ws;
			},
			onStateChange: (ev) => {
				states.push({ state: ev.state, errorCode: ev.errorCode });
			},
		});

		client.start();
		client.subscribeTickers(["KXNFLGAME-TEST"]);
		const ws1 = sockets[0];
		if (!ws1) throw new Error("expected socket 1");
		ws1.emit("open");
		// Not live until subscribed ack assigns sid.
		expect(client.getLiveness()).toBeNull();

		ws1.emit("message", {
			data: JSON.stringify({
				type: "subscribed",
				msg: { channel: "orderbook_delta", sid: 7 },
			}),
		});
		expect(client.getLiveness()).toEqual({
			connectionEpoch: 1,
			lastLiveAtMs: nowMs,
		});

		// Quiet slate: RFC 6455 ping fires at 2_000 ms; pong advances lastLiveAtMs and resets idle timer.
		nowMs += 2_000;
		vi.advanceTimersByTime(2_000);
		expect(ws1.pings).toBe(1);
		nowMs += 150;
		ws1.emitPong();
		expect(client.getLiveness()).toEqual({
			connectionEpoch: 1,
			lastLiveAtMs: nowMs,
		});

		// seq_gap resync clears liveness until resubscribed.
		ws1.emit("message", {
			data: JSON.stringify({
				type: "orderbook_snapshot",
				sid: 7,
				seq: 1,
				msg: { market_ticker: "KXNFLGAME-TEST" },
			}),
		});
		ws1.emit("message", {
			data: JSON.stringify({
				type: "orderbook_delta",
				sid: 7,
				seq: 5,
				msg: { market_ticker: "KXNFLGAME-TEST" },
			}),
		});
		expect(client.getLiveness()).toBeNull();

		// Unsubscribed + re-subscribed restores liveness on same epoch.
		ws1.emit("message", {
			data: JSON.stringify({ type: "unsubscribed", sid: 7 }),
		});
		ws1.emit("message", {
			data: JSON.stringify({
				type: "subscribed",
				msg: { channel: "orderbook_delta", sid: 8 },
			}),
		});
		expect(client.getLiveness()?.connectionEpoch).toBe(1);

		// Missed pong forces terminate() (no 30s close hang) and clears liveness.
		nowMs += 2_000;
		vi.advanceTimersByTime(2_000);
		expect(ws1.pings).toBe(2);
		nowMs += 2_000;
		vi.advanceTimersByTime(2_000);
		expect(ws1.terminated).toBe(1);
		expect(client.getLiveness()).toBeNull();
		expect(states.some((s) => s.errorCode === "pong_timeout")).toBe(true);

		// Reconnect increments connectionEpoch.
		vi.advanceTimersByTime(1_000);
		const ws2 = sockets[1];
		if (!ws2) throw new Error("expected socket 2");
		ws2.emit("open");
		ws2.emit("message", {
			data: JSON.stringify({
				type: "subscribed",
				msg: { channel: "orderbook_delta", sid: 9 },
			}),
		});
		expect(client.getLiveness()?.connectionEpoch).toBe(2);

		// Repeated pongs over >60s disarm idle_watchdog on orderbook_delta.
		for (let i = 0; i < 32; i++) {
			nowMs += 2_000;
			vi.advanceTimersByTime(2_000);
			ws2.emitPong();
		}
		expect(ws2.terminated).toBe(0);
		expect(ws2.closed).toHaveLength(0);
		expect(client.getLiveness()?.connectionEpoch).toBe(2);
		client.stop();
		vi.useRealTimers();
	});

	it("round-trips RFC 6455 ping/pong via default ws factory against a local WebSocketServer", async () => {
		const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
		await new Promise<void>((resolve) =>
			wss.once("listening", () => resolve()),
		);
		const addr = wss.address();
		if (!addr || typeof addr === "string") {
			wss.close();
			throw new Error("expected tcp address");
		}
		let pingsReceived = 0;
		wss.on("connection", (ws) => {
			ws.on("ping", () => {
				pingsReceived += 1;
			});
			ws.on("message", (raw) => {
				const msg = JSON.parse(raw.toString()) as { cmd?: string };
				if (msg.cmd === "subscribe") {
					ws.send(
						JSON.stringify({
							type: "subscribed",
							msg: { channel: "orderbook_delta", sid: 11 },
						}),
					);
				}
			});
		});

		const client = new KalshiWsClient({
			apiKey: "key-loopback-test",
			apiSecret: TEST_RSA_PEM,
			wsUrl: `ws://127.0.0.1:${addr.port}`,
			channel: "orderbook_delta",
			keepaliveIntervalMs: 500,
			pongTimeoutMs: 1_000,
		});
		try {
			client.start();
			client.subscribeTickers(["KXNFLGAME-LOOP"]);
			const startedAt = Date.now();
			let initialLiveMs: number | null = null;
			while (Date.now() - startedAt < 2_500) {
				const live = client.getLiveness();
				if (live !== null) {
					if (initialLiveMs === null) {
						initialLiveMs = live.lastLiveAtMs;
					} else if (pingsReceived >= 1 && live.lastLiveAtMs > initialLiveMs) {
						break;
					}
				}
				await new Promise((r) => setTimeout(r, 25));
			}
			expect(pingsReceived).toBeGreaterThanOrEqual(1);
			expect(client.getLiveness()?.lastLiveAtMs ?? 0).toBeGreaterThan(
				initialLiveMs ?? Number.POSITIVE_INFINITY,
			);
		} finally {
			client.stop();
			await new Promise<void>((resolve) => wss.close(() => resolve()));
		}
	});

	it("preserves 20s keepalive default on ticker channel", () => {
		vi.useFakeTimers();
		let pings = 0;
		class FakeTickerWs extends FakeWs {
			ping(): void {
				pings += 1;
			}
			on(_event: "pong", _listener: () => void): void {}
		}
		let sock: FakeTickerWs | null = null;
		const client = new KalshiWsClient({
			apiKey: "key-test-123",
			apiSecret: TEST_RSA_PEM,
			channel: "ticker",
			webSocketFactory: () => {
				sock = new FakeTickerWs();
				return sock;
			},
		});
		client.start();
		client.subscribeTickers(["KXNBAGAME-TEST"]);
		sock?.emit("open");
		vi.advanceTimersByTime(19_000);
		expect(pings).toBe(0);
		vi.advanceTimersByTime(1_000);
		expect(pings).toBe(1);
		client.stop();
		vi.useRealTimers();
	});
});

describe("deterministic fail-closed Kalshi matcher", () => {
	it("matches updown_15m only and rejects updown_5m/1h collisions", () => {
		const endIso = "2026-12-26T06:30:00Z";
		const endMs = Date.parse(endIso);
		const poly15: PolyMatchCandidate = {
			conditionId: "0x15m",
			marketClass: "crypto_short",
			sportOrAsset: "BTC",
			marketType: "updown_15m",
			question: "Bitcoin Up or Down",
			outcomes: ["Up", "Down"],
			endDateMs: endMs,
		};
		const poly5: PolyMatchCandidate = {
			...poly15,
			conditionId: "0x5m",
			marketType: "updown_5m",
		};
		const kalshiBtc = {
			ticker: "KXBTC15M-26DEC260130-30",
			title: "BTC up in next 15m",
			event_ticker: "KXBTC15M-26DEC260130",
			series_ticker: "KXBTC15M",
			status: "open",
			expiration_time: endIso,
			yes_bid_dollars: "0.5200",
			yes_ask_dollars: "0.5400",
			no_bid_dollars: "0.4600",
			no_ask_dollars: "0.4800",
			volume_fp: "200.00",
			volume_24h_fp: "200.00",
		};
		expect(requiredKalshiSeriesForCandidates([poly5, poly15])).toEqual([
			"KXBTC15M",
		]);
		const matched = matchPolymarketToKalshi([poly5, poly15], [kalshiBtc]);
		expect(matched.has("0x5m")).toBe(false);
		expect(matched.get("0x15m")?.kalshiTicker).toBe("KXBTC15M-26DEC260130-30");
	});

	it("handles orientation flip, rejects wrong team-pair/city/date/polarity collisions, and fails closed on ambiguity", () => {
		const endIso = "2026-12-26T23:00:00Z";
		const poly: PolyMatchCandidate = {
			conditionId: "0xnba",
			marketClass: "sports_esports",
			sportOrAsset: "NBA",
			marketType: "total",
			question: "Nuggets vs. Warriors: O/U 235.5",
			outcomes: ["Under", "Over"],
			endDateMs: Date.parse(endIso),
		};
		const k1 = {
			ticker: "KXNBATOTAL-26DEC26DENGSW-235",
			title: "Nuggets vs Warriors total 235.5",
			event_ticker: "KXNBATOTAL-26DEC26DENGSW",
			series_ticker: "KXNBATOTAL",
			status: "open",
			expiration_time: endIso,
			floor_strike: 235.5,
			yes_sub_title: "Over 235.5 points",
			yes_bid_dollars: "0.4800",
			yes_ask_dollars: "0.5000",
			no_bid_dollars: "0.5000",
			no_ask_dollars: "0.5200",
			volume_fp: "1000.00",
			volume_24h_fp: "1000.00",
		};
		const single = matchPolymarketToKalshi([poly], [k1]);
		expect(single.get("0xnba")?.invertedFromVenue).toBe(true);

		// Wrong opponent sharing one team + numeric line must NOT match.
		expect(
			matchPolymarketToKalshi(
				[poly],
				[{ ...k1, title: "Nuggets vs Lakers total 235.5" }],
			).size,
		).toBe(0);

		// Shared city words ("Los Angeles") must NOT match Lakers vs Clippers.
		expect(
			matchPolymarketToKalshi(
				[
					{
						conditionId: "0xlal",
						marketClass: "sports_esports",
						sportOrAsset: "NBA",
						marketType: "moneyline",
						question: "Los Angeles Lakers vs. Boston Celtics",
						outcomes: ["Lakers", "Celtics"],
						endDateMs: Date.parse(endIso),
					},
				],
				[
					{
						...k1,
						ticker: "KXNBAGAME-26DEC26LACBOS-LAC",
						series_ticker: "KXNBAGAME",
						title: "Los Angeles Clippers vs Boston Celtics",
						yes_sub_title: "Los Angeles Clippers",
					},
				],
			).size,
		).toBe(0);

		// Different UTC calendar date must NOT match.
		expect(
			matchPolymarketToKalshi(
				[poly],
				[{ ...k1, close_time: "2026-12-27T23:00:00Z" }],
			).size,
		).toBe(0);

		// Ambiguous "Over/Under" polarity without yes_sub_title must NOT match.
		expect(
			matchPolymarketToKalshi(
				[poly],
				[
					{
						...k1,
						yes_sub_title: null,
						title: "Nuggets vs Warriors Over/Under 235.5",
					},
				],
			).size,
		).toBe(0);

		// Ambiguous "up or down" crypto phrasing must NOT match.
		expect(
			matchPolymarketToKalshi(
				[
					{
						conditionId: "0xcrypto-amb",
						marketClass: "crypto_short",
						sportOrAsset: "BTC",
						marketType: "updown_15m",
						question: "Bitcoin Up or Down",
						outcomes: ["Up", "Down"],
						endDateMs: Date.parse(endIso),
					},
				],
				[
					{
						...k1,
						ticker: "KXBTC15M-AMB",
						series_ticker: "KXBTC15M",
						title: "BTC up or down 15m",
						yes_sub_title: null,
					},
				],
			).size,
		).toBe(0);

		// Ambiguous duplicate ticker matching same Poly -> fail closed.
		const dup = matchPolymarketToKalshi(
			[poly],
			[k1, { ...k1, ticker: "KXNBATOTAL-26DEC26DENGSW-235B" }],
		);
		expect(dup.size).toBe(0);

		// Two Poly markets matching same Kalshi ticker -> both fail closed.
		const revDup = matchPolymarketToKalshi(
			[poly, { ...poly, conditionId: "0xnba2" }],
			[k1],
		);
		expect(revDup.size).toBe(0);
	});
});
