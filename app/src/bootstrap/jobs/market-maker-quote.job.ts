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
 *   - ASSIGNMENT_IN_CODE — lane policy is code; only local may bind an account
 *     through an explicit private environment value. A lane without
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
import type {
	MarketMakerMarketSelector,
	MarketMakerSessionHandle,
	ResolvedMarketMakerLane,
} from "@/features/copy-trade/market-maker-lane/lane";
import type { MarketMakerRiskLimits } from "@/features/copy-trade/market-maker-lane/risk";
import {
	createMarketMakerRuntime,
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
	 * Distinguishes a second assignment in the same environment
	 * (task.1791071081): its lane label is `<env>:<name>`, which keys its
	 * assignment ids and log lines. Unset = the environment's name.
	 */
	readonly name?: string;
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
	 * each bounded by `marketCapUsd`. Unset = 1; the lane clamps it to 20 on
	 * the live venue and 50 on paper. An owner raises it only with the grant
	 * caps to match (roadmap slice 3).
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
 * Lanes whose leader runs quote sessions, one or more assignments per
 * environment (task.1791071081). Candidate-a runs one:
 *
 * 1. The broad canary (task.1791071078): the candidate flagship (live Privy
 *    wallet, post-only by default per maker-only-placement, bounded by its own
 *    grant caps) on the ranked universe (task.1791071081): every live
 *    two-outcome sports market, any league, tick 0.01, ranked by the v0
 *    ranker (league prior, volume, spread, liquidity, minutes left); the top
 *    twelve quote at once under the ranker's hysteresis (F4 2026-12-13: 21
 *    sessions saturated the one app DB connection, quote ack p50 123 s; the
 *    live ceiling stays 20), 5 shares a side (more where a cheap leg needs the
 *    venue's $1 minimum) and
 *    a 20 USD cap per market, under the canary's loss stop, loss budget and
 *    open-cost cap. Paper slots are built and set to 0 until the manager
 *    raises them (task.1791071082 gates paper load). The flagship still copies RN1, so a market where it holds
 *    a copy position refuses `other_algorithm_position`.
 *
 * No paper assignment runs beside it: 20 live plus 50 paper sessions on one
 * app DB connection would defeat the 2 s cancel gate (design review
 * 2026-12-13); paper coverage returns after task.1791071082. A second entry
 * needs a `name` (lane label `<env>:<name>`), e.g. the paper tenant
 * 7d9d3380-cc6f-4a43-9c68-dc0c4830c900 with `venue: "paper"`.
 */
/**
 * Production's money limits (story.5039, CEO authorization 2026-12-13): the
 * canary's 30 USD night stop, 100 USD loss budget and 100 USD open-cost cap,
 * with the budget clock starting at production enablement.
 */
export const MARKET_MAKER_PRODUCTION_RISK: MarketMakerRiskLimits =
	Object.freeze({
		...MARKET_MAKER_CANARY_RISK,
		canaryStartMs: Date.parse("2026-12-13T08:00:00Z"),
	});

export const MARKET_MAKER_LANE_ASSIGNMENTS: Readonly<
	Record<string, readonly MarketMakerLaneAssignment[]>
> = Object.freeze({
	"candidate-a": Object.freeze<MarketMakerLaneAssignment[]>([
		{
			billingAccountId: "cbc751e0-e86f-48bb-9655-891e2be67ba5",
			venue: "live",
			market: { kind: "ranked_universe", liveSlots: 12, paperSlots: 0 },
			// story.5036 (2026-12-12): realized-leg cap withdrawn as a rule; PR #455 stays draft.
			config: { marketCapUsd: 20, sizeShares: 5, realizedLegCap: false },
			maxMarkets: 20,
			risk: MARKET_MAKER_CANARY_RISK,
		},
	]),
	// story.5039 — the maker on production, CEO authorization 2026-12-13: the
	// production flagship (live wallet 0x41a7ec25), post-only, the ranked
	// universe's top 8, 5 shares a side, 20 USD per market, under the production
	// limits above and the account's own grant caps.
	// Stop through the account algorithm control. Off is confirmed only after
	// the leader resolves in-flight submissions and known orders.
	production: Object.freeze<MarketMakerLaneAssignment[]>([
		{
			billingAccountId: "2aa53f4c-65bd-40af-8b53-b41722e39d4f",
			venue: "live",
			market: { kind: "ranked_universe", liveSlots: 8, paperSlots: 0 },
			config: { marketCapUsd: 20, sizeShares: 5, realizedLegCap: false },
			maxMarkets: 20,
			risk: MARKET_MAKER_PRODUCTION_RISK,
		},
	]),
});

export type MarketMakerLaneResolution =
	| { ok: true; lane: ResolvedMarketMakerLane }
	| {
			ok: false;
			/** The lane label the refusal belongs to (the environment when none). */
			lane: string;
			reason: "lane_disabled" | "assignment_unset";
	  };

/**
 * One resolution per assignment of the environment, in table order; an
 * environment without assignments resolves to one `lane_disabled`.
 */
export function resolveMarketMakerLane(
	deployEnvironment: string | undefined,
	lanes: Readonly<
		Record<string, readonly MarketMakerLaneAssignment[]>
	> = MARKET_MAKER_LANE_ASSIGNMENTS,
	localAccountId?: string,
): readonly MarketMakerLaneResolution[] {
	const assignments =
		deployEnvironment === "local" &&
		localAccountId &&
		/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
			localAccountId,
		)
			? [
					{
						billingAccountId: localAccountId,
						venue: "live" as const,
						market: {
							kind: "ranked_universe" as const,
							liveSlots: 1,
							paperSlots: 0,
						},
						config: { marketCapUsd: 5, sizeShares: 5, realizedLegCap: false },
						maxMarkets: 1,
						risk: {
							nightLossStopUsd: 5,
							lossBudgetUsd: 5,
							maxOpenCostUsd: 5,
							canaryStartMs: 0,
						},
					},
				]
			: deployEnvironment === undefined
				? undefined
				: lanes[deployEnvironment];
	if (!assignments?.length || deployEnvironment === undefined) {
		return [
			{
				ok: false,
				lane: deployEnvironment ?? "local",
				reason: "lane_disabled",
			},
		];
	}
	return assignments.map((lane): MarketMakerLaneResolution => {
		const label =
			lane.name === undefined
				? deployEnvironment
				: `${deployEnvironment}:${lane.name}`;
		if (!lane.billingAccountId) {
			return { ok: false, lane: label, reason: "assignment_unset" };
		}
		return {
			ok: true,
			lane: {
				lane: label,
				billingAccountId: lane.billingAccountId,
				venue: lane.venue,
				market: lane.market,
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, ...lane.config },
				...(lane.maxMarkets === undefined
					? {}
					: { maxMarkets: lane.maxMarkets }),
				...(lane.risk === undefined ? {} : { risk: lane.risk }),
			},
		};
	});
}

export interface MarketMakerQuoteJobDeps {
	readonly assignment: MarketMakerAssignment;
	readonly facts: MarketMakerFactsFeed;
	readonly ledger: OrderLedger;
	readonly venue: QuoteVenuePort;
	/**
	 * The lane's venue, resolved and checked against the account at lane boot
	 * (VENUE_MATCHES_LANE); the executor behind `venue` is built for it.
	 * Every session stamps it on its rows without a per-write venue read.
	 */
	readonly executionMode: "live" | "paper";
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
	const runtime = createMarketMakerRuntime({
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
		executionMode: deps.executionMode,
		decide: runtime.decide,
		// task.1791071082 — every cancel the planner yields leaves on its frame.
		frameCancels: runtime.frameCancels,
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
