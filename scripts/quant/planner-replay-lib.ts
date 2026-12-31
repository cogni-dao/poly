// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Pure core of the planner replay (task.1791071211, story.5055).
 *
 * Runs the REAL maker planner (injected as `plan`, the CLI passes
 * `planTwoSidedQuotes` unmodified) over recorded live frames from
 * `scripts/quant/capture-game.mjs` and simulates the fills our resting BUYs
 * would have had, with the queue-behind model of
 * `docs/research/maker-real-fill-replay-2026-12-21/scripts/queuesim.py` arm B.
 *
 * A replay may CHOOSE an experiment; it never JUDGES a preset
 * (poly-algo-experiments). Nothing here is a KEEP/DROP input.
 *
 * Fill-model biases, each named in the report header:
 *  - our orders never move the book (queue ahead is the size resting when we join);
 *  - arm B never improves queue position from cancels ahead of us (pessimistic);
 *  - only last_trade_price prints fill us (a print is attributed to the book
 *    side it hit; the complement-BUY-as-SELL mapping is queuesim's);
 *  - placement latency and the planner cycle are replay parameters, not measurements;
 *  - game facts come from the last Gamma read at or before the cycle, and the
 *    fields a capture cannot supply take neutral values (see NEUTRAL_FACTS).
 */

import type {
	MarketMakerAccountFacts,
	MarketMakerBookFrame,
	MarketMakerConfig,
	MarketMakerGameState,
	MarketMakerHoldingLot,
	MarketMakerInput,
	MarketMakerOwnOrder,
	MarketMakerPlan,
	MarketMakerTokenFacts,
} from "../../app/src/features/algorithms/market-maker/planner/plan";

export type PlanFn = (
	input: MarketMakerInput,
	config: MarketMakerConfig,
) => MarketMakerPlan;

/** What the replay needs from the real planner module; the CLI passes the unmodified exports. */
export interface ReplayPlanner {
	readonly plan: PlanFn;
	readonly gameStateKey: (game: MarketMakerGameState | null) => string | null;
}

/** Config keys the lane reads, not the planner: overriding one changes nothing in a replay. */
export const LANE_ONLY_KEYS = Object.freeze([
	"entryPhase",
	"firstEntryWindowMs",
	"lookaheadMs",
	"observationSlots",
]);

/** Facts the planner reads that a capture cannot supply; listed in every header. */
export const NEUTRAL_FACTS = Object.freeze([
	"account.foreignExposure = [] (no other algorithm in the replay)",
	"game.requiresLivePeriod / openingLive left unset (the runtime sets them per assignment)",
	"game.score is not a planner input; period comes from the Gamma events.period string",
	"metadata.minOrderUsdc = 1, feeRateBps = CLOB maker_base_fee when present else 0",
]);

export const BOOK_WINDOW_MS = 5_000;
const MID_MAX_SPREAD = 0.1;

export interface Level {
	readonly price: number;
	readonly size: number;
}

export interface CaptureMarket {
	readonly conditionId: string;
	readonly slug: string;
	readonly tokenIds: readonly [string, string];
	readonly outcomes: readonly [string, string];
}

export interface CaptureHeader {
	readonly startedAtMs: number;
	readonly eventSlug: string;
	readonly markets: readonly CaptureMarket[];
}

export type ReplayEvent =
	| { t: number; kind: "book"; tokenId: string; bids: Level[]; asks: Level[] }
	| {
			t: number;
			kind: "change";
			tokenId: string;
			side: "BUY" | "SELL";
			price: number;
			size: number;
	  }
	| {
			t: number;
			kind: "trade";
			tokenId: string;
			price: number;
			size: number;
			side: "BUY" | "SELL";
	  }
	| { t: number; kind: "gap"; toMs: number }
	| {
			t: number;
			kind: "game";
			conditionId: string;
			startedAtMs: number | null;
			ended: boolean | null;
			live: boolean;
			period: string | null;
			closed: boolean;
			prices: number[] | null;
	  }
	| {
			t: number;
			kind: "meta";
			conditionId: string;
			tickSize: number;
			minOrderShares: number;
			negRisk: boolean;
			accepting: boolean;
			feeBps: number;
	  };

export interface Capture {
	readonly header: CaptureHeader;
	readonly events: readonly ReplayEvent[];
}

const num = (v: unknown): number =>
	typeof v === "string" ? Number(v) : (v as number);
const rnd = (x: number): number => Math.round(x * 1000 + 1e-6) / 1000;

function levels(raw: unknown): Level[] {
	if (!Array.isArray(raw)) return [];
	const out: Level[] = [];
	for (const l of raw as { price: unknown; size: unknown }[]) {
		const size = num(l.size);
		const price = rnd(num(l.price));
		if (Number.isFinite(price) && Number.isFinite(size) && size > 0)
			out.push({ price, size });
	}
	return out;
}

function jsonArray(raw: unknown): number[] | null {
	try {
		const v: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
		if (!Array.isArray(v)) return null;
		const out = v.map(Number);
		return out.every(Number.isFinite) ? out : null;
	} catch {
		return null;
	}
}

/** Parse one JSONL capture line. A header returns `header`; frames return events. */
export function parseCaptureLine(line: string): {
	header?: CaptureHeader;
	events: ReplayEvent[];
} {
	let d: Record<string, unknown>;
	try {
		d = JSON.parse(line) as Record<string, unknown>;
	} catch {
		return { events: [] };
	}
	const kind = d.kind;
	if (kind === "header") {
		const ev = (d.event ?? {}) as { slug?: string };
		const markets = ((d.markets ?? []) as Record<string, unknown>[]).map(
			(m) => ({
				conditionId: String(m.conditionId),
				slug: String(m.slug ?? ""),
				tokenIds: (m.tokenIds as string[]).map(String) as [string, string],
				outcomes: ((m.outcomes ?? []) as string[]).map(String) as [
					string,
					string,
				],
			}),
		);
		return {
			header: {
				startedAtMs: Number(d.startedAtMs),
				eventSlug: String(ev.slug ?? ""),
				markets,
			},
			events: [],
		};
	}
	const events: ReplayEvent[] = [];
	if (kind === "ws") {
		const frame = Array.isArray(d.frame) ? d.frame : [d.frame];
		for (const m of frame as Record<string, unknown>[]) {
			// recvMs (our receive clock) is the one replay clock, like production's
			// receivedAtWallMs; the venue `timestamp` can lag it by seconds.
			const t = Number.isFinite(Number(d.recvMs))
				? Number(d.recvMs)
				: Number(m?.timestamp);
			if (!Number.isFinite(t)) continue;
			const type = m.event_type;
			if (type === "book")
				events.push({
					t,
					kind: "book",
					tokenId: String(m.asset_id),
					bids: levels(m.bids),
					asks: levels(m.asks),
				});
			else if (type === "last_trade_price")
				events.push({
					t,
					kind: "trade",
					tokenId: String(m.asset_id),
					price: rnd(num(m.price)),
					size: num(m.size),
					side: m.side === "SELL" ? "SELL" : "BUY",
				});
			else if (type === "price_change")
				for (const c of (m.price_changes ?? []) as Record<string, unknown>[])
					events.push({
						t,
						kind: "change",
						tokenId: String(c.asset_id),
						side: c.side === "SELL" ? "SELL" : "BUY",
						price: rnd(num(c.price)),
						size: num(c.size),
					});
		}
	} else if (kind === "gap") {
		events.push({ t: Number(d.fromMs), kind: "gap", toMs: Number(d.toMs) });
	} else if (kind === "game") {
		const body = ((d.body ?? []) as Record<string, unknown>[])[0];
		if (body) {
			const ev = (body.events ?? {}) as Record<string, unknown>;
			const startRaw = ev.startTime ?? body.gameStartTime;
			const started =
				typeof startRaw === "string"
					? Date.parse(startRaw.replace(" ", "T").replace(/\+00$/, "Z"))
					: Number.NaN;
			events.push({
				t: Number(d.recvMs),
				kind: "game",
				conditionId: String(d.key),
				startedAtMs: Number.isFinite(started) ? started : null,
				ended: ev.ended === true ? true : ev.ended === false ? false : null,
				live: ev.live === true,
				period: typeof ev.period === "string" ? ev.period : null,
				closed: body.closed === true,
				prices: jsonArray(body.outcomePrices),
			});
		}
	} else if (kind === "metadata") {
		const b = (d.body ?? {}) as Record<string, unknown>;
		events.push({
			t: Number(d.recvMs),
			kind: "meta",
			conditionId: String(d.key),
			tickSize: Number(b.minimum_tick_size ?? 0.01),
			minOrderShares: Number(b.minimum_order_size ?? 5),
			negRisk: b.neg_risk === true,
			accepting: b.accepting_orders !== false,
			feeBps: Number(b.maker_base_fee ?? 0),
		});
	}
	return { events };
}

const ORDER: Record<ReplayEvent["kind"], number> = {
	gap: 0,
	game: 1,
	meta: 1,
	book: 2,
	trade: 3,
	change: 4,
};

/** Parse whole-file text (tests, small captures). The CLI streams lines instead. */
export function parseCaptureText(text: string): Capture {
	let header: CaptureHeader | null = null;
	const events: ReplayEvent[] = [];
	for (const line of text.split("\n")) {
		if (line === "") continue;
		const r = parseCaptureLine(line);
		if (r.header) header = r.header;
		for (const e of r.events) events.push(e);
	}
	if (!header) throw new Error("capture has no header record");
	return finishCapture(header, events);
}

export function finishCapture(
	header: CaptureHeader,
	events: ReplayEvent[],
): Capture {
	events.sort((a, b) => a.t - b.t || ORDER[a.kind] - ORDER[b.kind]);
	return { header, events };
}

// ---------------------------------------------------------------- config

export function parseConfigSpec(spec: string): {
	presetId: string;
	overrides: Record<string, number | boolean | string>;
} {
	const [presetId, ...rest] = spec.split(",");
	if (!presetId) throw new Error(`config spec "${spec}" names no preset id`);
	const overrides: Record<string, number | boolean | string> = {};
	for (const kv of rest) {
		const i = kv.indexOf("=");
		if (i <= 0) throw new Error(`override "${kv}" is not key=value`);
		const k = kv.slice(0, i);
		if (k === "__proto__" || k === "constructor" || k === "prototype") {
			throw new Error(`override key "${k}" is forbidden`);
		}
		const raw = kv.slice(i + 1);
		overrides[k] =
			raw === "true"
				? true
				: raw === "false"
					? false
					: Number.isFinite(Number(raw)) && raw !== ""
						? Number(raw)
						: raw;
	}
	return { presetId, overrides };
}

// ---------------------------------------------------------------- books

function stripBidDepth(hist: MarketMakerBookFrame[]): void {
	for (let i = 0; i < hist.length; i += 1) {
		const frame = hist[i] as MarketMakerBookFrame;
		if (frame.bidDepthWithin2c !== undefined) {
			hist[i] = {
				bestBid: frame.bestBid,
				bestAsk: frame.bestAsk,
				observedAtMs: frame.observedAtMs,
			};
		}
	}
}

class TokenBook {
	bids = new Map<number, number>();
	asks = new Map<number, number>();
	updatedAt = 0;
	seen = false;
	history: MarketMakerBookFrame[] = [];
	bestBid(): number | null {
		let b: number | null = null;
		for (const p of this.bids.keys()) if (b === null || p > b) b = p;
		return b;
	}
	bestAsk(): number | null {
		let a: number | null = null;
		for (const p of this.asks.keys()) if (a === null || p < a) a = p;
		return a;
	}
	bidDepthWithin2c(bestBid: number): number {
		const cutoff = bestBid - 0.02 - 1e-9;
		let total = 0;
		for (const [price, size] of this.bids) {
			if (
				Number.isFinite(price) &&
				Number.isFinite(size) &&
				size > 0 &&
				price >= cutoff
			) {
				total += size;
			}
		}
		return total;
	}
	mid(): number | null {
		const b = this.bestBid();
		const a = this.bestAsk();
		if (b === null || a === null || a <= b || a - b > MID_MAX_SPREAD + 1e-9)
			return null;
		return (a + b) / 2;
	}
	clear(): void {
		this.bids.clear();
		this.asks.clear();
		this.seen = false;
		this.history = [];
	}
}

// ---------------------------------------------------------------- sim types

export interface ReplayOptions {
	readonly cycleMs: number;
	readonly placeLatencyMs: number;
	readonly orderRefreshMs: number;
	readonly markoutsMs: readonly number[];
}

export const DEFAULT_REPLAY_OPTIONS: ReplayOptions = Object.freeze({
	cycleMs: 5_000,
	placeLatencyMs: 500,
	orderRefreshMs: 5 * 60_000,
	markoutsMs: [60_000, 300_000] as const,
});

interface SimOrder {
	orderId: string;
	conditionId: string;
	tokenId: string;
	level: number;
	limitPrice: number;
	remaining: number;
	placedAtMs: number;
	activeAtMs: number;
	active: boolean;
	queueAhead: number;
	queueAtPlacement: number;
	fairAtPlacement: number | null;
	gameKeyAtPlacement: string | null;
}

export interface ReplayFill {
	readonly t: number;
	readonly conditionId: string;
	readonly tokenId: string;
	readonly price: number;
	readonly shares: number;
	readonly queueAheadAtPlacement: number;
	/** cents per share, mid at t+h minus fill price; null when undefined */
	readonly markoutCents: readonly (number | null)[];
	readonly side?: "BUY" | "SELL";
	readonly midAtDecision?: number | null;
	readonly midAt60s?: number | null;
	readonly feePerShare?: number | null;
}

export interface MarketResult {
	readonly conditionId: string;
	readonly slug: string;
	readonly fills: number;
	readonly costUsdc: number;
	readonly valueUsdc: number;
	readonly netUsdc: number;
	readonly settled: boolean;
	readonly held: readonly {
		tokenId: string;
		outcome: string;
		shares: number;
		costUsdc: number;
	}[];
}

export interface ReplayResult {
	readonly fills: readonly ReplayFill[];
	readonly markets: readonly MarketResult[];
	readonly cycles: number;
	readonly refusedByReason: Readonly<Record<string, number>>;
	readonly postOnlyRejects: number;
	readonly endMs: number;
	/** planner.plan calls (one per market per cycle with books). */
	readonly plans: number;
	/** Plans whose hedge bid the hedgeCapBasis cap lowered (bug.5273); 0 when the key is unset. */
	readonly hedgeCapBound: number;
	/** Plans that fell back to the whole-token cap because the simulated lots did not sum to the holding. */
	readonly hedgeLotsUnknown: number;
}

/** Loud notes about a config the replay cannot model faithfully; the replay still runs (no refusal). */
export function replayWarnings(
	spec: string,
	config: MarketMakerConfig,
	overrides: Readonly<Record<string, unknown>>,
): string[] {
	const out: string[] = [];
	if (config.hedgeCapBasis !== undefined)
		out.push(
			`${spec}: hedgeCapBasis is set: its lots are SIMULATED (the replay's own fills, oldest first), not production's ledger lots, so hedgeCapBound counts how often the cap binds on simulated inventory only`,
		);
	if (
		typeof config.takerHedgeBandShares === "number" &&
		config.takerHedgeBandShares > 0
	)
		out.push(
			`${spec}: takerHedgeBandShares is set: the planner's light-leg take frames quote nothing (reason light_leg_take) and the replay never executes the take, so results for this config are NOT comparable to a hosted arm`,
		);
	const dead = Object.keys(overrides).filter((k) => LANE_ONLY_KEYS.includes(k));
	if (dead.length > 0)
		out.push(
			`${spec}: ${dead.join(", ")} is read by the lane, not the planner, so overriding it has no effect in the replay`,
		);
	return out;
}

interface Gamestate {
	startedAtMs: number | null;
	ended: boolean | null;
	live: boolean;
	period: string | null;
	closed: boolean;
	prices: number[] | null;
	observedAtMs: number;
}

/** Last value of `series` at or before `t` (series is time-ordered). */
function lastAtOrBefore<T extends { t: number }>(
	series: readonly T[],
	t: number,
): T | null {
	let lo = 0;
	let hi = series.length - 1;
	let ans = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if ((series[mid] as T).t <= t) {
			ans = mid;
			lo = mid + 1;
		} else hi = mid - 1;
	}
	return ans < 0 ? null : (series[ans] as T);
}

