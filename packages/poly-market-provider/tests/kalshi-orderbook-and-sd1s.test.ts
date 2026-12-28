// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { constants, generateKeyPairSync, verify } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	classifySd1sSport,
	DEFAULT_KALSHI_EVENTS_MAX_BYTES,
	extractPolySd1sCandidate,
	KalshiAdapter,
	type KalshiEventMarket,
	KalshiOrderbookBook,
	type KalshiOrderbookFrame,
	KalshiRateLimitError,
	KalshiWsClient,
	type KalshiWsLike,
	type KalshiWsResyncReason,
	type KalshiWsStateEvent,
	MAX_KALSHI_WS_FRAME_BYTES,
	matchPolymarketToKalshiSd1s,
	type PolySd1sCandidate,
	requiredKalshiSd1sSeriesForCandidates,
} from "../src/adapters/kalshi/index.js";

const { privateKey: TEST_RSA_PEM, publicKey: TEST_RSA_PUBLIC_PEM } =
	generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});

class FakePingWs implements KalshiWsLike {
	readyState = 0;
	readonly sent: Record<string, unknown>[] = [];
	readonly closed: { code?: number; reason?: string }[] = [];
	pings = 0;
	private readonly handlers = new Map<string, ((ev: unknown) => void)[]>();
	private readonly supportPing: boolean;

	ping?: () => void;

	constructor(supportPing = false) {
		this.supportPing = supportPing;
		if (supportPing) {
			this.ping = () => {
				this.pings += 1;
			};
		}
	}

	addEventListener(type: string, listener: (ev: unknown) => void): void {
		const list = this.handlers.get(type) ?? [];
		list.push(listener);
		this.handlers.set(type, list);
	}

