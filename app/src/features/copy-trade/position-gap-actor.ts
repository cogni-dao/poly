// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Per-account Position-gap v3 actor. Target refresh is shared; wallet truth,
 * registry evaluation, reservations, and execution remain tenant-local.
 * The algorithm returns economic actions only; this actor owns correlation,
 * ledger persistence, venue intent materialization, logs, and terminal state.
 */

import { createHash, randomUUID } from "node:crypto";
import {
	BELOW_MARKET_MIN_CODE,
	clientOrderIdFor,
	type Fill,
	type GetOrderResult,
	type LoggerPort,
	type OrderIntent,
	type OrderReceipt,
	type TargetBookSnapshotV1,
} from "@cogni/poly-market-provider";
import {
	ClobRejectionError,
	FillAccountingPendingError,
} from "@cogni/poly-market-provider/adapters/polymarket";

import { requiredBuyCollateralAtomic } from "@/bootstrap/capabilities/poly-trade-executor";
import {
	ALGORITHM_DEFINITIONS,
	type AlgorithmInputSnapshot,
	type AlgorithmLineage,
	evaluateAlgorithm,
	hashCanonical,
} from "@/features/copy-trade/algorithm-registry";
import {
	type PositionGapBudgetGroup,
	positionGapAssignmentFault,
} from "@/features/copy-trade/position-gap-budget";
import {
	enteredPositionGapMarkets,
	isEnteredMarketCohort,
	marketEntryCohortCreations,
	type PositionGapTargetActivity,
	projectPositionGapCohorts,
} from "@/features/copy-trade/position-gap-cohorts";
import { PositionGapFailureBackoff } from "@/features/copy-trade/position-gap-failure-backoff";
import {
	type PositionGapFillEvidencePort,
	reconcilePositionGapFillEvidence,
} from "@/features/copy-trade/position-gap-fill-evidence";
import { isStructuredClobRejection } from "@/features/copy-trade/position-gap-placement-errors";
import {
	type PositionGapAccountBuyExposure,
	type PositionGapAccountingTransition,
	type PositionGapActiveBuy,
	type PositionGapPreparedCancel,
	type PositionGapRuntimeScope,
	type PositionGapRuntimeStore,
	PositionGapTargetLineageMismatchError,
} from "@/features/copy-trade/position-gap-runtime-store";
import type { PositionGapTargetRefreshCoordinator } from "@/features/copy-trade/position-gap-target-refresh";
import { selectEntryVenueReads } from "@/features/copy-trade/position-gap-v3/market-entry";
import type {
	PositionGapBookPlanV1,
	PositionGapHoldingV1,
	PositionGapMarketDecisionV1,
	PositionGapPriceCohortV1,
	PositionGapTargetLegV1,
	PositionGapUnmanagedBuyExposureV1,
	PositionGapVenueConditionV1,
} from "@/features/copy-trade/position-gap-v3/model";
import { grossTargetBook } from "@/features/copy-trade/position-gap-v3/target-book";
import type { OrderLedger } from "@/features/trading";
import type { WalletActivitySource } from "@/features/wallet-watch";
import { EVENT_NAMES, logEvent } from "@/shared/observability";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";

const RECONCILE_MS = 30_000;
const FULL_REFRESH_MS = 5 * 60_000;
const VENUE_CACHE_MS = 30_000;
/** story.5035: floor quotes of markets before entry; the planner applies 10 min. */
const ENTRY_VENUE_CACHE_MS = 10 * 60_000;
const MAX_VENUE_CANDIDATES = 16;
/** Entry floor reads per tick, beside `MAX_VENUE_CANDIDATES` (top market always whole). */
const MAX_ENTRY_VENUE_TOKENS = 16;
/** Config `market_gate_floor_multiple` (design: every entry leg ≥ 2 floors). */
const POSITION_GAP_MARKET_GATE_FLOOR_MULTIPLE = 2;
const WARMUP_SECONDS = 60;
/**
 * Wakes that must never wait out a failure backoff (safety / operator intent).
 * `safety_check` is the cheap in-memory stale-snapshot / invalid-budget pass
 * that a deferred timer wake still gets, so backoff never delays a safety
 * cancellation (bug.5051).
 */
const SAFETY_CHECK_REASON = "safety_check";
const BACKOFF_BYPASS_REASONS: ReadonlySet<string> = new Set([
	"disabled",
	"config",
	"order_event",
	SAFETY_CHECK_REASON,
]);
const POSITION_GAP_DEFINITION =
	ALGORITHM_DEFINITIONS["poly.copy-mirror.position-gap"];

class AssignmentLivenessUnavailableError extends Error {
	constructor() {
		super("assignment liveness unavailable");
		this.name = "AssignmentLivenessUnavailableError";
	}
}

export interface PositionGapBuyExecutionPort {
	placeBuy(intent: OrderIntent & { side: "BUY" }): Promise<OrderReceipt>;
	cancelBuy(orderId: string): Promise<void>;
	getBuy(orderId: string): Promise<GetOrderResult>;
	getMarketConstraints(
		tokenId: string,
		placement: "limit",
	): Promise<{
		minShares: number;
		minUsdcNotional?: number;
		tickSize?: number;
	}>;
	listOpenOrders(): Promise<
		readonly {
			orderId: string;
			marketId: string | null;
			tokenId: string | null;
			outcome: string | null;
			side: "BUY" | "SELL" | null;
			price: number | null;
			originalShares: number | null;
			matchedShares: number | null;
			remainingUsdc: number | null;
			submittedAt: string;
			status: string;
		}[]
	>;
}

export interface PositionGapTargetCashSnapshot {
	pusdUsdc: number;
	usdcEUsdc: number;
	observedBlock: number;
}

export interface PositionGapLocalHoldingsSnapshot {
	holdings: readonly PositionGapHoldingV1[];
	tokenAliases: readonly {
		conditionId: string;
		sourceTokenId: string;
		canonicalTokenId: string;
	}[];
	observedBlock: number;
}

export interface PositionGapActorDeps {
	/** Exact Git SHA; algorithm versions are invalid without code identity. */
	implementationRevision: string;
	/** Durable tenant-owned `poly_copy_trade_targets.id`. */
	targetRowId: string;
	/** Authoritative DB-backed assignment generation fence. */
	isAssignmentCurrent(): Promise<boolean>;
	scope: PositionGapRuntimeScope;
	targetWallet: `0x${string}`;
	configRevision: string;
	/** Config `ratio` `k` (story.5035). Null or non-positive fails closed. */
	ratio: number | null;
	positionGapBudgetGroup: PositionGapBudgetGroup;
	source: WalletActivitySource;
	refresh: PositionGapTargetRefreshCoordinator;
	store: PositionGapRuntimeStore;
	ledger: OrderLedger;
	getExecutionMode(): Promise<"live" | "paper">;
	executionForMode(mode: "live" | "paper"): PositionGapBuyExecutionPort;
	fillEvidence: PositionGapFillEvidencePort;
	getWalletCashUsdc(mode: "live" | "paper"): Promise<number>;
	/** Both Polymarket collateral vintages at the target-book source block. */
	getTargetCashUsdc(
		sourceBlock: number,
	): Promise<PositionGapTargetCashSnapshot>;
	/** Complete CTF inventory at one Polygon block, including legacy aliases. */
	getAuthoritativeHoldings(
		snapshot: TargetBookSnapshotV1,
		mode: "live" | "paper",
	): Promise<PositionGapLocalHoldingsSnapshot>;
	/** Saved-fact projection only; failure must never authorize or veto execution. */
	publishTargetSnapshot(
		snapshot: TargetBookSnapshotV1,
	): Promise<{ applied: boolean; positions: number; snapshotId: string }>;
	logger: LoggerPort;
	now?: () => number;
	setInterval?: typeof globalThis.setInterval;
	clearInterval?: typeof globalThis.clearInterval;
	setTimeout?: typeof globalThis.setTimeout;
	clearTimeout?: typeof globalThis.clearTimeout;
}

export interface PositionGapActorHandle {
	wake(reason: "config" | "order_event" | "target_activity"): void;
	observeLedgerTerminal(
		clientOrderId: string,
		reason: "clob_not_found" | "never_placed",
	): void;
	stop(): Promise<void>;
}

