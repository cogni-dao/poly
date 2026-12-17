#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/maker-preset-replay`
 * Purpose: Screen the maker preset library (task.1791071126) by replaying ONE
 *   real whole-game capture (task.1791071140 JSON Lines) through the real
 *   serving ports with a virtual clock, and report each preset against its
 *   pre-registered falsifier. Also emits one runner draft per preset.
 * Scope: Offline and read-only. Reads a capture file and, optionally, a
 *   settlement file. Never fabricates a book, print, game state or fill: every
 *   input is a capture record. Agnostic to how any venue fills orders.
 * Invariants:
 *   - SERVING_PORTS — facts come through `createMarketMakerFactsFeed`,
 *     `bookUpdateFromRead`, `metadataFromRead`, `gameFromState` (inside the
 *     feed) and decisions through `createMarketMakerRuntime`. On every book
 *     frame `frameCancels` runs first, then `decide`, as serving does.
 *   - PESSIMISTIC_OPPORTUNITY — a resting BUY counts as executed only when a
 *     later real `last_trade_price` print trades strictly through its limit,
 *     at most the print size, at the limit price. A partial updates holdings
 *     and starts the filled-leg pause at the print time. An order rests from
 *     decision + placement latency (default 1,000 ms, an assumption until
 *     measured) until cancel decision + 181 ms (production cancel p95). The
 *     result is "pessimistic opportunity", never a venue fill. Queue position
 *     and other makers' reactions are unreachable offline.
 *   - SERIAL_DRAIN — as in serving, a preset takes no new decision while its
 *     last placement is in flight; `frameCancels` still runs on every frame.
 *   - HOLDINGS_FROM_OWN_FILLS — the replay has no ledger: holdings reach the
 *     planner through the session own-fill overlay (cumulative per order).
 *   - DETERMINISTIC — no wall clock, no randomness; each preset is replayed
 *     twice and the command fails on any output difference.
 *   - NEVER_ADDED_TO_P_AND_L — output is a screening report; it is never
 *     added to `maker-net-pnl-7d`. Seven trials on few games cannot prove edge.
 * Side-effects: reads files; writes the report and drafts when asked.
 * Usage:
 *   pnpm exec tsx scripts/quant/maker-preset-replay.ts --capture <capture.jsonl> [--out report.json]
 *     [--condition <id>] [--placement-ms 1000] [--cancel-ms 181] [--resolution <file.json>] [--only R,I5]
 *     [--no-sensitivity] [--drafts-out <dir>]
 *   pnpm exec tsx scripts/quant/maker-preset-replay.ts --emit-drafts <dir>
 * Links: https://poly.cognidao.org/work/items/task.1791071126,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   https://poly.cognidao.org/knowledge/market-maker-pricing-engine,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist,
 *   https://poly.cognidao.org/work/items/task.1791071140
 * @internal
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseGammaMarketGames } from "../../app/src/adapters/server/market-data/gamma-live-game";
import {
	bookUpdateFromRead,
	metadataFromRead,
} from "../../app/src/bootstrap/jobs/market-maker-sources";
import { MarketMakerConfigSchema } from "../../app/src/features/algorithms/market-maker/definition";
import {
	MARKET_MAKER_BLOCK_REASONS,
	MARKET_MAKER_REFUSAL_REASONS,
	type MarketMakerConfig,
	type MarketMakerTokenMetadata,
} from "../../app/src/features/algorithms/market-maker/planner/plan";
import {
	MARKET_MAKER_PRESETS,
	type MarketMakerPreset,
	marketMakerPresetDraft,
} from "../../app/src/features/algorithms/market-maker/presets";
import {
	createMarketMakerFactsFeed,
	type MarketMakerBookSource,
	type MarketMakerBookUpdate,
	type MarketMakerGameMarket,
} from "../../app/src/features/algorithms/market-maker/runtime/lane/facts-feed";
import { MARKET_MAKER_PLANNER_DIGEST } from "../../app/src/features/algorithms/market-maker/runtime/planner-digest";
import { createMarketMakerRuntime } from "../../app/src/features/algorithms/market-maker/runtime/runtime";
import { hashCanonical } from "../../app/src/features/algorithms/registry";
import { createPolymarketBookTracker } from "../../packages/poly-market-provider/src/adapters/polymarket/polymarket.book-tracker";
import { parseClobConditionMetadata } from "../../packages/poly-market-provider/src/adapters/polymarket/polymarket.clob-public.client";
import {
	assessBookTopFreshness,
	type BookTopRead,
} from "../../packages/poly-market-provider/src/domain/book-top";
import type { TokenMetadataRead } from "../../packages/poly-market-provider/src/domain/token-metadata";

// ---------------------------------------------------------------- constants

export const DEFAULT_PLACEMENT_MS = 1_000;
export const SENSITIVITY_PLACEMENT_MS = [500, 2_000] as const;
/** Production cancel p95 at 614c2ba9 (maker ledger snapshot telemetry, 2026-12-17 11:58 UTC). */
export const DEFAULT_CANCEL_MS = 181;
export const MARKOUT_HORIZONS_MS = [30_000, 60_000] as const;
export const JUMP_SPAN_MS = 5_000;
export const JUMP_RANGE = 0.02;
/** A preset whose refusal share exceeds R's by this much is flagged degenerate. */
export const DEGENERATE_REFUSAL_JUMP = 0.2;
const ACCOUNT_REFRESH_MS = 15_000;
const BOOK_STALE_AFTER_MS = 5_000;
const EPS = 1e-9;

const REFUSAL_REASONS: ReadonlySet<string> = new Set([
	...MARKET_MAKER_REFUSAL_REASONS,
	...MARKET_MAKER_BLOCK_REASONS,
]);
const MISSING_STATE_REASONS: ReadonlySet<string> = new Set(
	MARKET_MAKER_BLOCK_REASONS,
);

// ------------------------------------------------------------ capture model

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj =>
	x !== null && typeof x === "object" && !Array.isArray(x);
const num = (x: unknown): number | null => {
	const value = typeof x === "string" && x !== "" ? Number(x) : x;
	return typeof value === "number" && Number.isFinite(value) ? value : null;
};
const str = (x: unknown): string | null =>
	typeof x === "string" && x.length > 0 ? x : null;

export interface CaptureMarket {
	readonly conditionId: string;
	readonly slug: string | null;
	readonly tokenIds: readonly string[];
	readonly outcomes: readonly string[];
}

export interface ParsedCapture {
	readonly header: Obj;
	readonly markets: readonly CaptureMarket[];
	readonly records: readonly Obj[];
	readonly badLines: number;
	readonly footer: Obj | null;
}