export function runReplay(
	capture: Capture,
	config: MarketMakerConfig,
	planner: ReplayPlanner,
	options: ReplayOptions = DEFAULT_REPLAY_OPTIONS,
): ReplayResult {
	const { header, events } = capture;
	const books = new Map<string, TokenBook>();
	const marketOf = new Map<string, CaptureMarket>();
	const otherOf = new Map<string, string>();
	for (const m of header.markets) {
		const [a, b] = m.tokenIds;
		books.set(a, new TokenBook());
		books.set(b, new TokenBook());
		marketOf.set(a, m);
		marketOf.set(b, m);
		otherOf.set(a, b);
		otherOf.set(b, a);
	}
	const mids = new Map<string, { t: number; m: number | null }[]>();
	for (const id of books.keys()) mids.set(id, []);
	const games = new Map<string, Gamestate>();
	const metas = new Map<string, Extract<ReplayEvent, { kind: "meta" }>>();
	const orders: SimOrder[] = [];
	const holdings = new Map<
		string,
		{ shares: number; costUsdc: number; lots: MarketMakerHoldingLot[] }
	>();
	let plans = 0;
	let hedgeCapBound = 0;
	let hedgeLotsUnknown = 0;
	const lastFillAt = new Map<string, number>();
	const fills: (ReplayFill & { h: number })[] = [];
	const refused: Record<string, number> = {};
	let postOnlyRejects = 0;
	let cycles = 0;
	let seq = 0;
	let nextCycle: number | null = null;
	const endMs =
		events.length > 0 ? (events[events.length - 1] as ReplayEvent).t : 0;

	const noteMid = (tokenId: string, t: number): void => {
		const book = books.get(tokenId) as TokenBook;
		const series = mids.get(tokenId) as { t: number; m: number | null }[];
		const m = book.mid();
		const prev =
			series.length > 0
				? (series[series.length - 1] as { m: number | null }).m
				: undefined;
		if (prev !== m) series.push({ t, m });
		const b = book.bestBid();
		const a = book.bestAsk();
		if (
			book.history.length > 0 &&
			t <
				(book.history[book.history.length - 1] as MarketMakerBookFrame)
					.observedAtMs
		) {
			stripBidDepth(book.history);
		}
		if (
			b !== null &&
			a !== null &&
			Number.isFinite(b) &&
			Number.isFinite(a) &&
			a > b
		) {
			book.history.push({
				bestBid: b,
				bestAsk: a,
				observedAtMs: t,
				bidDepthWithin2c: book.bidDepthWithin2c(b),
			});
			while (
				book.history.length > 0 &&
				t - (book.history[0] as MarketMakerBookFrame).observedAtMs >
					BOOK_WINDOW_MS
			)
				book.history.shift();
		} else {
			stripBidDepth(book.history);
		}
	};

	const activate = (t: number): void => {
		for (const o of orders) {
			if (o.active || o.activeAtMs > t) continue;
			const book = books.get(o.tokenId) as TokenBook;
			const ask = book.bestAsk();
			if (ask !== null && o.limitPrice >= ask - 1e-9) {
				o.remaining = 0; // post-only would cross: venue rejects
				postOnlyRejects += 1;
				continue;
			}
			o.active = true;
			o.queueAhead = book.bids.get(o.limitPrice) ?? 0;
			o.queueAtPlacement = o.queueAhead;
		}
		for (let i = orders.length - 1; i >= 0; i--)
			if ((orders[i] as SimOrder).remaining <= 1e-9) orders.splice(i, 1);
	};

	const pressure = (
		tokenId: string,
		q: number,
		size: number,
		t: number,
	): void => {
		let left = size;
		const live = orders
			.filter((o) => o.active && o.tokenId === tokenId && o.remaining > 1e-9)
			.sort(
				(a, b) => b.limitPrice - a.limitPrice || a.placedAtMs - b.placedAtMs,
			);
		for (const o of live) {
			if (left <= 1e-9) break;
			const p = o.limitPrice;
			let take = 0;
			if (q < p - 1e-9) {
				take = Math.min(o.remaining, left);
				left -= take;
			} else if (Math.abs(q - p) < 1e-9) {
				if (left > o.queueAhead + 1e-9) {
					take = Math.min(o.remaining, left - o.queueAhead);
					left = 0;
					o.queueAhead = 0;
				} else {
					o.queueAhead -= left;
					left = 0;
				}
			}
			if (take > 1e-9) {
				o.remaining -= take;
				const h = holdings.get(tokenId) ?? { shares: 0, costUsdc: 0, lots: [] };
				holdings.set(tokenId, {
					shares: h.shares + take,
					costUsdc: h.costUsdc + take * p,
					// Simulated lots, oldest first (bug.5273 hedgeCapBasis); the sim only buys.
					lots: [...h.lots, { shares: take, costUsdc: take * p }],
				});
				lastFillAt.set(tokenId, t);
				fills.push({
					t,
					conditionId: o.conditionId,
					tokenId,
					price: p,
					shares: take,
					queueAheadAtPlacement: o.queueAtPlacement,
					markoutCents: [],
					h: 0,
				});
			}
		}
		for (let i = orders.length - 1; i >= 0; i--)
			if ((orders[i] as SimOrder).remaining <= 1e-9) orders.splice(i, 1);
	};

	// A quiet book is re-stamped every cycle while the socket is up (production
	// re-stamps on a 2.5 s heartbeat); a gap clears `seen` until the next book frame.
	const toFacts = (
		m: CaptureMarket,
		heartbeatMs: number,
	): MarketMakerTokenFacts[] | null => {
		const meta = metas.get(m.conditionId);
		if (!meta) return null;
		const out: MarketMakerTokenFacts[] = [];
		for (let i = 0; i < 2; i++) {
			const tokenId = m.tokenIds[i] as string;
			const book = books.get(tokenId) as TokenBook;
			if (!book.seen) return null;
			const bb = book.bestBid();
			const ba = book.bestAsk();
			out.push({
				tokenId,
				outcome: m.outcomes[i] as string,
				book: {
					bestBid: bb,
					bestBidShares: bb === null ? null : (book.bids.get(bb) ?? null),
					bestAsk: ba,
					bestAskShares: ba === null ? null : (book.asks.get(ba) ?? null),
					observedAtMs: heartbeatMs,
				},
				...(book.history.length > 0 ? { bookHistory: [...book.history] } : {}),
				metadata: {
					tickSize: meta.tickSize,
					minOrderShares: meta.minOrderShares,
					minOrderUsdc: 1,
					feeRateBps: meta.feeBps,
					negRisk: meta.negRisk,
					acceptingOrders: meta.accepting,
					observedAtMs: meta.t,
				},
			});
		}
		return out;
	};

	const toGame = (conditionId: string): MarketMakerGameState | null => {
		const g = games.get(conditionId);
		if (!g) return null;
		return {
			startedAtMs: g.startedAtMs,
			ended: g.ended === true,
			...(g.ended === false ? { endedConfirmed: true } : {}),
			lifecyclePhase:
				g.ended === true ? "terminal" : g.live ? "live" : "pre_start",
			period: g.period,
			observedAtMs: g.observedAtMs,
		};
	};

	const cycle = (t: number): void => {
		cycles += 1;
		activate(t);
		// production's heartbeat re-stamps a quiet book and its frame joins the 5 s history
		for (const b of books.values()) {
			const bb = b.bestBid();
			const ba = b.bestAsk();
			if (!b.seen) continue;
			if (
				b.history.length > 0 &&
				t <
					(b.history[b.history.length - 1] as MarketMakerBookFrame).observedAtMs
			) {
				stripBidDepth(b.history);
			}
			if (
				bb !== null &&
				ba !== null &&
				Number.isFinite(bb) &&
				Number.isFinite(ba) &&
				ba > bb
			) {
				b.history.push({
					bestBid: bb,
					bestAsk: ba,
					observedAtMs: t,
					bidDepthWithin2c: b.bidDepthWithin2c(bb),
				});
				while (
					b.history.length > 0 &&
					t - (b.history[0] as MarketMakerBookFrame).observedAtMs >
						BOOK_WINDOW_MS
				)
					b.history.shift();
			} else {
				stripBidDepth(b.history);
			}
		}
		for (let i = orders.length - 1; i >= 0; i--) {
			const o = orders[i] as SimOrder;
			if (t - o.placedAtMs >= options.orderRefreshMs) orders.splice(i, 1);
		}
		for (const m of header.markets) {
			const tokens = toFacts(m, t);
			if (!tokens) continue;
			const own: MarketMakerOwnOrder[] = orders
				.filter((o) => o.conditionId === m.conditionId)
				.map((o) => ({
					orderId: o.orderId,
					tokenId: o.tokenId,
					level: o.level,
					limitPrice: o.limitPrice,
					shares: o.remaining,
					placedAtMs: o.placedAtMs,
					...(o.fairAtPlacement !== null
						? { fairAtPlacement: o.fairAtPlacement }
						: {}),
					gameStateKeyAtPlacement: o.gameKeyAtPlacement,
				}));
			const account: MarketMakerAccountFacts = {
				holdings: m.tokenIds
					.filter((id) => holdings.has(id))
					.map((id) => {
						const h = holdings.get(id) as {
							shares: number;
							costUsdc: number;
							lots: MarketMakerHoldingLot[];
						};
						return {
							tokenId: id,
							shares: h.shares,
							costUsdc: h.costUsdc,
							...(config.hedgeCapBasis !== undefined ? { lots: h.lots } : {}),
						};
					}),
				foreignExposure: [],
				observedAtMs: t,
				lastFillAtByToken: Object.fromEntries(
					m.tokenIds
						.filter((id) => lastFillAt.has(id))
						.map((id) => [id, lastFillAt.get(id) as number]),
				),
			};
			const game = toGame(m.conditionId);
			const result = planner.plan(
				{
					nowMs: t,
					conditionId: m.conditionId,
					tokens,
					game,
					account,
					ownOrders: own,
				},
				config,
			);
			const rk = result.detail
				? `${result.reason}:${result.detail}`
				: result.reason;
			refused[rk] = (refused[rk] ?? 0) + 1;
			plans += 1;
			if (result.diagnostics.hedgeCapBound) hedgeCapBound += 1;
			if (result.diagnostics.hedgeLotsUnknown) hedgeLotsUnknown += 1;
			for (const c of result.cancels) {
				const i = orders.findIndex((o) => o.orderId === c.orderId);
				if (i >= 0) orders.splice(i, 1);
			}
			const fairA = result.diagnostics.fairA;
			const gameKey = planner.gameStateKey(game);
			for (const q of result.intents) {
				seq += 1;
				orders.push({
					orderId: `sim-${seq}`,
					conditionId: m.conditionId,
					tokenId: q.tokenId,
					level: q.level,
					limitPrice: q.limitPrice,
					remaining: q.shares,
					placedAtMs: t,
					activeAtMs: t + options.placeLatencyMs,
					active: false,
					queueAhead: 0,
					queueAtPlacement: 0,
					// runtime.ts sets fairAtPlacement = fairA for token A, 1 - fairA for B
					fairAtPlacement:
						fairA === null
							? null
							: q.tokenId === m.tokenIds[0]
								? fairA
								: Number((1 - fairA).toFixed(8)),
					gameKeyAtPlacement: gameKey,
				});
			}
		}
	};

	for (const e of events) {
		if (nextCycle === null && e.kind === "book")
			nextCycle = e.t + options.cycleMs;
		while (nextCycle !== null && nextCycle <= e.t) {
			cycle(nextCycle);
			nextCycle += options.cycleMs;
		}
		activate(e.t);
		switch (e.kind) {
			case "gap": {
				orders.length = 0;
				for (const b of books.values()) b.clear();
				for (const series of mids.values()) series.push({ t: e.t, m: null });
				break;
			}
			case "game":
				games.set(e.conditionId, {
					startedAtMs: e.startedAtMs,
					ended: e.ended,
					live: e.live,
					period: e.period,
					closed: e.closed,
					prices: e.prices,
					observedAtMs: e.t,
				});
				break;
			case "meta":
				metas.set(e.conditionId, e);
				break;
			case "book": {
				const book = books.get(e.tokenId);
				if (!book) break;
				book.bids = new Map(e.bids.map((l) => [l.price, l.size]));
				book.asks = new Map(e.asks.map((l) => [l.price, l.size]));
				book.seen = true;
				book.updatedAt = e.t;
				noteMid(e.tokenId, e.t);
				break;
			}
			case "change": {
				const book = books.get(e.tokenId);
				if (!book?.seen) break;
				const side = e.side === "BUY" ? book.bids : book.asks;
				if (e.size > 0) side.set(e.price, e.size);
				else side.delete(e.price);
				book.updatedAt = e.t;
				noteMid(e.tokenId, e.t);
				break;
			}
			case "trade": {
				if (!books.has(e.tokenId)) break;
				if (e.side === "SELL") pressure(e.tokenId, e.price, e.size, e.t);
				else
					pressure(
						otherOf.get(e.tokenId) as string,
						rnd(1 - e.price),
						e.size,
						e.t,
					);
				break;
			}
		}
	}

	const filled: ReplayFill[] = fills.map((f) => ({
		t: f.t,
		conditionId: f.conditionId,
		tokenId: f.tokenId,
		price: f.price,
		shares: f.shares,
		queueAheadAtPlacement: f.queueAheadAtPlacement,
		markoutCents: options.markoutsMs.map((h) => {
			if (f.t + h > endMs) return null;
			const hit = lastAtOrBefore(
				mids.get(f.tokenId) as { t: number; m: number | null }[],
				f.t + h,
			);
			return hit === null || hit.m === null ? null : 100 * (hit.m - f.price);
		}),
	}));

	const markets: MarketResult[] = header.markets.map((m) => {
		const g = games.get(m.conditionId);
		const resolved =
			g !== undefined &&
			g.closed &&
			g.prices !== null &&
			g.prices.length === 2 &&
			g.prices.every((p) => p === 0 || p === 1);
		let cost = 0;
		let value = 0;
		const held: MarketResult["held"][number][] = [];
		for (let i = 0; i < 2; i++) {
			const tokenId = m.tokenIds[i] as string;
			const h = holdings.get(tokenId);
			if (!h || h.shares <= 0) continue;
			const book = books.get(tokenId) as TokenBook;
			const lastMid = (mids.get(tokenId) as { m: number | null }[])
				.filter((x) => x.m !== null)
				.pop()?.m;
			const per = resolved
				? ((g as Gamestate).prices as number[])[i]
				: (lastMid ?? book.bestBid() ?? 0);
			cost += h.costUsdc;
			value += h.shares * (per as number);
			held.push({
				tokenId,
				outcome: m.outcomes[i] as string,
				shares: h.shares,
				costUsdc: h.costUsdc,
			});
		}
		return {
			conditionId: m.conditionId,
			slug: m.slug,
			fills: filled.filter((f) => f.conditionId === m.conditionId).length,
			costUsdc: cost,
			valueUsdc: value,
			netUsdc: value - cost,
			settled: resolved,
			held,
		};
	});

	return {
		fills: filled,
		markets,
		cycles,
		refusedByReason: refused,
		postOnlyRejects,
		endMs,
		plans,
		hedgeCapBound,
		hedgeLotsUnknown,
	};
}

