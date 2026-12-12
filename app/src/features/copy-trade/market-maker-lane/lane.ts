// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker-lane/lane`
 * Purpose: The market-maker lane (task.1791071054): select the lane's market
 *   (the first live NBA moneyline, or a fixed condition), start one quote
 *   session on it, watch for the final, then move to the next live market.
 * Scope: Runtime logic behind injected ports (market list, condition tokens,
 *   feed and session factories, clock, timers, logger). Bootstrap only
 *   constructs the ports and starts/stops the lane.
 * Invariants:
 *   - EPOCH_AWARE — `isCurrent` is re-checked after every await; a lane whose
 *     leader lost its epoch starts no feed and no session.
 *   - CANCEL_AT_FINAL_FIRST — the first observation of an ended game leaves the
 *     session one interval to refuse `game_over` and cancel; the second stops it.
 *   - NEXT_MARKET — a finished condition is never selected again by this lane.
 * Side-effects: one timer; IO through the injected ports.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-04409ecf
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";

import type { MarketMakerConfig } from "@/features/copy-trade/market-maker/plan";
import {
	type MarketMakerFactsFeedHandle,
	type MarketMakerGameMarket,
	selectLiveNbaMoneyline,
} from "@/features/copy-trade/market-maker-lane/facts-feed";
import type { MarketMakerAssignment } from "@/features/copy-trade/market-maker-runtime";
import type { QuoteSessionState } from "@/features/trading";
import { EVENT_NAMES } from "@/shared/observability/events";

/** Which market a lane quotes: one fixed condition, or the first live NBA moneyline. */
export type MarketMakerMarketSelector =
	| { readonly kind: "condition"; readonly conditionId: string }
	| { readonly kind: "first_live_nba_moneyline" };

export interface ResolvedMarketMakerLane {
	readonly lane: string;
	readonly billingAccountId: string;
	/** The venue the account must resolve to; the boot refuses a mismatch. */
	readonly venue: "paper" | "live";
	readonly market: MarketMakerMarketSelector;
	readonly config: MarketMakerConfig;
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
	readonly listMoneylines: (window: {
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
	readonly logger: LoggerPort;
	readonly now?: () => number;
	/** Retry cadence while no market is selectable. Default 60 s. */
	readonly selectEveryMs?: number;
	readonly setTimeout?: typeof globalThis.setTimeout;
	readonly clearTimeout?: typeof globalThis.clearTimeout;
}

/** Live games start within this window before now; the list read is bounded to it. */
const LIVE_LOOKBACK_MS = 4 * 60 * 60_000;

/**
 * Select the lane's market (retrying every minute until one is selectable),
 * then start one quote session on it. When that game ends the session first
 * cancels at the final (`game_over`), then the lane stops it and selects the
 * next live market. `stop()` cancels the retry or stops the session, which
 * cancels every owned order.
 */
export function startMarketMakerLane(deps: MarketMakerLaneDeps): {
	stop(): Promise<void>;
} {
	const now = deps.now ?? Date.now;
	const schedule = deps.setTimeout ?? globalThis.setTimeout;
	const cancel = deps.clearTimeout ?? globalThis.clearTimeout;
	const everyMs = deps.selectEveryMs ?? 60_000;
	const log = deps.logger.child({
		component: "market-maker-lane",
		lane: deps.lane.lane,
		billing_account_id: deps.lane.billingAccountId,
	});
	let stopped = false;
	let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
	let job: MarketMakerSessionHandle | null = null;
	let jobFacts: MarketMakerFactsFeedHandle | null = null;
	let jobConditionId: string | null = null;
	/** Conditions whose game this lane already quoted to the final. */
	const finished = new Set<string>();
	let overChecks = 0;
	/** The old session's stop while the lane switches markets. */
	let switching: Promise<void> | null = null;

	async function selectConditionId(): Promise<string | null> {
		const market = deps.lane.market;
		if (market.kind === "condition") {
			return finished.has(market.conditionId) ? null : market.conditionId;
		}
		const nowMs = now();
		const games = await deps.listMoneylines({
			endDateMin: new Date(nowMs - LIVE_LOOKBACK_MS),
			endDateMax: new Date(nowMs),
		});
		return (
			selectLiveNbaMoneyline(
				games.filter((game) => !finished.has(game.conditionId)),
				nowMs,
			)?.conditionId ?? null
		);
	}

	/** The running market is over: its game ended or a token stopped accepting orders. */
	function marketOver(): boolean {
		const facts = jobFacts?.current();
		if (!facts) return false;
		return (
			facts.game?.ended === true ||
			facts.tokens.some((token) => token.metadata?.acceptingOrders === false)
		);
	}

	/**
	 * While a session runs, check every interval whether its market is over.
	 * The first observation leaves the session one interval to refuse
	 * `game_over` and cancel at the final; the second stops it and selects the
	 * next live market.
	 */
	async function watch(): Promise<void> {
		timer = null;
		if (!live() || job === null) return;
		overChecks = marketOver() ? overChecks + 1 : 0;
		if (overChecks >= 2 && jobConditionId !== null) {
			const ended = jobConditionId;
			finished.add(ended);
			const finishing = job;
			job = null;
			jobFacts = null;
			jobConditionId = null;
			overChecks = 0;
			// A lane stop during the switch waits for these cancels too.
			switching = finishing.stop();
			await switching;
			switching = null;
			log.info(
				{
					event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
					phase: "market_finished",
					condition_id: ended,
				},
				"market-maker market finished; selecting the next live market",
			);
			return attempt();
		}
		if (live()) timer = schedule(() => void watch(), everyMs);
	}

	/** False after stop() or once the leader that started this lane lost its epoch. */
	const live = () => !stopped && (deps.isCurrent?.() ?? true);

	async function attempt(): Promise<void> {
		timer = null;
		if (!live()) return;
		let reason = "no_live_nba_moneyline";
		let facts: MarketMakerFactsFeedHandle | null = null;
		try {
			const conditionId = await selectConditionId();
			if (!live()) return;
			if (conditionId !== null) {
				const tokens = await deps.readConditionTokens(conditionId);
				if (!live()) return;
				if (tokens !== null && tokens.length === 2) {
					const assignment = marketMakerAssignment(
						deps.lane,
						conditionId,
						tokens,
					);
					facts = deps.createFeed(assignment);
					await facts.refresh();
					if (!live()) {
						facts.stop();
						return;
					}
					job = deps.startJob(assignment, facts);
					jobFacts = facts;
					jobConditionId = conditionId;
					overChecks = 0;
					timer = schedule(() => void watch(), everyMs);
					log.info(
						{
							event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
							phase: "market_selected",
							condition_id: conditionId,
							token_ids: tokens.map((token) => token.tokenId),
							outcomes: tokens.map((token) => token.outcome),
							selector: deps.lane.market.kind,
						},
						"market-maker market selected; quote session starting",
					);
					return;
				}
				reason = "condition_tokens_unavailable";
			}
		} catch (error) {
			facts?.stop();
			reason = error instanceof Error ? error.name : "unknown";
		}
		log.info(
			{
				event: EVENT_NAMES.POLY_QUOTE_SESSION_STATE,
				phase: "market_pending",
				reason,
				retry_ms: everyMs,
			},
			"market-maker market not selectable yet",
		);
		if (live()) timer = schedule(() => void attempt(), everyMs);
	}

	void attempt();
	let stopping: Promise<void> | null = null;
	return {
		stop() {
			stopping ??= (async () => {
				stopped = true;
				if (timer) cancel(timer);
				if (switching) await switching;
				if (job) await job.stop();
			})();
			return stopping;
		},
	};
}
