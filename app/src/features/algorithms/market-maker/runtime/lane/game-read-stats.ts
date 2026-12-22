// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/runtime/lane/game-read-stats`
 * Purpose: The per-lane summary of per-game Gamma reads (bug.5253): how many reads fired, where in the poll
 *   period they started, how many failed and why, and the most reads in any one second. One summary per lane
 *   per flush, so a game start can be read as spread or aligned without one log line per read.
 * Scope: Pure bookkeeping. No I/O, no clock, no timer: the caller passes the times and flushes on its own
 *   interval. It changes no read, delay or hold.
 * Invariants:
 *   - NO_TEXT: a summary holds counts, bins and milliseconds, plus the condition id of each polled feed (a market
 *     id already on every feed log line). No error text, no URL.
 *   - ONE_SUMMARY_PER_LANE: a lane is a billing account. A flush returns one summary per lane with a read in
 *     the window, then resets.
 *   - PHASE_IS_START_MOD_PERIOD: a poll's phase is its start time modulo the poll period; the first read a feed
 *     makes at creation is `initial` and is kept out of the phase bins.
 *   - NEVER_THROWS: recording must not break a read.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/maker-hourly-read, work/items/bug.5253
 * @public
 */

export type GameReadKind = "poll" | "initial";
/**
 * bug.5275: a failed poll the missed-poll hold kept (`held`) or would have kept at count 0
 * (`would_hold`). Both are recorded, so production measures the exposure before anything is switched.
 */
export type GameReadHold = "held" | "would_hold";
export type GameReadFailure = "timeout" | "rate_limited" | "http_5xx" | "other";

export const GAME_READ_FAILURES: readonly GameReadFailure[] = [
	"timeout",
	"rate_limited",
	"http_5xx",
	"other",
];

/** Stable bucket of a read error. The message is read here and never logged. */
export function classifyGameReadFailure(error: unknown): GameReadFailure {
	const name = error instanceof Error ? error.name : "";
	const message = (
		error instanceof Error ? error.message : String(error)
	).toLowerCase();
	if (
		name === "AbortError" ||
		name === "TimeoutError" ||
		message.includes("aborted") ||
		message.includes("timed out") ||
		message.includes("timeout")
	) {
		return "timeout";
	}
	if (message.includes("429") || message.includes("rate limit")) {
		return "rate_limited";
	}
	if (/\b5\d\d\b/.test(message)) return "http_5xx";
	return "other";
}

export interface GameReadRecord {
	readonly billingAccountId: string;
	readonly conditionId: string;
	readonly startedAtMs: number;
	readonly durationMs: number;
	readonly kind: GameReadKind;
	/** Null when the read returned. */
	readonly failure: GameReadFailure | null;
	/** Set only on a failed poll the hold covered or would cover. */
	readonly hold?: GameReadHold;
	/** bug.5316: true when this read joined another lane's in-flight request instead of sending its own. */
	readonly joined?: boolean;
}

export interface GameReadLaneSummary {
	readonly billing_account_id: string;
	readonly period_ms: number;
	readonly window_ms: number;
	readonly feeds: number;
	readonly reads: number;
	/** bug.5316: reads that joined another lane's request; Gamma requests sent = reads - joined. */
	readonly joined: number;
	readonly initial_reads: number;
	readonly ok: number;
	readonly failed: number;
	readonly failed_by_kind: Readonly<Record<GameReadFailure, number>>;
	/** Poll starts by tenth of the period (10 bins); a spread feed set fills them, an aligned one fills one. */
	readonly phase_bins: readonly number[];
	/** Most reads this lane started in any one wall-clock second of the window. */
	readonly lane_max_reads_per_second: number;
	/** Most reads any lane started in one second; the same on every summary of a flush. */
	readonly process_max_reads_per_second: number;
	/** Largest circular distance of a feed's poll phase from its first poll in the window; stable feeds read near 0. */
	readonly feed_phase_drift_ms_max: number;
	readonly max_duration_ms: number;
	/**
	 * Per feed of this lane: each poll's start (epoch ms) and its offset within the period (ms).
	 * `start % period_ms` is the offset. Capped; `feed_reads_dropped` counts what the caps cut.
	 */
	readonly feed_reads: readonly GameReadFeedDetail[];
	readonly feed_reads_dropped: number;
	/** bug.5275: failed polls the hold kept, and ones it would have kept at count 0, in this window. */
	readonly held: number;
	readonly would_hold: number;
	/** Held starts the per-feed cap cut (counted in `held`/`would_hold`, absent from `held_starts_ms`). */
	readonly held_starts_dropped: number;
}

export interface GameReadFeedDetail {
	readonly condition_id: string;
	readonly starts_ms: readonly number[];
	readonly offsets_ms: readonly number[];
	readonly failed: number;
	/** bug.5275: start (epoch ms) of each failed poll the hold kept or would have kept. Capped. */
	readonly held_starts_ms: readonly number[];
}

/** Caps that bound one summary line: reads kept per feed, and feeds listed per lane. */
export const GAME_READ_DETAIL_MAX_READS_PER_FEED = 12;
export const GAME_READ_DETAIL_MAX_FEEDS = 40;
/** Held starts kept per feed in one summary; the rest are counted in `held_starts_dropped`. */
export const GAME_READ_DETAIL_MAX_HELD_PER_FEED = 12;

export interface GameReadStats {
	record(read: GameReadRecord): void;
	flush(nowMs: number): GameReadLaneSummary[];
}