// ---------------------------------------------------------------- compare / stats

export function tstat(v: readonly number[]): number {
	const n = v.length;
	if (n < 2) return 0;
	const m = v.reduce((a, b) => a + b, 0) / n;
	const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1));
	return sd > 0 ? m / (sd / Math.sqrt(n)) : 0;
}

export function mean(v: readonly number[]): number {
	return v.length === 0 ? 0 : v.reduce((a, b) => a + b, 0) / v.length;
}

/** Wilson 95% interval for k of n. */
export function wilson(k: number, n: number): [number, number] {
	if (n === 0) return [0, 1];
	const z = 1.96;
	const p = k / n;
	const d = 1 + (z * z) / n;
	const c = p + (z * z) / (2 * n);
	const w = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
	return [(c - w) / d, (c + w) / d];
}

export interface EventNet {
	readonly fills: number;
	readonly eventSlug: string;
	readonly net: number;
	readonly settledMarkets: number;
	readonly markets: number;
	readonly costUsdc?: number | null;
	readonly endedAtMs?: number | null;
}

export function eventNet(eventSlug: string, r: ReplayResult): EventNet {
	return {
		eventSlug,
		net: r.markets.reduce((a, m) => a + m.netUsdc, 0),
		settledMarkets: r.markets.filter((m) => m.settled).length,
		markets: r.markets.length,
		fills: r.markets.reduce((a, m) => a + m.fills, 0),
		costUsdc: r.markets.reduce((a, m) => a + m.costUsdc, 0),
	};
}

