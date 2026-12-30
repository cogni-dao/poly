// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/market-maker-quote.job`
 * Purpose: Leader-only wiring of one `poly.market-maker.two-sided` quote
 *   session (task.1791071054): lane construction from a DB-backed account
 *   policy, facts feed -> session wakes, and a stop handle that cancels every
 *   owned order.
 * Scope: Wiring only: construction of one session. No hardcoded account
 *   assignments or boot seeding; default is disabled until configured and
 *   enabled via `poly.account:write`.
 *   The planner lives in `features/algorithms/market-maker/planner/`, the
 *   market ranker in `features/algorithms/selectors/market-ranker/`, the
 *   decision composition, facts feed, and lane live in
 *   `features/algorithms/market-maker/runtime/`, and the serial session
 *   lives in `features/trading/quote-session.ts`.
 * Invariants:
 *   - DEFAULT_DISABLED — only account rows in `poly_algorithm_controls` with
 *     `desired_enabled = 1` and a schema-valid policy start a lane.
 *   - VENUE_MATCHES_ACCOUNT — the account resolves its venue (`live` vs `paper`)
 *     from its active `poly_wallet_connections` row; otherwise nothing starts.
 *   - Stop unsubscribes first. Explicit handover drains without canceling.
 *     Normal stop cancels owned orders. The resting sweep backs up cleanup.
 * Side-effects: feed subscription; IO through the injected ports.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-d27ff71a
 * @internal
 */

import { randomUUID } from "node:crypto";
import type { LoggerPort } from "@cogni/poly-market-provider";
import type { MarketMakerPlannerConfig } from "@cogni/poly-node-contracts";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	MarketMakerConfigSchema,
	type MarketMakerEntryConfig,
} from "@/features/algorithms/market-maker";
import {
	createMarketMakerRuntime,
	type MarketMakerAssignment,
	type MarketMakerFactsFeed,
	type MarketMakerMarketSelector,
	type MarketMakerSessionHandle,
	marketMakerSlateSize,
} from "@/features/algorithms/market-maker/runtime";
import {
	type DecisionRowWriter,
	type OrderLedger,
	type QuoteSessionDeps,
	type QuoteVenuePort,
	startQuoteSession,
} from "@/features/trading";
import { marketMakerTargetId } from "@/shared/util/poly-target-id";

/** Resolve entry defaults from the account control policy and validate venue bounds. */
export function resolveMarketMakerEntryConfig(
	policyConfig: MarketMakerPlannerConfig,
	market: MarketMakerMarketSelector,
	maxMarkets: number | undefined,
	venue: "live" | "paper",
): MarketMakerEntryConfig | null {
	const { engineVersion, ...restPolicyConfig } = policyConfig;
	const observationDefault = marketMakerSlateSize(
		maxMarkets ??
			(market.kind === "ranked_universe" ? market.liveSlots : undefined),
		venue,
	);
	const resolved: MarketMakerEntryConfig = {
		...DEFAULT_MARKET_MAKER_CONFIG,
		...restPolicyConfig,
		...(engineVersion !== undefined ? { engineVersion } : {}),
		observationSlots: policyConfig.observationSlots ?? observationDefault,
		lookaheadMs:
			policyConfig.lookaheadMs ?? DEFAULT_MARKET_MAKER_CONFIG.lookaheadMs,
		firstEntryWindowMs:
			policyConfig.firstEntryWindowMs ??
			DEFAULT_MARKET_MAKER_CONFIG.firstEntryWindowMs,
	};
	if (
		!MarketMakerConfigSchema.safeParse(resolved).success ||
		resolved.observationSlots > (venue === "live" ? 20 : 50)
	)
		return null;
	return resolved;
}
export interface MakerCancelTelemetrySink {
	record(record: Record<string, unknown>): void;
}

/**
 * Recursively wraps `LoggerPort` so `.child(...)` bindings (such as
 * `implementation_revision` and `billing_account_id`) flow into the
 * account-level cancel-telemetry sink on every `cancel_timing` event.
 */
export function wrapLoggerWithCancelTelemetry(
	logger: LoggerPort,
	sink: MakerCancelTelemetrySink,
	bindings: Record<string, unknown> = {},
): LoggerPort {
	return {
		debug: (obj, msg) => logger.debug(obj, msg),
		info: (obj, msg) => {
			logger.info(obj, msg);
			try {
				sink.record({ ...bindings, ...obj });
			} catch {
				// Telemetry never interrupts logging or quoting.
			}
		},
		warn: (obj, msg) => logger.warn(obj, msg),
		error: (obj, msg) => logger.error(obj, msg),
		child: (childBindings) =>
			wrapLoggerWithCancelTelemetry(logger.child(childBindings), sink, {
				...bindings,
				...childBindings,
			}),
	};
}