/** Parse capture JSON Lines text. Bad lines are counted, never repaired. */
export function parseCapture(text: string): ParsedCapture {
	const records: Obj[] = [];
	let header: Obj | null = null;
	let footer: Obj | null = null;
	let badLines = 0;
	for (const line of text.split("\n")) {
		if (line.trim() === "") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			badLines += 1;
			continue;
		}
		if (!isObj(parsed)) {
			badLines += 1;
			continue;
		}
		if (parsed.kind === "header") header = parsed;
		else if (parsed.kind === "footer") footer = parsed;
		else records.push(parsed);
	}
	if (header === null) throw new Error("capture has no header record");
	if (header.version !== 1) {
		throw new Error(`unsupported capture version ${String(header.version)}`);
	}
	const markets: CaptureMarket[] = [];
	for (const raw of Array.isArray(header.markets) ? header.markets : []) {
		if (!isObj(raw)) continue;
		const conditionId = str(raw.conditionId);
		const tokenIds = Array.isArray(raw.tokenIds)
			? raw.tokenIds.filter((t): t is string => typeof t === "string")
			: [];
		if (conditionId === null || tokenIds.length === 0) continue;
		markets.push({
			conditionId,
			slug: str(raw.slug),
			tokenIds,
			outcomes: Array.isArray(raw.outcomes)
				? raw.outcomes.map((o) => String(o))
				: [],
		});
	}
	return { header, markets, records, badLines, footer };
}

// -------------------------------------------------------- prepared timeline

export type MarketEvent =
	| {
			readonly kind: "book";
			readonly t: number;
			readonly mono: number | null;
			readonly epoch: number;
			readonly reads: readonly BookTopRead[];
	  }
	| {
			readonly kind: "disconnect";
			readonly t: number;
			readonly reads: readonly BookTopRead[];
	  }
	| {
			readonly kind: "trade";
			readonly t: number;
			readonly tokenId: string;
			readonly price: number;
			readonly size: number;
	  }
	| {
			readonly kind: "game";
			readonly t: number;
			readonly market: MarketMakerGameMarket | null;
			readonly error: boolean;
	  }
	| {
			readonly kind: "metadata";
			readonly t: number;
			readonly byToken: ReadonlyMap<string, MarketMakerTokenMetadata | null>;
	  };

interface MidSeries {
	readonly t: number[];
	/** null = book unavailable at that time. */
	readonly mid: (number | null)[];
}

export interface PreparedMarket {
	readonly market: CaptureMarket;
	readonly events: readonly MarketEvent[];
	readonly mids: ReadonlyMap<string, MidSeries>;
	readonly startMs: number;
	readonly endMs: number;
	readonly settlement: ReadonlyMap<string, 0 | 1> | null;
	readonly settlementSource: string;
	readonly requiresLivePeriod: boolean | undefined;
	readonly counts: {
		readonly ws: number;
		readonly trades: number;
		readonly games: number;
		readonly gameErrors: number;
		readonly gamesOtherMarket: number;
		readonly metadata: number;
		readonly gaps: number;
		readonly clockClamps: number;
		readonly gapMs: number;
	};
}

function metaBodies(body: unknown): { markets?: Obj; clob?: Obj } {
	const out: { markets?: Obj; clob?: Obj } = {};
	const visit = (value: unknown, depth: number) => {
		if (!isObj(value) || depth > 2) return;
		if (typeof value.condition_id === "string" && Array.isArray(value.tokens)) {
			out.markets = value;
			return;
		}
		if (typeof value.c === "string" && "fd" in value) {
			out.clob = value;
			return;
		}
		for (const child of Object.values(value)) visit(child, depth + 1);
	};
	visit(body, 0);
	return out;
}

/** Settlement from a Gamma read: both outcome prices exactly 0 or 1, one winner. */
function settlementFromGame(
	market: MarketMakerGameMarket | null,
	tokenIds: readonly string[],
): Map<string, 0 | 1> | null {
	const row = market as
		| (MarketMakerGameMarket & { outcomePrices?: readonly number[] | null })
		| null;
	const prices = row?.outcomePrices;
	const tokens = row?.tokens;
	if (!prices || !tokens || prices.length !== tokens.length) return null;
	if (!prices.every((p) => p === 0 || p === 1)) return null;
	if (prices.reduce((a, b) => a + b, 0) !== 1) return null;
	const out = new Map<string, 0 | 1>();
	tokens.forEach((token, index) => {
		out.set(token.tokenId, prices[index] === 1 ? 1 : 0);
	});
	return tokenIds.every((id) => out.has(id)) ? out : null;
}

export interface PrepareOptions {
	readonly minOrderUsdc?: number | null;
	readonly resolution?: ReadonlyMap<string, 0 | 1> | null;
}

