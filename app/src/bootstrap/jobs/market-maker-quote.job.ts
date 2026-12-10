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
import { marketMakerTargetId } from "@/shared/util/poly-target-id";

/** One lane's assignment; `null` fields are not chosen yet. */
export interface MarketMakerLaneAssignment {
	readonly billingAccountId: string | null;
	readonly createdByUserId: string | null;
	/** One live NBA moneyline: condition and its two outcome tokens. */
	readonly conditionId: string | null;
	readonly tokens: readonly { tokenId: string; outcome: string }[];
}

/**
 * Lanes whose leader runs a quote session. Candidate-a only for slice 1b: a
 * paper tenant and one NBA game, chosen when the proof runs (validate-candidate).
 */
export const MARKET_MAKER_LANE_ASSIGNMENTS: Readonly<
	Record<string, MarketMakerLaneAssignment>
> = Object.freeze({
	"candidate-a": {
		billingAccountId: null,
		createdByUserId: null,
		conditionId: null,
		tokens: [],
	},
});

export type MarketMakerAssignmentResolution =
	| { ok: true; assignment: MarketMakerAssignment }
	| {
			ok: false;
			reason: "lane_disabled" | "assignment_unset";
	  };

export function resolveMarketMakerAssignment(
	deployEnvironment: string | undefined,
	lanes: Readonly<
		Record<string, MarketMakerLaneAssignment>
	> = MARKET_MAKER_LANE_ASSIGNMENTS,
): MarketMakerAssignmentResolution {
	const lane =
		deployEnvironment === undefined ? undefined : lanes[deployEnvironment];
	if (!lane) return { ok: false, reason: "lane_disabled" };
	if (
		!lane.billingAccountId ||
		!lane.createdByUserId ||
		!lane.conditionId ||
		lane.tokens.length !== 2
	) {
		return { ok: false, reason: "assignment_unset" };
	}
	const config = DEFAULT_MARKET_MAKER_CONFIG;
	return {
		ok: true,
		assignment: {
			assignmentId: `market-maker:${deployEnvironment}:${lane.conditionId}`,
			billingAccountId: lane.billingAccountId,
			createdByUserId: lane.createdByUserId,
			conditionId: lane.conditionId,
			tokens: lane.tokens,
			config,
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
