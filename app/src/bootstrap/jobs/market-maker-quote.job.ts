// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/market-maker-quote.job`
 * Purpose: Leader-only wiring of one `poly.market-maker.two-sided` quote
 *   session (task.1791071054): lane assignment, facts feed -> session wakes,
 *   and a stop handle that cancels every owned order.
 * Scope: Wiring only. The planner lives in `features/copy-trade/market-maker/`,
 *   the decision composition in `features/copy-trade/market-maker-runtime.ts`
 *   and the serial session in `features/trading/quote-session.ts`.
 * Invariants:
 *   - ASSIGNMENT_IN_CODE — the lane, tenant, market and config are code, not
 *     an env var or secret (feature switches are not secrets). A lane without
 *     a complete assignment starts nothing and logs why.
 *   - PAPER_FIRST — slice 1b quotes a paper tenant only; the container refuses
 *     an assignment whose account resolves live.
 *   - STOP_CANCELS_EVERYTHING — `stop()` unsubscribes the feed, then waits for
 *     the session to cancel every owned order. The resting sweep is the
 *     backstop after 10 minutes.
 * Side-effects: feed subscription; IO through the injected ports.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-04409ecf
 * @internal
 */

import { randomUUID } from "node:crypto";
import type { LoggerPort } from "@cogni/poly-market-provider";

import type { GammaMarketGame } from "@/adapters/server/market-data/gamma-live-game";
import {
	type MarketMakerFactsFeedHandle,
	selectLiveNbaMoneyline,
} from "@/bootstrap/jobs/market-maker-facts-feed";
import { DEFAULT_MARKET_MAKER_CONFIG } from "@/features/copy-trade/market-maker/plan";
import {
	createMarketMakerDecider,
	type MarketMakerAssignment,
	type MarketMakerFactsFeed,
} from "@/features/copy-trade/market-maker-runtime";
import {
	type OrderLedger,
	type QuoteSessionState,
	type QuoteVenuePort,
	startQuoteSession,
} from "@/features/trading";
import { EVENT_NAMES } from "@/shared/observability/events";
import { marketMakerTargetId } from "@/shared/util/poly-target-id";

/** Which market a lane quotes: one fixed condition, or the first live NBA moneyline. */
export type MarketMakerMarketSelector =
	| { readonly kind: "condition"; readonly conditionId: string }
	| { readonly kind: "first_live_nba_moneyline" };

/** One lane's assignment, keyed by the paper tenant's billing account only. */
export interface MarketMakerLaneAssignment {
	/**
	 * The paper tenant. Its owner user id is never configured: it is read at
	 * boot from the account's one active `poly_wallet_connections` row with
	 * `kind = 'paper'`, and the lane refuses to start without one.
	 */
	readonly billingAccountId: string | null;
	readonly market: MarketMakerMarketSelector;
}

/**
 * Lanes whose leader runs a quote session. Candidate-a only for slice 1b: one
 * paper tenant (no mirror activity, so no other algorithm in NBA markets), and
 * the first NBA moneyline that is live when the leader looks (re-checked every
 * minute until one is), so a proof needs no per-game edit.
 */
export const MARKET_MAKER_LANE_ASSIGNMENTS: Readonly<
	Record<string, MarketMakerLaneAssignment>
> = Object.freeze({
	"candidate-a": {
		billingAccountId: "7d9d3380-cc6f-4a43-9c68-dc0c4830c900",
		market: { kind: "first_live_nba_moneyline" },
	},
});

export interface ResolvedMarketMakerLane {
	readonly lane: string;
	readonly billingAccountId: string;
	readonly market: MarketMakerMarketSelector;
}

/** A resolved lane plus the tenant user read from the paper connection row. */
export interface MarketMakerTenantLane extends ResolvedMarketMakerLane {
	readonly createdByUserId: string;
}

export type MarketMakerLaneResolution =
	| { ok: true; lane: ResolvedMarketMakerLane }
	| { ok: false; reason: "lane_disabled" | "assignment_unset" };