/** Turn capture records into one market's ordered, typed event timeline. */
export function prepareMarket(
	capture: ParsedCapture,
	market: CaptureMarket,
	options: PrepareOptions = {},
): PreparedMarket {
	const tokenSet = new Set(market.tokenIds);
	const tracker = createPolymarketBookTracker({
		isTracked: (tokenId) => tokenSet.has(tokenId),
	});
	const cidKey = market.conditionId.toLowerCase();
	const events: MarketEvent[] = [];
	const mids = new Map<string, { t: number[]; mid: (number | null)[] }>();
	for (const id of market.tokenIds) mids.set(id, { t: [], mid: [] });
	let epoch = 1;
	let lastT = Number.NEGATIVE_INFINITY;
	let lastMono: number | null = null;
	let lastRecv = 0;
	let clockClamps = 0;
	let ws = 0;
	let trades = 0;
	let games = 0;
	let gameErrors = 0;
	let gamesOtherMarket = 0;
	let metadata = 0;
	let gaps = 0;
	let gapMs = 0;
	let lastGame: MarketMakerGameMarket | null = null;
	let requiresLivePeriod: boolean | undefined;
	let marketsBody: Obj | undefined;
	let clobBody: Obj | undefined;

	const stamp = (recvMs: number): number => {
		if (recvMs < lastT) {
			clockClamps += 1;
			return lastT;
		}
		lastT = recvMs;
		return recvMs;
	};
	const pushMid = (t: number, read: BookTopRead) => {
		const tokenId =
			read.status === "available" ? read.top.tokenId : read.tokenId;
		const series = mids.get(tokenId);
		if (!series) return;
		series.t.push(t);
		series.mid.push(
			read.status === "available"
				? (read.top.bestBid + read.top.bestAsk) / 2
				: null,
		);
	};

	for (const record of capture.records) {
		const kind = record.kind;
		if (kind === "ws") {
			const recv = num(record.recvMs);
			if (recv === null) continue;
			const t = stamp(recv);
			const mono = num(record.monoMs);
			ws += 1;
			if (mono !== null) {
				lastMono = mono;
				lastRecv = t;
			}
			const frames = Array.isArray(record.frame)
				? record.frame
				: [record.frame];
			const ctx = {
				receivedAtMonoMs: mono ?? t,
				receivedAtWallMs: t,
				connectionEpoch: epoch,
			};
			const reads: BookTopRead[] = [];
			for (const frame of frames) {
				if (!isObj(frame)) continue;
				if (frame.event_type === "last_trade_price") {
					const assetId = str(frame.asset_id);
					const price = num(frame.price);
					const size = num(frame.size);
					if (
						assetId !== null &&
						tokenSet.has(assetId) &&
						price !== null &&
						size !== null &&
						size > 0
					) {
						trades += 1;
						events.push({ kind: "trade", t, tokenId: assetId, price, size });
					}
					continue;
				}
				const result = tracker.apply(frame, ctx);
				reads.push(...result.facts);
			}
			if (reads.length > 0) {
				for (const read of reads) pushMid(t, read);
				events.push({ kind: "book", t, mono, epoch, reads });
			}
		} else if (kind === "read_failed") {
		} else if (kind === "gap") {
			const from = num(record.fromMs);
			const to = num(record.toMs);
			if (from === null) continue;
			const t = stamp(from);
			gaps += 1;
			if (to !== null && to > from) gapMs += to - from;
			const monoAt = lastMono === null ? t : lastMono + (t - lastRecv);
			const reads = tracker.disconnect({
				receivedAtMonoMs: monoAt,
				receivedAtWallMs: t,
				connectionEpoch: epoch,
			});
			for (const read of reads) pushMid(t, read);
			events.push({ kind: "disconnect", t, reads });
			epoch += 1;
		} else if (kind === "game") {
			const recv = num(record.recvMs);
			if (recv === null) continue;
			const t = stamp(recv);
			let found: MarketMakerGameMarket | null = null;
			let error = false;
			try {
				const body = Array.isArray(record.body) ? record.body : [record.body];
				const parsed = parseGammaMarketGames(body, { nowMs: t });
				found =
					(parsed.find((m) => m.conditionId.toLowerCase() === cidKey) as
						| MarketMakerGameMarket
						| undefined) ?? null;
				// A read of another market's condition says nothing about this one.
				if (found === null) {
					gamesOtherMarket += 1;
					continue;
				}
			} catch {
				error = true;
			}
			games += 1;
			if (error) gameErrors += 1;
			else {
				lastGame = found;
				requiresLivePeriod ??= found?.requiresLivePeriod;
			}
			events.push({ kind: "game", t, market: found, error });
		} else if (kind === "metadata") {
			const recv = num(record.recvMs);
			if (recv === null) continue;
			const t = stamp(recv);
			metadata += 1;
			const bodies = metaBodies(record.body);
			if (
				bodies.markets &&
				String(bodies.markets.condition_id).toLowerCase() === cidKey
			) {
				marketsBody = bodies.markets;
			}
			if (bodies.clob && String(bodies.clob.c).toLowerCase() === cidKey) {
				clobBody = bodies.clob;
			}
			const byToken = new Map<string, MarketMakerTokenMetadata | null>();
			for (const id of market.tokenIds) byToken.set(id, null);
			if (marketsBody && clobBody) {
				const parsed = parseClobConditionMetadata(
					market.conditionId,
					marketsBody,
					clobBody,
				);
				if (parsed.ok) {
					for (const token of parsed.value.tokens) {
						if (!tokenSet.has(token.tokenId)) continue;
						const read: TokenMetadataRead = {
							status: "available",
							source: "clob",
							metadata: {
								conditionId: parsed.value.conditionId,
								tokenId: token.tokenId,
								outcome: token.outcome,
								tickSize: parsed.value.tickSize,
								minOrderSize: parsed.value.minOrderSize,
								negRisk: parsed.value.negRisk,
								acceptingOrders: parsed.value.acceptingOrders,
								closed: parsed.value.closed,
								feeSchedule: parsed.value.feeSchedule,
								observedAtMs: t,
							},
						};
						byToken.set(
							token.tokenId,
							metadataFromRead(read, options.minOrderUsdc ?? null),
						);
					}
				}
			}
			events.push({ kind: "metadata", t, byToken });
		}
	}

	let settlement: ReadonlyMap<string, 0 | 1> | null = null;
	let settlementSource = "unsettled";
	if (options.resolution) {
		settlement = options.resolution;
		settlementSource = "resolution_file";
	} else {
		const fromGame = settlementFromGame(lastGame, market.tokenIds);
		if (fromGame) {
			settlement = fromGame;
			settlementSource = "gamma_outcome_prices_in_capture";
		}
	}
	return {
		market,
		events,
		mids,
		startMs: events[0]?.t ?? 0,
		endMs: events.at(-1)?.t ?? 0,
		settlement,
		settlementSource,
		requiresLivePeriod,
		counts: {
			ws,
			trades,
			games,
			gameErrors,
			gamesOtherMarket,
			metadata,
			gaps,
			clockClamps,
			gapMs,
		},
	};
}

function midAt(series: MidSeries | undefined, t: number): number | null {
	if (!series || series.t.length === 0) return null;
	let lo = 0;
	let hi = series.t.length - 1;
	let best = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if ((series.t[mid] as number) <= t) {
			best = mid;
			lo = mid + 1;
		} else hi = mid - 1;
	}
	return best < 0 ? null : (series.mid[best] ?? null);
}

/** Intervals where the real mid range inside a 5 s span reaches 2 cents. */
export function jumpWindows(series: MidSeries | undefined): [number, number][] {
	if (!series) return [];
	const out: [number, number][] = [];
	let start = 0;
	for (let i = 0; i < series.t.length; i += 1) {
		const ti = series.t[i] as number;
		while (start < i && (series.t[start] as number) < ti - JUMP_SPAN_MS) {
			start += 1;
		}
		let lo = Number.POSITIVE_INFINITY;
		let hi = Number.NEGATIVE_INFINITY;
		for (let j = start; j <= i; j += 1) {
			const m = series.mid[j];
			if (m === null || m === undefined) continue;
			lo = Math.min(lo, m);
			hi = Math.max(hi, m);
		}
		if (hi - lo >= JUMP_RANGE - EPS) {
			out.push([series.t[start] as number, ti]);
		}
	}
	// Merge overlapping intervals.
	const merged: [number, number][] = [];
	for (const interval of out) {
		const last = merged.at(-1);
		if (last && interval[0] <= last[1])
			last[1] = Math.max(last[1], interval[1]);
		else merged.push([interval[0], interval[1]]);
	}
	return merged;
}

// ------------------------------------------------------------------- replay

interface ReplayOrder {
	readonly seq: number;
	readonly tokenId: string;
	readonly level: number;
	readonly limitPrice: number;
	readonly shares: number;
	readonly placedAtMs: number;
	readonly startMs: number;
	endMs: number;
	filled: number;
}