export interface PairingStats {
	/** Markets with at least one fill. */
	readonly marketsWithFills: number;
	/** Markets whose two legs both hold shares. */
	readonly marketsPaired: number;
	/** Held shares over every leg of every market, and the matched part (min of the two legs, counted on both legs). */
	readonly heldShares: number;
	readonly matchedShares: number;
	/** 100 * matchedShares / heldShares (0 when nothing is held): the share-weighted figure. */
	readonly matchedSharePct: number;
	/** 100 * marketsPaired / marketsWithFills (0 when no market filled): the both-outcomes share of markets. */
	readonly bothOutcomesPct: number;
	/** Median over paired markets of whole-token VWAP leg A + leg B (production's pair-cost read); null when none. */
	readonly medianPairCost: number | null;
}

/** How much of what a replay bought ended as matched pairs, and what a pair cost; held lots are the replay's own fills. */
export function pairingStats(markets: readonly MarketResult[]): PairingStats {
	let held = 0;
	let matched = 0;
	let withFills = 0;
	const costs: number[] = [];
	for (const m of markets) {
		if (m.fills > 0) withFills += 1;
		const legs = m.held.filter((h) => h.shares > 0);
		held += legs.reduce((a, h) => a + h.shares, 0);
		if (legs.length < 2) continue;
		const [a, b] = legs as [(typeof legs)[number], (typeof legs)[number]];
		matched += 2 * Math.min(a.shares, b.shares);
		costs.push(a.costUsdc / a.shares + b.costUsdc / b.shares);
	}
	costs.sort((x, y) => x - y);
	const mid = costs.length >> 1;
	return {
		marketsWithFills: withFills,
		marketsPaired: costs.length,
		heldShares: held,
		matchedShares: matched,
		matchedSharePct: held > 0 ? (100 * matched) / held : 0,
		bothOutcomesPct: withFills > 0 ? (100 * costs.length) / withFills : 0,
		medianPairCost:
			costs.length === 0
				? null
				: costs.length % 2
					? (costs[mid] as number)
					: ((costs[mid - 1] as number) + (costs[mid] as number)) / 2,
	};
}

