// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker-lane/lane`
 * Purpose: The market-maker lane (task.1791071054), its slate
 *   (task.1791071066) and the broad canary's money limits (task.1791071078):
 *   select up to `maxMarkets` live markets (live NBA moneylines in start
 *   order, every live NBA game's moneyline and busiest total by volume, the
 *   canary's soccer-then-NBA order, the ranked universe of task.1791071081,
 *   or one fixed condition), run one quote
 *   session per market, watch each for its final, admit the next live market
 *   while a slot is free, and halt every session when a loss stop, the loss
 *   budget or the open-cost cap is reached.
 * Scope: Runtime logic behind injected ports (market list, condition tokens,
 *   feed and session factories, clock, timers, logger). Bootstrap only
 *   constructs the ports and starts/stops the lane. `planMarketMakerSlate` is
 *   the pure admit/refuse rule.
 * Invariants:
 *   - EPOCH_AWARE — `isCurrent` is re-checked after every await; a lane whose
 *     leader lost its epoch starts no feed and no session.
 *   - CANCEL_AT_FINAL_FIRST — the first observation of an ended game leaves the
 *     session one interval to refuse `game_over` and cancel; the second stops it.
 *   - NEXT_MARKET — a finished condition is never selected again by this lane.
 *   - SLATE_BOUNDED — at most `maxMarkets` sessions run at once (default 1,
 *     ceiling 20 on the live venue, 50 on paper); each session quotes its own market under the lane config,
 *     so `marketCapUsd` bounds every market separately. A finished market's
 *     slot frees only after its session's stop (its cancels) resolves.
 *   - SLATE_FULL_REFUSES — a live market that finds every slot taken starts no
 *     feed and no session; it gets one `slate_full` line per market per minute.
 *   - SKIP_NOT_BLOCK — a market that fails to start (tokens unreadable, feed
 *     error) takes no slot; the next waiting market tries it, and the skipped
 *     one gets one line per minute and retries next interval.
 *   - TICK_ALWAYS_RESCHEDULES — a failed finish, list read or admission is
 *     logged and the next tick is scheduled in `finally`; one rejected stop
 *     never halts the lane.
 *   - STOP_CANCELS_EVERY_SESSION — `stop()` cancels the timer, then waits for
 *     every finishing and every running session to stop (each cancels its
 *     owned orders).
 *   - RANK_HYSTERESIS — under `ranked_universe` the lane admits only the
 *     ranker's top X; a held market keeps its slot until its final or until
 *     the ranker releases it (below rank X+5, or out of the universe, on 3
 *     consecutive re-ranks): its session stops (cancels) and it is not marked
 *     finished. One `poly.market_maker.rank` line per re-rank.
 *   - RISK_GATES_ADMISSION — a lane with `risk` limits admits a market only
 *     at or after the canary start and after a risk reading this interval
 *     holds every limit; a failed reading admits nothing, and three failed
 *     readings in a row halt the lane. The reading logs once per 10 minutes.
 *   - HALT_IS_RECOMPUTED — a halt lives in memory; after a restart the first
 *     reading recomputes it from the ledger (durable fills) and Gamma marks.
 *   - HALT_CANCELS_EVERYTHING — a reached limit stops every running session
 *     (each cancels its owned orders) and logs one `risk_stop` line with the
 *     reason. The night stop holds until the next night (12:00Z), the loss
 *     budget for good; the open-cost cap and an unreadable risk lift once a
 *     reading holds every limit again.
 * Side-effects: one timer; IO through the injected ports.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-04409ecf,
 *   https://poly.cognidao.org/knowledge/market-making-roadmap
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";

import type { MarketMakerConfig } from "@/features/copy-trade/market-maker/plan";
import {
	MARKET_RANKER_CONFIG,
	type MarketRankResult,
	marketRankerHysteresisRule,
	rankMarkets,
} from "@/features/copy-trade/market-maker/rank-markets";
import {
	buildMarketMakerUniverse,
	listLiveCanaryMarkets,
	listLiveNbaMoneylines,
	listLiveNbaMoneylinesAndTotals,
	type MarketMakerFactsFeedHandle,
	type MarketMakerGameMarket,
	type MarketMakerUniverse,
} from "@/features/copy-trade/market-maker-lane/facts-feed";
import {
	type MarketMakerRiskLimits,
	type MarketMakerRiskReading,
	type MarketMakerRiskStopReason,
	marketMakerRiskStop,
} from "@/features/copy-trade/market-maker-lane/risk";
import type { MarketMakerAssignment } from "@/features/copy-trade/market-maker-runtime";
import type { QuoteSessionState } from "@/features/trading";
import { EVENT_NAMES } from "@/shared/observability/events";