export interface Execution {
	readonly t: number;
	readonly tokenId: string;
	readonly price: number;
	readonly shares: number;
}

export interface MarketRun {
	readonly presetId: string;
	readonly conditionId: string;
	readonly placementMs: number;
	readonly decisions: number;
	readonly decisionsByReason: Record<string, number>;
	readonly refusals: number;
	readonly refusalRate: number | null;
	readonly missingStates: Record<string, number>;
	readonly quotesPlaced: number;
	readonly cancelsIssued: number;
	readonly busySkipped: number;
	readonly opportunities: number;
	readonly opportunityShares: number;
	readonly holdings: Record<string, { shares: number; costUsd: number }>;
	readonly matchedShares: number;
	readonly unmatchedShares: number;
	readonly pairCompletion: number | null;
	readonly markout: Record<
		string,
		{ meanCents: number | null; samples: number; excluded: number }
	>;
	readonly settled: boolean;
	readonly netUsd: number | null;
	readonly jump: {
		readonly windows: number;
		readonly executions: number;
		readonly netUsd: number | null;
		readonly basis: string;
	};
	readonly executions: readonly Execution[];
}

const NOOP_LOGGER = (() => {
	const logger = {
		debug() {},
		info() {},
		warn() {},
		error() {},
		child() {
			return logger;
		},
	};
	return logger;
})();

const round = (x: number, digits = 6): number => {
	const f = 10 ** digits;
	return Math.round(x * f) / f;
};

