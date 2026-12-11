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