/**
 * Which markets a lane quotes: one fixed condition, live NBA moneylines in
 * start order, every live NBA game's moneyline and busiest total, games by
 * volume, or the canary order (task.1791071078): live soccer team-wins and
 * spreads by volume first, then those NBA markets. The slate takes the first
 * `maxMarkets` (one by default).
 */
export type MarketMakerMarketSelector =
	| { readonly kind: "condition"; readonly conditionId: string }
	| { readonly kind: "first_live_nba_moneyline" }
	| { readonly kind: "live_nba_moneyline_and_total" }
	| { readonly kind: "live_soccer_then_nba" }
	/**
	 * task.1791071081: every live two-outcome sports market, ranked by the v0
	 * ranker (`market-maker/rank-markets.ts`); the live slate quotes the top
	 * `liveSlots` (clamped by the slate ceiling) under the ranker's hysteresis,
	 * and the next `paperSlots` are the paper slate's (logged; no paper lane
	 * consumes them until task.1791071082).
	 */
	| {
			readonly kind: "ranked_universe";
			readonly liveSlots: number;
			readonly paperSlots: number;
	  };

export interface ResolvedMarketMakerLane {
	readonly lane: string;
	readonly billingAccountId: string;
	/** The venue the account must resolve to; the boot refuses a mismatch. */
	readonly venue: "paper" | "live";
	readonly market: MarketMakerMarketSelector;
	readonly config: MarketMakerConfig;
	/**
	 * Slate size: concurrent quote sessions, one market each. Unset means
	 * `MARKET_MAKER_SLATE_DEFAULT_MARKETS`; clamped to
	 * `MARKET_MAKER_LIVE_SLATE_MAX_MARKETS` (live) or
	 * `MARKET_MAKER_SLATE_MAX_MARKETS` (paper).
	 */
	readonly maxMarkets?: number;
	/** The canary's money limits (task.1791071078); unset = no lane-level limits. */
	readonly risk?: MarketMakerRiskLimits;
}

/** A resolved lane plus the tenant user read from its active connection row. */
export interface MarketMakerTenantLane extends ResolvedMarketMakerLane {
	readonly createdByUserId: string;
}

/** The running session as the lane sees it. */
export interface MarketMakerSessionHandle {
	state(): QuoteSessionState;
	stop(): Promise<void>;
}

/** Build the immutable assignment once the market and its tokens are known. */
export function marketMakerAssignment(
	lane: MarketMakerTenantLane,
	conditionId: string,
	tokens: readonly { tokenId: string; outcome: string }[],
): MarketMakerAssignment {
	return {
		assignmentId: `market-maker:${lane.lane}:${conditionId}`,
		billingAccountId: lane.billingAccountId,
		createdByUserId: lane.createdByUserId,
		conditionId,
		tokens,
		config: lane.config,
	};
}