/** Replay one preset over one prepared market. Pure given the inputs. */
export async function replayPreset(
	prepared: PreparedMarket,
	preset: MarketMakerPreset,
	options: { placementMs: number; cancelMs: number },
): Promise<MarketRun> {
	const { market } = prepared;
	const config = MarketMakerConfigSchema.parse(
		preset.config,
	) as MarketMakerConfig;
	let now = prepared.startMs;
	let monoOffset = 0;
	let epoch = 1;
	let liveness: { epoch: number; mono: number; wall: number } | null = null;
	const latest = new Map<string, BookTopRead>();
	const bookListeners: ((update: MarketMakerBookUpdate) => void)[] = [];
	let changed = false;

	const books: MarketMakerBookSource = {
		subscribe(_tokenIds, onUpdate) {
			bookListeners.push(onUpdate);
			return () => {};
		},
		current(tokenId) {
			const read = latest.get(tokenId);
			if (!read) return null;
			return bookUpdateFromRead(
				assessBookTopFreshness(
					read,
					now + monoOffset,
					BOOK_STALE_AFTER_MS,
					liveness === null
						? null
						: {
								connectionEpoch: liveness.epoch,
								lastLiveMonoMs: liveness.mono,
								lastLiveWallMs: liveness.wall,
							},
				),
			);
		},
	};
	let gameRead: MarketMakerGameMarket | null = null;
	let gameError = false;
	let metaByToken = new Map<string, MarketMakerTokenMetadata | null>();
	const noopTimer = (() => ({ unref() {} })) as unknown as typeof setInterval;
	const feed = createMarketMakerFactsFeed({
		assignment: {
			assignmentId: preset.name,
			billingAccountId: "replay",
			createdByUserId: "replay",
			conditionId: market.conditionId,
			tokens: market.tokenIds.map((tokenId, index) => ({
				tokenId,
				outcome: market.outcomes[index] ?? `outcome-${index}`,
			})),
			config,
			...(prepared.requiresLivePeriod !== undefined
				? { requiresLivePeriod: prepared.requiresLivePeriod }
				: {}),
		},
		books,
		readMetadata: async (_conditionId, tokenId) =>
			metaByToken.get(tokenId) ?? null,
		readGame: async () => {
			if (gameError) throw new Error("game read failed");
			return gameRead;
		},
		wallNow: () => now,
		logger: NOOP_LOGGER,
		setInterval: noopTimer,
		clearInterval: () => {},
	});
	feed.subscribe(() => {
		changed = true;
	});
	const runtime = createMarketMakerRuntime({
		assignment: {
			assignmentId: preset.name,
			billingAccountId: "replay",
			createdByUserId: "replay",
			conditionId: market.conditionId,
			tokens: market.tokenIds.map((tokenId, index) => ({
				tokenId,
				outcome: market.outcomes[index] ?? `outcome-${index}`,
			})),
			config,
			...(prepared.requiresLivePeriod !== undefined
				? { requiresLivePeriod: prepared.requiresLivePeriod }
				: {}),
		},
		targetId: "replay-target",
		implementationRevision: MARKET_MAKER_PLANNER_DIGEST,
		plannerDigest: MARKET_MAKER_PLANNER_DIGEST,
		facts: feed,
		readMarketExposure: async () => [],
		now: () => now,
	});

	const orders: ReplayOrder[] = [];
	const ownFills = new Map<
		string,
		{
			clientOrderId: string;
			tokenId: string;
			shares: number;
			costUsdc: number;
			observedAtMs: number;
			recordedAtMs: null;
		}
	>();
	const executions: Execution[] = [];
	const holdings = new Map<string, { shares: number; costUsd: number }>();
	for (const id of market.tokenIds) holdings.set(id, { shares: 0, costUsd: 0 });
	const decisionsByReason: Record<string, number> = {};
	const missingStates: Record<string, number> = {};
	let decisions = 0;
	let refusals = 0;
	let quotesPlaced = 0;
	let cancelsIssued = 0;
	let busySkipped = 0;
	let busyUntil = Number.NEGATIVE_INFINITY;
	let lastRefresh = Number.NEGATIVE_INFINITY;
	let orderSeq = 0;
	let corr = 0;

	const resting = (): ReplayOrder[] =>
		orders.filter(
			(o) => o.startMs <= now && now < o.endMs && o.filled < o.shares - EPS,
		);
	const nextCorrelation = (): number => {
		corr += 1;
		return corr;
	};
	const input = () => ({
		nowMs: now,
		correlationId: `replay-${nextCorrelation()}`,
		trigger: { reason: "book_change", observedAtMs: now },
		ownOrders: resting().map((o) => ({
			clientOrderId: `c${o.seq}`,
			fillId: `f${o.seq}`,
			orderId: `o${o.seq}`,
			tokenId: o.tokenId,
			level: o.level,
			limitPrice: o.limitPrice,
			shares: o.shares,
			placedAtMs: o.placedAtMs,
		})),
		ownFills: [...ownFills.values()],
	});
	const cancel = (orderId: string) => {
		const order = orders.find((o) => `o${o.seq}` === orderId);
		if (!order || order.endMs !== Number.POSITIVE_INFINITY) return;
		order.endMs = now + options.cancelMs;
		cancelsIssued += 1;
	};

	async function step(): Promise<void> {
		if (now - lastRefresh >= ACCOUNT_REFRESH_MS) {
			await runtime.refreshAccount();
			lastRefresh = now;
		}
		const frame = runtime.frameCancels(input());
		if (frame) for (const c of frame.cancellations) cancel(c.orderId);
		if (now < busyUntil) {
			busySkipped += 1;
			return;
		}
		const decision = await runtime.decide(input());
		decisions += 1;
		decisionsByReason[decision.reason] =
			(decisionsByReason[decision.reason] ?? 0) + 1;
		if (REFUSAL_REASONS.has(decision.reason)) refusals += 1;
		if (MISSING_STATE_REASONS.has(decision.reason)) {
			const key = `${decision.reason}:${(decision.detail ?? "").split(/[ =]/)[0]}`;
			missingStates[key] = (missingStates[key] ?? 0) + 1;
		}
		for (const c of decision.cancellations) cancel(c.orderId);
		for (const intent of decision.orders) {
			orderSeq += 1;
			orders.push({
				seq: orderSeq,
				tokenId: intent.tokenId,
				level: intent.level,
				limitPrice: intent.limitPrice,
				shares: intent.shares,
				placedAtMs: now + options.placementMs,
				startMs: now + options.placementMs,
				endMs: Number.POSITIVE_INFINITY,
				filled: 0,
			});
			quotesPlaced += 1;
		}
		if (decision.orders.length > 0) busyUntil = now + options.placementMs;
		else if (decision.cancellations.length > 0) {
			busyUntil = Math.max(busyUntil, now + options.cancelMs);
		}
	}

	function execute(tokenId: string, price: number, size: number): void {
		const candidates = orders
			.filter(
				(o) =>
					o.tokenId === tokenId &&
					o.startMs <= now &&
					now < o.endMs &&
					o.filled < o.shares - EPS &&
					Math.round(price * 1e6) < Math.round(o.limitPrice * 1e6),
			)
			.sort((a, b) => b.limitPrice - a.limitPrice || a.seq - b.seq);
		let left = size;
		for (const order of candidates) {
			if (left <= EPS) break;
			const qty = Math.min(order.shares - order.filled, left);
			left -= qty;
			order.filled += qty;
			executions.push({
				t: now,
				tokenId,
				price: order.limitPrice,
				shares: qty,
			});
			const held = holdings.get(tokenId) as { shares: number; costUsd: number };
			held.shares += qty;
			held.costUsd += qty * order.limitPrice;
			const prior = ownFills.get(`c${order.seq}`);
			ownFills.set(`c${order.seq}`, {
				clientOrderId: `c${order.seq}`,
				tokenId,
				shares: (prior?.shares ?? 0) + qty,
				costUsdc: (prior?.costUsdc ?? 0) + qty * order.limitPrice,
				observedAtMs: now,
				recordedAtMs: null,
			});
		}
	}

	for (const event of prepared.events) {
		now = event.t;
		if (event.kind === "book") {
			if (event.mono !== null) {
				monoOffset = event.mono - event.t;
				liveness = { epoch: event.epoch, mono: event.mono, wall: event.t };
			}
			epoch = event.epoch;
			changed = false;
			for (const read of event.reads) {
				latest.set(
					read.status === "available" ? read.top.tokenId : read.tokenId,
					read,
				);
				for (const listener of bookListeners)
					listener(bookUpdateFromRead(read));
			}
			await step();
		} else if (event.kind === "disconnect") {
			liveness = null;
			for (const read of event.reads) {
				latest.set(
					read.status === "available" ? read.top.tokenId : read.tokenId,
					read,
				);
				for (const listener of bookListeners)
					listener(bookUpdateFromRead(read));
			}
			changed = false;
			await step();
		} else if (event.kind === "trade") {
			execute(event.tokenId, event.price, event.size);
		} else if (event.kind === "game") {
			gameRead = event.market;
			gameError = event.error;
			changed = false;
			await feed.refresh();
			if (changed) await step();
		} else {
			metaByToken = new Map(event.byToken);
			changed = false;
			await feed.refresh();
			if (changed) await step();
		}
	}
	void epoch;
	feed.stop();

	// ------------------------------------------------------------- metrics
	const [tokenA, tokenB] = market.tokenIds as [string, string];
	const sharesA = holdings.get(tokenA)?.shares ?? 0;
	const sharesB = holdings.get(tokenB)?.shares ?? 0;
	const matched = Math.min(sharesA, sharesB);
	const unmatched = Math.abs(sharesA - sharesB);
	const totalShares = sharesA + sharesB;
	const markout: MarketRun["markout"] = {};
	for (const horizon of MARKOUT_HORIZONS_MS) {
		let weighted = 0;
		let weight = 0;
		let samples = 0;
		let excluded = 0;
		for (const ex of executions) {
			const at = ex.t + horizon;
			const mid =
				at <= prepared.endMs ? midAt(prepared.mids.get(ex.tokenId), at) : null;
			if (mid === null) {
				excluded += 1;
				continue;
			}
			weighted += (mid - ex.price) * ex.shares;
			weight += ex.shares;
			samples += 1;
		}
		markout[`${horizon / 1000}s`] = {
			meanCents: weight > 0 ? round((weighted / weight) * 100, 4) : null,
			samples,
			excluded,
		};
	}
	const settled = prepared.settlement !== null;
	let netUsd: number | null = null;
	if (prepared.settlement) {
		netUsd = 0;
		for (const [tokenId, held] of holdings) {
			netUsd +=
				held.shares * (prepared.settlement.get(tokenId) ?? 0) - held.costUsd;
		}
		netUsd = round(netUsd);
	}
	const windows = jumpWindows(prepared.mids.get(tokenA));
	const inJump = (t: number) =>
		windows.some(([from, to]) => t >= from && t <= to);
	let jumpNet = 0;
	let jumpCount = 0;
	let jumpBasis = "none";
	const bases = new Set<string>();
	for (const ex of executions) {
		if (!inJump(ex.t)) continue;
		jumpCount += 1;
		if (prepared.settlement) {
			jumpNet +=
				ex.shares * ((prepared.settlement.get(ex.tokenId) ?? 0) - ex.price);
			bases.add("settled");
		} else {
			const at = ex.t + 60_000;
			const mid =
				at <= prepared.endMs ? midAt(prepared.mids.get(ex.tokenId), at) : null;
			if (mid === null) continue;
			jumpNet += ex.shares * (mid - ex.price);
			bases.add("mark_60s");
		}
	}
	if (bases.size > 0) jumpBasis = [...bases].sort().join("+");
	return {
		presetId: preset.id,
		conditionId: market.conditionId,
		placementMs: options.placementMs,
		decisions,
		decisionsByReason: sortKeys(decisionsByReason),
		refusals,
		refusalRate: decisions > 0 ? round(refusals / decisions, 6) : null,
		missingStates: sortKeys(missingStates),
		quotesPlaced,
		cancelsIssued,
		busySkipped,
		opportunities: executions.length,
		opportunityShares: round(executions.reduce((a, e) => a + e.shares, 0)),
		holdings: Object.fromEntries(
			[...holdings].map(([id, h]) => [
				id,
				{ shares: round(h.shares), costUsd: round(h.costUsd) },
			]),
		),
		matchedShares: round(matched),
		unmatchedShares: round(unmatched),
		pairCompletion: totalShares > 0 ? round((2 * matched) / totalShares) : null,
		markout,
		settled,
		netUsd,
		jump: {
			windows: windows.length,
			executions: jumpCount,
			netUsd: jumpBasis === "none" ? null : round(jumpNet),
			basis: jumpBasis,
		},
		executions: executions.map((e) => ({ ...e, shares: round(e.shares) })),
	};
}