/** One `summary-pairing<label>` line; under 10 markets with fills is UNREADABLE (the experiment board's Row 3 floor, counted in markets). */
export function pairingLine(
	label: string,
	name: string,
	markets: readonly MarketResult[],
): string {
	const p = pairingStats(markets);
	const fills = markets.reduce((a, m) => a + m.fills, 0);
	const unreadable =
		p.marketsWithFills < 10 ? " UNREADABLE (under 10 markets with fills)" : "";
	const median =
		p.medianPairCost === null
			? "n/a (no market paired)"
			: p.medianPairCost.toFixed(4);
	return `summary-pairing${label} ${name}: both-outcomes markets ${p.marketsPaired} of ${p.marketsWithFills} with fills (${p.bothOutcomesPct.toFixed(1)}%), n ${p.marketsWithFills} markets, ${fills} fills${unreadable}; matched-share ${p.matchedSharePct.toFixed(1)}% (${p.matchedShares.toFixed(1)} of ${p.heldShares.toFixed(1)} held shares); median pair cost ${median} (whole-token VWAP, simulated lots, includes unmatched lots)`;
}

export function pairedDifference(
	reference: readonly EventNet[],
	versus: readonly EventNet[],
): { n: number; mean: number; t: number; noFillEvents: number } {
	const ref = new Map(reference.map((e) => [e.eventSlug, e]));
	const diffs: number[] = [];
	let noFill = 0;
	for (const v of versus) {
		const r = ref.get(v.eventSlug);
		if (!r) continue;
		if (r.fills === 0 && v.fills === 0) noFill += 1;
		diffs.push(v.net - r.net);
	}
	return {
		n: diffs.length,
		mean: mean(diffs),
		t: tstat(diffs),
		noFillEvents: noFill,
	};
}