export interface MarketMakerLaneDeps {
	readonly lane: MarketMakerTenantLane;
	/** Open game markets (moneylines, and totals for the canary selector) in the window. */
	readonly listGameMarkets: (window: {
		endDateMin: Date;
		endDateMax: Date;
	}) => Promise<readonly MarketMakerGameMarket[]>;
	/** The condition's outcome tokens in venue order, or null when unreadable. */
	readonly readConditionTokens: (
		conditionId: string,
	) => Promise<readonly { tokenId: string; outcome: string }[] | null>;
	readonly createFeed: (
		assignment: MarketMakerAssignment,
	) => MarketMakerFactsFeedHandle;
	/** Leadership epoch check: false once the leader that started this lane stopped. */
	readonly isCurrent?: () => boolean;
	readonly startJob: (
		assignment: MarketMakerAssignment,
		facts: MarketMakerFactsFeedHandle,
	) => MarketMakerSessionHandle;
	/**
	 * One risk reading (task.1791071078). Required when the lane has `risk`
	 * limits: without it such a lane admits nothing.
	 */
	readonly readRisk?: () => Promise<MarketMakerRiskReading>;
	readonly logger: LoggerPort;
	/**
	 * The ranked selector's universe read (task.1791071081): every listed
	 * market plus the lists that hit their page bound. Unset = `listGameMarkets`
	 * with nothing reported truncated.
	 */
	readonly listUniverse?: (window: {
		endDateMin: Date;
		endDateMax: Date;
	}) => Promise<{
		readonly markets: readonly MarketMakerGameMarket[];
		readonly truncatedByType: Readonly<Record<string, number>>;
		readonly pageCapRows: number | null;
	}>;
	/** Stamped on the rank line (the ranker's bytes are in the planner digest). */
	readonly plannerDigest?: string;
	readonly now?: () => number;
	/** Retry cadence while no market is selectable, and the re-rank cadence. Default 60 s. */
	readonly selectEveryMs?: number;
	readonly setTimeout?: typeof globalThis.setTimeout;
	readonly clearTimeout?: typeof globalThis.clearTimeout;
}

/** Live games start within this window before now; the list read is bounded to it. */
const LIVE_LOOKBACK_MS = 4 * 60 * 60_000;

/** One quote session per market until an owner raises the lane's slate. */
export const MARKET_MAKER_SLATE_DEFAULT_MARKETS = 1;
/**
 * Hard ceiling on concurrent markets per lane (market-making-roadmap slice 3;
 * task.1791071081 raised it so a paper lane can quote 50).
 */
export const MARKET_MAKER_SLATE_MAX_MARKETS = 50;
/** Hard ceiling for a live-venue lane (task.1791071081: 10 → 20). */
export const MARKET_MAKER_LIVE_SLATE_MAX_MARKETS = 20;
/** A refused or skipped market, or a list failure, logs at most once per window. */
const PER_MARKET_LOG_EVERY_MS = 60_000;
/** The risk reading (and a pre-start refusal) logs at most once per window. */
const RISK_READING_LOG_EVERY_MS = 10 * 60_000;
/** Consecutive failed risk readings that halt the lane. */
export const MARKET_MAKER_RISK_UNREADABLE_HALT_AFTER = 3;

/** Why a lane halted: a reached limit, or risk it could not read. */
export type MarketMakerHaltReason =
	| MarketMakerRiskStopReason
	| "risk_unreadable";

function errorName(error: unknown): string {
	return error instanceof Error ? error.name : "unknown";
}

/**
 * The lane's slate size: the default when unset, then clamped to 1..20 for a
 * live lane and 1..50 otherwise.
 */
export function marketMakerSlateSize(
	maxMarkets: number | undefined,
	venue: "paper" | "live" = "paper",
): number {
	if (maxMarkets === undefined || !Number.isFinite(maxMarkets)) {
		return MARKET_MAKER_SLATE_DEFAULT_MARKETS;
	}
	return Math.min(
		venue === "live"
			? MARKET_MAKER_LIVE_SLATE_MAX_MARKETS
			: MARKET_MAKER_SLATE_MAX_MARKETS,
		Math.max(1, Math.floor(maxMarkets)),
	);
}

export interface MarketMakerSlatePlan {
	/** Live markets to start, in selector order, one per free slot. */
	readonly admit: readonly string[];
	/** Live markets that found every slot taken: `slate_full`, never a session. */
	readonly refuse: readonly string[];
}

/**
 * Pure: split the selector's ordered live markets into the ones that take a
 * free slot and the ones refused `slate_full`. Running and finished markets
 * are neither.
 */
export function planMarketMakerSlate(input: {
	readonly live: readonly string[];
	readonly active: ReadonlySet<string>;
	readonly finished: ReadonlySet<string>;
	readonly maxMarkets: number;
}): MarketMakerSlatePlan {
	const free = Math.max(
		0,
		marketMakerSlateSize(input.maxMarkets) - input.active.size,
	);
	const waiting = [...new Set(input.live)].filter(
		(conditionId) =>
			!input.active.has(conditionId) && !input.finished.has(conditionId),
	);
	return { admit: waiting.slice(0, free), refuse: waiting.slice(free) };
}