function sortKeys<T>(obj: Record<string, T>): Record<string, T> {
	return Object.fromEntries(
		Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
	);
}

// --------------------------------------------------------------- aggregation

export interface PresetSummary {
	readonly presetId: string;
	readonly name: string;
	readonly configHash: string;
	readonly markets: number;
	readonly quotesPlaced: number;
	readonly decisions: number;
	readonly refusals: number;
	readonly refusalRate: number | null;
	readonly refusalsByReason: Record<string, number>;
	readonly missingStates: Record<string, number>;
	readonly opportunities: number;
	readonly opportunityShares: number;
	readonly pairCompletion: number | null;
	readonly unmatchedShares: number;
	readonly markout30sCents: number | null;
	readonly markout60sCents: number | null;
	readonly settledMarkets: number;
	readonly netPerSettledMarketUsd: number | null | "unsettled";
	readonly jumpNetUsd: number | null;
	readonly jumpExecutions: number;
	readonly jumpBasis: string;
}

export function summarizePreset(
	preset: MarketMakerPreset,
	runs: readonly MarketRun[],
): PresetSummary {
	const sum = (f: (r: MarketRun) => number) =>
		round(runs.reduce((a, r) => a + f(r), 0));
	const reasons: Record<string, number> = {};
	const missing: Record<string, number> = {};
	for (const run of runs) {
		for (const [k, v] of Object.entries(run.decisionsByReason)) {
			if (REFUSAL_REASONS.has(k)) reasons[k] = (reasons[k] ?? 0) + v;
		}
		for (const [k, v] of Object.entries(run.missingStates)) {
			missing[k] = (missing[k] ?? 0) + v;
		}
	}
	const decisions = sum((r) => r.decisions);
	const refusals = sum((r) => r.refusals);
	const matched = sum((r) => r.matchedShares);
	const held = sum((r) =>
		Object.values(r.holdings).reduce((a, h) => a + h.shares, 0),
	);
	const markout = (key: string) => {
		let weighted = 0;
		let weight = 0;
		for (const run of runs) {
			const m = run.markout[key];
			if (!m || m.meanCents === null) continue;
			// Weight by samples: executions with a mark at this horizon.
			weighted += m.meanCents * m.samples;
			weight += m.samples;
		}
		return weight > 0 ? round(weighted / weight, 4) : null;
	};
	const settledRuns = runs.filter((r) => r.settled && r.netUsd !== null);
	const jumpRuns = runs.filter((r) => r.jump.netUsd !== null);
	return {
		presetId: preset.id,
		name: preset.name,
		configHash: hashCanonical(MarketMakerConfigSchema.parse(preset.config)),
		markets: runs.length,
		quotesPlaced: sum((r) => r.quotesPlaced),
		decisions,
		refusals,
		refusalRate: decisions > 0 ? round(refusals / decisions) : null,
		refusalsByReason: sortKeys(reasons),
		missingStates: sortKeys(missing),
		opportunities: sum((r) => r.opportunities),
		opportunityShares: sum((r) => r.opportunityShares),
		pairCompletion: held > 0 ? round((2 * matched) / held) : null,
		unmatchedShares: sum((r) => r.unmatchedShares),
		markout30sCents: markout("30s"),
		markout60sCents: markout("60s"),
		settledMarkets: settledRuns.length,
		netPerSettledMarketUsd:
			settledRuns.length === 0
				? "unsettled"
				: round(
						settledRuns.reduce((a, r) => a + (r.netUsd as number), 0) /
							settledRuns.length,
					),
		jumpNetUsd:
			jumpRuns.length === 0
				? null
				: round(jumpRuns.reduce((a, r) => a + (r.jump.netUsd as number), 0)),
		jumpExecutions: sum((r) => r.jump.executions),
		jumpBasis:
			[...new Set(runs.map((r) => r.jump.basis).filter((b) => b !== "none"))]
				.sort()
				.join("+") || "none",
	};
}

export type Verdict = "keep" | "drop" | "inconclusive" | "control";

export interface PresetVerdict {
	readonly presetId: string;
	readonly verdict: Verdict;
	readonly reason: string;
	readonly degenerate: boolean;
	readonly degenerateReason: string | null;
}

const netOf = (s: PresetSummary): number | null =>
	typeof s.netPerSettledMarketUsd === "number"
		? s.netPerSettledMarketUsd
		: null;