// ---------------------------------------------------------------- calibration

export interface RealFill {
	readonly tMs: number;
	readonly tokenId: string;
	readonly price: number;
	readonly shares: number | null;
}

/** Data API /v2/activity BUY TRADE rows -> RealFill; other rows ignored. */
export function realFillsFromActivity(
	rows: readonly Record<string, unknown>[],
): RealFill[] {
	const out: RealFill[] = [];
	for (const r of rows) {
		if (r.type !== "TRADE" || r.side !== "BUY") continue;
		const ts = Number(r.timestamp);
		const price = Number(r.price);
		if (
			!Number.isFinite(ts) ||
			!Number.isFinite(price) ||
			r.token_id === undefined
		)
			continue;
		const size = Number(r.size);
		out.push({
			tMs: ts * 1000,
			tokenId: String(r.token_id),
			price: rnd(price),
			shares: Number.isFinite(size) ? size : null,
		});
	}
	return out;
}

export interface CalibrationReport {
	readonly realInCaptured: number;
	readonly replayFills: number;
	readonly recallHits: number;
	readonly recall: number;
	readonly recallInterval: readonly [number, number];
	readonly precisionHits: number;
	readonly precision: number;
	readonly underpowered: boolean;
}

export const CALIBRATION_MIN_REAL_FILLS = 20;
export const CALIBRATION_WINDOW_MS = 30_000;