interface SlateSession {
	readonly job: MarketMakerSessionHandle;
	readonly facts: MarketMakerFactsFeedHandle;
	/** Consecutive ticks that saw this market over. */
	overChecks: number;
}

/**
 * Every interval: watch each running session for its final (the first
 * observation leaves the session one interval to cancel at the final via
 * `game_over`; the second stops it and frees its slot), then fill free slots
 * from the selector's live markets in order and refuse the rest `slate_full`.
 * `stop()` cancels the timer and stops every session, which cancels every
 * owned order.
 */
export function startMarketMakerLane(deps: MarketMakerLaneDeps): {
	stop(): Promise<void>;
} {
	const now = deps.now ?? Date.now;
	const schedule = deps.setTimeout ?? globalThis.setTimeout;
	const cancel = deps.clearTimeout ?? globalThis.clearTimeout;
	const everyMs = deps.selectEveryMs ?? 60_000;
	const selector = deps.lane.market;
	const maxMarkets = marketMakerSlateSize(
		selector.kind === "ranked_universe"
			? Math.min(selector.liveSlots, deps.lane.maxMarkets ?? selector.liveSlots)
			: deps.lane.maxMarkets,
		deps.lane.venue,
	);
	const log = deps.logger.child({
		component: "market-maker-lane",
		lane: deps.lane.lane,
		billing_account_id: deps.lane.billingAccountId,
	});
	let stopped = false;
	let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
	/** Running sessions by condition id; insertion order is admission order. */
	const sessions = new Map<string, SlateSession>();
	/** Stops of finished sessions still cancelling; `stop()` waits for them. */
	const finishing = new Set<Promise<void>>();
	/** Conditions whose game this lane already quoted to the final. */
	const finished = new Set<string>();
	/** When each refused market last got its `slate_full` line. */
	const refusedAtMs = new Map<string, number>();
	/** When each market that failed to start last got its line. */
	const skippedAtMs = new Map<string, number>();
	/** When the live market list last failed with a logged line. */
	const listFailedAtMs = new Map<string, number>();
	/** The current halt, if any, and the night it began in. */
	let halt: {
		reason: MarketMakerHaltReason;
		nightStartMs: number | null;
	} | null = null;
	/** Consecutive failed risk readings. */
	let riskFailures = 0;
	/** Ranked selector: each held market's consecutive re-ranks below the band. */
	const rankStrikes = new Map<string, number>();
	/** When a failed risk reading last got its line. */
	const riskFailedAtMs = new Map<string, number>();
	/** When the risk reading and the pre-start refusal last got their lines. */
	const riskLoggedAtMs = new Map<string, number>();

	/** False after stop() or once the leader that started this lane lost its epoch. */
	const live = () => !stopped && (deps.isCurrent?.() ?? true);

	/**
	 * The selector's live markets, in order; running and finished ones
	 * included. The ranked selector also names held markets to release.
	 */
	async function liveConditionIds(): Promise<{
		readonly ids: readonly string[];
		/** The planned live set (held plus admits); `ids` for other selectors. */
		readonly planned: readonly string[];
		readonly release: readonly {
			conditionId: string;
			rank: number | null;
			strikes: number;
		}[];
	}> {
		const market = deps.lane.market;
		if (market.kind === "condition") {
			return {
				ids: [market.conditionId],
				planned: [market.conditionId],
				release: [],
			};
		}
		const nowMs = now();
		const window = {
			endDateMin: new Date(nowMs - LIVE_LOOKBACK_MS),
			endDateMax: new Date(nowMs),
		};
		if (market.kind === "ranked_universe") {
			const read = deps.listUniverse
				? await deps.listUniverse(window)
				: {
						markets: await deps.listGameMarkets(window),
						truncatedByType: {},
						pageCapRows: null,
					};
			const universe = buildMarketMakerUniverse(read.markets, nowMs);
			const result = rankMarkets({
				markets: universe.eligible,
				nowMs,
				liveSlots: maxMarkets,
				paperSlots: market.paperSlots,
				held: [...sessions.keys()].map((conditionId) => ({
					conditionId,
					strikes: rankStrikes.get(conditionId) ?? 0,
				})),
			});
			rankStrikes.clear();
			for (const kept of result.keep) {
				rankStrikes.set(kept.conditionId, kept.strikes);
			}
			logRank(universe, result, market.paperSlots, read);
			return {
				ids: result.admit,
				planned: result.live,
				release: result.release,
			};
		}
		const games = await deps.listGameMarkets(window);
		const live =
			market.kind === "live_soccer_then_nba"
				? listLiveCanaryMarkets(games, nowMs)
				: market.kind === "live_nba_moneyline_and_total"
					? listLiveNbaMoneylinesAndTotals(games, nowMs)
					: listLiveNbaMoneylines(games, nowMs);
		const ids = live.map((game) => game.conditionId);
		return { ids, planned: ids, release: [] };
	}

	/** One `poly.market_maker.rank` line per re-rank (task.1791071081). */
	function logRank(
		universe: MarketMakerUniverse,
		result: MarketRankResult,
		paperSlots: number,
		read: {
			readonly truncatedByType: Readonly<Record<string, number>>;
			readonly pageCapRows: number | null;
		},
	): void {
		const byId = new Map(result.ranked.map((m) => [m.conditionId, m]));
		const held = new Set(sessions.keys());
		const excludedByReason: Record<string, number> = {};
		for (const ex of universe.excluded) {
			excludedByReason[ex.reason] = (excludedByReason[ex.reason] ?? 0) + 1;
		}
		log.info(
			{
				event: EVENT_NAMES.POLY_MARKET_MAKER_RANK,
				ranker_version: result.version,
				planner_digest: deps.plannerDigest ?? null,
				x: maxMarkets,
				y: paperSlots,
				hysteresis: marketRankerHysteresisRule(MARKET_RANKER_CONFIG),
				universe_size: universe.eligible.length + universe.excluded.length,
				eligible: universe.eligible.length,
				excluded_count: universe.excluded.length,
				// Lists that hit the page bound: markets past it are not seen.
				truncated_by_type: read.truncatedByType,
				page_cap_rows: read.pageCapRows,
				excluded_by_reason: excludedByReason,
				excluded_head: universe.excluded.slice(0, 5).map((ex) => ({
					condition_id: ex.conditionId,
					event_slug: ex.eventSlug,
					market_type: ex.marketType,
					reason: ex.reason,
				})),
				chosen: result.live.map((conditionId) => {
					const m = byId.get(conditionId);
					return {
						condition_id: conditionId,
						held: held.has(conditionId),
						rank: m?.rank ?? null,
						score: m?.score ?? null,
						event_slug: m?.eventSlug ?? null,
						sport: m?.sport ?? null,
						market_type: m?.marketType ?? null,
						prior_cents: m?.priorCents ?? null,
						volume_usd: m?.volumeUsd ?? null,
						spread_cents: m?.spreadCents ?? null,
						liquidity_usd: m?.liquidityUsd ?? null,
						minutes_remaining: m?.minutesRemaining ?? null,
						neg_risk: m?.negRisk ?? null,
					};
				}),
				released: result.release.map((r) => ({
					condition_id: r.conditionId,
					rank: r.rank,
					strikes: r.strikes,
				})),
				struck: result.keep
					.filter((k) => k.strikes > 0)
					.map((k) => ({
						condition_id: k.conditionId,
						rank: k.rank,
						strikes: k.strikes,
					})),
				paper: result.paper,
				active_markets: sessions.size,
			},
			"market-maker ranked the live universe",
		);
	}

	/**
	 * Release a held market the ranker dropped (hysteresis): stop its session
	 * (its cancels) and free the slot. Not finished: it may return later.
	 */
	async function release(verdict: {
		conditionId: string;
		rank: number | null;
		strikes: number;
	}): Promise<void> {
		const session = sessions.get(verdict.conditionId);
		if (!session) return;
		sessions.delete(verdict.conditionId);
		rankStrikes.delete(verdict.conditionId);
		const stopping = session.job.stop();
		const settled = stopping.catch(() => {});
		finishing.add(settled);
		try {
			await stopping;
		} catch (error) {
			log.error(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "market_release_failed",
					condition_id: verdict.conditionId,
					errorCode: errorName(error),
				},
				"market-maker session stop failed at a rank release; the resting sweep cancels its orders after 10 minutes",
			);
			return;
		} finally {
			finishing.delete(settled);
		}
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "market_released",
				reason: "rank_hysteresis",
				condition_id: verdict.conditionId,
				rank: verdict.rank,
				strikes: verdict.strikes,
				active_markets: sessions.size,
				max_markets: maxMarkets,
			},
			"market-maker market released: ranked below the band on consecutive re-ranks",
		);
	}

	/** A market is over: its game ended or a token stopped accepting orders. */
	function marketOver(facts: MarketMakerFactsFeedHandle): boolean {
		const current = facts.current();
		if (!current) return false;
		return (
			current.game?.ended === true ||
			current.tokens.some((token) => token.metadata?.acceptingOrders === false)
		);
	}

	/**
	 * Stop a finished market's session; its slot frees once the stop settles.
	 * A rejected stop is logged and never halts the lane: the market stays
	 * finished and the resting sweep cancels any order it left after 10 minutes.
	 */
	async function finish(conditionId: string): Promise<void> {
		const session = sessions.get(conditionId);
		if (!session) return;
		finished.add(conditionId);
		sessions.delete(conditionId);
		// A lane stop during the finish waits for these cancels too.
		const stopping = session.job.stop();
		const settled = stopping.catch(() => {});
		finishing.add(settled);
		try {
			await stopping;
		} catch (error) {
			log.error(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "market_finish_failed",
					condition_id: conditionId,
					errorCode: errorName(error),
				},
				"market-maker session stop failed at the final; the resting sweep cancels its orders after 10 minutes",
			);
			return;
		} finally {
			finishing.delete(settled);
		}
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "market_finished",
				condition_id: conditionId,
				active_markets: sessions.size,
				max_markets: maxMarkets,
			},
			"market-maker market finished; selecting the next live market",
		);
	}

	/**
	 * Start one session on a free slot. Resolves null once it runs (or once the
	 * lane stopped), else the reason this market did not start.
	 */
	async function admit(conditionId: string): Promise<string | null> {
		let facts: MarketMakerFactsFeedHandle | null = null;
		try {
			const tokens = await deps.readConditionTokens(conditionId);
			if (!live()) return null;
			if (tokens === null || tokens.length !== 2) {
				return "condition_tokens_unavailable";
			}
			const assignment = marketMakerAssignment(deps.lane, conditionId, tokens);
			facts = deps.createFeed(assignment);
			await facts.refresh();
			if (!live()) {
				facts.stop();
				return null;
			}
			const job = deps.startJob(assignment, facts);
			sessions.set(conditionId, { job, facts, overChecks: 0 });
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "market_selected",
					condition_id: conditionId,
					token_ids: tokens.map((token) => token.tokenId),
					outcomes: tokens.map((token) => token.outcome),
					selector: deps.lane.market.kind,
					active_markets: sessions.size,
					max_markets: maxMarkets,
				},
				"market-maker market selected; quote session starting",
			);
			return null;
		} catch (error) {
			facts?.stop();
			return errorName(error);
		}
	}

	/** Forget keys that did not recur this tick, so a market that returns logs again. */
	function prune(lastAtMs: Map<string, number>, seen: ReadonlySet<string>) {
		for (const known of lastAtMs.keys()) {
			if (!seen.has(known)) lastAtMs.delete(known);
		}
	}

	/** True when `key` already logged within the window (default a minute); else stamps it. */
	function throttled(
		lastAtMs: Map<string, number>,
		key: string,
		everyMs = PER_MARKET_LOG_EVERY_MS,
	): boolean {
		const nowMs = now();
		const last = lastAtMs.get(key);
		if (last !== undefined && nowMs - last < everyMs) {
			return true;
		}
		lastAtMs.set(key, nowMs);
		return false;
	}

	/**
	 * Halt: stop every running session (each cancels its owned orders) and log
	 * one `risk_stop` line when the halt begins or its reason changes. Halted
	 * markets are not finished: they may quote again once the halt lifts.
	 */
	async function haltAll(
		reason: MarketMakerHaltReason,
		reading: MarketMakerRiskReading | null,
	): Promise<void> {
		const changed = halt?.reason !== reason;
		halt = { reason, nightStartMs: reading?.nightStartMs ?? null };
		const running = [...sessions.entries()];
		sessions.clear();
		const stops = running.map(([, session]) => session.job.stop());
		const settled = Promise.allSettled(stops).then(() => {});
		finishing.add(settled);
		try {
			const results = await Promise.allSettled(stops);
			if (!changed && running.length === 0) return;
			const limits = deps.lane.risk;
			log.warn(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "risk_stop",
					reason,
					night_loss_usd: reading?.nightLossUsd ?? null,
					total_loss_usd: reading?.totalLossUsd ?? null,
					open_cost_usd: reading?.openCostUsd ?? null,
					unmarked_shares: reading?.unmarkedShares ?? null,
					night_loss_stop_usd: limits?.nightLossStopUsd ?? null,
					loss_budget_usd: limits?.lossBudgetUsd ?? null,
					max_open_cost_usd: limits?.maxOpenCostUsd ?? null,
					stopped_markets: running.map(([conditionId]) => conditionId),
					stop_failures: results.filter((r) => r.status === "rejected").length,
				},
				"market-maker lane halted: every session stopped and its orders cancelled",
			);
		} finally {
			finishing.delete(settled);
		}
	}

	/**
	 * The risk gate: true when this interval may admit markets. A lane without
	 * limits always may; a lane with limits needs a reading that holds them.
	 */
	async function riskAllowsAdmission(): Promise<boolean> {
		const limits = deps.lane.risk;
		if (!limits) return true;
		if (halt?.reason === "loss_budget_spent") return false;
		// The budget counts fills from the canary start: before it, no limit
		// could read a loss, so nothing is admitted.
		if (now() < limits.canaryStartMs) {
			if (
				!throttled(riskLoggedAtMs, "before_start", RISK_READING_LOG_EVERY_MS)
			) {
				log.info(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "market_pending",
						reason: "canary_not_started",
						canary_start_ms: limits.canaryStartMs,
						active_markets: sessions.size,
					},
					"market-maker canary not started; admitting no market",
				);
			}
			return false;
		}
		let reading: MarketMakerRiskReading;
		try {
			if (!deps.readRisk) throw new Error("risk_reader_missing");
			reading = await deps.readRisk();
		} catch (error) {
			riskFailures += 1;
			if (!live()) return false;
			if (riskFailures >= MARKET_MAKER_RISK_UNREADABLE_HALT_AFTER) {
				await haltAll("risk_unreadable", null);
			} else if (!throttled(riskFailedAtMs, "risk")) {
				log.warn(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "risk_read_failed",
						reason: errorName(error),
						consecutive_failures: riskFailures,
						halt_after: MARKET_MAKER_RISK_UNREADABLE_HALT_AFTER,
						active_markets: sessions.size,
					},
					"market-maker risk reading failed; admitting no market this interval",
				);
			}
			return false;
		}
		riskFailures = 0;
		riskFailedAtMs.clear();
		if (!live()) return false;
		if (!throttled(riskLoggedAtMs, "reading", RISK_READING_LOG_EVERY_MS)) {
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "risk_reading",
					night_start_ms: reading.nightStartMs,
					night_loss_usd: reading.nightLossUsd,
					total_loss_usd: reading.totalLossUsd,
					open_cost_usd: reading.openCostUsd,
					unmarked_shares: reading.unmarkedShares,
					halt_reason: halt?.reason ?? null,
					active_markets: sessions.size,
				},
				"market-maker canary risk reading",
			);
		}
		if (
			halt?.reason === "night_loss_stop" &&
			halt.nightStartMs === reading.nightStartMs
		) {
			return false;
		}
		const reason = marketMakerRiskStop(reading, limits);
		if (reason !== null) {
			await haltAll(reason, reading);
			return false;
		}
		if (halt !== null) {
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "risk_resumed",
					previous_reason: halt.reason,
					night_loss_usd: reading.nightLossUsd,
					total_loss_usd: reading.totalLossUsd,
					open_cost_usd: reading.openCostUsd,
				},
				"market-maker lane limits hold again; admitting markets",
			);
			halt = null;
		}
		return true;
	}

	/** Fill free slots from the live markets in order; refuse the rest. */
	async function fill(): Promise<void> {
		if (!live()) return;
		let liveIds: readonly string[];
		let plannedIds: readonly string[];
		let releases: Awaited<ReturnType<typeof liveConditionIds>>["release"];
		try {
			({
				ids: liveIds,
				planned: plannedIds,
				release: releases,
			} = await liveConditionIds());
		} catch (error) {
			// Logged even when the slate is full, at most once a minute.
			const code = errorName(error);
			if (!throttled(listFailedAtMs, "list")) {
				log.warn(
					{
						event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
						phase: "market_list_failed",
						reason: code,
						retry_ms: everyMs,
						active_markets: sessions.size,
						max_markets: maxMarkets,
					},
					"market-maker live market list unavailable",
				);
			}
			return;
		}
		listFailedAtMs.clear();
		if (!live()) return;
		await Promise.all(releases.map((verdict) => release(verdict)));
		if (!live()) return;
		const plan = planMarketMakerSlate({
			live: liveIds,
			active: new Set(sessions.keys()),
			finished,
			maxMarkets,
		});
		// A market that fails to start does not take a slot: the next waiting
		// market tries it. Whatever is left once every slot is taken is refused.
		const waiting = [...plan.admit, ...plan.refuse];
		const skipped = new Map<string, string>();
		const refused: string[] = [];
		let admitted = 0;
		for (const conditionId of waiting) {
			if (sessions.size >= maxMarkets) {
				refused.push(conditionId);
				continue;
			}
			const reason = await admit(conditionId);
			if (!live()) return;
			if (reason === null) admitted += 1;
			else skipped.set(conditionId, reason);
		}
		prune(skippedAtMs, new Set(skipped.keys()));
		for (const [conditionId, reason] of skipped) {
			if (throttled(skippedAtMs, conditionId)) continue;
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "market_skipped",
					reason,
					condition_id: conditionId,
					active_markets: sessions.size,
					max_markets: maxMarkets,
				},
				"market-maker market could not start; retrying next interval",
			);
		}
		prune(refusedAtMs, new Set(refused));
		for (const conditionId of refused) {
			if (throttled(refusedAtMs, conditionId)) continue;
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "market_refused",
					reason: "slate_full",
					condition_id: conditionId,
					active_markets: sessions.size,
					max_markets: maxMarkets,
				},
				"market-maker market refused; every slate slot is taken",
			);
		}
		if (sessions.size < maxMarkets && admitted === 0) {
			const reason =
				[...skipped.values()][0] ??
				(plannedIds.some((id) => sessions.has(id))
					? "all_live_markets_running"
					: deps.lane.market.kind === "ranked_universe"
						? "no_ranked_market"
						: deps.lane.market.kind === "live_soccer_then_nba"
							? "no_live_canary_market"
							: deps.lane.market.kind === "live_nba_moneyline_and_total"
								? "no_live_nba_market"
								: "no_live_nba_moneyline");
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "market_pending",
					reason,
					retry_ms: everyMs,
					active_markets: sessions.size,
					max_markets: maxMarkets,
				},
				"market-maker market not selectable yet",
			);
		}
	}

	/** One interval: finals first, then free slots. Always reschedules while live. */
	async function tick(): Promise<void> {
		timer = null;
		if (!live()) return;
		try {
			const over: string[] = [];
			for (const [conditionId, session] of sessions) {
				session.overChecks = marketOver(session.facts)
					? session.overChecks + 1
					: 0;
				if (session.overChecks >= 2) over.push(conditionId);
			}
			await Promise.all(over.map((conditionId) => finish(conditionId)));
			if (await riskAllowsAdmission()) await fill();
		} catch (error) {
			log.error(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "lane_tick_failed",
					errorCode: errorName(error),
				},
				"market-maker lane tick failed; retrying next interval",
			);
		} finally {
			if (live()) timer = schedule(() => void tick(), everyMs);
		}
	}

	void tick();
	let stopping: Promise<void> | null = null;
	return {
		stop() {
			stopping ??= (async () => {
				stopped = true;
				if (timer) cancel(timer);
				// Every session gets its stop even when another one rejects.
				const results = await Promise.allSettled([
					...finishing,
					...[...sessions.values()].map((session) => session.job.stop()),
				]);
				const failed = results.find((result) => result.status === "rejected");
				if (failed) throw failed.reason;
			})();
			return stopping;
		},
	};
}