interface FeedPhase {
	first: number;
	drift: number;
	starts: number[];
	offsets: number[];
	failed: number;
	heldStarts: number[];
}

interface LaneAcc {
	reads: number;
	joined: number;
	initial: number;
	ok: number;
	failed: Record<GameReadFailure, number>;
	bins: number[];
	perSecond: Map<number, number>;
	feeds: Map<string, FeedPhase>;
	maxDuration: number;
	dropped: number;
	held: number;
	wouldHold: number;
	heldDropped: number;
}

const BINS = 10;

function newLane(): LaneAcc {
	return {
		reads: 0,
		joined: 0,
		initial: 0,
		ok: 0,
		failed: { timeout: 0, rate_limited: 0, http_5xx: 0, other: 0 },
		bins: new Array<number>(BINS).fill(0),
		perSecond: new Map(),
		feeds: new Map(),
		maxDuration: 0,
		dropped: 0,
		held: 0,
		wouldHold: 0,
		heldDropped: 0,
	};
}

function circularDistance(a: number, b: number, period: number): number {
	const d = Math.abs(a - b) % period;
	return Math.min(d, period - d);
}

export function createGameReadStats(opts: {
	periodMs: number;
	windowStartedAtMs: number;
}): GameReadStats {
	const period = opts.periodMs > 0 ? Math.floor(opts.periodMs) : 10_000;
	let windowStart = opts.windowStartedAtMs;
	let lanes = new Map<string, LaneAcc>();
	const processPerSecond = new Map<number, number>();

	return {
		record(read) {
			try {
				let lane = lanes.get(read.billingAccountId);
				if (!lane) {
					lane = newLane();
					lanes.set(read.billingAccountId, lane);
				}
				lane.reads += 1;
				if (read.joined) lane.joined += 1;
				const second = Math.floor(read.startedAtMs / 1_000);
				lane.perSecond.set(second, (lane.perSecond.get(second) ?? 0) + 1);
				processPerSecond.set(second, (processPerSecond.get(second) ?? 0) + 1);
				if (read.failure === null) lane.ok += 1;
				else lane.failed[read.failure] += 1;
				if (read.durationMs > lane.maxDuration) {
					lane.maxDuration = read.durationMs;
				}
				if (read.hold === "held") lane.held += 1;
				else if (read.hold === "would_hold") lane.wouldHold += 1;
				if (read.kind === "initial") {
					lane.initial += 1;
					return;
				}
				const phase = ((read.startedAtMs % period) + period) % period;
				const bin = Math.min(BINS - 1, Math.floor((phase * BINS) / period));
				lane.bins[bin] = (lane.bins[bin] ?? 0) + 1;
				let feed = lane.feeds.get(read.conditionId);
				if (!feed) {
					feed = {
						first: phase,
						drift: 0,
						starts: [],
						offsets: [],
						failed: 0,
						heldStarts: [],
					};
					lane.feeds.set(read.conditionId, feed);
				} else {
					feed.drift = Math.max(
						feed.drift,
						circularDistance(phase, feed.first, period),
					);
				}
				if (read.failure !== null) feed.failed += 1;
				if (read.hold) {
					if (feed.heldStarts.length < GAME_READ_DETAIL_MAX_HELD_PER_FEED) {
						feed.heldStarts.push(read.startedAtMs);
					} else {
						lane.heldDropped += 1;
					}
				}
				if (feed.starts.length < GAME_READ_DETAIL_MAX_READS_PER_FEED) {
					feed.starts.push(read.startedAtMs);
					feed.offsets.push(phase);
				} else {
					lane.dropped += 1;
				}
			} catch {
				// Observability must never break a read.
			}
		},
		flush(nowMs) {
			const processMax = Math.max(0, ...processPerSecond.values());
			const windowMs = Math.max(0, nowMs - windowStart);
			const out: GameReadLaneSummary[] = [];
			for (const [account, lane] of lanes) {
				out.push({
					billing_account_id: account,
					period_ms: period,
					window_ms: windowMs,
					feeds: lane.feeds.size,
					reads: lane.reads,
					joined: lane.joined,
					initial_reads: lane.initial,
					ok: lane.ok,
					failed: lane.reads - lane.ok,
					failed_by_kind: { ...lane.failed },
					phase_bins: [...lane.bins],
					lane_max_reads_per_second: Math.max(0, ...lane.perSecond.values()),
					process_max_reads_per_second: processMax,
					feed_phase_drift_ms_max: Math.max(
						0,
						...[...lane.feeds.values()].map((f) => f.drift),
					),
					max_duration_ms: lane.maxDuration,
					feed_reads: [...lane.feeds.entries()]
						.slice(0, GAME_READ_DETAIL_MAX_FEEDS)
						.map(([conditionId, f]) => ({
							condition_id: conditionId,
							starts_ms: [...f.starts],
							offsets_ms: [...f.offsets],
							failed: f.failed,
							held_starts_ms: [...f.heldStarts],
						})),
					feed_reads_dropped:
						lane.dropped +
						[...lane.feeds.values()]
							.slice(GAME_READ_DETAIL_MAX_FEEDS)
							.reduce((n, f) => n + f.starts.length, 0),
					held: lane.held,
					would_hold: lane.wouldHold,
					held_starts_dropped:
						lane.heldDropped +
						[...lane.feeds.values()]
							.slice(GAME_READ_DETAIL_MAX_FEEDS)
							.reduce((n, f) => n + f.heldStarts.length, 0),
				});
			}
			lanes = new Map();
			processPerSecond.clear();
			windowStart = nowMs;
			return out;
		},
	};
}