export function startPositionGapActor(
	deps: PositionGapActorDeps,
): PositionGapActorHandle {
	const assignmentId = `${deps.targetRowId}:${deps.configRevision}`;
	const actorLogger = deps.logger.child({
		billing_account_id: deps.scope.billingAccountId,
		target_id: deps.scope.targetId,
		target_row_id: deps.targetRowId,
		assignment_id: assignmentId,
	});
	const now = deps.now ?? Date.now;
	const scheduleInterval = deps.setInterval ?? globalThis.setInterval;
	const cancelInterval = deps.clearInterval ?? globalThis.clearInterval;
	const scheduleTimeout = deps.setTimeout ?? globalThis.setTimeout;
	const cancelTimeout = deps.clearTimeout ?? globalThis.clearTimeout;
	const reasons = new Set<string>(["activation"]);
	let cursor = Math.floor(now() / 1_000) - WARMUP_SECONDS;
	let draining: Promise<void> | null = null;
	let lastSnapshot: TargetBookSnapshotV1 | null = null;
	// task.1791071031: a snapshot rebuilt from the stored input has no presentation
	// metadata (titles, slugs). It may plan, but it must not overwrite saved facts.
	const recoveredSnapshots = new WeakSet<TargetBookSnapshotV1>();
	async function recoverLastSnapshot(): Promise<TargetBookSnapshotV1 | null> {
		const recovered = await deps.store.loadLastSnapshot(deps.scope);
		if (recovered) recoveredSnapshots.add(recovered);
		return recovered;
	}
	let disabled = false;
	let assignmentRetired = false;
	let stopFailure: unknown = null;
	const causalDirty = new Set<string>();
	const ledgerTerminals = new Map<string, "clob_not_found" | "never_placed">();
	let causalWatermarkMs = 0;
	let causalRetry: ReturnType<typeof globalThis.setTimeout> | null = null;
	let causalHoldLogged = false;
	// bug.5051: failed runs back off instead of re-enqueueing every wake/timer.
	const failureBackoff = new PositionGapFailureBackoff();
	const deferredReasons = new Set<string>();
	let backoffWake: ReturnType<typeof globalThis.setTimeout> | null = null;
	let publishedTargetSnapshotId: string | null = null;
	// story.5035: log each market's decision once per change, not every tick.
	let loggedMarketReasons = new Map<string, string>();
	const venueCache = new Map<
		string,
		{
			expiresAtMs: number;
			quote: PositionGapVenueConditionV1["quotes"][number];
		}
	>();

	const drain = (): Promise<void> => {
		if (draining) return draining;
		draining = (async () => {
			while (reasons.size > 0) {
				const batch = [...reasons];
				reasons.clear();
				try {
					if (batch.includes("disabled")) {
						// A terminal ledger transition can arrive after the actor has
						// disabled normal wakes. Consume both process-local and durable
						// evidence before retrying the safety cancellation.
						await reconcileKnownOrders();
						await deps.store.reconcileLedgerTerminals(deps.scope);
						await cancelAll("disabled");
						continue;
					}
					const work = batch.filter((reason) => reason !== SAFETY_CHECK_REASON);
					if (work.length === 0) {
						// Backoff-window safety pass only: never touches the backoff.
						await safetyCheck();
						continue;
					}
					await reconcile(work);
					const endedFailures = failureBackoff.recordSuccess();
					if (endedFailures > 0) {
						actorLogger.info(
							{
								event: EVENT_NAMES.POLY_POSITION_GAP_V3_RUN_RECOVERED,
								consecutive_failures_ended: endedFailures,
							},
							"position-gap v3 reconciliation recovered; failure backoff reset",
						);
					}
				} catch (error) {
					if (batch.includes("disabled")) stopFailure = error;
					if (error instanceof AssignmentLivenessUnavailableError) continue;
					const safetyOnly = batch.every(
						(reason) => reason === SAFETY_CHECK_REASON,
					);
					const { consecutiveFailures, backoffMs } =
						batch.includes("disabled") || safetyOnly
							? { consecutiveFailures: 0, backoffMs: 0 }
							: failureBackoff.recordFailure(now());
					if (backoffMs > 0) {
						// Retry the failed batch's own reasons (e.g. `config`), not just
						// whatever timer wake arrives next.
						for (const reason of batch) {
							if (reason !== SAFETY_CHECK_REASON) deferredReasons.add(reason);
						}
						scheduleBackoffWake();
					}
					actorLogger.error(
						{
							event: EVENT_NAMES.POLY_POSITION_GAP_V3_RUN_FAILED,
							billing_account_id: deps.scope.billingAccountId,
							target_wallet: deps.targetWallet,
							reasons: batch,
							consecutive_failures: consecutiveFailures,
							backoff_ms: backoffMs,
							...safeErrorDimensions(error),
						},
						"position-gap v3 reconciliation failed",
					);
				}
			}
		})().finally(() => {
			draining = null;
			if (reasons.size > 0) void drain();
		});
		return draining;
	};

	const scheduleBackoffWake = (): void => {
		if (backoffWake) return;
		backoffWake = scheduleTimeout(
			() => {
				backoffWake = null;
				if (disabled || assignmentRetired) {
					deferredReasons.clear();
					return;
				}
				// A bypass-woken run may have failed again and extended the window.
				if (failureBackoff.remainingMs(now()) > 0) {
					scheduleBackoffWake();
					return;
				}
				for (const reason of deferredReasons) reasons.add(reason);
				deferredReasons.clear();
				void drain();
			},
			Math.max(1, failureBackoff.remainingMs(now())),
		);
	};

	const enqueue = (reason: string): void => {
		if ((disabled || assignmentRetired) && reason !== "disabled") return;
		if (
			!BACKOFF_BYPASS_REASONS.has(reason) &&
			failureBackoff.remainingMs(now()) > 0
		) {
			deferredReasons.add(reason);
			scheduleBackoffWake();
			// The timer is the stale-snapshot watchdog: it still gets a cheap
			// in-memory safety pass inside the window.
			if (reason === "timer") {
				reasons.add(SAFETY_CHECK_REASON);
				void drain();
			}
			return;
		}
		reasons.add(reason);
		void drain();
	};

	const assignmentStillCurrent = async (
		stage: string,
		persistedRunId?: string,
	): Promise<boolean> => {
		if (assignmentRetired) return false;
		try {
			if (await deps.isAssignmentCurrent()) return true;
		} catch {
			actorLogger.error(
				{
					event: EVENT_NAMES.POLY_MIRROR_ASSIGNMENT_RETIRED,
					outcome: "error",
					reason: "assignment_liveness_unavailable",
					errorCode: "assignment_liveness_unavailable",
					stage,
				},
				"position-gap assignment liveness unavailable; refusing this run",
			);
			if (persistedRunId) {
				await deps.store.finishRun(
					persistedRunId,
					"failed",
					"assignment_liveness_unavailable",
				);
			}
			throw new AssignmentLivenessUnavailableError();
		}
		assignmentRetired = true;
		actorLogger.warn(
			{
				event: EVENT_NAMES.POLY_MIRROR_ASSIGNMENT_RETIRED,
				outcome: "skipped",
				reason: "assignment_retired",
				stage,
			},
			"position-gap assignment retired; refusing new economic actions",
		);
		return false;
	};

	const unsubscribe = deps.source.subscribeWake?.(() =>
		enqueue("target_activity"),
	);
	const timer = scheduleInterval(() => enqueue("timer"), RECONCILE_MS);
	const refreshJitterMs =
		Number.parseInt(
			hashParts([deps.targetWallet.toLowerCase()]).slice(0, 4),
			16,
		) % 30_000;
	const fullRefreshTimer = scheduleInterval(
		() => enqueue("periodic_full"),
		FULL_REFRESH_MS + refreshJitterMs,
	);
	void deps.store
		.recoverSubmittingAsAmbiguous(deps.scope)
		.then(() => drain())
		.catch((error) =>
			actorLogger.error(
				{ err: error instanceof Error ? error.message : String(error) },
				"position-gap v3 startup recovery failed",
			),
		);

	return {
		wake(reason) {
			enqueue(reason);
		},
		observeLedgerTerminal(clientOrderId, reason) {
			ledgerTerminals.set(clientOrderId, reason);
			enqueue("order_event");
		},
		async stop() {
			if (!disabled) {
				disabled = true;
				cancelInterval(timer);
				cancelInterval(fullRefreshTimer);
				if (causalRetry) cancelTimeout(causalRetry);
				if (backoffWake) cancelTimeout(backoffWake);
				backoffWake = null;
				deferredReasons.clear();
				unsubscribe?.();
			}
			stopFailure = null;
			reasons.clear();
			reasons.add("disabled");
			// A replacement generation must not start while this generation can
			// still cancel account-scoped orders. Wait through the queued disabled
			// pass, even when stop races an in-flight reconciliation.
			while (draining || reasons.size > 0) {
				await drain();
			}
			if (stopFailure) throw stopFailure;
		},
	};

	/**
	 * Safety-only pass for timer wakes inside a failure-backoff window. Mirrors
	 * the reconcile entry, invalid-budget and stale-snapshot cancel conditions
	 * using in-memory facts only (no cohort reads, no RPC), so a failing DB can
	 * never postpone cancelling GTCs backed by an expired snapshot.
	 */
	async function safetyCheck(): Promise<void> {
		if (!(await assignmentStillCurrent("backoff_safety"))) {
			await cancelAll("disabled");
			return;
		}
		// Static assignment validity: a configured ratio and one target.
		const assignmentFault = positionGapAssignmentFault({
			ratio: deps.ratio,
			group: deps.positionGapBudgetGroup,
		});
		if (assignmentFault !== null) {
			await cancelAll(assignmentFault);
			return;
		}
		const snapshot = deps.refresh.readFresh(deps.targetWallet) ?? lastSnapshot;
		if (!snapshot || !snapshot.complete || now() >= snapshot.expiresAtMs) {
			causalHoldLogged = false;
			await cancelAll("stale_snapshot");
		}
	}

	async function reconcile(triggerReasons: readonly string[]): Promise<void> {
		if (!(await assignmentStillCurrent("reconcile_entry"))) {
			// Retirement is not a kill-switch for cleanup: owned GTCs still need a
			// confirmed safety cancellation, but this generation may never plan or
			// place another BUY.
			await cancelAll("disabled");
			return;
		}
		const planningMode = await deps.getExecutionMode();
		const planningExecution = deps.executionForMode(planningMode);
		// Reconcile our durable order truth before any stale/causal early exit can
		// enter safety cancellation. Known hard rejections must not remain
		// ambiguous merely because the target snapshot is temporarily unusable.
		const accountingTransitions = await reconcileKnownOrders();
		await deps.store.reconcileLedgerTerminals(deps.scope);
		await deps.store.releaseTerminalExposure(deps.scope);
		let activity: Fill[] = [];
		if (triggerReasons.includes("target_activity")) {
			const drained = await deps.source.fetchSince(cursor);
			cursor = drained.newSince;
			activity = drained.fills;
		}

		const dirtyConditions = [
			...new Set([
				...activity.map(conditionIdFromFill),
				...(triggerReasons.includes("causal_retry") ? causalDirty : []),
			]),
		].filter((value): value is string => value !== null);
		const needsFull = triggerReasons.some(
			(reason) =>
				reason === "activation" ||
				reason === "config" ||
				reason === "periodic_full",
		);
		let refreshResult = needsFull
			? await deps.refresh.refreshFull(deps.targetWallet)
			: dirtyConditions.length > 0 &&
					(triggerReasons.includes("target_activity") ||
						triggerReasons.includes("causal_retry"))
				? await deps.refresh.refreshDirty(deps.targetWallet, dirtyConditions)
				: null;
		if (
			refreshResult?.published === false &&
			(refreshResult.reason === "missing_snapshot" ||
				refreshResult.reason === "stale_snapshot") &&
			(triggerReasons.includes("target_activity") ||
				triggerReasons.includes("causal_retry"))
		) {
			refreshResult = await deps.refresh.refreshFull(deps.targetWallet);
		}
		const snapshot =
			refreshResult?.published === true
				? refreshResult.snapshot
				: deps.refresh.readFresh(deps.targetWallet);
		const freshSnapshot = snapshot ?? lastSnapshot;
		if (refreshResult?.published === true)
			lastSnapshot = refreshResult.snapshot;
		if (!lastSnapshot) lastSnapshot = await recoverLastSnapshot();

		if (
			!freshSnapshot ||
			!freshSnapshot.complete ||
			now() >= freshSnapshot.expiresAtMs
		) {
			causalHoldLogged = false;
			await cancelAll("stale_snapshot");
			return;
		}
		lastSnapshot = freshSnapshot;

		const newestActivityMs = activity.reduce(
			(maximum, fill) => Math.max(maximum, Date.parse(fill.observed_at)),
			0,
		);
		causalWatermarkMs = Math.max(causalWatermarkMs, newestActivityMs);
		const sourceComputedAtMs = Date.parse(
			freshSnapshot.refreshStats.sourceComputedAt,
		);
		if (
			causalWatermarkMs > 0 &&
			(!Number.isFinite(sourceComputedAtMs) ||
				sourceComputedAtMs < causalWatermarkMs)
		) {
			// Activity can lead the Data API projection by several seconds. The
			// lagging snapshot cannot authorize new demand, but prior GTCs remain
			// backed by the last atomic snapshot until a fresh projection proves
			// the exact whole-book reductions to cancel.
			if (!causalHoldLogged) {
				const heldRuntime = await deps.store.loadPlannerState(deps.scope);
				actorLogger.warn(
					{
						event: "poly.position_gap.v3.causal_snapshot_lag",
						action: "hold_approved_gtcs",
						billing_account_id: deps.scope.billingAccountId,
						target_wallet: deps.targetWallet,
						target_id: deps.scope.targetId,
						causal_watermark_ms: causalWatermarkMs,
						source_computed_at_ms: Number.isFinite(sourceComputedAtMs)
							? sourceComputedAtMs
							: null,
						dirty_condition_count: dirtyConditions.length,
						retained_active_buy_count: heldRuntime.activeBuys.filter(
							(action) =>
								!["filled", "canceled", "rejected"].includes(action.status),
						).length,
						retained_open_buy_count: heldRuntime.openBuyOrders.length,
					},
					"position-gap retained last-approved GTCs while target snapshot catches up",
				);
				causalHoldLogged = true;
			}
			for (const conditionId of dirtyConditions) causalDirty.add(conditionId);
			if (!disabled && !causalRetry) {
				causalRetry = scheduleTimeout(() => {
					causalRetry = null;
					enqueue("causal_retry");
				}, 1_000);
			}
			return;
		}
		causalHoldLogged = false;
		causalDirty.clear();
		causalWatermarkMs = 0;
		if (
			publishedTargetSnapshotId !== freshSnapshot.snapshotId &&
			!recoveredSnapshots.has(freshSnapshot)
		) {
			if (!(await assignmentStillCurrent("before_target_snapshot_publish"))) {
				await cancelAll("disabled");
				return;
			}
			let publication:
				| { applied: boolean; positions: number; snapshotId: string }
				| undefined;
			try {
				publication = await deps.publishTargetSnapshot(freshSnapshot);
			} catch (error) {
				actorLogger.warn(
					{
						event: "poly.position_gap.v3.target_snapshot_publish_failed",
						billing_account_id: deps.scope.billingAccountId,
						target_id: deps.scope.targetId,
						target_wallet: deps.targetWallet,
						snapshot_id: freshSnapshot.snapshotId,
						...safeErrorDimensions(error),
					},
					"position-gap target saved-fact publication failed; execution continues",
				);
			}
			if (publication) {
				if (!(await assignmentStillCurrent("after_target_snapshot_publish"))) {
					await cancelAll("disabled");
					return;
				}
				publishedTargetSnapshotId = publication.snapshotId;
				actorLogger.info(
					{
						event: publication.applied
							? "poly.position_gap.v3.target_snapshot_published"
							: "poly.position_gap.v3.target_snapshot_stale_ignored",
						billing_account_id: deps.scope.billingAccountId,
						target_id: deps.scope.targetId,
						target_wallet: deps.targetWallet,
						snapshot_id: publication.snapshotId,
						position_rows: publication.positions,
						source_max_synced_block:
							freshSnapshot.refreshStats.sourceMaxSyncedBlock,
					},
					publication.applied
						? "position-gap published planner target snapshot to shared saved facts"
						: "position-gap ignored an older target snapshot already superseded in shared saved facts",
				);
			}
		}

		// story.5174: cohort reads are bounded to the tokens a decision can observe.
		const snapshotTokenIds = positionGapCohortTokenIds({
			snapshot: freshSnapshot,
			openBuyOrders: [],
			activeBuys: [],
		});
		const runtime = await deps.store.loadPlannerState(
			deps.scope,
			snapshotTokenIds,
		);
		const activeCohortKeys = new Set(
			runtime.activeBuys
				.filter((action) =>
					[
						"reserved",
						"ledgered",
						"submitting",
						"open",
						"partial",
						"cancel_requested",
						"ambiguous",
					].includes(action.status),
				)
				.map((action) => action.cohortKey),
		);
		// story.5035: gross legs grouped by market (event slug). Unknown venue
		// state stays in the book; CLOB reads are bounded below.
		const targetBook = grossTargetBook(freshSnapshot, new Map());
		const targetCash = validateTargetCash(
			await deps.getTargetCashUsdc(
				freshSnapshot.refreshStats.sourceMaxSyncedBlock,
			),
			freshSnapshot.refreshStats.sourceMaxSyncedBlock,
		);
		const localHoldings = await deps.getAuthoritativeHoldings(
			freshSnapshot,
			planningMode,
		);
		const holdings = floorPositionGapHoldingsAtAcquiredShares({
			holdings: validateLocalHoldings(freshSnapshot, localHoldings),
			cohorts: runtime.cohorts,
			provisionalFilledHoldings: runtime.provisionalFilledHoldings,
		});
		const walletCashUsdc = await deps.getWalletCashUsdc(planningMode);
		// CONFIGURED_RATIO: `k` comes from config only; no NAV, no proration.
		const ratio = deps.ratio;
		const assignmentFault = positionGapAssignmentFault({
			ratio,
			group: deps.positionGapBudgetGroup,
		});
		if (ratio === null || assignmentFault !== null) {
			await cancelAll(assignmentFault ?? "invalid_ratio");
			return;
		}
		const loadCohortsStartedMs = performance.now();
		const existingCohorts = await deps.store.loadCohorts(
			deps.scope,
			positionGapCohortTokenIds({
				snapshot: freshSnapshot,
				openBuyOrders: runtime.openBuyOrders,
				activeBuys: runtime.activeBuys,
			}),
		);
		const loadCohortsMs = performance.now() - loadCohortsStartedMs;
		const enteredMarkets = enteredPositionGapMarkets(existingCohorts);
		const snapshotHash = hashJson(freshSnapshot);
		const projectionStartedMs = performance.now();
		const cohortProjection = projectPositionGapCohorts({
			existing: existingCohorts,
			targetLegs: targetBook.legs.map((leg) => toCohortLeg(freshSnapshot, leg)),
			enteredMarkets,
			activity: activity.flatMap(toTargetActivity),
			snapshotId: freshSnapshot.snapshotId,
			snapshotHash,
			configRevision: deps.configRevision,
			nowMs: now(),
		});
		// bug.5520: projection runs synchronously on the web process event loop.
		const cohortTiming = {
			cohortCount: cohortProjection.cohorts.length,
			loadCohortsMs: Math.round(loadCohortsMs),
			projectionMs: Math.round(performance.now() - projectionStartedMs),
		};
		// Only this version's rows of entered markets are entitlement.
		const plannerCohorts = cohortProjection.cohorts.filter((cohort) =>
			isEnteredMarketCohort(cohort, enteredMarkets),
		);
		const reservations = await deps.store.activeReservationTotals(deps.scope);
		const capacity = await deps.store.loadConfirmedCapacity(deps.scope);
		const cashAtomic = BigInt(
			Math.max(0, Math.floor(walletCashUsdc * 1_000_000)),
		);
		const unreservedCashAtomic =
			cashAtomic > reservations.cashGuardAtomicForAccount
				? cashAtomic - reservations.cashGuardAtomicForAccount
				: 0n;
		const confirmedBuyNotionalCashHeadroomUsdc =
			buyNotionalForCollateral(unreservedCashAtomic);
		const unmanagedBuyExposure = await loadUnmanagedBuyExposure({
			snapshot: freshSnapshot,
			runtime,
			localHoldings,
			planningMode,
		});
		const candidateTokens = selectPositionGapVenueCandidates({
			snapshot: freshSnapshot,
			cohorts: plannerCohorts,
			holdings,
			openOrders: runtime.openBuyOrders,
			perOrderHeadroomUsdc: capacity.perOrderUsdc,
		});
		const entryTokens = selectEntryVenueReads({
			snapshot: freshSnapshot,
			ratio,
			marketGateFloorMultiple: POSITION_GAP_MARKET_GATE_FLOOR_MULTIPLE,
			enteredMarketKeys: new Set(enteredMarkets.keys()),
			// The same exposure facts the planner's prior-holding gate reads.
			exposedConditionIds: new Set([
				...holdings
					.filter((holding) => holding.shares > 0)
					.map((holding) => holding.conditionId),
				...runtime.openBuyOrders.map((order) => order.conditionId),
				...unmanagedBuyExposure
					.filter((exposure) => exposure.remainingShares > 0)
					.map((exposure) => exposure.conditionId),
			]),
			knownFloors: new Map(
				[...venueCache].map(([tokenId, cached]) => [tokenId, cached.quote]),
			),
			entryHeadroomUsdc: Math.min(
				confirmedBuyNotionalCashHeadroomUsdc,
				capacity.dailyHeadroomUsdc,
			),
			maxTokens: MAX_ENTRY_VENUE_TOKENS,
		});
		const venues = await loadVenues(
			freshSnapshot,
			candidateTokens,
			entryTokens,
			planningExecution,
		);
		const decidedAtMs = now();
		const plannerInput = {
			nowMs: decidedAtMs,
			snapshot: freshSnapshot,
			ratio,
			marketGateFloorMultiple: POSITION_GAP_MARKET_GATE_FLOOR_MULTIPLE,
			enteredMarkets: [...enteredMarkets]
				.map(([marketKey, market]) => ({ marketKey, ratio: market.ratio }))
				.sort((left, right) => left.marketKey.localeCompare(right.marketKey)),
			targetCashPusdUsdc: targetCash.pusdUsdc,
			targetCashUsdcEUsdc: targetCash.usdcEUsdc,
			targetCashObservedBlock: targetCash.observedBlock,
			actualWalletCashUsdc: walletCashUsdc,
			confirmedBuyNotionalCashHeadroomUsdc,
			confirmedAccountCapHeadroomUsdc: capacity.dailyHeadroomUsdc,
			confirmedPerOrderCapUsdc: capacity.perOrderUsdc,
			confirmedRemainingIntentCount: capacity.remainingIntentCount,
			maxIntents: 8,
			venues,
			// bug.5051: the planner reads cohorts only for target-book tokens and
			// open BUY orders. Retired history stays in the durable cohort table but
			// is not part of this decision's facts.
			cohorts: selectPlannerRelevantCohorts({
				snapshot: freshSnapshot,
				openBuyOrders: runtime.openBuyOrders,
				cohorts: plannerCohorts,
			}).map((cohort) => ({
				cohortId: cohort.cohortKey,
				conditionId: cohort.conditionId,
				tokenId: cohort.tokenId,
				kind:
					cohort.sourceKind === "target_buy"
						? ("forward" as const)
						: ("market_entry" as const),
				allowedMirrorShares: cohort.allowedMirrorShares,
				acquiredMirrorShares: cohort.acquiredShares,
				availableNewBuyShares: activeCohortKeys.has(cohort.cohortKey)
					? 0
					: cohort.remainingShares,
				targetVwap: cohort.benchmarkTargetVwap,
			})),
			holdings,
			openBuyOrders: runtime.openBuyOrders,
			unmanagedBuyExposure,
		};
		const evaluation = evaluateAlgorithm({
			definition: POSITION_GAP_DEFINITION,
			input: plannerInput,
			config: {
				config_revision: deps.configRevision,
				ratio,
				market_gate_floor_multiple: POSITION_GAP_MARKET_GATE_FLOOR_MULTIPLE,
			},
			implementationRevision: deps.implementationRevision,
			assignmentId,
			correlationId: `position-gap:${randomUUID()}`,
		});
		const plan = evaluation.decision.diagnostics
			.source_plan as PositionGapBookPlanV1;
		if (!plan) {
			throw new Error("position-gap registry returned no typed source plan");
		}
		// The plan's entries become durable `market_entry` cohorts in the same
		// run transaction, before any placement. A refused market writes nothing.
		const entryCreations = marketEntryCohortCreations({
			entries: plan.entries,
			marketIdFor: marketId,
			outcomeFor: (tokenId) =>
				String(tokenById(freshSnapshot, tokenId)?.outcomeIndex ?? "unknown"),
			snapshotId: freshSnapshot.snapshotId,
			snapshotHash,
			configRevision: deps.configRevision,
			// The entry's causal boundary: the target book already holds every fill
			// up to its Data API computation time, so growth follows only fills
			// observed after it (no double count, no gap).
			nowMs: Number.isFinite(sourceComputedAtMs)
				? Math.min(sourceComputedAtMs, decidedAtMs)
				: decidedAtMs,
		});
		await persistAndExecute({
			decidedAtMs,
			triggerReasons,
			snapshot: freshSnapshot,
			snapshotHash,
			// CASH_ONLY_CAP (story.5035): the store's durable "sleeve" guard compares
			// active reservations with the run's `budget_usdc`. Wallet cash makes it
			// never bind before the stricter executor cash guard. The notional
			// sleeve (`ratio × target wealth`) stays a plan diagnostic.
			budgetUsdc: Math.max(walletCashUsdc, 0.00000001),
			walletCashUsdc,
			plan,
			lineage: evaluation.lineage,
			inputSnapshot: evaluation.inputSnapshot,
			runFacts: evaluation.runFacts,
			cohortCreations: [...entryCreations, ...cohortProjection.creations],
			cohortReductions: cohortProjection.reductions,
			cohortTiming,
			accountingTransitions,
			planningMode,
		});
	}

	/**
	 * One `poly.position_gap.market_decision` per market whose reason changed
	 * since the last saved plan (story.5035). Called only after the plan (and
	 * its entry cohorts) committed, so a logged `market_entered` always has its
	 * durable row. A blocked plan carries no market decisions and leaves the
	 * dedupe state alone. Diagnosis only; proof reads the saved run plan.
	 */
	function logMarketDecisions(
		plan: PositionGapBookPlanV1,
		lineage: AlgorithmLineage,
	): void {
		if (plan.status === "blocked") return;
		const markets: readonly PositionGapMarketDecisionV1[] = plan.markets;
		const current = new Map<string, string>();
		for (const market of markets) {
			const marketKey =
				market.marketKey ?? `condition:${market.conditionIds[0]}`;
			current.set(marketKey, market.reason);
			if (loggedMarketReasons.get(marketKey) === market.reason) continue;
			actorLogger.info(
				{
					event: EVENT_NAMES.POLY_POSITION_GAP_MARKET_DECISION,
					billing_account_id: deps.scope.billingAccountId,
					target_id: deps.scope.targetId,
					target_wallet: deps.targetWallet.toLowerCase(),
					market_key: market.marketKey,
					condition_ids: market.conditionIds,
					reason: market.reason,
					ratio: market.ratio,
					leg_count: market.legCount,
					entry_need_usdc: market.entryNeedUsdc,
					blocking_token_id: market.blockingTokenId,
					algorithm_version_id: lineage.algorithm_version_id,
					input_snapshot_id: lineage.input_snapshot_id,
				},
				"position-gap market decision changed",
			);
		}
		loggedMarketReasons = current;
	}
	async function reconcileKnownOrders(): Promise<
		readonly PositionGapAccountingTransition[]
	> {
		const transitions: PositionGapAccountingTransition[] = [];
		const executionMode = await deps.getExecutionMode();
		const recovered = await deps.store.recoverKnownRejectedAmbiguities(
			deps.scope,
		);
		for (const action of recovered) {
			actorLogger.warn(
				{
					event: "poly.position_gap.v3.ambiguous_rejection_recovered",
					billing_account_id: deps.scope.billingAccountId,
					target_id: deps.scope.targetId,
					action_id: action.id,
					client_order_id: action.clientOrderId,
					error_code: action.errorCode,
				},
				"position-gap recovered a durable hard CLOB rejection",
			);
		}
		try {
			await deps.store.repairTargetWalletLineage(
				deps.scope,
				deps.targetWallet,
				executionMode,
			);
		} catch (error) {
			if (error instanceof PositionGapTargetLineageMismatchError) throw error;
			const cause = error instanceof Error ? error.cause : undefined;
			const causeCode =
				typeof cause === "object" && cause !== null && "code" in cause
					? String(cause.code)
					: undefined;
			// Prospective PGv3 intents already carry target_wallet. This historic
			// observability repair may retry, but cannot gate safe trading.
			actorLogger.warn(
				{
					event: "poly.position_gap.v3.target_lineage_repair_failed",
					billing_account_id: deps.scope.billingAccountId,
					target_id: deps.scope.targetId,
					target_wallet: deps.targetWallet.toLowerCase(),
					err: error instanceof Error ? error.message : String(error),
					err_cause: cause instanceof Error ? cause.message : undefined,
					err_code: causeCode,
				},
				"position-gap historical target-wallet lineage repair failed",
			);
		}
		const runtime = await deps.store.loadPlannerState(deps.scope);
		const ledgerByClientOrderId = await deps.store.loadOrderBindings(
			deps.scope,
			runtime.activeBuys.map((action) => action.clientOrderId),
		);

		// LEDGER_TERMINAL_SURVIVES_RESTART (bug.5023). `ledgerTerminals` is an
		// in-memory map fed by `observeLedgerTerminal`, which the shared
		// reconciler calls exactly ONCE, into whichever actor instance happens
		// to be alive at that moment. If the ledger row terminalizes while no
		// actor is running — a pod restart, a redeploy, a leadership handover —
		// that single notification lands on nothing, and the action stays
		// `ambiguous` forever: the recovery sweep above only matches known CLOB
		// rejection codes, so a non-CLOB failure (e.g. a paper sidecar 502) is
		// outside it. The target then halts on every tick, permanently, while
		// the ledger has long since recorded the truth.
		//
		// Re-derive the map from the ledger instead of depending on having
		// caught the live event. The ledger is the authority on whether an
		// order ever reached a venue, so this is the same answer, just sourced
		// from durable state. Only actions with no `orderId` qualify: an action
		// that HAS one is reconciled against the venue below, which is strictly
		// better evidence than our own ledger row.
		const unplacedAmbiguous = runtime.activeBuys.filter(
			(a) => !a.orderId && !ledgerTerminals.has(a.clientOrderId),
		);
		if (unplacedAmbiguous.length > 0) {
			for (const action of unplacedAmbiguous) {
				const status = ledgerByClientOrderId.get(action.clientOrderId)?.status;
				// `error` is what the reconciler writes for `never_placed`;
				// `canceled` means it was retired without ever reporting an id.
				// Both say the same thing for an action with no `orderId`: the
				// venue never acknowledged it, so there is nothing to deny.
				if (status !== "error" && status !== "canceled") continue;
				ledgerTerminals.set(action.clientOrderId, "never_placed");
				actorLogger.warn(
					{
						event: "poly.position_gap.v3.ledger_terminal_rehydrated",
						billing_account_id: deps.scope.billingAccountId,
						target_id: deps.scope.targetId,
						action_id: action.id,
						client_order_id: action.clientOrderId,
						ledger_status: status,
					},
					"position-gap re-derived a terminal ledger transition missed while no actor was running",
				);
			}
		}

		for (const action of runtime.activeBuys) {
			const terminalReason = ledgerTerminals.get(action.clientOrderId);
			if (terminalReason === "clob_not_found") {
				await deps.store.markVenueNotFoundCanceled(action.id);
				ledgerTerminals.delete(action.clientOrderId);
				continue;
			}
			if (terminalReason === "never_placed") {
				// `markKnownRejected` admits an `ambiguous` action ONLY when its
				// stored errorDetail parses as a known CLOB rejection code. A
				// non-CLOB failure — a paper sidecar 502, a transport fault —
				// does not, so the call returns false and the action stays
				// ambiguous forever, halting the target on every tick. That is
				// the actual mechanism behind bug.5023; rehydrating the terminal
				// is necessary but not sufficient without this.
				//
				// Fall through to the venue-not-found release, which is the only
				// transition that can retire an ambiguous BUY — and which is
				// literally true here: the ledger reached a terminal state with
				// no order id, so the venue does not have this order. We are not
				// widening what counts as a CLOB rejection; we are recording the
				// release on the evidence we actually have.
				const retired = await deps.store.markKnownRejected(
					action.id,
					terminalReason,
				);
				if (!retired) {
					await deps.store.markVenueNotFoundCanceled(action.id);
					actorLogger.warn(
						{
							event: "poly.position_gap.v3.ambiguous_released_by_ledger",
							billing_account_id: deps.scope.billingAccountId,
							target_id: deps.scope.targetId,
							action_id: action.id,
							client_order_id: action.clientOrderId,
						},
						"position-gap released an ambiguous BUY the rejection path could not retire",
					);
				}
				ledgerTerminals.delete(action.clientOrderId);
				continue;
			}
			if (!action.orderId) continue;
			const ledgerRow = ledgerByClientOrderId.get(action.clientOrderId);
			if (!ledgerRow) {
				throw new Error(
					`position-gap order has no durable venue binding: ${action.clientOrderId}`,
				);
			}
			const actionMode = ledgerRow.mode;
			const execution = deps.executionForMode(actionMode);
			let result: GetOrderResult;
			try {
				result = await execution.getBuy(action.orderId);
			} catch (error) {
				if (error instanceof FillAccountingPendingError) {
					if (["filled", "canceled"].includes(action.status)) {
						transitions.push(await repairFromVenueEvidence(action, actionMode));
					} else {
						await deps.store.markFillAccountingPending(
							action.id,
							error.message,
						);
					}
					continue;
				}
				if (["filled", "canceled"].includes(action.status)) {
					await deps.store.markFillAccountingPending(
						action.id,
						error instanceof Error ? error.message : String(error),
					);
					continue;
				}
				throw error;
			}
			if ("found" in result) {
				await deps.store.markPlacementReceipt(action.id, result.found);
				await deps.ledger.markOrderId({
					client_order_id: action.clientOrderId,
					receipt: result.found,
				});
			} else if (["filled", "canceled"].includes(action.status)) {
				transitions.push(await repairFromVenueEvidence(action, actionMode));
			}
		}
		return transitions;
	}

	async function repairFromVenueEvidence(
		action: PositionGapActiveBuy,
		executionMode: "live" | "paper",
	): Promise<PositionGapAccountingTransition> {
		if (executionMode === "paper") {
			const detail =
				"paper order has no venue receipt with fill accounting; live Data API evidence is forbidden for synthetic accounts";
			await deps.store.markFillAccountingPending(action.id, detail);
			actorLogger.warn(
				{
					event: EVENT_NAMES.POLY_POSITION_GAP_PAPER_FILL_EVIDENCE_UNAVAILABLE,
					error_code: "paper_fill_evidence_unavailable",
					billing_account_id: deps.scope.billingAccountId,
					target_id: deps.scope.targetId,
					action_id: action.id,
				},
				"position-gap withheld paper fill accounting; live wallet evidence cannot describe a synthetic account",
			);
			return {
				actionId: action.id,
				from: "pending",
				to: "pending",
				source: null,
				reason: "paper_fill_evidence_unavailable",
			};
		}
		try {
			const result = await reconcilePositionGapFillEvidence({
				port: deps.fillEvidence,
				conditionId: action.conditionId,
				tokenId: action.tokenId,
				expectedShares: action.filledShares,
				submitStartedAt: action.submitStartedAt,
				completedAt: action.completedAt,
				hasOverlappingOrder: await deps.store.hasOverlappingFillEvidenceOrder(
					deps.scope,
					action,
				),
			});
			return result.status === "verified"
				? deps.store.applyDataApiFillAccounting(deps.scope, action.id, result)
				: deps.store.markFillAccountingMismatch(
						deps.scope,
						action.id,
						result.reason,
						result.detail,
					);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			await deps.store.markFillAccountingPending(action.id, detail);
			return {
				actionId: action.id,
				from: "pending",
				to: "pending",
				source: null,
				reason: "data_api_unavailable",
			};
		}
	}

	/**
	 * Bounded venue reads: cohort-gap candidates (cached 30 s) plus entry
	 * floor reads for pre-entry markets (cached 10 min). Each quote carries the
	 * time it was read; the planner, not this cache, applies freshness.
	 */
	async function loadVenues(
		snapshot: TargetBookSnapshotV1,
		candidateTokenIds: ReadonlySet<string>,
		entryTokenIds: ReadonlySet<string>,
		execution: PositionGapBuyExecutionPort,
	): Promise<PositionGapVenueConditionV1[]> {
		for (const [tokenId, cached] of venueCache) {
			if (cached.expiresAtMs <= now()) venueCache.delete(tokenId);
		}
		return Promise.all(
			snapshot.conditions.map(async (condition) => {
				const settled = await Promise.allSettled(
					condition.tokens
						.filter(
							(token) =>
								candidateTokenIds.has(token.tokenId) ||
								entryTokenIds.has(token.tokenId),
						)
						.map(async (token) => {
							const cacheMs = candidateTokenIds.has(token.tokenId)
								? VENUE_CACHE_MS
								: ENTRY_VENUE_CACHE_MS;
							const cached = venueCache.get(token.tokenId);
							if (
								cached &&
								cached.expiresAtMs > now() &&
								cached.quote.observedAtMs + cacheMs > now()
							) {
								return cached.quote;
							}
							const constraints = await execution.getMarketConstraints(
								token.tokenId,
								"limit",
							);
							const observedAtMs = now();
							const quote = {
								tokenId: token.tokenId,
								bestAsk: null,
								tickSize: constraints.tickSize ?? 0.01,
								minOrderShares: constraints.minShares,
								minOrderUsdc: constraints.minUsdcNotional ?? 0,
								observedAtMs,
							};
							venueCache.set(token.tokenId, {
								expiresAtMs: observedAtMs + cacheMs,
								quote,
							});
							return quote;
						}),
				);
				const quotes = settled.flatMap((entry) =>
					entry.status === "fulfilled" ? [entry.value] : [],
				);
				return {
					conditionId: condition.conditionId,
					status: quotes.length > 0 ? "accepting_orders" : "unknown",
					quotes,
				};
			}),
		);
	}

	async function loadUnmanagedBuyExposure(input: {
		snapshot: TargetBookSnapshotV1;
		runtime: Awaited<ReturnType<PositionGapRuntimeStore["loadPlannerState"]>>;
		localHoldings: PositionGapLocalHoldingsSnapshot;
		planningMode: "live" | "paper";
	}): Promise<PositionGapUnmanagedBuyExposureV1[]> {
		const aliases = new Map(
			input.localHoldings.tokenAliases.map((entry) => [
				`${entry.conditionId}\u0000${entry.sourceTokenId}`,
				entry.canonicalTokenId,
			]),
		);
		const conditionIds = new Set(
			input.snapshot.conditions.map((condition) => condition.conditionId),
		);
		const canonicalToken = (exposure: {
			conditionId: string;
			tokenId: string;
		}): string | null => {
			if (!conditionIds.has(exposure.conditionId)) return null;
			const mapped = aliases.get(
				`${exposure.conditionId}\u0000${exposure.tokenId}`,
			);
			if (!mapped) {
				throw new Error(
					`active BUY exposure token lacked canonical mapping: ${exposure.conditionId}/${exposure.tokenId}`,
				);
			}
			return mapped;
		};
		const accountExposure = await deps.store.loadAccountBuyExposure(deps.scope);
		const managedClientIds = new Set(
			input.runtime.activeBuys.map((entry) => entry.clientOrderId),
		);
		const managedOrderIds = new Set(
			input.runtime.activeBuys.flatMap((entry) =>
				entry.orderId ? [entry.orderId] : [],
			),
		);
		const ledgerOrderIds = new Set(
			accountExposure.flatMap((entry) =>
				entry.orderId ? [entry.orderId] : [],
			),
		);
		const exposures: PositionGapUnmanagedBuyExposureV1[] = [];
		const add = (
			exposure: Pick<
				PositionGapAccountBuyExposure,
				"conditionId" | "tokenId" | "remainingShares"
			>,
			source: PositionGapUnmanagedBuyExposureV1["source"],
		): void => {
			if (
				!Number.isFinite(exposure.remainingShares) ||
				exposure.remainingShares < 0
			) {
				throw new Error(
					`active BUY exposure had invalid remaining shares: ${exposure.conditionId}/${exposure.tokenId}`,
				);
			}
			const tokenId = canonicalToken(exposure);
			if (tokenId === null || exposure.remainingShares <= 0) return;
			exposures.push({
				conditionId: exposure.conditionId,
				tokenId,
				remainingShares: exposure.remainingShares,
				source,
			});
		};
		for (const active of input.runtime.activeBuys) {
			if (
				active.orderId &&
				input.runtime.openBuyOrders.some(
					(order) => order.orderId === active.orderId,
				)
			) {
				continue;
			}
			add(
				{
					conditionId: active.conditionId,
					tokenId: active.tokenId,
					remainingShares: Math.max(0, active.shares - active.filledShares),
				},
				"account_ledger",
			);
		}
		for (const exposure of accountExposure) {
			if (managedClientIds.has(exposure.clientOrderId)) continue;
			add(exposure, "account_ledger");
		}
		const venueModes = new Set<"live" | "paper">([
			input.planningMode,
			...accountExposure.map((entry) => entry.mode),
		]);
		const venueOrders = (
			await Promise.all(
				[...venueModes].map((mode) =>
					deps.executionForMode(mode).listOpenOrders(),
				),
			)
		).flat();
		for (const order of venueOrders) {
			if (order.side !== "BUY") continue;
			if (
				managedOrderIds.has(order.orderId) ||
				ledgerOrderIds.has(order.orderId)
			) {
				continue;
			}
			const conditionId = order.marketId?.replace(
				/^prediction-market:polymarket:/,
				"",
			);
			if (!conditionId || !conditionIds.has(conditionId)) continue;
			if (
				!order.tokenId ||
				order.originalShares === null ||
				order.matchedShares === null ||
				!Number.isFinite(order.originalShares) ||
				!Number.isFinite(order.matchedShares) ||
				order.originalShares < 0 ||
				order.matchedShares < 0 ||
				order.originalShares < order.matchedShares
			) {
				throw new Error(`venue BUY exposure was incomplete: ${order.orderId}`);
			}
			add(
				{
					conditionId,
					tokenId: order.tokenId,
					remainingShares: order.originalShares - order.matchedShares,
				},
				"venue",
			);
		}
		return exposures;
	}

	async function persistAndExecute(input: {
		decidedAtMs: number;
		triggerReasons: readonly string[];
		snapshot: TargetBookSnapshotV1;
		snapshotHash: string;
		budgetUsdc: number;
		walletCashUsdc: number;
		plan: PositionGapBookPlanV1;
		lineage: AlgorithmLineage;
		inputSnapshot: AlgorithmInputSnapshot;
		runFacts: unknown;
		cohortCreations: ReturnType<typeof projectPositionGapCohorts>["creations"];
		cohortReductions: ReturnType<
			typeof projectPositionGapCohorts
		>["reductions"];
		cohortTiming: {
			cohortCount: number;
			loadCohortsMs: number;
			projectionMs: number;
		};
		accountingTransitions: readonly PositionGapAccountingTransition[];
		planningMode: "live" | "paper";
	}): Promise<void> {
		// Fact hydration can take seconds. Re-read the durable row revision before
		// making the plan observable or reserving any capital.
		if (!(await assignmentStillCurrent("before_plan_persist"))) {
			await cancelAll("disabled");
			return;
		}
		const preparedBuys = input.plan.intents.map((intent) => {
			const token = tokenById(input.snapshot, intent.tokenId);
			const condition = input.snapshot.conditions.find(
				(candidate) => candidate.conditionId === intent.conditionId,
			);
			const targetPositionUsdc = condition
				? Number(
						condition.tokens
							.reduce(
								(sum, candidate) =>
									sum + candidate.shares * candidate.averagePrice,
								0,
							)
							.toFixed(2),
					)
				: null;
			const targetTokenCostUsdc = token
				? Number((token.shares * token.averagePrice).toFixed(2))
				: null;
			const actionKey = hashParts([
				"buy",
				input.snapshot.snapshotId,
				intent.cohortId,
				intent.shares.toString(),
				intent.limitPrice.toString(),
			]);
			const clientOrderId = clientOrderIdFor(
				deps.scope.billingAccountId,
				deps.scope.targetId,
				actionKey,
			);
			return {
				actionKey,
				cohortKey: intent.cohortId,
				conditionId: intent.conditionId,
				tokenId: intent.tokenId,
				marketId: marketId(intent.conditionId),
				outcome: String(token?.outcomeIndex ?? "unknown"),
				shares: intent.shares,
				notionalUsdc: intent.notionalUsdc,
				limitPrice: intent.limitPrice,
				clientOrderId,
				targetWallet: deps.targetWallet,
				targetPositionUsdc,
				targetTokenCostUsdc,
				lineage: {
					...input.lineage,
					correlation_id: clientOrderId,
				},
				plannerAction: intent as unknown as Record<string, unknown>,
			};
		});
		const preparedCancels = input.plan.cancellations.map((cancel) => ({
			actionKey: hashParts([
				"cancel",
				input.snapshot.snapshotId,
				cancel.orderId,
				cancel.reason,
			]),
			cohortKey: cancel.cohortId,
			orderId: cancel.orderId,
			reason: cancel.reason,
			plannerAction: cancel as unknown as Record<string, unknown>,
		}));
		const persisted = await deps.store.persistPlan({
			scope: deps.scope,
			triggerReasons: input.triggerReasons,
			snapshot: {
				id: input.snapshot.snapshotId,
				hash: input.snapshotHash,
				asOf: new Date(input.snapshot.updatedAtMs),
				expiresAt: new Date(input.snapshot.expiresAtMs),
				value: input.snapshot as unknown as Record<string, unknown>,
			},
			inputSnapshot: input.inputSnapshot,
			runFacts: (input.runFacts ?? null) as Record<string, unknown> | null,
			plannerVersion: input.lineage.algorithm_version_id,
			budgetUsdc: input.budgetUsdc,
			eligibleNetNavUsdc: input.plan.eligibleNetNavUsdc,
			scale: input.plan.scale,
			walletCashUsdc: input.walletCashUsdc,
			plan: input.plan as unknown as Record<string, unknown>,
			cohortCreations: input.cohortCreations,
			cohortReductions: input.cohortReductions,
			buys: preparedBuys,
			cancellations: preparedCancels,
		});
		if (
			!(await assignmentStillCurrent("after_plan_persist", persisted.runId))
		) {
			await cancelAll("disabled");
			await deps.store.finishRun(
				persisted.runId,
				"halted",
				"assignment_retired",
			);
			return;
		}
		logMarketDecisions(input.plan, input.lineage);
		const tenantLedger = deps.ledger.forTenant({
			billing_account_id: deps.scope.billingAccountId,
			created_by_user_id: deps.scope.createdByUserId,
		});
		if (persisted.buys.length === 0 && persisted.cancellations.length === 0) {
			const reason = input.plan.blockReason ?? "no_feasible_position";
			await tenantLedger.recordDecision({
				target_id: deps.scope.targetId,
				fill_id: `position-gap-v3:run:${persisted.runId}`,
				outcome: "skipped",
				reason,
				intent: positionGapPlanDecisionIntent(
					input.plan,
					input.lineage,
					deps.targetWallet,
				),
				receipt: null,
				decided_at: new Date(input.decidedAtMs),
				lineage: input.lineage,
				input_snapshot: input.inputSnapshot,
			});
			logEvent(
				actorLogger.child(input.lineage),
				EVENT_NAMES.POLY_ALGORITHM_ATTEMPT_COMPLETE,
				{
					reqId: input.lineage.correlation_id,
					outcome: "skipped",
					reason,
					planned_order_count: 0,
					planned_cancellation_count: 0,
				},
				"position-gap algorithm attempt produced no executable action",
			);
		}
		const activeByOrder = new Map(
			(await deps.store.loadPlannerState(deps.scope)).activeBuys.flatMap(
				(action) => (action.orderId ? [[action.orderId, action] as const] : []),
			),
		);
		const accountExposure = await deps.store.loadAccountBuyExposure(deps.scope);
		const modeByClientOrderId = new Map(
			accountExposure.map(
				(entry) => [entry.clientOrderId, entry.mode] as const,
			),
		);

		for (const cancellation of persisted.cancellations) {
			const active = activeByOrder.get(cancellation.orderId);
			if (!active) {
				throw new Error(
					`position-gap cancellation has no active order binding: ${cancellation.orderId}`,
				);
			}
			const mode = modeByClientOrderId.get(active.clientOrderId);
			if (!mode) {
				throw new Error(
					`position-gap cancellation has no durable venue binding: ${active.clientOrderId}`,
				);
			}
			const execution = deps.executionForMode(mode);
			await execution.cancelBuy(cancellation.orderId);
			const observed = await execution.getBuy(cancellation.orderId);
			if ("found" in observed && observed.found.status === "canceled") {
				// The terminal receipt can contain a final provisional partial fill.
				// Persist that quantity into the cohort in the same transaction that
				// releases the order reservation before acknowledging the cancel row.
				await deps.store.markPlacementReceipt(active.id, observed.found);
				await deps.store.markCancelConfirmed(cancellation.id);
				await deps.ledger.markCanceled({
					client_order_id: active.clientOrderId,
					reason: "position_gap_reconciled",
				});
			}
		}

		let halted = false;
		let placedCount = 0;
		let filledCount = 0;
		for (const buy of persisted.buys) {
			if (halted) break;
			if (
				!(await assignmentStillCurrent("before_placement", persisted.runId))
			) {
				await cancelAll("disabled");
				await deps.store.finishRun(
					persisted.runId,
					"halted",
					"assignment_retired",
				);
				return;
			}
			const prepared = preparedBuys.find(
				(candidate) => candidate.actionKey === buy.actionKey,
			);
			if (!prepared) continue;
			const intent = buildPositionGapBuyIntent({
				...prepared,
				targetWallet: deps.targetWallet,
			});
			const decisionBase = {
				target_id: deps.scope.targetId,
				fill_id: `position-gap-v3:${prepared.actionKey}`,
				outcome: "error" as const,
				reason: null as string | null,
				intent: positionGapDecisionIntent(prepared, intent),
				receipt: null as Record<string, unknown> | null,
				decided_at: new Date(input.decidedAtMs),
				lineage: prepared.lineage,
				input_snapshot: input.inputSnapshot,
			};
			const attemptLog = actorLogger.child(prepared.lineage);
			try {
				const placementMode = await tenantLedger.insertPending({
					target_id: deps.scope.targetId,
					fill_id: `position-gap-v3:${prepared.actionKey}`,
					observed_at: new Date(input.snapshot.updatedAtMs),
					intent,
					input_snapshot: input.inputSnapshot,
				});
				if (placementMode !== input.planningMode) {
					throw new Error(
						`execution venue changed during position-gap planning (${input.planningMode} -> ${placementMode})`,
					);
				}
				await deps.store.markLedgered(buy.id);
				await deps.store.markSubmitting(buy.id);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				// No venue call has occurred; releasing this reservation is exact.
				await deps.store.markKnownRejected(buy.id, detail);
				await deps.ledger.markError({
					client_order_id: prepared.clientOrderId,
					error: detail,
				});
				await tenantLedger.recordDecision({
					...decisionBase,
					reason: "pending_insert_failed",
				});
				logEvent(
					attemptLog,
					EVENT_NAMES.POLY_ALGORITHM_ATTEMPT_COMPLETE,
					{
						reqId: prepared.clientOrderId,
						outcome: "error",
						errorCode: "pending_insert_failed",
						reason: "pending_insert_failed",
						client_order_id: prepared.clientOrderId,
					},
					"position-gap algorithm attempt failed before placement",
				);
				continue;
			}
			if (
				!(await assignmentStillCurrent("placement_dispatch", persisted.runId))
			) {
				const detail = "assignment retired before venue dispatch";
				await deps.store.markKnownRejected(buy.id, detail);
				await deps.ledger.markError({
					client_order_id: prepared.clientOrderId,
					error: detail,
				});
				await tenantLedger.recordDecision({
					...decisionBase,
					reason: "assignment_retired",
				});
				logEvent(
					attemptLog,
					EVENT_NAMES.POLY_ALGORITHM_ATTEMPT_COMPLETE,
					{
						reqId: prepared.clientOrderId,
						outcome: "error",
						errorCode: "assignment_retired",
						reason: "assignment_retired",
						client_order_id: prepared.clientOrderId,
					},
					"position-gap algorithm attempt retired before placement",
				);
				await cancelAll("disabled");
				await deps.store.finishRun(
					persisted.runId,
					"halted",
					"assignment_retired",
				);
				return;
			}
			try {
				const receipt = await deps
					.executionForMode(input.planningMode)
					.placeBuy(intent);
				await deps.store.markPlacementReceipt(buy.id, receipt);
				placedCount += 1;
				if (receipt.status === "filled" || receipt.status === "partial") {
					filledCount += 1;
				}
				await deps.ledger.markOrderId({
					client_order_id: prepared.clientOrderId,
					receipt,
				});
				await tenantLedger.recordDecision({
					...decisionBase,
					outcome: "placed",
					reason: "allocated",
					receipt: {
						order_id: receipt.order_id,
						client_order_id: receipt.client_order_id,
						status: receipt.status,
						filled_size_usdc: receipt.filled_size_usdc,
						submitted_at: receipt.submitted_at,
					},
				});
				logEvent(
					attemptLog,
					EVENT_NAMES.POLY_ALGORITHM_ATTEMPT_COMPLETE,
					{
						reqId: prepared.clientOrderId,
						outcome: "placed",
						reason: "allocated",
						client_order_id: prepared.clientOrderId,
						order_id: receipt.order_id,
						order_status: receipt.status,
						size_usdc: intent.size_usdc,
						limit_price: intent.limit_price,
					},
					"position-gap algorithm attempt placed",
				);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				if (knownNoOrder(error)) {
					await deps.store.markKnownRejected(buy.id, detail);
					await deps.ledger.markError({
						client_order_id: prepared.clientOrderId,
						error: detail,
					});
					await tenantLedger.recordDecision({
						...decisionBase,
						reason: "placement_failed",
					});
				} else {
					await deps.store.markAmbiguous(buy.id, detail);
					await tenantLedger.recordDecision({
						...decisionBase,
						reason: "placement_ambiguous",
					});
					halted = true;
				}
				logEvent(
					attemptLog,
					EVENT_NAMES.POLY_ALGORITHM_ATTEMPT_COMPLETE,
					{
						reqId: prepared.clientOrderId,
						outcome: "error",
						errorCode: knownNoOrder(error)
							? "placement_failed"
							: "placement_ambiguous",
						reason: knownNoOrder(error)
							? "placement_failed"
							: "placement_ambiguous",
						client_order_id: prepared.clientOrderId,
					},
					"position-gap algorithm attempt failed",
				);
			}
		}
		if (!halted) {
			if (
				!(await assignmentStillCurrent("before_run_complete", persisted.runId))
			) {
				await cancelAll("disabled");
				await deps.store.finishRun(
					persisted.runId,
					"halted",
					"assignment_retired",
				);
				return;
			}
			const outcome =
				input.plan.intents.length === 0 && input.plan.cancellations.length === 0
					? "skipped"
					: "completed";
			await deps.store.finishRun(persisted.runId, outcome);
			const activeReservations = await deps.store.activeReservationTotals(
				deps.scope,
			);
			actorLogger.info(
				{
					event: "poly.position_gap.v3.reconciled",
					billing_account_id: deps.scope.billingAccountId,
					target_wallet: deps.targetWallet,
					target_id: deps.scope.targetId,
					run_id: persisted.runId,
					...input.lineage,
					// task.1791071031: true when this run reused an existing snapshot row.
					input_snapshot_reused: persisted.inputSnapshotReused,
					trigger_reasons: input.triggerReasons,
					fill_accounting_transitions: input.accountingTransitions,
					outcome,
					cohort_count: input.cohortTiming.cohortCount,
					load_cohorts_ms: input.cohortTiming.loadCohortsMs,
					projection_ms: input.cohortTiming.projectionMs,
					snapshot_id: input.snapshot.snapshotId,
					snapshot_as_of: input.snapshot.updatedAtMs,
					eligible_net_nav_usdc: input.plan.eligibleNetNavUsdc,
					target_complete_set_value_usdc: input.plan.targetCompleteSetValueUsdc,
					target_cash_pusd_usdc: input.plan.targetCashPusdUsdc,
					target_cash_usdc_e_usdc: input.plan.targetCashUsdcEUsdc,
					target_cash_usdc: input.plan.targetCashUsdc,
					target_total_wealth_usdc: input.plan.targetTotalWealthUsdc,
					target_cash_observed_block: input.plan.targetCashObservedBlock,
					scale: input.plan.scale,
					sleeve_budget_usdc: input.budgetUsdc,
					wallet_cash_usdc: input.walletCashUsdc,
					active_reservation_budget_usdc: activeReservations.budgetUsdc,
					existing_reserved_usdc: input.plan.existingReservedUsdc,
					new_reserved_usdc: input.plan.newReservedUsdc,
					confirmed_buy_notional_cash_headroom_usdc:
						input.plan.confirmedBuyNotionalCashHeadroomUsdc,
					confirmed_allocation_headroom_usdc:
						input.plan.confirmedAllocationHeadroomUsdc,
					remaining_buy_notional_cash_headroom_usdc:
						input.plan.remainingBuyNotionalCashHeadroomUsdc,
					minimum_feasible_sleeve_usdc: input.plan.minimumFeasibleSleeveUsdc,
					planned_intents: input.plan.intents.length,
					planned_cancellations: input.plan.cancellations.length,
					intent_details: input.plan.intents.slice(0, 8).map((intent) => {
						const diagnostic = input.plan.diagnostics.find(
							(row) =>
								row.conditionId === intent.conditionId &&
								row.tokenId === intent.tokenId &&
								row.cohortId === intent.cohortId,
						);
						return {
							condition_id: intent.conditionId,
							token_id: intent.tokenId,
							cohort_kind: intent.cohortKind,
							target_weight: diagnostic?.targetWeight,
							desired_shares: intent.desiredShares,
							held_shares: intent.heldShares,
							open_shares: intent.openShares,
							gap_shares: intent.gapShares,
							floor_usdc: intent.floorNotionalUsdc,
							limit_price: intent.limitPrice,
							target_vwap: intent.targetVwap,
							notional_usdc: intent.notionalUsdc,
						};
					}),
					decision_details: input.plan.diagnostics.slice(0, 16).map((row) => ({
						condition_id: row.conditionId,
						token_id: row.tokenId,
						reason: row.reason,
						target_weight: row.targetWeight,
						desired_shares: row.desiredShares,
						held_shares: row.heldShares,
						open_shares: row.openShares,
						gap_shares: row.gapShares,
						floor_usdc: row.floorNotionalUsdc,
						minimum_sleeve_usdc: row.minimumSleeveUsdc,
						limit_price: row.limitPrice,
						target_vwap: row.targetVwap,
					})),
					placed_count: placedCount,
					filled_count: filledCount,
				},
				"position-gap v3 reconciliation completed",
			);
		}
	}

	async function cancelAll(
		reason:
			| "disabled"
			| "invalid_budget_group"
			| "invalid_ratio"
			| "stale_snapshot",
	): Promise<void> {
		const runtime = await deps.store.loadPlannerState(deps.scope);
		const unresolvedPlacements: string[] = [];
		for (const action of runtime.activeBuys) {
			if (
				!action.orderId &&
				(action.status === "reserved" || action.status === "ledgered")
			) {
				await deps.store.markKnownRejected(action.id, `runtime_${reason}`);
				await deps.ledger.markError({
					client_order_id: action.clientOrderId,
					error: `runtime_${reason}`,
				});
			}
			if (
				!action.orderId &&
				(action.status === "submitting" || action.status === "ambiguous")
			) {
				unresolvedPlacements.push(`${action.status} action ${action.id}`);
			}
		}
		const orders = runtime.openBuyOrders;
		if (orders.length === 0) {
			if (unresolvedPlacements.length > 0) {
				throw new Error(
					`cannot safely stop position-gap with unresolved ${unresolvedPlacements.join("; ")}`,
				);
			}
			return;
		}
		const snapshot = lastSnapshot ?? (await recoverLastSnapshot());
		if (!snapshot) {
			throw new Error(
				"cannot audit safety cancellation without prior snapshot",
			);
		}
		lastSnapshot = snapshot;
		const cancellations: PositionGapPreparedCancel[] = orders.map((order) => ({
			actionKey: hashParts([
				"safety-cancel",
				snapshot.snapshotId,
				order.orderId,
				reason,
			]),
			cohortKey: order.cohortId,
			orderId: order.orderId,
			reason: "runtime_safety",
			plannerAction: {
				orderId: order.orderId,
				conditionId: order.conditionId,
				tokenId: order.tokenId,
				cohortId: order.cohortId,
				reason: "runtime_safety",
				reservedUsdc: order.reservedUsdc,
				safetyReason: reason,
			},
		}));
		const planningMode = await deps.getExecutionMode();
		const walletCashUsdc = await deps.getWalletCashUsdc(planningMode);
		// story.5035: no budget exists; the run row records wallet cash instead.
		const safetyBudgetUsdc = Math.max(walletCashUsdc, 0.00000001);
		const plan = blockedSafetyPlan(
			snapshot,
			orders,
			reason,
			safetyBudgetUsdc,
			walletCashUsdc,
		);
		const safetyCanonicalInput = {
			reason,
			snapshot,
			wallet_cash_usdc: walletCashUsdc,
			budget_usdc: safetyBudgetUsdc,
			orders,
		};
		const safetyInputSnapshot = {
			algorithm_id: POSITION_GAP_DEFINITION.algorithmId,
			input_contract_version: "position-gap-runtime-safety-v2",
			canonical_input: safetyCanonicalInput,
			quality: { validation: "validated", source: "runtime_safety" },
			input_snapshot_id: hashCanonical({
				algorithm_id: POSITION_GAP_DEFINITION.algorithmId,
				input_contract_version: "position-gap-runtime-safety-v2",
				canonical_input: safetyCanonicalInput,
			}),
		};
		const persisted = await deps.store.persistPlan({
			scope: deps.scope,
			triggerReasons: [reason],
			snapshot: {
				id: snapshot.snapshotId,
				hash: hashJson(snapshot),
				asOf: new Date(snapshot.updatedAtMs),
				expiresAt: new Date(snapshot.expiresAtMs),
				value: snapshot as unknown as Record<string, unknown>,
			},
			inputSnapshot: safetyInputSnapshot,
			plannerVersion: POSITION_GAP_DEFINITION.codeVersion,
			budgetUsdc: safetyBudgetUsdc,
			eligibleNetNavUsdc: 0,
			scale: 0,
			walletCashUsdc,
			plan: plan as unknown as Record<string, unknown>,
			cohortCreations: [],
			cohortReductions: [],
			buys: [],
			cancellations,
		});
		const activeByOrder = new Map(
			runtime.activeBuys.flatMap((action) =>
				action.orderId ? [[action.orderId, action] as const] : [],
			),
		);
		const accountExposure = await deps.store.loadAccountBuyExposure(deps.scope);
		const modeByClientOrderId = new Map(
			accountExposure.map(
				(entry) => [entry.clientOrderId, entry.mode] as const,
			),
		);
		const cancellationFailures: string[] = [];
		for (const cancellation of persisted.cancellations) {
			const active = activeByOrder.get(cancellation.orderId);
			try {
				if (!active) {
					throw new Error(
						`position-gap safety cancellation has no active order binding: ${cancellation.orderId}`,
					);
				}
				const mode = modeByClientOrderId.get(active.clientOrderId);
				if (!mode) {
					throw new Error(
						`position-gap safety cancellation has no durable venue binding: ${active.clientOrderId}`,
					);
				}
				await requireConfirmedSafetyCancellation({
					execution: deps.executionForMode(mode),
					store: deps.store,
					ledger: deps.ledger,
					cancellation,
					...(active ? { active } : {}),
				});
			} catch (error) {
				cancellationFailures.push(
					`${cancellation.orderId}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		if (cancellationFailures.length > 0 || unresolvedPlacements.length > 0) {
			throw new Error(
				[
					...(cancellationFailures.length > 0
						? [
								`position-gap safety cancellation failed for ${cancellationFailures.join("; ")}`,
							]
						: []),
					...(unresolvedPlacements.length > 0
						? [
								`cannot safely stop position-gap with unresolved ${unresolvedPlacements.join("; ")}`,
							]
						: []),
				].join("; "),
			);
		}
		await deps.store.finishRun(persisted.runId, "halted", reason);
	}
}

export function buildPositionGapBuyIntent(input: {
	marketId: string;
	outcome: string;
	notionalUsdc: number;
	limitPrice: number;
	clientOrderId: string;
	tokenId: string;
	conditionId: string;
	cohortKey: string;
	targetWallet: string;
	lineage: AlgorithmLineage;
}): OrderIntent & { side: "BUY" } {
	return {
		provider: "polymarket",
		market_id: input.marketId,
		outcome: input.outcome,
		side: "BUY",
		size_usdc: input.notionalUsdc,
		limit_price: input.limitPrice,
		client_order_id: input.clientOrderId,
		attributes: {
			token_id: input.tokenId,
			condition_id: input.conditionId,
			target_wallet: input.targetWallet.toLowerCase(),
			orderType: "GTC",
			placement: "limit",
			position_gap_version: "3",
			position_gap_cohort_key: input.cohortKey,
			...input.lineage,
		},
	};
}

function positionGapDecisionIntent(
	prepared: {
		conditionId: string;
		tokenId: string;
		outcome: string;
		notionalUsdc: number;
		limitPrice: number;
		clientOrderId: string;
		cohortKey: string;
		targetWallet: string;
		targetPositionUsdc: number | null;
		targetTokenCostUsdc: number | null;
		lineage: AlgorithmLineage;
	},
	intent: OrderIntent,
): Record<string, unknown> {
	return {
		market_id: intent.market_id,
		condition_id: prepared.conditionId,
		token_id: prepared.tokenId,
		outcome: prepared.outcome,
		side: "BUY",
		size_usdc: prepared.notionalUsdc,
		limit_price: prepared.limitPrice,
		client_order_id: prepared.clientOrderId,
		position_branch: "position_gap",
		position_gap_cohort_key: prepared.cohortKey,
		target_wallet: prepared.targetWallet.toLowerCase(),
		target_position_usdc: prepared.targetPositionUsdc,
		target_token_cost_usdc: prepared.targetTokenCostUsdc,
		...prepared.lineage,
	};
}

function positionGapPlanDecisionIntent(
	plan: PositionGapBookPlanV1,
	lineage: AlgorithmLineage,
	targetWallet: string,
): Record<string, unknown> {
	return {
		market_id: null,
		condition_id: null,
		token_id: null,
		outcome: null,
		side: null,
		size_usdc: null,
		limit_price: null,
		position_branch: "position_gap",
		position_gap_version: "3",
		target_wallet: targetWallet.toLowerCase(),
		plan_status: plan.status,
		block_reason: plan.blockReason,
		target_total_wealth_usdc: plan.targetTotalWealthUsdc,
		target_complete_set_value_usdc: plan.targetCompleteSetValueUsdc,
		target_cash_pusd_usdc: plan.targetCashPusdUsdc,
		target_cash_usdc_e_usdc: plan.targetCashUsdcEUsdc,
		eligible_net_nav_usdc: plan.eligibleNetNavUsdc,
		sleeve_budget_usdc: plan.sleeveBudgetUsdc,
		minimum_feasible_sleeve_usdc: plan.minimumFeasibleSleeveUsdc,
		ratio: plan.scale,
		planned_order_count: plan.intents.length,
		planned_cancellation_count: plan.cancellations.length,
		entered_market_count: plan.entries.length,
		...lineage,
	};
}

function conditionIdFromFill(fill: Fill): string | null {
	for (const value of [
		fill.attributes?.condition_id,
		fill.attributes?.conditionId,
	]) {
		if (typeof value === "string" && value.length > 0)
			return value.toLowerCase();
	}
	const normalized = fill.market_id.replace(
		/^prediction-market:polymarket:/,
		"",
	);
	return normalized.length > 0 ? normalized.toLowerCase() : null;
}

function tokenIdFromFill(fill: Fill): string | null {
	for (const value of [
		fill.attributes?.asset,
		fill.attributes?.token_id,
		fill.attributes?.tokenId,
	]) {
		if (typeof value === "string" && value.length > 0) return value;
	}
	return null;
}

function toTargetActivity(fill: Fill): PositionGapTargetActivity[] {
	const conditionId = conditionIdFromFill(fill);
	const tokenId = tokenIdFromFill(fill);
	if (!conditionId || !tokenId || fill.price <= 0) return [];
	return [
		{
			fillId: fill.fill_id,
			side: fill.side,
			conditionId,
			tokenId,
			marketId: fill.market_id,
			outcome: fill.outcome,
			shares: fill.size_usdc / fill.price,
			price: fill.price,
			observedAtMs: Date.parse(fill.observed_at),
		},
	];
}

function toCohortLeg(
	snapshot: TargetBookSnapshotV1,
	leg: PositionGapTargetLegV1,
) {
	const token = tokenById(snapshot, leg.tokenId);
	return {
		conditionId: leg.conditionId,
		tokenId: leg.tokenId,
		marketId: marketId(leg.conditionId),
		outcome: String(token?.outcomeIndex ?? "unknown"),
		shares: leg.shares,
		marketKey: leg.marketKey,
	};
}

function tokenById(snapshot: TargetBookSnapshotV1, tokenId: string) {
	for (const condition of snapshot.conditions) {
		for (const token of condition.tokens) {
			if (token.tokenId === tokenId) return token;
		}
	}
	return null;
}

function marketId(conditionId: string): string {
	return `prediction-market:polymarket:${conditionId}`;
}

function validateTargetCash(
	cash: PositionGapTargetCashSnapshot,
	expectedBlock: number,
): PositionGapTargetCashSnapshot {
	if (
		!Number.isFinite(cash.pusdUsdc) ||
		cash.pusdUsdc < 0 ||
		!Number.isFinite(cash.usdcEUsdc) ||
		cash.usdcEUsdc < 0 ||
		!Number.isSafeInteger(cash.observedBlock) ||
		cash.observedBlock !== expectedBlock
	) {
		throw new Error(
			"target cash proof was incomplete or source-block mismatched",
		);
	}
	return cash;
}

function validateLocalHoldings(
	snapshot: TargetBookSnapshotV1,
	local: PositionGapLocalHoldingsSnapshot,
): PositionGapHoldingV1[] {
	if (!Number.isSafeInteger(local.observedBlock) || local.observedBlock <= 0) {
		throw new Error("authoritative local holding block was invalid");
	}
	const expected = new Set(
		snapshot.conditions.flatMap((condition) =>
			condition.tokens.map(
				(token) => `${condition.conditionId}\u0000${token.tokenId}`,
			),
		),
	);
	const actual = new Set<string>();
	for (const holding of local.holdings) {
		const holdingKey = `${holding.conditionId}\u0000${holding.tokenId}`;
		if (
			!expected.has(holdingKey) ||
			actual.has(holdingKey) ||
			!Number.isFinite(holding.shares) ||
			holding.shares < 0
		) {
			throw new Error("authoritative local holding tuple was malformed");
		}
		actual.add(holdingKey);
	}
	if (actual.size !== expected.size) {
		throw new Error("authoritative local holding tuple was incomplete");
	}
	const aliasKeys = new Set<string>();
	for (const alias of local.tokenAliases) {
		const canonicalKey = `${alias.conditionId}\u0000${alias.canonicalTokenId}`;
		const aliasKey = `${alias.conditionId}\u0000${alias.sourceTokenId}`;
		if (
			!expected.has(canonicalKey) ||
			alias.sourceTokenId.length === 0 ||
			aliasKeys.has(aliasKey)
		) {
			throw new Error("authoritative local holding alias map was malformed");
		}
		aliasKeys.add(aliasKey);
	}
	for (const expectedKey of expected) {
		if (!aliasKeys.has(expectedKey)) {
			throw new Error("authoritative local holding alias map was incomplete");
		}
	}
	return [...local.holdings];
}

function finiteNonnegative(value: number | undefined): number {
	return Number.isFinite(value) && (value ?? -1) >= 0 ? (value as number) : 0;
}

function hashJson(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function hashParts(parts: readonly string[]): string {
	return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

function buyNotionalForCollateral(atomic: bigint): number {
	if (atomic <= 0n) return 0;
	let low = 0;
	let high = Number(atomic) / 1_000_000;
	for (let index = 0; index < 60; index += 1) {
		const middle = (low + high) / 2;
		if (requiredBuyCollateralAtomic(middle) <= atomic) low = middle;
		else high = middle;
	}
	return Math.floor(low * 1_000_000) / 1_000_000;
}

export function knownNoOrder(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (
		error.name === "PolyTradeExecutorError" &&
		(error as Error & { code?: string }).code === "not_authorized"
	)
		return true;
	if (error instanceof ClobRejectionError || isStructuredClobRejection(error))
		return true;
	return (error as Error & { code?: string }).code === BELOW_MARKET_MIN_CODE;
}

export async function requireConfirmedSafetyCancellation(input: {
	execution: Pick<PositionGapBuyExecutionPort, "cancelBuy" | "getBuy">;
	store: Pick<
		PositionGapRuntimeStore,
		"markCancelConfirmed" | "markPlacementReceipt"
	>;
	ledger: Pick<OrderLedger, "markCanceled" | "markOrderId">;
	cancellation: { id: string; orderId: string };
	active?: PositionGapActiveBuy;
}): Promise<void> {
	await input.execution.cancelBuy(input.cancellation.orderId);
	const observed = await input.execution.getBuy(input.cancellation.orderId);
	if ("found" in observed && observed.found.status === "canceled") {
		if (input.active) {
			await input.store.markPlacementReceipt(input.active.id, observed.found);
		}
		await input.store.markCancelConfirmed(input.cancellation.id);
		if (input.active) {
			await input.ledger.markCanceled({
				client_order_id: input.active.clientOrderId,
				reason: "position_gap_runtime_safety",
			});
		}
		return;
	}
	if ("found" in observed && observed.found.status === "filled") {
		if (input.active) {
			await input.store.markPlacementReceipt(input.active.id, observed.found);
			await input.ledger.markOrderId({
				client_order_id: input.active.clientOrderId,
				receipt: observed.found,
			});
		}
		return;
	}
	throw new Error(
		`position-gap safety cancellation unconfirmed for ${input.cancellation.orderId}`,
	);
}

/**
 * Treat durable cohort acquisitions and unverified terminal fills as fail-closed
 * lower bounds while chain balance reads lag. `max` avoids double counting once
 * Polygon catches up. The filled-cost reservation still protects global sleeve
 * headroom; this quantity floor prevents a same-token duplicate after a budget
 * increase.
 */
export function floorPositionGapHoldingsAtAcquiredShares(input: {
	holdings: readonly PositionGapHoldingV1[];
	cohorts: readonly PositionGapPriceCohortV1[];
	provisionalFilledHoldings?: readonly PositionGapHoldingV1[];
}): PositionGapHoldingV1[] {
	const acquiredByToken = new Map<string, number>();
	for (const cohort of input.cohorts) {
		const holdingKey = `${cohort.conditionId}\u0000${cohort.tokenId}`;
		acquiredByToken.set(
			holdingKey,
			(acquiredByToken.get(holdingKey) ?? 0) +
				finiteNonnegative(cohort.acquiredMirrorShares),
		);
	}
	const provisionalByToken = new Map<string, number>();
	for (const holding of input.provisionalFilledHoldings ?? []) {
		const holdingKey = `${holding.conditionId}\u0000${holding.tokenId}`;
		provisionalByToken.set(
			holdingKey,
			(provisionalByToken.get(holdingKey) ?? 0) +
				finiteNonnegative(holding.shares),
		);
	}
	return input.holdings.map((holding) => ({
		...holding,
		shares: Math.max(
			finiteNonnegative(holding.shares),
			acquiredByToken.get(`${holding.conditionId}\u0000${holding.tokenId}`) ??
				0,
			provisionalByToken.get(
				`${holding.conditionId}\u0000${holding.tokenId}`,
			) ?? 0,
		),
	}));
}

function blockedSafetyPlan(
	snapshot: TargetBookSnapshotV1,
	orders: readonly {
		orderId: string;
		conditionId: string;
		tokenId: string;
		cohortId: string;
		reservedUsdc: number;
	}[],
	reason:
		| "disabled"
		| "invalid_budget_group"
		| "invalid_ratio"
		| "stale_snapshot",
	sleeveBudgetUsdc: number,
	walletCashUsdc: number,
): PositionGapBookPlanV1 {
	return {
		version: 1,
		status: "blocked",
		blockReason:
			reason === "stale_snapshot" ? "stale_snapshot" : "invalid_input",
		snapshotId: snapshot.snapshotId,
		targetWallet: snapshot.targetWallet,
		eligibleNetNavUsdc: 0,
		targetCompleteSetValueUsdc: 0,
		targetCashPusdUsdc: 0,
		targetCashUsdcEUsdc: 0,
		targetCashUsdc: 0,
		targetTotalWealthUsdc: 0,
		targetCashObservedBlock: 0,
		scale: 0,
		sleeveBudgetUsdc,
		existingReservedUsdc: orders.reduce(
			(sum, order) => sum + order.reservedUsdc,
			0,
		),
		newReservedUsdc: 0,
		actualWalletCashUsdc: walletCashUsdc,
		confirmedBuyNotionalCashHeadroomUsdc: 0,
		confirmedAllocationHeadroomUsdc: 0,
		remainingBuyNotionalCashHeadroomUsdc: 0,
		intents: [],
		cancellations: orders.map((order) => ({
			...order,
			reason: "target_reduced",
		})),
		lockedOverweights: [],
		diagnostics: [],
		markets: [],
		entries: [],
		minimumFeasibleSleeveUsdc: null,
	};
}

/**
 * Tokens whose cohort rows a reconcile must load (story.5174): the target book
 * (creation dedupe, allowance sums, reductions, holdings floor) plus tokens with
 * an owned open BUY or active action (planner-visible pairs). Everything else
 * is retired history the planner cannot observe.
 */
export function positionGapCohortTokenIds(input: {
	snapshot: TargetBookSnapshotV1;
	openBuyOrders: readonly { tokenId: string }[];
	activeBuys: readonly { tokenId: string }[];
}): string[] {
	const tokenIds = new Set<string>();
	for (const condition of input.snapshot.conditions) {
		for (const token of condition.tokens) tokenIds.add(token.tokenId);
	}
	for (const order of input.openBuyOrders) tokenIds.add(order.tokenId);
	for (const buy of input.activeBuys) tokenIds.add(buy.tokenId);
	return [...tokenIds].sort();
}

/**
 * Cohorts the pure planner can observe: exactly the (condition, token) pairs of
 * the target book plus pairs with an owned open BUY (`knownCohortKeys`).
 * Order-preserving, so planner output is byte-identical to the unfiltered input.
 */
export function selectPlannerRelevantCohorts<
	T extends { conditionId: string; tokenId: string },
>(input: {
	snapshot: TargetBookSnapshotV1;
	openBuyOrders: readonly { conditionId: string; tokenId: string }[];
	cohorts: readonly T[];
}): readonly T[] {
	const pairKey = (conditionId: string, tokenId: string) =>
		`${conditionId}\u0000${tokenId}`;
	const relevant = new Set<string>();
	for (const condition of input.snapshot.conditions) {
		for (const token of condition.tokens) {
			relevant.add(pairKey(condition.conditionId, token.tokenId));
		}
	}
	for (const order of input.openBuyOrders) {
		relevant.add(pairKey(order.conditionId, order.tokenId));
	}
	return input.cohorts.filter((cohort) =>
		relevant.has(pairKey(cohort.conditionId, cohort.tokenId)),
	);
}

export function selectPositionGapVenueCandidates(input: {
	snapshot: TargetBookSnapshotV1;
	cohorts: readonly {
		tokenId: string;
		allowedMirrorShares: number;
		benchmarkTargetVwap: number;
	}[];
	holdings: readonly PositionGapHoldingV1[];
	openOrders: readonly { tokenId: string; remainingShares: number }[];
	perOrderHeadroomUsdc: number;
}): ReadonlySet<string> {
	const byToken = new Map<
		string,
		{ allowed: number; priceCap: number; held: number; open: number }
	>();
	for (const cohort of input.cohorts) {
		const current = byToken.get(cohort.tokenId) ?? {
			allowed: 0,
			priceCap: 0,
			held: 0,
			open: 0,
		};
		current.allowed += cohort.allowedMirrorShares;
		current.priceCap = Math.max(current.priceCap, cohort.benchmarkTargetVwap);
		byToken.set(cohort.tokenId, current);
	}
	// story.5035 GROSS_LEGS: holdings are never netted across a condition.
	const grossHoldings = new Map<string, number>();
	for (const holding of input.holdings) {
		grossHoldings.set(
			holding.tokenId,
			(grossHoldings.get(holding.tokenId) ?? 0) + holding.shares,
		);
	}
	for (const [tokenId, shares] of grossHoldings) {
		const current = byToken.get(tokenId);
		if (current) current.held += shares;
	}
	for (const order of input.openOrders) {
		const current = byToken.get(order.tokenId);
		if (current) current.open += order.remainingShares;
	}
	return new Set(
		[...byToken.entries()]
			.map(([tokenId, value]) => ({
				tokenId,
				gapShares: Math.max(0, value.allowed - value.held - value.open),
				theoreticalNotional:
					Math.max(0, value.allowed - value.held - value.open) * value.priceCap,
			}))
			.filter((entry) => entry.gapShares > 0 && input.perOrderHeadroomUsdc > 0)
			.sort(
				(left, right) =>
					right.gapShares - left.gapShares ||
					right.theoreticalNotional - left.theoreticalNotional ||
					left.tokenId.localeCompare(right.tokenId),
			)
			.slice(0, MAX_VENUE_CANDIDATES)
			.map((entry) => entry.tokenId),
	);
}
