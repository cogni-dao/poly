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
 *   decision composition, facts feed, and lane live in
 *   `features/algorithms/market-maker/runtime/`, and the serial session
 *   lives in `features/trading/quote-session.ts`.
 * Invariants:
 *   - DEFAULT_DISABLED — only account rows in `poly_algorithm_controls` with
 *     `desired_enabled = 1` and a schema-valid policy start a lane.
 *   - VENUE_MATCHES_ACCOUNT — the account resolves its venue (`live` vs `paper`)
 *     from its active `poly_wallet_connections` row; otherwise nothing starts.
 *   - STOP_CANCELS_EVERYTHING — `stop()` unsubscribes the feed, then waits for
 *     the session to cancel every owned order. The resting sweep is the
 *     backstop after 10 minutes.
 * Side-effects: feed subscription; IO through the injected ports.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-d27ff71a
 * @internal
 */

import { randomUUID } from "node:crypto";
import type { LoggerPort } from "@cogni/poly-market-provider";
import type { MarketMakerPlannerConfig } from "@cogni/poly-node-contracts";
import { hashCanonical } from "@/features/algorithms";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	type MarketMakerConfig,
	MarketMakerConfigSchema,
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
	type QuoteSessionStopMode,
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
): MarketMakerConfig | null {
	const observationDefault = marketMakerSlateSize(
		maxMarkets ??
			(market.kind === "ranked_universe" ? market.liveSlots : undefined),
		venue,
	);
	const resolved: MarketMakerConfig = {
		...DEFAULT_MARKET_MAKER_CONFIG,
		...policyConfig,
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

/** Deterministic canonical config hash matching resolved runtime config. */
export function computeMarketMakerConfigHash(
	policyConfig: MarketMakerPlannerConfig,
	market: MarketMakerMarketSelector,
	maxMarkets: number | undefined,
	venue: "live" | "paper",
): string | null {
	const resolved = resolveMarketMakerEntryConfig(
		policyConfig,
		market,
		maxMarkets,
		venue,
	);
	return resolved ? hashCanonical({ venue, config: resolved }) : null;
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
	readonly initialBatch?: { allowsDispatch(): boolean };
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
	readonly adoptRestingOrders?: boolean;
	readonly warmEnteredAtMs?: number | undefined;
	readonly initialLastFillAtByToken?: Readonly<Record<string, number>>;
	readonly onFillObserved?: (tokenId: string, observedAtMs: number) => void;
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
	// An active snapshot precedes the first placement. Its original process-local
	// dispatch deadline cannot transfer. Only an acknowledged order from this
	// entry authorizes a successor to continue quoting.
	const entry =
		deps.adoptRestingOrders && deps.warmEnteredAtMs !== undefined
			? {
					targetId,
					algorithmId: "poly.market-maker.two-sided",
					tokenIds: assignment.tokens.map((t) => t.tokenId),
					enteredAtMs: deps.warmEnteredAtMs,
				}
			: undefined;
	const runtime = createMarketMakerRuntime({
		assignment,
		targetId,
		implementationRevision: deps.implementationRevision,
		plannerDigest: deps.plannerDigest,
		facts: deps.facts,
		requireRecoverySnapshot: true,
		executionMode: deps.executionMode,
		readMarketExposure: async (orderIds) => {
			const marketId = `prediction-market:polymarket:${assignment.conditionId}`;
			const args = {
				...(entry ? { entry } : {}),
				billing_account_id: tenant.billing_account_id,
				created_by_user_id: tenant.created_by_user_id,
				market_id: marketId,
				mode: deps.executionMode,
				...(orderIds ? { orderIds } : {}),
			};
			if (deps.ledger.readMakerMarketExposureSnapshot)
				return deps.ledger.readMakerMarketExposureSnapshot(args);
			const ledger = deps.ledger.forTenant(tenant);
			if (ledger.marketExposureSnapshot)
				return ledger.marketExposureSnapshot(marketId, {
					...(entry ? { entry } : {}),
					mode: deps.executionMode,
					...(orderIds ? { orderIds } : {}),
				});
			return {
				status: "unavailable" as const,
				reason: "missing_identity" as const,
				billingAccountId: tenant.billing_account_id,
				mode: deps.executionMode,
				conditionId: assignment.conditionId,
			};
		},
		...(deps.initialLastFillAtByToken !== undefined || deps.adoptRestingOrders
			? { initialLastFillAtByToken: deps.initialLastFillAtByToken ?? {} }
			: {}),
		...(deps.onFillObserved !== undefined
			? { onFillObserved: deps.onFillObserved }
			: {}),
		now,
	});
	const baseLogger = deps.cancelAggregator
		? wrapLoggerWithCancelTelemetry(deps.logger, deps.cancelAggregator, {
				billing_account_id: assignment.billingAccountId,
				implementation_revision: deps.implementationRevision,
			})
		: deps.logger;
	const session = startQuoteSession({
		...(deps.initialBatch === undefined
			? {}
			: { initialBatch: deps.initialBatch }),
		...(deps.adoptRestingOrders === true
			? {
					adoptRestingOrders: true,
					requireAcceptedEntry: true,
					onOrdersAdopted: (rows) => runtime.adoptOrders?.(rows),
				}
			: {}),
		sessionId: randomUUID(),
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
		accountingRevision: runtime.getAccountingRevision,
		onOrderAcknowledged: runtime.noteOrderAcknowledged,
		readRecoverySnapshot: async (refresh) => {
			if (refresh || runtime.getRecoverySnapshot() === null)
				await runtime.refreshAccount();
			return runtime.getRecoverySnapshot();
		},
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
		stop(mode: QuoteSessionStopMode = "cancel_orders") {
			stopping ??= (async () => {
				unsubscribe();
				deps.facts.stop();
				await session.stop(mode);
			})();
			return stopping;
		},
	};
}