export function calibrate(
	real: readonly RealFill[],
	replay: readonly ReplayFill[],
	tick: number,
): CalibrationReport {
	const near = (
		aT: number,
		aP: number,
		aTok: string,
		bT: number,
		bP: number,
		bTok: string,
	): boolean =>
		aTok === bTok &&
		Math.abs(aT - bT) <= CALIBRATION_WINDOW_MS &&
		Math.abs(aP - bP) <= tick + 1e-9;
	const recallHits = real.filter((r) =>
		replay.some((f) =>
			near(r.tMs, r.price, r.tokenId, f.t, f.price, f.tokenId),
		),
	).length;
	const precisionHits = replay.filter((f) =>
		real.some((r) => near(r.tMs, r.price, r.tokenId, f.t, f.price, f.tokenId)),
	).length;
	return {
		realInCaptured: real.length,
		replayFills: replay.length,
		recallHits,
		recall: real.length === 0 ? 0 : recallHits / real.length,
		recallInterval: wilson(recallHits, real.length),
		precisionHits,
		precision: replay.length === 0 ? 0 : precisionHits / replay.length,
		underpowered: real.length < CALIBRATION_MIN_REAL_FILLS,
	};
}

export interface CaptureWindow {
	readonly tokenIds: readonly string[];
	readonly startMs: number;
	readonly endMs: number;
}

/** Real fills that fall inside a captured segment of their own token (per-segment interval, both ends). */
export function realFillsInWindows(
	real: readonly RealFill[],
	windows: readonly CaptureWindow[],
): RealFill[] {
	return real.filter((r) =>
		windows.some(
			(w) =>
				w.tokenIds.includes(r.tokenId) &&
				r.tMs >= w.startMs &&
				r.tMs <= w.endMs,
		),
	);
}