export interface MarketMakerQuoteJobDeps {
	readonly adoptRestingOrders?: NonNullable<
		QuoteSessionDeps["adoptRestingOrders"]
	>;
	readonly initialBatch?: NonNullable<QuoteSessionDeps["initialBatch"]>;
	readonly assignment: MarketMakerAssignment;
	readonly facts: MarketMakerFactsFeed;
	readonly ledger: OrderLedger;
	/**
	 * The process's batched decision-row writer (task.1791071088): one per
	 * process, shared by every session of every lane.
	 */
	readonly decisionWriter: DecisionRowWriter;
	readonly venue: QuoteVenuePort;
	/**
	 * The lane's venue, resolved and checked against the account at lane boot
	 * (VENUE_MATCHES_ACCOUNT); the executor behind `venue` is built for it.
	 * Every session stamps it on its rows without a per-write venue read.
	 */
	readonly executionMode: "live" | "paper";
	readonly implementationRevision: string;
	readonly plannerDigest: string;
	readonly logger: LoggerPort;
	readonly cancelAggregator?: MakerCancelTelemetrySink;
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
		recovering: deps.adoptRestingOrders !== undefined,
		assignment,
		targetId,
		implementationRevision: deps.implementationRevision,
		plannerDigest: deps.plannerDigest,
		facts: deps.facts,
		readMarketExposure: () => {
			// bug.5273 / task.1791071408 / story.5069: per-order lots ride the same grouped read
			// when `hedgeCapBasis`, `netExposureCap`, or `sellStrictTpCapGuard` needs FIFO lots;
			// `with_sell_retirements` preserves flat post-SELL rows with retired FIFO BUY cost/shares and timestamp.
			const withSellRetirements =
				assignment.config.sellStrictTpCapGuard === true;
			const withLots =
				assignment.config.hedgeCapBasis === "unmatched" ||
				assignment.config.netExposureCap === true ||
				withSellRetirements;
			const marketId = `prediction-market:polymarket:${assignment.conditionId}`;
			return deps.ledger.readMakerMarketExposure
				? deps.ledger.readMakerMarketExposure({
						billing_account_id: tenant.billing_account_id,
						created_by_user_id: tenant.created_by_user_id,
						market_id: marketId,
						...(withLots ? { with_lots: true } : {}),
						...(withSellRetirements ? { with_sell_retirements: true } : {}),
					})
				: withLots || withSellRetirements
					? deps.ledger.forTenant(tenant).marketExposure(marketId, {
							...(withLots ? { with_lots: true } : {}),
							...(withSellRetirements ? { with_sell_retirements: true } : {}),
						})
					: deps.ledger.forTenant(tenant).marketExposure(marketId);
		},
		now,
	});
	const baseLogger = deps.cancelAggregator
		? wrapLoggerWithCancelTelemetry(deps.logger, deps.cancelAggregator, {
				billing_account_id: assignment.billingAccountId,
				implementation_revision: deps.implementationRevision,
			})
		: deps.logger;
	const session = startQuoteSession({
		...(deps.adoptRestingOrders
			? { adoptRestingOrders: deps.adoptRestingOrders }
			: {}),
		...(deps.initialBatch === undefined
			? {}
			: { initialBatch: deps.initialBatch }),
		sessionId: deps.initialBatch?.sessionId ?? randomUUID(),
		tenant,
		targetId,
		marketId: `prediction-market:polymarket:${assignment.conditionId}`,
		conditionId: assignment.conditionId,
		tokenIds: assignment.tokens.map((token) => token.tokenId),
		ledger: deps.ledger,
		decisionWriter: deps.decisionWriter,
		venue: deps.venue,
		executionMode: deps.executionMode,
		decide: runtime.decide,
		// task.1791071087 — the exposure read runs on the session's 15 s timer,
		// off the serial drain; the market is admitted after its first read.
		refreshAccount: runtime.refreshAccount,
		// task.1791071082 — every cancel the planner yields leaves on its frame.
		frameCancels: runtime.frameCancels,
		now,
		logger: baseLogger.child({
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
		// bug.5202 — the lane's slot-yield read: session orders plus inventory.
		holdings: () => ({
			...session.holdings(),
			inventory: runtime.inventory(),
		}),
		firstBatchPending: () => session.firstBatchPending(),
		stopReason: () => session.stopReason?.() ?? null,
		stop(mode) {
			stopping ??= (async () => {
				unsubscribe();
				deps.facts.stop();
				await session.stop(mode);
			})();
			return stopping;
		},
	};
}