/** Pre-registered keep/drop against each preset's own falsifier, relative to R. */
export function judgePreset(
	preset: MarketMakerPreset,
	summary: PresetSummary,
	reference: PresetSummary,
): PresetVerdict {
	let degenerate = false;
	let degenerateReason: string | null = null;
	if (preset.id !== "R") {
		if (
			summary.refusalRate !== null &&
			reference.refusalRate !== null &&
			summary.refusalRate - reference.refusalRate >= DEGENERATE_REFUSAL_JUMP
		) {
			degenerate = true;
			degenerateReason = `refusal rate ${summary.refusalRate} vs R ${reference.refusalRate} (jump >= ${DEGENERATE_REFUSAL_JUMP})`;
		} else if (summary.quotesPlaced === 0 && reference.quotesPlaced > 0) {
			degenerate = true;
			degenerateReason = "no quotes placed while R quoted";
		}
	}
	const done = (verdict: Verdict, reason: string): PresetVerdict => ({
		presetId: preset.id,
		verdict,
		reason,
		degenerate,
		degenerateReason,
	});
	const netNotLower = (): boolean | null => {
		const a = netOf(summary);
		const b = netOf(reference);
		return a === null || b === null ? null : a >= b - EPS;
	};
	switch (preset.rule) {
		case "control":
			return done("control", "reference");
		case "unmatched_lower_net_not_lower": {
			if (!(summary.unmatchedShares < reference.unmatchedShares - EPS)) {
				return done(
					"drop",
					`unmatched ${summary.unmatchedShares} not lower than R ${reference.unmatchedShares}`,
				);
			}
			const ok = netNotLower();
			if (ok === null) {
				return done(
					"inconclusive",
					"unmatched lower; net per settled market unsettled in this capture",
				);
			}
			return ok
				? done("keep", "unmatched lower and net not lower")
				: done("drop", "net per settled market lower than R");
		}
		case "pair_completion_higher_net_not_lower": {
			if (
				summary.pairCompletion === null ||
				reference.pairCompletion === null
			) {
				return done(
					"inconclusive",
					"no opportunity shares to measure completion",
				);
			}
			if (!(summary.pairCompletion > reference.pairCompletion + EPS)) {
				return done(
					"drop",
					`pair completion ${summary.pairCompletion} not higher than R ${reference.pairCompletion}`,
				);
			}
			const ok = netNotLower();
			if (ok === null) {
				return done("inconclusive", "completion higher; net unsettled");
			}
			return ok
				? done("keep", "completion higher and net not lower")
				: done("drop", "net per settled market lower than R");
		}
		case "markout60_better_net_not_lower": {
			if (
				summary.markout60sCents === null ||
				reference.markout60sCents === null
			) {
				return done("inconclusive", "no 60 s markout samples");
			}
			if (!(summary.markout60sCents > reference.markout60sCents + EPS)) {
				return done(
					"drop",
					`60 s markout ${summary.markout60sCents}c not better than R ${reference.markout60sCents}c`,
				);
			}
			const ok = netNotLower();
			if (ok === null)
				return done("inconclusive", "markout better; net unsettled");
			return ok
				? done("keep", "60 s markout better and net not lower")
				: done("drop", "net per settled market lower than R");
		}
		case "jump_window_net_better": {
			if (summary.jumpNetUsd === null && reference.jumpNetUsd === null) {
				return done(
					"inconclusive",
					"no executions inside jump windows for either preset",
				);
			}
			const a = summary.jumpNetUsd ?? 0;
			const b = reference.jumpNetUsd ?? 0;
			return a > b + EPS
				? done("keep", `jump-window net ${a} better than R ${b}`)
				: done("drop", `jump-window net ${a} not better than R ${b}`);
		}
	}
}

// ------------------------------------------------------------------- report

export interface ReplayReport {
	readonly kind: "maker_preset_replay";
	readonly label: "pessimistic opportunity, not venue fills";
	readonly trialCount: number;
	readonly plannerDigest: string;
	readonly capture: {
		readonly event: unknown;
		readonly source: unknown;
		readonly markets: number;
		readonly badLines: number;
		readonly footer: unknown;
	};
	readonly execution: {
		readonly placementMs: number;
		readonly cancelMs: number;
		readonly sensitivityPlacementMs: readonly number[];
	};
	readonly perMarketInputs: readonly {
		readonly conditionId: string;
		readonly slug: string | null;
		readonly counts: PreparedMarket["counts"];
		readonly settlement: string;
		readonly startMs: number;
		readonly endMs: number;
	}[];
	readonly presets: readonly (PresetSummary & { verdict: PresetVerdict })[];
	readonly sensitivity: Record<
		string,
		Record<
			string,
			{
				opportunities: number;
				unmatchedShares: number;
				pairCompletion: number | null;
				netPerSettledMarketUsd: number | null | "unsettled";
			}
		>
	>;
	readonly deterministic: boolean;
	readonly nextLiveDigestCandidates: readonly {
		presetId: string;
		name: string;
		configHash: string;
	}[];
	readonly runs: readonly MarketRun[];
	readonly elapsedMs: number;
}

export interface ReplayOptions {
	readonly placementMs?: number;
	readonly cancelMs?: number;
	readonly only?: readonly string[];
	readonly condition?: string;
	readonly sensitivity?: boolean;
	readonly resolution?: ReadonlyMap<string, 0 | 1> | null;
	readonly minOrderUsdc?: number | null;
	readonly nowMs?: () => number;
}

/** Replay every selected preset twice over every two-token market in the capture. */
export async function runReplay(
	capture: ParsedCapture,
	options: ReplayOptions = {},
): Promise<ReplayReport> {
	const clock = options.nowMs ?? (() => 0);
	const t0 = clock();
	const placementMs = options.placementMs ?? DEFAULT_PLACEMENT_MS;
	const cancelMs = options.cancelMs ?? DEFAULT_CANCEL_MS;
	const wanted = new Set(options.only ?? MARKET_MAKER_PRESETS.map((p) => p.id));
	const presets = MARKET_MAKER_PRESETS.filter(
		(p) => wanted.has(p.id) || p.id === "R",
	);
	const markets = capture.markets.filter(
		(m) =>
			m.tokenIds.length === 2 &&
			(options.condition === undefined ||
				m.conditionId.toLowerCase() === options.condition.toLowerCase()),
	);
	if (markets.length === 0) throw new Error("no two-token market to replay");
	const prepared = markets.map((m) =>
		prepareMarket(capture, m, {
			minOrderUsdc: options.minOrderUsdc ?? null,
			resolution: options.resolution ?? null,
		}),
	);
	const runs: MarketRun[] = [];
	const byPreset = new Map<string, MarketRun[]>();
	let deterministic = true;
	const sens: ReplayReport["sensitivity"] = {};
	const sensitivityMs =
		options.sensitivity === false ? [] : SENSITIVITY_PLACEMENT_MS;
	const sensRuns = new Map<string, Map<number, MarketRun[]>>();
	for (const preset of presets) {
		const own: MarketRun[] = [];
		for (const prep of prepared) {
			const first = await replayPreset(prep, preset, { placementMs, cancelMs });
			const second = await replayPreset(prep, preset, {
				placementMs,
				cancelMs,
			});
			if (JSON.stringify(first) !== JSON.stringify(second))
				deterministic = false;
			own.push(first);
			runs.push(first);
			for (const ms of sensitivityMs) {
				const run = await replayPreset(prep, preset, {
					placementMs: ms,
					cancelMs,
				});
				const perMs = sensRuns.get(preset.id) ?? new Map<number, MarketRun[]>();
				perMs.set(ms, [...(perMs.get(ms) ?? []), run]);
				sensRuns.set(preset.id, perMs);
			}
		}
		byPreset.set(preset.id, own);
	}
	const summaries = new Map<string, PresetSummary>();
	for (const preset of presets) {
		summaries.set(
			preset.id,
			summarizePreset(preset, byPreset.get(preset.id) ?? []),
		);
	}
	const reference = summaries.get("R") as PresetSummary;
	for (const preset of presets) {
		const perMs = sensRuns.get(preset.id);
		if (!perMs) continue;
		sens[preset.id] = {};
		for (const [ms, list] of perMs) {
			const s = summarizePreset(preset, list);
			(sens[preset.id] as Record<string, unknown>)[`${ms}ms`] = {
				opportunities: s.opportunities,
				unmatchedShares: s.unmatchedShares,
				pairCompletion: s.pairCompletion,
				netPerSettledMarketUsd: s.netPerSettledMarketUsd,
			};
		}
	}
	const judged = presets.map((preset) => {
		const summary = summaries.get(preset.id) as PresetSummary;
		return { ...summary, verdict: judgePreset(preset, summary, reference) };
	});
	return {
		kind: "maker_preset_replay",
		label: "pessimistic opportunity, not venue fills",
		trialCount: MARKET_MAKER_PRESETS.length,
		plannerDigest: MARKET_MAKER_PLANNER_DIGEST,
		capture: {
			event: capture.header.event ?? null,
			source: capture.header.source ?? null,
			markets: capture.markets.length,
			badLines: capture.badLines,
			footer: capture.footer,
		},
		execution: {
			placementMs,
			cancelMs,
			sensitivityPlacementMs: sensitivityMs,
		},
		perMarketInputs: prepared.map((p) => ({
			conditionId: p.market.conditionId,
			slug: p.market.slug,
			counts: p.counts,
			settlement: p.settlementSource,
			startMs: p.startMs,
			endMs: p.endMs,
		})),
		presets: judged,
		sensitivity: sens,
		deterministic,
		nextLiveDigestCandidates: judged
			.filter((p) => p.verdict.verdict === "keep" && !p.verdict.degenerate)
			.map((p) => ({
				presetId: p.presetId,
				name: p.name,
				configHash: p.configHash,
			})),
		runs,
		elapsedMs: clock() - t0,
	};
}