	emit(type: string, ev?: unknown): void {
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

	hasPing(): boolean {
		return this.supportPing;
	}
}

const GAME_START_MS = Date.parse("2026-12-28T20:00:00Z");
const EXPIRY_MS = Date.parse("2026-12-29T00:00:00Z");

function makeKalshiEventMarket(
	overrides: Partial<KalshiEventMarket>,
): KalshiEventMarket {
	return {
		ticker: "KXNFLGAME-26DEC28BUFNE-BUF",
		eventTicker: "KXNFLGAME-26DEC28BUFNE",
		seriesTicker: "KXNFLGAME",
		status: "open",
		eventTitle: "Buffalo Bills vs New England Patriots",
		eventSubTitle: "BUF vs NE",
		title: "Buffalo Bills wins",
		yesSubTitle: "Buffalo Bills",
		floorStrike: null,
		expectedExpirationMs: EXPIRY_MS,
		closeTimeMs: EXPIRY_MS,
		...overrides,
	};
}

function makePolyCandidate(
	overrides: Partial<PolySd1sCandidate>,
): PolySd1sCandidate {
	return {
		conditionId: "0x1111",
		sport: "nfl",
		sportsMarketType: "moneyline",
		slug: "nfl-buf-ne-2026-12-28",
		eventSlug: "nfl-buf-ne-2026-12-28",
		eventTitle: "Bills vs. Patriots",
		question: "Bills vs. Patriots",
		outcomes: ["Bills", "Patriots"],
		gameStartMs: GAME_START_MS,
		endDate: "2026-12-29T00:00:00Z",
		...overrides,
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe("kalshi sd=1s matcher", () => {
	it("excludes sd=0s NBA, rejects ambiguous sport, and normalizes ncaaf -> cfb", () => {
		expect(classifySd1sSport({ eventSlug: "nba-lal-bos-2026-12-28" })).toEqual({
			sport: null,
			reason: "excluded_sd0s_nba",
		});
		expect(
			classifySd1sSport({
				seriesSlug: "nfl",
				eventSlug: "nba-lal-bos-2026-12-28",
			}),
		).toEqual({
			sport: null,
			reason: "ambiguous_sport",
		});
		expect(
			classifySd1sSport({ seriesSlug: "ncaaf", eventSlug: "ncaaf-vt-unc" }),
		).toEqual({
			sport: "cfb",
			reason: "ok",
		});
		expect(classifySd1sSport({ eventSlug: "epl-ars-che-2026-12-28" })).toEqual({
			sport: null,
			reason: "unsupported_sport",
		});
		expect(
			extractPolySd1sCandidate({
				conditionId: "0xNBA",
				eventSlug: "nba-lal-bos-2026-12-28",
				sportsMarketType: "moneyline",
				outcomes: ["Lakers", "Celtics"],
				gameStartMs: GAME_START_MS,
			}),
		).toEqual({ candidate: null, reason: "excluded_sd0s_nba" });
	});

	it("picks inverted=false on complementary ML pair and handles reversed outcome orientation", () => {
		const poly = makePolyCandidate({});
		const bufYes = makeKalshiEventMarket({
			ticker: "KXNFLGAME-26DEC28BUFNE-BUF",
			yesSubTitle: "Buffalo Bills",
		});
		const neYes = makeKalshiEventMarket({
			ticker: "KXNFLGAME-26DEC28BUFNE-NE",
			yesSubTitle: "New England Patriots",
		});
		const matched = matchPolymarketToKalshiSd1s([poly], [bufYes, neYes]);
		expect(matched.size).toBe(1);
		expect(matched.get("0x1111")).toMatchObject({
			kalshiTicker: "KXNFLGAME-26DEC28BUFNE-BUF",
			inverted: false,
		});

		const reversed = matchPolymarketToKalshiSd1s([poly], [neYes]);
		expect(reversed.get("0x1111")).toMatchObject({
			kalshiTicker: "KXNFLGAME-26DEC28BUFNE-NE",
			inverted: true,
		});
		expect(requiredKalshiSd1sSeriesForCandidates([poly])).toEqual([
			"KXNFLGAME",
		]);
	});

	it("flips underdog positive spread handicap and enforces unambiguous totals", () => {
		const spreadPoly = makePolyCandidate({
			conditionId: "0xspread",
			sportsMarketType: "spreads",
			question: "Spread: Patriots (+3.5)",
			outcomes: ["Patriots", "Bills"],
		});
		const kSpread = makeKalshiEventMarket({
			ticker: "KXNFLSPREAD-26DEC28BUFNE-BUF3",
			eventTicker: "KXNFLSPREAD-26DEC28BUFNE",
			seriesTicker: "KXNFLSPREAD",
			title: "Buffalo Bills wins by over 3.5 points",
			yesSubTitle: "Buffalo Bills wins by over 3.5 points",
			floorStrike: 3.5,
		});
		const spreadMatch = matchPolymarketToKalshiSd1s([spreadPoly], [kSpread]);
		expect(spreadMatch.get("0xspread")).toMatchObject({
			kalshiTicker: "KXNFLSPREAD-26DEC28BUFNE-BUF3",
			inverted: true, // Bills is outcomes[1]
		});

		const totalPoly = makePolyCandidate({
			conditionId: "0xtotal",
			sportsMarketType: "totals",
			slug: "nfl-buf-ne-2026-12-28-total-45pt5",
			question: "Bills vs. Patriots",
			outcomes: ["Under", "Over"],
		});
		const kTotal = makeKalshiEventMarket({
			ticker: "KXNFLTOTAL-26DEC28BUFNE-45",
			eventTicker: "KXNFLTOTAL-26DEC28BUFNE",
			seriesTicker: "KXNFLTOTAL",
			title: "Total points over 45.5",
			yesSubTitle: "Over 45.5 points",
			floorStrike: 45.5,
		});
		expect(
			matchPolymarketToKalshiSd1s([totalPoly], [kTotal]).get("0xtotal"),
		).toMatchObject({
			kalshiTicker: "KXNFLTOTAL-26DEC28BUFNE-45",
			inverted: true,
		});

		const ambiguousTotal = {
			...kTotal,
			yesSubTitle: "Over/Under 45.5",
			title: "Bills vs Patriots over or under 45.5",
		};
		expect(
			matchPolymarketToKalshiSd1s([totalPoly], [ambiguousTotal]).size,
		).toBe(0);
	});

	it("handles canonical UTA/WAS/WSH/NYG/NYJ/LAC/LAR aliases and CFB ML suffix checks", () => {
		const nhlPoly = makePolyCandidate({
			conditionId: "0xnhl",
			sport: "nhl",
			slug: "nhl-uta-wsh-2026-12-28",
			eventSlug: "nhl-uta-wsh-2026-12-28",
			eventTitle: "Utah Mammoth vs Washington Capitals",
			outcomes: ["Utah Hockey Club", "WAS"],
		});
		const kNhl = makeKalshiEventMarket({
			ticker: "KXNHLGAME-26DEC28UTAWSH-UTA",
			eventTicker: "KXNHLGAME-26DEC28UTAWSH",
			seriesTicker: "KXNHLGAME",
			eventTitle: "Utah Mammoth vs Washington Capitals",
			yesSubTitle: "Utah Mammoth",
		});
		expect(
			matchPolymarketToKalshiSd1s([nhlPoly], [kNhl]).get("0xnhl"),
		).toMatchObject({
			kalshiTicker: "KXNHLGAME-26DEC28UTAWSH-UTA",
			inverted: false,
		});

		// NYG must never match NYJ; LAC must never match LAR.
		const nygPoly = makePolyCandidate({
			conditionId: "0xnyg",
			slug: "nfl-nyg-lac-2026-12-28",
			eventSlug: "nfl-nyg-lac-2026-12-28",
			eventTitle: "New York Giants vs Los Angeles Chargers",
			outcomes: ["NY Giants", "LA Chargers"],
		});
		const wrongCity = makeKalshiEventMarket({
			ticker: "KXNFLGAME-26DEC28NYJLAR-NYJ",
			eventTicker: "KXNFLGAME-26DEC28NYJLAR",
			eventTitle: "New York Jets vs Los Angeles Rams",
			yesSubTitle: "New York Jets",
		});
		expect(matchPolymarketToKalshiSd1s([nygPoly], [wrongCity]).size).toBe(0);

		const cfbPoly = makePolyCandidate({
			conditionId: "0xcfb",
			sport: "cfb",
			slug: "cfb-vt-unc-2026-12-28",
			eventSlug: "cfb-vt-unc-2026-12-28",
			eventTitle: "University of Virginia Tech vs North Carolina",
			outcomes: ["Virginia Tech", "North Carolina"],
		});
		const cfbOk = makeKalshiEventMarket({
			ticker: "KXNCAAFGAME-26DEC28VTUNC-VT",
			eventTicker: "KXNCAAFGAME-26DEC28VTUNC",
			seriesTicker: "KXNCAAFGAME",
			eventTitle: "Virginia Tech vs North Carolina",
			yesSubTitle: "Virginia Tech",
		});
		const cfbBadSuffix = {
			...cfbOk,
			ticker: "KXNCAAFGAME-26DEC28VTUNC-ZZ",
		};
		expect(matchPolymarketToKalshiSd1s([cfbPoly], [cfbBadSuffix]).size).toBe(0);
		expect(
			matchPolymarketToKalshiSd1s([cfbPoly], [cfbOk]).get("0xcfb"),
		).toMatchObject({
			kalshiTicker: "KXNCAAFGAME-26DEC28VTUNC-VT",
			inverted: false,
		});
	});

	it("fails closed on date mismatch (> ±1 UTC day), invalid calendar date, and bidirectional duplicates", () => {
		const poly = makePolyCandidate({});
		const badDate = makeKalshiEventMarket({
			ticker: "KXNFLGAME-26DEC30BUFNE-BUF",
			eventTicker: "KXNFLGAME-26DEC30BUFNE",
		});
		expect(matchPolymarketToKalshiSd1s([poly], [badDate]).size).toBe(0);

		// Invalid calendar date (Feb 30) parses to null (does not silently roll over to Mar 2).
		const febPoly = makePolyCandidate({
			conditionId: "0xfeb",
			gameStartMs: Date.parse("2026-03-02T20:00:00Z"),
		});
		const feb30 = makeKalshiEventMarket({
			ticker: "KXNFLGAME-26FEB30BUFNE-BUF",
			eventTicker: "KXNFLGAME-26FEB30BUFNE",
			expectedExpirationMs: Date.parse("2026-03-02T23:00:00Z"),
		});
		// Ticker date check returns null (ignored), window check passes on expiration.
		expect(matchPolymarketToKalshiSd1s([febPoly], [feb30]).size).toBe(1);

		// Reverse duplicate: 2 Poly markets matching the same Kalshi ticker.
		const k = makeKalshiEventMarket({});
		const dupRev = matchPolymarketToKalshiSd1s(
			[poly, makePolyCandidate({ conditionId: "0x2222" })],
			[k],
		);
		expect(dupRev.size).toBe(0);

		// Sticky-first cap.
		const p1 = makePolyCandidate({
			conditionId: "0xaaa",
			slug: "nfl-buf-ne",
			eventSlug: "nfl-buf-ne",
		});
		const p2 = makePolyCandidate({
			conditionId: "0xbbb",
			slug: "nfl-dal-phi",
			eventSlug: "nfl-dal-phi",
			eventTitle: "Cowboys vs Eagles",
			outcomes: ["Cowboys", "Eagles"],
		});
		const k1 = makeKalshiEventMarket({});
		const k2 = makeKalshiEventMarket({
			ticker: "KXNFLGAME-26DEC28DALPHI-DAL",
			eventTicker: "KXNFLGAME-26DEC28DALPHI",
			eventTitle: "Dallas Cowboys vs Philadelphia Eagles",
			yesSubTitle: "Dallas Cowboys",
		});
		const capped = matchPolymarketToKalshiSd1s([p1, p2], [k1, k2], {
			maxMarkets: 1,
			stickyConditionIds: new Set(["0xbbb"]),
		});
		expect([...capped.keys()]).toEqual(["0xbbb"]);
	});
});

describe("KalshiOrderbookBook", () => {
	it("follows snapshot priority, delta priority, pre-snapshot guard, and 100-level min-eviction", () => {
		const book = new KalshiOrderbookBook(100);
		expect(
			book.applyDelta({ side: "yes", price_dollars: "0.50", delta_fp: "5" }),
		).toBe(false);
		expect(book.topOfBook()).toBeNull();

		// yes_dollars_fp takes priority over yes_dollars and legacy cents.
		book.applySnapshot({
			yes_dollars_fp: [["0.4800", "10.00"]],
			yes_dollars: [["0.1000", "99.00"]],
			yes: [[20, 99]],
			no_dollars_fp: [["0.4600", "30.00"]],
		});
		expect(book.topOfBook(false)).toMatchObject({
			bestBid: 0.48,
			bestAsk: 0.54,
			bestBidSize: 10,
			bestAskSize: 30,
			mid: 0.51,
			// Stoikov micro = (0.48*30 + 0.54*10) / 40 = 19.8 / 40 = 0.495
			microPrice: 0.495,
			spreadCents: 6,
		});
		expect(book.topOfBook(true)).toMatchObject({
			bestBid: 0.46,
			bestAsk: 0.52,
			bestBidSize: 30,
			bestAskSize: 10,
			mid: 0.49,
			microPrice: 0.505,
			spreadCents: 6,
		});

		// delta_fp takes priority over legacy delta; delete when qty <= 0.
		expect(
			book.applyDelta({
				side: "yes",
				price_dollars: "0.4900",
				delta_fp: "20.00",
				delta: -99,
			}),
		).toBe(true);
		expect(book.topOfBook(false)?.bestBid).toBe(0.49);
		book.applyDelta({ side: "yes", price_dollars: "0.4900", delta_fp: "-20" });
		expect(book.topOfBook(false)?.bestBid).toBe(0.48);

		// Evict lowest tick when exceeding 100 levels so max bid/ask stay exact.
		const manyYes = Array.from({ length: 120 }, (_, i) => [
			((i + 100) / 10_000).toFixed(4),
			"1",
		]);
		book.applySnapshot({
			yes_dollars_fp: manyYes,
			no_dollars_fp: [["0.4500", "5"]],
		});
		expect(book.yesLevelCount).toBe(100);
		expect(book.topOfBook(false)?.bestBid).toBe(0.0219);
		expect(book.topOfBook(false)?.bestAsk).toBe(0.55);
	});

	it("fails closed on empty, zero-size, crossed, locked, or boundary books", () => {
		const book = new KalshiOrderbookBook();
		book.applySnapshot({ yes_dollars_fp: [["0.50", "10"]], no_dollars_fp: [] });
		expect(book.topOfBook()).toBeNull();

		// Zero size filtered out.
		book.applySnapshot({
			yes_dollars_fp: [["0.50", "0"]],
			no_dollars_fp: [["0.45", "5"]],
		});
		expect(book.topOfBook()).toBeNull();

		// Crossed: yesBid 0.60, yesAsk 1 - 0.50 = 0.50.
		book.applySnapshot({
			yes_dollars_fp: [["0.60", "5"]],
			no_dollars_fp: [["0.50", "5"]],
		});
		expect(book.topOfBook()).toBeNull();

		// Locked: yesBid 0.50, yesAsk 0.50.
		book.applySnapshot({
			yes_dollars_fp: [["0.50", "5"]],
			no_dollars_fp: [["0.50", "5"]],
		});
		expect(book.topOfBook()).toBeNull();

		// Boundary 0/1 rejected.
		book.applySnapshot({
			yes_dollars_fp: [["0.0000", "5"]],
			no_dollars_fp: [["1.0000", "5"]],
		});
		expect(book.topOfBook()).toBeNull();
	});
});

describe("KalshiWsClient reconnect diagnostics, keepalive, and orderbook_delta", () => {
	it("emits explicit idle_watchdog / ws_close_<code> / kalshi_ws_error_<code> and defaults ticker watchdog to 120s without ping()", () => {
		vi.useFakeTimers();
		const sockets: FakePingWs[] = [];
		const events: KalshiWsStateEvent[] = [];

		const client = new KalshiWsClient({
			apiKey: "key-test",
			apiSecret: TEST_RSA_PEM,
			random: () => 0,
			webSocketFactory: () => {
				const ws = new FakePingWs(false);
				sockets.push(ws);
				return ws;
			},
			onStateChange: (ev) => events.push(ev),
		});

		client.start();
		client.subscribeTickers(["T1"]);
		sockets[0]?.emit("open");

		// Quiet for 60s must NOT disconnect ticker stream without .ping().
		vi.advanceTimersByTime(60_000);
		expect(sockets[0]?.closed).toHaveLength(0);

		// Non-fatal error frame surfaces code WITHOUT mutating state away from "live".
		sockets[0]?.emit("message", {
			data: JSON.stringify({
				type: "error",
				msg: { code: 6, msg: "already subscribed" },
			}),
		});
		expect(client.getState()).toBe("live");
		expect(events[events.length - 1]).toMatchObject({
			state: "live",
			errorCode: "kalshi_ws_error_6",
		});

		// Reset idle timer from error message; after 120s idle watchdog fires.
		vi.advanceTimersByTime(120_000);
		expect(sockets[0]?.closed[0]).toEqual({
			code: 4000,
			reason: "idle_watchdog",
		});
		sockets[0]?.emit("close", { code: 4000 });
		expect(events[events.length - 1]).toMatchObject({
			state: "reconnecting",
			errorCode: "idle_watchdog",
		});

		// Next socket closes with server 1006 — pendingCloseCode must have been consumed once!
		vi.advanceTimersByTime(1_000);
		sockets[1]?.emit("open");
		sockets[1]?.emit("close", { code: 1006 });
		expect(events[events.length - 1]).toMatchObject({
			state: "reconnecting",
			errorCode: "ws_close_1006",
		});

		client.stop();
	});

	it("runs 20s/10s ping/pong keepalive when socket.ping() exists and drops >1 MiB frames", () => {
		vi.useFakeTimers();
		const sockets: FakePingWs[] = [];
		const events: KalshiWsStateEvent[] = [];

		const client = new KalshiWsClient({
			apiKey: "key-test",
			apiSecret: TEST_RSA_PEM,
			random: () => 0,
			webSocketFactory: () => {
				const ws = new FakePingWs(true);
				sockets.push(ws);
				return ws;
			},
			onStateChange: (ev) => events.push(ev),
		});

		client.start();
		client.subscribeTickers(["T1"]);
		const ws = sockets[0];
		if (!ws) throw new Error("expected socket");
		ws.emit("open");

		// Ping at 20s, pong resets watchdog so quiet stream survives 60s+.
		vi.advanceTimersByTime(20_000);
		expect(ws.pings).toBe(1);
		ws.emit("pong");
		vi.advanceTimersByTime(20_000);
		expect(ws.pings).toBe(2);
		ws.emit("pong");
		vi.advanceTimersByTime(20_000);
		expect(ws.pings).toBe(3);
		ws.emit("pong");
		expect(ws.closed).toHaveLength(0);

		// Oversized text & binary frames dropped with ws_frame_too_large while staying live.
		ws.emit("message", { data: "x".repeat(MAX_KALSHI_WS_FRAME_BYTES + 1) });
		expect(events[events.length - 1]).toMatchObject({
			state: "live",
			errorCode: "ws_frame_too_large",
		});
		ws.emit("message", {
			data: new Uint8Array(MAX_KALSHI_WS_FRAME_BYTES + 1),
		});
		expect(events[events.length - 1]).toMatchObject({
			state: "live",
			errorCode: "ws_frame_too_large",
		});

		// Missing pong triggers close after 10s timeout.
		vi.advanceTimersByTime(20_000);
		expect(ws.pings).toBe(4);
		vi.advanceTimersByTime(10_000);
		expect(ws.closed[0]).toEqual({ code: 4000, reason: "pong_timeout" });

		client.stop();
	});

	it("supports orderbook_delta top-level channel ack, ignores buffered frames after seq_gap, and resets seq on reconnect", () => {
		vi.useFakeTimers();
		const sockets: FakePingWs[] = [];
		const frames: KalshiOrderbookFrame[] = [];
		const resyncs: KalshiWsResyncReason[] = [];
		const events: KalshiWsStateEvent[] = [];

		const client = new KalshiWsClient({
			apiKey: "key-test",
			apiSecret: TEST_RSA_PEM,
			channel: "orderbook_delta",
			random: () => 0,
			now: () => 1_700_000_000_000,
			webSocketFactory: () => {
				const ws = new FakePingWs(false);
				sockets.push(ws);
				return ws;
			},
			onOrderbookFrame: (f) => frames.push(f),
			onResync: (r) => resyncs.push(r),
			onStateChange: (ev) => events.push(ev),
		});

		client.start();
		client.subscribeTickers(["KXNFLGAME-26DEC28BUFNE-BUF"]);
		const ws = sockets[0];
		if (!ws) throw new Error("expected socket");
		ws.emit("open");
		expect(ws.sent[0]).toMatchObject({
			cmd: "subscribe",
			params: {
				channels: ["orderbook_delta"],
				market_tickers: ["KXNFLGAME-26DEC28BUFNE-BUF"],
			},
		});

		// Top-level channel fallback on subscribed ack.
		ws.emit("message", {
			data: JSON.stringify({
				type: "subscribed",
				channel: "orderbook_delta",
				sid: 9,
			}),
		});
		ws.emit("message", {
			data: JSON.stringify({
				type: "orderbook_snapshot",
				sid: 9,
				seq: 1,
				msg: {
					market_ticker: "KXNFLGAME-26DEC28BUFNE-BUF",
					yes_dollars_fp: [["0.50", "10"]],
					no_dollars_fp: [["0.48", "10"]],
				},
			}),
		});
		expect(frames).toHaveLength(1);

		// Sequence jump 1 -> 3 must resync synchronously and close 4001.
		ws.emit("message", {
			data: JSON.stringify({
				type: "orderbook_delta",
				sid: 9,
				seq: 3,
				msg: {
					market_ticker: "KXNFLGAME-26DEC28BUFNE-BUF",
					side: "yes",
					price_dollars: "0.51",
					delta_fp: "5",
				},
			}),
		});
		expect(frames).toHaveLength(1);
		expect(resyncs).toEqual(["seq_gap"]);
		expect(ws.closed[0]).toEqual({ code: 4001, reason: "seq_gap" });

		// Buffered snapshot arriving between seq_gap and async close MUST be ignored.
		ws.emit("message", {
			data: JSON.stringify({
				type: "orderbook_snapshot",
				sid: 9,
				seq: 1,
				msg: {
					market_ticker: "KXNFLGAME-26DEC28BUFNE-BUF",
					yes_dollars_fp: [["0.55", "10"]],
					no_dollars_fp: [["0.40", "10"]],
				},
			}),
		});
		expect(frames).toHaveLength(1);

		ws.emit("close", { code: 4001 });
		// Does not emit a redundant socket_close after seq_gap.
		expect(resyncs).toEqual(["seq_gap"]);
		expect(events[events.length - 1]).toMatchObject({
			state: "reconnecting",
			errorCode: "seq_gap",
		});

		// Reconnect after 1s backoff resets seq cleanly so seq=1 snapshot is accepted.
		vi.advanceTimersByTime(1_000);
		const ws2 = sockets[1];
		if (!ws2) throw new Error("expected reconnect socket");
		ws2.emit("open");
		ws2.emit("message", {
			data: JSON.stringify({
				type: "subscribed",
				channel: "orderbook_delta",
				sid: 10,
			}),
		});
		ws2.emit("message", {
			data: JSON.stringify({
				type: "orderbook_snapshot",
				sid: 10,
				seq: 1,
				msg: {
					market_ticker: "KXNFLGAME-26DEC28BUFNE-BUF",
					yes_dollars_fp: [["0.52", "10"]],
					no_dollars_fp: [["0.46", "10"]],
				},
			}),
		});
		expect(frames).toHaveLength(2);
		expect(frames[1]).toMatchObject({ sid: 10, seq: 1 });
		expect(resyncs).toEqual(["seq_gap"]);

		client.stop();
	});
});

describe("KalshiAdapter.listSeriesEvents", () => {
	it("signs url.pathname without query string, enforces 2 MiB cap, and throws KalshiRateLimitError honoring Retry-After", async () => {
		const calls: string[] = [];
		const seenHeaders: Array<{ url: string; headers: Headers }> = [];
		const rateLimitAdapter = new KalshiAdapter({
			credentials: { apiKey: "k", apiSecret: TEST_RSA_PEM },
			fetchFn: async (input, init) => {
				const url = String(input);
				calls.push(url);
				seenHeaders.push({ url, headers: new Headers(init?.headers) });
				return new Response("", {
					status: 429,
					headers: { "retry-after": "7" },
				});
			},
		});

		await expect(
			rateLimitAdapter.listSeriesEvents(["KXNFLGAME", "KXNHLGAME"]),
		).rejects.toSatisfy(
			(err: unknown) =>
				err instanceof KalshiRateLimitError && err.retryAfterMs === 7_000,
		);
		expect(calls).toHaveLength(1);
		const captured = seenHeaders[0];
		if (!captured) throw new Error("expected captured request");
		const parsedUrl = new URL(captured.url);
		expect(parsedUrl.search).toContain("series_ticker=KXNFLGAME");
		const ts = captured.headers.get("KALSHI-ACCESS-TIMESTAMP") ?? "";
		const sig = captured.headers.get("KALSHI-ACCESS-SIGNATURE") ?? "";
		const verifyWithPath = (path: string) =>
			verify(
				"RSA-SHA256",
				Buffer.from(`${ts}GET${path}`),
				{
					key: TEST_RSA_PUBLIC_PEM,
					padding: constants.RSA_PKCS1_PSS_PADDING,
					saltLength: 32,
				},
				Buffer.from(sig, "base64"),
			);
		expect(verifyWithPath(parsedUrl.pathname)).toBe(true);
		expect(verifyWithPath(`${parsedUrl.pathname}${parsedUrl.search}`)).toBe(
			false,
		);

		// Streamed body exceeding 2 MiB cap throws.
		const oversizedStream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					new Uint8Array(DEFAULT_KALSHI_EVENTS_MAX_BYTES + 10),
				);
				controller.close();
			},
		});
		const bigAdapter = new KalshiAdapter({
			credentials: { apiKey: "k", apiSecret: TEST_RSA_PEM },
			fetchFn: async () => new Response(oversizedStream, { status: 200 }),
		});
		await expect(bigAdapter.listSeriesEvents(["KXNFLGAME"])).rejects.toThrow(
			/kalshi_events_response_exceeds_/,
		);
	});
});