export function resolveMarketMakerLane(
	deployEnvironment: string | undefined,
	lanes: Readonly<
		Record<string, MarketMakerLaneAssignment>
	> = MARKET_MAKER_LANE_ASSIGNMENTS,
): MarketMakerLaneResolution {
	const lane =
		deployEnvironment === undefined ? undefined : lanes[deployEnvironment];
	if (!lane || deployEnvironment === undefined) {
		return { ok: false, reason: "lane_disabled" };
	}
	if (!lane.billingAccountId) return { ok: false, reason: "assignment_unset" };
	return {
		ok: true,
		lane: {
			lane: deployEnvironment,
			billingAccountId: lane.billingAccountId,
			market: lane.market,
		},
	};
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
		config: DEFAULT_MARKET_MAKER_CONFIG,
	};
}

export interface MarketMakerQuoteJobDeps {
	readonly assignment: MarketMakerAssignment;
	readonly facts: MarketMakerFactsFeed;
	readonly ledger: OrderLedger;
	readonly venue: QuoteVenuePort;
	readonly implementationRevision: string;
	readonly plannerDigest: string;
	readonly logger: LoggerPort;
	readonly now?: () => number;
}

export interface MarketMakerQuoteJobHandle {
	state(): QuoteSessionState;
	stop(): Promise<void>;
}

export function startMarketMakerQuoteJob(
	deps: MarketMakerQuoteJobDeps,
): MarketMakerQuoteJobHandle {
	const now = deps.now ?? Date.now;
	const { assignment } = deps;
	const targetId = marketMakerTargetId(assignment.conditionId);
	const tenant = {
		billing_account_id: assignment.billingAccountId,
		created_by_user_id: assignment.createdByUserId,
	};
	const decide = createMarketMakerDecider({
		assignment,
		targetId,
		implementationRevision: deps.implementationRevision,
		plannerDigest: deps.plannerDigest,
		facts: deps.facts,
		readMarketExposure: () =>
			deps.ledger
				.forTenant(tenant)
				.marketExposure(
					`prediction-market:polymarket:${assignment.conditionId}`,
				),
		now,
	});
	const session = startQuoteSession({
		sessionId: randomUUID(),
		tenant,
		targetId,
		marketId: `prediction-market:polymarket:${assignment.conditionId}`,
		conditionId: assignment.conditionId,
		tokenIds: assignment.tokens.map((token) => token.tokenId),
		ledger: deps.ledger,
		venue: deps.venue,
		decide,
		now,
		logger: deps.logger.child({
			algorithm_id: "poly.market-maker.two-sided",
			assignment_id: assignment.assignmentId,
			planner_digest: deps.plannerDigest,
		}),
	});
	const unsubscribe = deps.facts.subscribe((observedAtMs) =>
		session.wake({ reason: "book_change", observedAtMs }),
	);
	let stopping: Promise<void> | null = null;
	return {
		state: () => session.state(),
		stop() {
			stopping ??= (async () => {
				unsubscribe();
				deps.facts.stop();
				await session.stop();
			})();
			return stopping;
		},
	};
}

export interface MarketMakerLaneDeps {
	readonly lane: MarketMakerTenantLane;
	readonly listMoneylines: (window: {
		endDateMin: Date;
		endDateMax: Date;
	}) => Promise<readonly GammaMarketGame[]>;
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
	) => MarketMakerQuoteJobHandle;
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
	let job: MarketMakerQuoteJobHandle | null = null;
	let jobFacts: MarketMakerFactsFeedHandle | null = null;
	let jobConditionId: string | null = null;
	/** Conditions whose game this lane already quoted to the final. */
	const finished = new Set<string>();
	let overChecks = 0;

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
			const stopping = job;
			job = null;
			jobFacts = null;
			jobConditionId = null;
			overChecks = 0;
			await stopping.stop();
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
				if (job) await job.stop();
			})();
			return stopping;
		},
	};
}
