// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/market-maker-quote.job`
 * Purpose: Leader-only wiring of one `poly.market-maker.two-sided` quote
 *   session (task.1791071054): lane assignment, facts feed -> session wakes,
 *   and a stop handle that cancels every owned order.
 * Scope: Wiring only: the lane's config and the construction of one session.
 *   The planner lives in `features/copy-trade/market-maker/`, the decision
 *   composition in `features/copy-trade/market-maker-runtime.ts`, the facts
 *   feed and the lane (market selection, next market after the final) in
 *   `features/copy-trade/market-maker-lane/`, and the serial session in
 *   `features/trading/quote-session.ts`.
 * Invariants:
 *   - ASSIGNMENT_IN_CODE — the lane, tenant, market and config are code, not
 *     an env var or secret (feature switches are not secrets). A lane without
 *     a complete assignment starts nothing and logs why.
 *   - VENUE_MATCHES_LANE — the account must resolve to the lane's venue and
 *     hold one active connection of that kind; otherwise nothing starts.
 *   - STOP_CANCELS_EVERYTHING — `stop()` unsubscribes the feed, then waits for
 *     the session to cancel every owned order. The resting sweep is the
 *     backstop after 10 minutes.
 * Side-effects: feed subscription; IO through the injected ports.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-04409ecf
 * @internal
 */

import { randomUUID } from "node:crypto";
import type { LoggerPort } from "@cogni/poly-market-provider";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	type MarketMakerConfig,
} from "@/features/copy-trade/market-maker/plan";
import type { MarketMakerRiskLimits } from "@/features/copy-trade/market-maker-lane/risk";
import type {
	MarketMakerMarketSelector,
	MarketMakerSessionHandle,
	ResolvedMarketMakerLane,
} from "@/features/copy-trade/market-maker-lane/lane";
import {
	createMarketMakerDecider,
	type MarketMakerAssignment,
	type MarketMakerFactsFeed,
} from "@/features/copy-trade/market-maker-runtime";
import {
	type OrderLedger,
	type QuoteVenuePort,
	startQuoteSession,
} from "@/features/trading";
import { marketMakerTargetId } from "@/shared/util/poly-target-id";

/** One lane's assignment, keyed by the quoting account's billing account only. */
export interface MarketMakerLaneAssignment {
	/**
	 * The quoting account. Its owner user id is never configured: it is read at
	 * boot from the account's one active `poly_wallet_connections` row of the
	 * lane's venue kind, and the lane refuses to start without one.
	 */
	readonly billingAccountId: string | null;
	/** The venue the account must resolve to (paper sidecar or the live CLOB). */
	readonly venue: "paper" | "live";
	readonly market: MarketMakerMarketSelector;
	/** Overrides of the planner defaults (version 1: realizedLegCap true) for this lane. */
	readonly config?: Partial<Omit<MarketMakerConfig, "levels">>;
	/**
	 * Slate size (task.1791071066): concurrent quote sessions, one market each,
	 * each bounded by `marketCapUsd`. Unset = 1; the lane clamps it to 10. An
	 * owner raises it only with the grant caps to match (roadmap slice 3).
	 */
	readonly maxMarkets?: number;
	/**
	 * The canary's money limits (task.1791071078): nightly loss stop, total
	 * loss budget, open-cost cap. Unset = none.
	 */
	readonly risk?: MarketMakerRiskLimits;
}

/**
 * The broad canary's limits (market-making-roadmap, task.1791071078): agent-set
 * inside the CEO's 2026-12-11 live-proof authorization (candidate flagship,
 * post-only, existing grant caps); the CEO can lower them. The account holds
 * about 137 USD, so the open-cost cap keeps 100 USD the most the canary holds.
 */
export const MARKET_MAKER_CANARY_RISK: MarketMakerRiskLimits = Object.freeze({
	nightLossStopUsd: 30,
	lossBudgetUsd: 100,
	maxOpenCostUsd: 100,
	canaryStartMs: Date.parse("2026-12-12T12:00:00Z"),
});

/**
 * Lanes whose leader runs a quote session. Candidate-a runs the broad canary
 * (task.1791071078): the candidate flagship (live Privy wallet, post-only by
 * default per maker-only-placement, bounded by its own grant caps), live soccer
 * "team wins" moneylines and spreads first (any league, tick 0.01, by volume;
 * RN1's measured pair edge, task.1791071077), then every live NBA game's
 * moneyline and busiest total line, games by volume, up to ten
 * markets at once, 5 shares a side and a 20 USD cap per market, under the
 * canary's loss stop, loss budget and open-cost cap. The flagship still copies
 * RN1, so a market where it holds a copy position refuses
 * `other_algorithm_position`. The paper tenant path stays available: set
 * `venue: "paper"` and a paper account (e.g. 7d9d3380-cc6f-4a43-9c68-dc0c4830c900).
 */
export const MARKET_MAKER_LANE_ASSIGNMENTS: Readonly<
	Record<string, MarketMakerLaneAssignment>
> = Object.freeze({
	"candidate-a": {
		billingAccountId: "cbc751e0-e86f-48bb-9655-891e2be67ba5",
		venue: "live",
		market: { kind: "live_soccer_then_nba" },
		// story.5036 (2026-12-12): realized-leg cap withdrawn as a rule; PR #455 stays draft.
		config: { marketCapUsd: 20, sizeShares: 5, realizedLegCap: false },
		maxMarkets: 10,
		risk: MARKET_MAKER_CANARY_RISK,
	},
});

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
			venue: lane.venue,
			market: lane.market,
			config: { ...DEFAULT_MARKET_MAKER_CONFIG, ...lane.config },
			...(lane.maxMarkets === undefined ? {} : { maxMarkets: lane.maxMarkets }),
			...(lane.risk === undefined ? {} : { risk: lane.risk }),
		},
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

export type MarketMakerQuoteJobHandle = MarketMakerSessionHandle;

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
			// task.1791071079: the job leader can run an older build than /version
			// for minutes after a flight; each line names the build that wrote it.
			implementation_revision: deps.implementationRevision,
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