/** Human-readable report. */
export function formatReport(report: ReplayReport): string {
	const lines: string[] = [];
	lines.push(
		`Maker preset replay: ${report.label}. Trials: ${report.trialCount}. Planner digest ${report.plannerDigest}.`,
		`Placement ${report.execution.placementMs} ms (assumption), cancel ${report.execution.cancelMs} ms, sensitivity ${report.execution.sensitivityPlacementMs.join("/")} ms. Deterministic twice: ${report.deterministic ? "yes" : "NO"}.`,
	);
	for (const m of report.perMarketInputs) {
		lines.push(
			`market ${m.slug ?? m.conditionId}: ws=${m.counts.ws} trades=${m.counts.trades} games=${m.counts.games}(err ${m.counts.gameErrors}) meta=${m.counts.metadata} gaps=${m.counts.gaps} settlement=${m.settlement}`,
		);
	}
	lines.push("");
	for (const p of report.presets) {
		lines.push(
			`${p.presetId} ${p.name}: quotes=${p.quotesPlaced} decisions=${p.decisions} refusals=${p.refusals} (rate ${p.refusalRate}) opp=${p.opportunities}/${p.opportunityShares}sh pairCompletion=${p.pairCompletion} unmatched=${p.unmatchedShares} markout30=${p.markout30sCents}c markout60=${p.markout60sCents}c net/settled=${p.netPerSettledMarketUsd} jumpNet=${p.jumpNetUsd}(${p.jumpExecutions}, ${p.jumpBasis})`,
			`   refusals by reason: ${JSON.stringify(p.refusalsByReason)}`,
			`   missing states: ${JSON.stringify(p.missingStates)}`,
			`   verdict: ${p.verdict.verdict} - ${p.verdict.reason}${p.verdict.degenerate ? ` | DEGENERATE: ${p.verdict.degenerateReason}` : ""}`,
		);
	}
	lines.push(
		"",
		`Next live digest candidates: ${report.nextLiveDigestCandidates.map((c) => `${c.presetId} ${c.configHash}`).join("; ") || "none (no preset kept against its falsifier)"}`,
		`elapsed ${report.elapsedMs} ms`,
	);
	return lines.join("\n");
}

// -------------------------------------------------------------------- drafts

export function emitDrafts(dir: string): string[] {
	mkdirSync(dir, { recursive: true });
	return MARKET_MAKER_PRESETS.map((preset) => {
		const file = path.join(dir, `draft-${preset.id.toLowerCase()}.json`);
		writeFileSync(
			file,
			`${JSON.stringify(marketMakerPresetDraft(preset), null, "\t")}\n`,
		);
		return file;
	});
}

// ----------------------------------------------------------------------- cli

function parseArgs(argv: readonly string[]): Record<string, string | true> {
	const out: Record<string, string | true> = {};
	for (let i = 0; i < argv.length; i += 1) {
		const key = argv[i] as string;
		if (!key.startsWith("--")) continue;
		const next = argv[i + 1];
		if (next === undefined || next.startsWith("--")) out[key.slice(2)] = true;
		else {
			out[key.slice(2)] = next;
			i += 1;
		}
	}
	return out;
}

export async function main(argv: readonly string[]): Promise<number> {
	const args = parseArgs(argv);
	if (typeof args["emit-drafts"] === "string") {
		for (const file of emitDrafts(args["emit-drafts"])) console.log(file);
		return 0;
	}
	if (typeof args.capture !== "string") {
		console.error(
			"Usage: maker-preset-replay.ts --capture <capture.jsonl> [--out report.json] [--drafts-out dir] | --emit-drafts <dir>",
		);
		return 2;
	}
	const capture = parseCapture(readFileSync(args.capture, "utf8"));
	let resolution: Map<string, 0 | 1> | null = null;
	if (typeof args.resolution === "string") {
		const raw = JSON.parse(readFileSync(args.resolution, "utf8")) as Record<
			string,
			unknown
		>;
		resolution = new Map(
			Object.entries(raw).map(
				([k, v]) => [k, v === 1 ? 1 : 0] as [string, 0 | 1],
			),
		);
	}
	const report = await runReplay(capture, {
		placementMs:
			typeof args["placement-ms"] === "string"
				? Number(args["placement-ms"])
				: DEFAULT_PLACEMENT_MS,
		cancelMs:
			typeof args["cancel-ms"] === "string"
				? Number(args["cancel-ms"])
				: DEFAULT_CANCEL_MS,
		...(typeof args.only === "string" ? { only: args.only.split(",") } : {}),
		...(typeof args.condition === "string"
			? { condition: args.condition }
			: {}),
		sensitivity: args["no-sensitivity"] !== true,
		resolution,
		nowMs: Date.now,
	});
	if (typeof args.out === "string") {
		writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`);
	}
	if (typeof args["drafts-out"] === "string") emitDrafts(args["drafts-out"]);
	console.log(formatReport(report));
	if (!report.deterministic) {
		console.error(
			"FAIL: replay outputs differed between two runs of one preset",
		);
		return 1;
	}
	return 0;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(error) => {
			console.error(error instanceof Error ? error.message : String(error));
			process.exit(1);
		},
	);
}
