// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker-runtime`
 * Purpose: Compose the `poly.market-maker.two-sided` decision for one market
 *   (task.1791071054): read the facts feed and the tenant's market exposure,
 *   assemble one complete planner snapshot, evaluate it through the registry
 *   and hand the quote session a venue-blind decision.
 * Scope: Runtime composition behind injected ports. The planner stays pure in
 *   `./market-maker/`; this module reads, caches and translates.
 * Invariants:
 *   - REGISTRY_IS_THE_ONLY_PLANNER_SEAM — evaluation goes through
 *     `evaluateAlgorithm(ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"])`.
 *   - UNKNOWN_IS_UNAVAILABLE — a missing feed snapshot, token fact or account
 *     read reaches the planner as null and blocks; nothing is defaulted.
 *   - ACCOUNT_READ_OFF_THE_DECISION (task.1791071087, maker-ledger-lane
 *     decision 1) — `decide` and `frameCancels` never await a database read:
 *     they plan on the latest market-exposure read in memory. The read runs
 *     only through `refreshAccount`, which the quote session calls on its
 *     15 s timer off the serial drain (concurrent calls join one read). A
 *     failed read keeps the last one; the planner blocks once it is older
 *     than 60 s, and before the first read lands the account is unknown, so
 *     the planner blocks (the session admits the market only after it).
 *   - OWN_FILLS_OVERLAID — the session's own fills not yet in the cached read
 *     are added to its holdings on every decision (`withSessionFills`), so
 *     the inventory cap, the market cap and the version-1 realized-leg cap
 *     see a fill before the ledger read does.
 *   - STALE_FACT_NAMED — a `stale_facts` decision's detail names the input
 *     and its age per token at decision time.
 *   - PLANNER_DIGEST_ON_EVERY_DECISION — every decision record carries the
 *     build-time git tree hash of `./market-maker/`.
 *   - SIGNATURE_IS_THE_PLAN — the write-on-change signature covers version,
 *     status, reason, detail and the desired quotes, never clocks or orderIds.
 * Side-effects: IO through the injected account reader only.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-04409ecf
 * @public
 */

import type {
	FillAccountingPending,
	LedgerMode,
	MakerExposureSnapshot,
	MarketExposureRow,
	OpenOrderRow,
	QuoteDecision,
	QuoteDecisionInput,
	QuoteFrameInput,
} from "@/features/trading";
// Direct module import: the pure overlay without the barrel's DB-backed ledger.
import {
	withSessionFillSnapshot,
	withSessionFills,
} from "@/features/trading/quote-session";
import {
	ALGORITHM_DEFINITIONS,
	evaluateAlgorithm,
	hashCanonical,
} from "../../registry";
import {
	MARKET_MAKER_STALE_AFTER_MS,
	type MarketMakerAccountFacts,
	type MarketMakerConfig,
	type MarketMakerGameState,
	type MarketMakerInput,
	type MarketMakerPlan,
	type MarketMakerTokenFacts,
	marketMakerGameStateKey,
	planTwoSidedQuotes,
} from "../planner/plan";
import {
	MARKET_MAKER_STALE_CHECK_VERSION,
	staleOwnedBids,
} from "../planner/stale-bids";

/** The market facts the feed supplies, in the planner's own types. */
export interface MarketMakerMarketFacts {
	readonly conditionId: string;
	/** `[outcome A, outcome B]`, same order as the assignment's tokens. */
	readonly tokens: readonly MarketMakerTokenFacts[];
	readonly game: MarketMakerGameState | null;
}

/**
 * Port: book, token-metadata and game-state facts for one market. The
 * provider-side adapter over the market-data stream (task.1791071064) maps its
 * frames into these planner types; nothing else crosses this seam.
 */
export interface MarketMakerFactsFeed {
	/** Latest facts, or null before the first frame. */
	current(): MarketMakerMarketFacts | null;
	/** Fires on a book frame for either token, a metadata or a game-state change. */
	subscribe(onChange: (observedAtMs: number) => void): () => void;
	/** Optional: the stream's reason per token when its book is unavailable. */
	bookQuality?(): Readonly<Record<string, string | null>>;
	stop(): void;
}

export interface MarketMakerAssignment {
	readonly assignmentId: string;
	readonly billingAccountId: string;
	readonly createdByUserId: string;
	readonly conditionId: string;
	readonly tokens: readonly { tokenId: string; outcome: string }[];
	readonly config: MarketMakerConfig;
	/** Preserved from discovery/universe read so condition-only game reads retain period-gating semantics. */
	readonly requiresLivePeriod?: boolean;
}

export interface MarketMakerDeciderDeps {
	readonly assignment: MarketMakerAssignment;
	/** Ledger `target_id` of this family's rows in the market. */
	readonly targetId: string;
	readonly implementationRevision: string;
	readonly plannerDigest: string;
	readonly facts: MarketMakerFactsFeed;
	readonly readMarketExposure: (
		orderIds?: readonly string[],
	) => Promise<readonly MarketExposureRow[] | MakerExposureSnapshot>;
	readonly requireRecoverySnapshot?: boolean;
	readonly executionMode?: LedgerMode;
	readonly initialLastFillAtByToken?: Readonly<Record<string, number>>;
	readonly onFillObserved?: (tokenId: string, observedAtMs: number) => void;
	readonly now: () => number;
}

const DEFINITION = ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"];

/** Split exposure rows into this family's holdings and other algorithms' rows. */
export function marketMakerAccountFacts(
	rows: readonly MarketExposureRow[],
	ownTargetId: string,
	observedAtMs: number,
): MarketMakerAccountFacts {
	const holdings = rows
		.filter(
			(row) =>
				row.target_id === ownTargetId &&
				row.token_id !== null &&
				row.executed_shares > 0,
		)
		.map((row) => ({
			tokenId: row.token_id as string,
			shares: row.executed_shares,
			costUsdc: row.executed_usdc,
		}))
		.sort((a, b) =>
			a.tokenId < b.tokenId ? -1 : a.tokenId > b.tokenId ? 1 : 0,
		);
	const foreignExposure = rows
		.filter((row) => row.target_id !== ownTargetId)
		.map((row) => ({
			tokenId: row.token_id,
			algorithmId: row.algorithm_id,
			kind:
				row.open_orders > 0 ? ("open_order" as const) : ("position" as const),
		}))
		.sort((a, b) =>
			`${a.tokenId}:${a.algorithmId}:${a.kind}` <
			`${b.tokenId}:${b.algorithmId}:${b.kind}`
				? -1
				: 1,
		);
	return { holdings, foreignExposure, observedAtMs };
}

/**
 * The planner's detail, plus each input's age (ms) when a fact is stale:
 * `book age_ms=6100/1100 stale_after_ms=5000` (tokens in assignment order).
 */
export function marketMakerDecisionDetail(
	input: MarketMakerInput,
	plan: MarketMakerPlan | null,
): string | null {
	const detail = plan?.detail ?? null;
	if (detail === null || plan?.reason !== "stale_facts") return detail;
	const age = (observedAtMs: number | undefined) =>
		observedAtMs === undefined
			? "na"
			: String(Math.round(input.nowMs - observedAtMs));
	let ages: string[];
	let limitMs: number;
	switch (detail) {
		case "book":
			ages = input.tokens.map((token) => age(token.book?.observedAtMs));
			limitMs = MARKET_MAKER_STALE_AFTER_MS.book;
			break;
		case "metadata":
			ages = input.tokens.map((token) => age(token.metadata?.observedAtMs));
			limitMs = MARKET_MAKER_STALE_AFTER_MS.metadata;
			break;
		case "game_state":
			ages = [age(input.game?.observedAtMs)];
			limitMs = MARKET_MAKER_STALE_AFTER_MS.game;
			break;
		case "account":
			ages = [age(input.account?.observedAtMs)];
			limitMs = MARKET_MAKER_STALE_AFTER_MS.account;
			break;
		default:
			return detail;
	}
	return `${detail} age_ms=${ages.join("/")} stale_after_ms=${limitMs}`;
}

/** Planner tokens: feed facts when they match the assignment, else nulls. */
function plannerTokens(
	assignment: MarketMakerAssignment,
	facts: MarketMakerMarketFacts | null,
): MarketMakerTokenFacts[] {
	return assignment.tokens.map((token) => {
		const fact =
			facts !== null && facts.conditionId === assignment.conditionId
				? facts.tokens.find((row) => row.tokenId === token.tokenId)
				: undefined;
		return {
			tokenId: token.tokenId,
			outcome: token.outcome,
			book: fact?.book ?? null,
			...(fact?.bookHistory !== undefined
				? { bookHistory: fact.bookHistory }
				: {}),
			metadata: fact?.metadata ?? null,
		};
	});
}

/**
 * The market maker's two decision entry points over ONE closure (shared
 * account read): `decide` for the queued evaluation, and `frameCancels` for
 * the quote session's per-frame cancel path (task.1791071082).
 */
export interface MarketMakerRuntime {
	/** Plans on the latest account read; awaits no I/O (ACCOUNT_READ_OFF_THE_DECISION). */
	decide(input: QuoteDecisionInput): Promise<QuoteDecision>;
	/**
	 * Read the market exposure once and keep it for the next decisions. A call
	 * while a read runs joins it. Rejects when the read fails; the last read
	 * is kept.
	 */
	refreshAccount(): Promise<void>;
	/** Selected reader result reused by admission and recovery; no extra SQL. */
	getRecoverySnapshot(): MakerExposureSnapshot | null;
	/** Changes when accounting facts change, independently of fill timestamps. */
	getAccountingRevision(): number;
	/** Track a venue acknowledgment before any later decision or ledger await. */
	noteOrderAcknowledged(clientOrderId: string): void;
	/**
	 * FRAME_CANCELS — synchronous, no I/O: run the pure planner on the latest
	 * facts and the last account read. Returns the decision when it would cancel
	 * an owned order (a changed price or size, a refusal, or a block), with
	 * every rule-6 stale bid marked `stale`; null when it cancels nothing.
	 */
	frameCancels(input: QuoteFrameInput): QuoteDecision | null;
	/** Restore placement metadata for resting orders adopted at warm boot. */
	adoptOrders?(rows: readonly OpenOrderRow[]): void;
}

/**
 * One-shot composition: one account read, then decide. For callers that
 * decide once (tests, research reads); the quote session never uses it, it
 * reads on its timer and decides on the latest read.
 */
export function createMarketMakerDecider(
	deps: MarketMakerDeciderDeps,
): (input: QuoteDecisionInput) => Promise<QuoteDecision> {
	const runtime = createMarketMakerRuntime(deps);
	return async (input) => {
		await runtime.refreshAccount().catch(() => {});
		return runtime.decide(input);
	};
}

export function createMarketMakerRuntime(
	deps: MarketMakerDeciderDeps,
): MarketMakerRuntime {
	/** Last successful exposure read: rows, when it started and when it returned. */
	let recoverySnapshot: MakerExposureSnapshot | null = null;
	let accountingRevision = 0;
	let accountingSignature: string | null = null;
	function noteAccountingRevision(value: unknown): void {
		const signature = JSON.stringify(value);
		if (signature !== accountingSignature) {
			accountingSignature = signature;
			accountingRevision += 1;
		}
	}
	let exposure: {
		rows: readonly MarketExposureRow[];
		snapshot?: MakerExposureSnapshot;
		startedAtMs: number;
		observedAtMs: number;
	} | null = null;
	/** The read in flight; a second caller joins it. */
	let reading: Promise<void> | null = null;
	const recoveryOrderIds = new Set<string>();
	const MAX_RECOVERY_ORDER_IDS = 256;
	let recoveryTrackingOverflow = false;
	function noteOrderAcknowledged(clientOrderId: string): void {
		if (clientOrderId.length === 0) return;
		if (recoveryOrderIds.has(clientOrderId)) return;
		if (recoveryOrderIds.size >= MAX_RECOVERY_ORDER_IDS) {
			if (usesSnapshot) {
				recoveryTrackingOverflow = true;
				noteAccountingRevision({ status: "unavailable", reason: "overflow" });
			}
			return;
		}
		recoveryOrderIds.add(clientOrderId);
	}
	const snapshotSharesByOrder = new Map<string, number>();
	let usesSnapshot = deps.requireRecoverySnapshot ?? false;
	const isV1 = deps.assignment.config.engineVersion === "v1";
	let baselineExposureKnown = false;
	let prevExposureShares = new Map<string, number>();
	const seenFillSharesByOrder = new Map<string, number>();
	const preBaselineFillsByOrder = new Map<
		string,
		{ tokenId: string; shares: number; recordedAtMs: number | null }
	>();
	const pendingOwnSharesByToken = new Map<string, number>();
	const pendingLedgerDebtsByToken = new Map<
		string,
		{ shares: number; observedAtMs: number; candidateOrderIds: Set<string> }[]
	>();
	const latestOwnOrderIdsByToken = new Map<string, Set<string>>();
	const latestOrderPlacedAtMsByCoid = new Map<string, number>();
	const lastFillAtByToken = new Map<string, number>();
	if (deps.initialLastFillAtByToken) {
		for (const [tokenId, ts] of Object.entries(deps.initialLastFillAtByToken)) {
			if (typeof ts === "number" && Number.isFinite(ts)) {
				lastFillAtByToken.set(tokenId, ts);
			}
		}
	}
	const markFillAtToken = (tokenId: string, observedAtMs: number) => {
		const prevTs = lastFillAtByToken.get(tokenId) ?? Number.NEGATIVE_INFINITY;
		if (observedAtMs > prevTs) {
			lastFillAtByToken.set(tokenId, observedAtMs);
			deps.onFillObserved?.(tokenId, observedAtMs);
		}
	};
	const orderMetaByOrderId = new Map<
		string,
		{ fairAtPlacement: number; gameStateKeyAtPlacement: string }
	>();
	const pendingMetaBySlot = new Map<
		string,
		{
			limitPrice: number;
			shares: number;
			fairAtPlacement: number;
			gameStateKeyAtPlacement: string;
		}
	>();

	function sumOwnSharesByToken(
		rows: readonly MarketExposureRow[],
	): Map<string, number> {
		const totals = new Map<string, number>();
		for (const row of rows) {
			if (
				row.target_id === deps.targetId &&
				row.token_id !== null &&
				row.executed_shares > 0
			) {
				totals.set(
					row.token_id,
					(totals.get(row.token_id) ?? 0) + row.executed_shares,
				);
			}
		}
		return totals;
	}

	// Timing is a durable quantity fact even when conflict or missing price blocks exposure.
	function restoreMatchedTiming(marker: FillAccountingPending): void {
		const shares = marker.matchedShares;
		const stamp = marker.latestMatchedIncreaseAtMs;
		if (
			shares === null ||
			!Number.isFinite(shares) ||
			shares <= 0 ||
			stamp === null ||
			!Number.isFinite(stamp) ||
			stamp <= 0
		)
			return;
		seenFillSharesByOrder.set(
			marker.clientOrderId,
			Math.max(seenFillSharesByOrder.get(marker.clientOrderId) ?? 0, shares),
		);
		markFillAtToken(marker.tokenId, stamp);
	}

	function refreshAccount(): Promise<void> {
		if (reading) return reading;
		const startedAtMs = deps.now();
		// A failed read keeps the last one; the planner blocks once it is older
		// than 60 s.
		const work = (async () => {
			const requestedOrderIds = [...recoveryOrderIds];
			const result = await deps.readMarketExposure(requestedOrderIds);
			noteAccountingRevision(result);
			if (!Array.isArray(result)) {
				usesSnapshot = true;
				const snapshot = result as MakerExposureSnapshot;
				recoverySnapshot = snapshot;
				if (
					snapshot.status !== "available" ||
					snapshot.billingAccountId !== deps.assignment.billingAccountId ||
					snapshot.conditionId !== deps.assignment.conditionId ||
					(deps.executionMode !== undefined &&
						snapshot.mode !== deps.executionMode)
				) {
					exposure = null;
					return;
				}
				if (
					requestedOrderIds.some(
						(id) =>
							!snapshot.orderContributions.some(
								(row) =>
									row.clientOrderId === id && row.targetId === deps.targetId,
							),
					)
				) {
					exposure = null;
					recoverySnapshot = {
						status: "unavailable",
						reason: "inconsistent_data",
						billingAccountId: snapshot.billingAccountId,
						conditionId: snapshot.conditionId,
						mode: snapshot.mode,
					};
					noteAccountingRevision(recoverySnapshot);
					return;
				}
				exposure = {
					rows: snapshot.rows,
					snapshot,
					startedAtMs,
					observedAtMs: startedAtMs,
				};
				// A crash can land after ledger settlement and before the lane
				// records its callback. Recover a conservative upper bound even
				// for fully settled orders omitted from orderContributions.
				if (
					!baselineExposureKnown &&
					deps.initialLastFillAtByToken !== undefined
				) {
					for (const row of snapshot.rows) {
						if (
							row.target_id === deps.targetId &&
							row.token_id &&
							row.executed_shares > 0 &&
							typeof row.last_execution_update_ms === "number" &&
							Number.isFinite(row.last_execution_update_ms)
						)
							markFillAtToken(
								row.token_id,
								Math.min(startedAtMs, row.last_execution_update_ms),
							);
					}
				}
				for (const marker of snapshot.pending) {
					const included = snapshot.orderContributions.find(
						(row) => row.clientOrderId === marker.clientOrderId,
					);
					if (included?.targetId !== deps.targetId) continue;
					noteOrderAcknowledged(marker.clientOrderId);
					restoreMatchedTiming(marker);
				}
				for (const contribution of snapshot.orderContributions) {
					if (
						contribution.targetId !== deps.targetId ||
						contribution.tokenId === null
					)
						continue;
					if (contribution.unresolved)
						noteOrderAcknowledged(contribution.clientOrderId);
					if (contribution.resolvedPending)
						restoreMatchedTiming(contribution.resolvedPending);
					const explained = Math.max(
						snapshotSharesByOrder.get(contribution.clientOrderId) ?? 0,
						seenFillSharesByOrder.get(contribution.clientOrderId) ?? 0,
					);
					if (baselineExposureKnown && contribution.shares > explained + 1e-9) {
						markFillAtToken(contribution.tokenId, startedAtMs);
						seenFillSharesByOrder.set(
							contribution.clientOrderId,
							contribution.shares,
						);
					}
					snapshotSharesByOrder.set(
						contribution.clientOrderId,
						contribution.shares,
					);
				}
				// Only a requested complete snapshot can retire an acknowledged
				// identity. A cancel or a later planner call is not final accounting.
				for (const id of requestedOrderIds) {
					const contribution = snapshot.orderContributions.find(
						(row) => row.clientOrderId === id && row.targetId === deps.targetId,
					);
					if (
						contribution &&
						!contribution.unresolved &&
						!snapshot.pending.some((marker) => marker.clientOrderId === id)
					)
						recoveryOrderIds.delete(id);
				}
				baselineExposureKnown = true;
				return;
			}
			if (usesSnapshot) {
				exposure = null;
				return;
			}
			const rows = result;
			const nextShares = sumOwnSharesByToken(rows);
			if (baselineExposureKnown) {
				for (const [tokenId, shares] of nextShares) {
					const ledgerIncrease = Math.max(
						0,
						shares - (prevExposureShares.get(tokenId) ?? 0),
					);
					if (ledgerIncrease <= 1e-9) continue;
					const pendingOwn = pendingOwnSharesByToken.get(tokenId) ?? 0;
					const explained = Math.min(ledgerIncrease, pendingOwn);
					const remainingOwn = pendingOwn - explained;
					if (remainingOwn > 1e-9) {
						pendingOwnSharesByToken.set(tokenId, remainingOwn);
					} else {
						pendingOwnSharesByToken.delete(tokenId);
					}
					const newLedgerOnly = ledgerIncrease - explained;
					if (newLedgerOnly > 1e-9) {
						const debts = pendingLedgerDebtsByToken.get(tokenId) ?? [];
						debts.push({
							shares: newLedgerOnly,
							observedAtMs: startedAtMs,
							candidateOrderIds: new Set(
								latestOwnOrderIdsByToken.get(tokenId) ?? [],
							),
						});
						pendingLedgerDebtsByToken.set(tokenId, debts);
						markFillAtToken(tokenId, startedAtMs);
					}
				}
			} else {
				baselineExposureKnown = true;
				const recordedByToken = new Map<string, number>();
				for (const fill of preBaselineFillsByOrder.values()) {
					if (fill.recordedAtMs !== null && fill.recordedAtMs <= startedAtMs) {
						recordedByToken.set(
							fill.tokenId,
							(recordedByToken.get(fill.tokenId) ?? 0) + fill.shares,
						);
					}
				}
				for (const [tokenId, recordedShares] of recordedByToken) {
					const tokenShares = nextShares.get(tokenId) ?? 0;
					const pendingOwn = pendingOwnSharesByToken.get(tokenId) ?? 0;
					const consume = Math.min(tokenShares, pendingOwn, recordedShares);
					if (consume > 1e-9) {
						const remainingOwn = pendingOwn - consume;
						if (remainingOwn > 1e-9) {
							pendingOwnSharesByToken.set(tokenId, remainingOwn);
						} else {
							pendingOwnSharesByToken.delete(tokenId);
						}
					}
				}
				preBaselineFillsByOrder.clear();
			}
			prevExposureShares = nextShares;
			// The snapshot cannot be newer than the beginning of its read for
			// freshness purposes; a slow read must not reset its age on completion.
			exposure = { rows, startedAtMs, observedAtMs: startedAtMs };
		})().catch((error: unknown) => {
			if (usesSnapshot) {
				exposure = null;
				noteAccountingRevision({
					status: "unavailable",
					reason: "read_failure",
				});
				recoverySnapshot = {
					status: "unavailable",
					reason: "read_failure",
					billingAccountId: deps.assignment.billingAccountId,
					conditionId: deps.assignment.conditionId,
					mode: deps.executionMode ?? "live",
				};
			}
			throw error;
		});
		reading = work;
		work
			.finally(() => {
				if (reading === work) reading = null;
			})
			.catch(() => {});
		return work;
	}

	function recordOwnFills(
		ownFills: NonNullable<QuoteDecisionInput["ownFills"]>,
	): void {
		const activeFillCoids = new Set(ownFills.map((f) => f.clientOrderId));
		if (seenFillSharesByOrder.size > 128) {
			for (const coid of seenFillSharesByOrder.keys()) {
				if (!activeFillCoids.has(coid) && !preBaselineFillsByOrder.has(coid)) {
					seenFillSharesByOrder.delete(coid);
				}
			}
		}
		for (const fill of ownFills) {
			noteOrderAcknowledged(fill.clientOrderId);
			if (usesSnapshot) {
				const prior = seenFillSharesByOrder.get(fill.clientOrderId) ?? 0;
				const stamp =
					fill.recovery?.latestMatchedIncreaseAtMs ?? fill.observedAtMs;
				if ((fill.shares > prior || fill.recovery) && Number.isFinite(stamp)) {
					markFillAtToken(fill.tokenId, stamp);
				}
				seenFillSharesByOrder.set(
					fill.clientOrderId,
					Math.max(prior, fill.shares),
				);
				continue;
			}
			if (!(fill.shares > 0) || !Number.isFinite(fill.observedAtMs)) continue;
			if (!baselineExposureKnown) {
				const existing = preBaselineFillsByOrder.get(fill.clientOrderId);
				if (existing) {
					preBaselineFillsByOrder.set(fill.clientOrderId, {
						tokenId: fill.tokenId,
						shares: Math.max(existing.shares, fill.shares),
						recordedAtMs:
							fill.recordedAtMs !== null
								? fill.recordedAtMs
								: existing.recordedAtMs,
					});
				}
			}
			const prevOrderShares =
				seenFillSharesByOrder.get(fill.clientOrderId) ?? fill.priorShares ?? 0;
			const fillDelta = Math.max(0, fill.shares - prevOrderShares);
			if (fillDelta <= 1e-9) continue;
			seenFillSharesByOrder.set(fill.clientOrderId, fill.shares);
			if (!baselineExposureKnown) {
				const existing = preBaselineFillsByOrder.get(fill.clientOrderId);
				preBaselineFillsByOrder.set(fill.clientOrderId, {
					tokenId: fill.tokenId,
					shares: fill.shares,
					recordedAtMs:
						fill.recordedAtMs !== null
							? fill.recordedAtMs
							: (existing?.recordedAtMs ?? null),
				});
			}
			let remainingFill = fillDelta;
			const debts = pendingLedgerDebtsByToken.get(fill.tokenId);
			if (debts && debts.length > 0) {
				const knownPlacedAtMs = latestOrderPlacedAtMsByCoid.get(
					fill.clientOrderId,
				);
				for (const debt of debts) {
					if (remainingFill <= 1e-9) break;
					if (debt.shares <= 1e-9) continue;
					const placedAfterDebt =
						knownPlacedAtMs !== undefined &&
						knownPlacedAtMs > debt.observedAtMs;
					const eligible =
						debt.candidateOrderIds.has(fill.clientOrderId) ||
						(fill.recordedAtMs !== null &&
							fill.recordedAtMs <= debt.observedAtMs) ||
						(!placedAfterDebt &&
							knownPlacedAtMs === undefined &&
							fill.observedAtMs <= debt.observedAtMs);
					if (!eligible) continue;
					const take = Math.min(remainingFill, debt.shares);
					debt.shares -= take;
					remainingFill -= take;
				}
				const liveDebts = debts.filter((debt) => debt.shares > 1e-9);
				if (liveDebts.length > 0) {
					pendingLedgerDebtsByToken.set(fill.tokenId, liveDebts);
				} else {
					pendingLedgerDebtsByToken.delete(fill.tokenId);
				}
			}
			if (remainingFill > 1e-9) {
				// Warm receipts can be delivered after the first post-reconciliation
				// snapshot. They still pause the leg, but owe no future ledger increase.
				if (
					fill.priorShares === undefined ||
					!exposure ||
					fill.recordedAtMs === null ||
					fill.recordedAtMs > exposure.startedAtMs
				) {
					pendingOwnSharesByToken.set(
						fill.tokenId,
						(pendingOwnSharesByToken.get(fill.tokenId) ?? 0) + remainingFill,
					);
				}
				markFillAtToken(fill.tokenId, fill.observedAtMs);
			}
		}
	}

	function reconcileOrderMetadata(
		ownOrders: QuoteDecisionInput["ownOrders"],
		pruneUnlisted: boolean,
	): void {
		const listedOrderIds = new Set<string>();
		const activeCoids = new Set<string>();
		if (pruneUnlisted) {
			latestOwnOrderIdsByToken.clear();
		}
		for (const order of ownOrders) {
			listedOrderIds.add(order.orderId);
			activeCoids.add(order.clientOrderId);
			latestOrderPlacedAtMsByCoid.set(order.clientOrderId, order.placedAtMs);
			let tokenSet = latestOwnOrderIdsByToken.get(order.tokenId);
			if (!tokenSet) {
				tokenSet = new Set<string>();
				latestOwnOrderIdsByToken.set(order.tokenId, tokenSet);
			}
			tokenSet.add(order.clientOrderId);
			if (!isV1 || orderMetaByOrderId.has(order.orderId)) continue;
			const slotKey = `${order.tokenId}:${order.level}`;
			const pending = pendingMetaBySlot.get(slotKey);
			if (
				pending !== undefined &&
				Math.abs(pending.limitPrice - order.limitPrice) <= 1e-9 &&
				Math.abs(pending.shares - order.shares) <= 1e-9
			) {
				orderMetaByOrderId.set(order.orderId, {
					fairAtPlacement: pending.fairAtPlacement,
					gameStateKeyAtPlacement: pending.gameStateKeyAtPlacement,
				});
				pendingMetaBySlot.delete(slotKey);
			}
		}
		if (pruneUnlisted) {
			for (const orderId of orderMetaByOrderId.keys()) {
				if (!listedOrderIds.has(orderId)) {
					orderMetaByOrderId.delete(orderId);
				}
			}
			if (latestOrderPlacedAtMsByCoid.size > 128) {
				for (const coid of latestOrderPlacedAtMsByCoid.keys()) {
					if (!activeCoids.has(coid)) {
						latestOrderPlacedAtMsByCoid.delete(coid);
					}
				}
			}
			for (const [tokenId, debts] of pendingLedgerDebtsByToken) {
				const liveDebts: {
					shares: number;
					observedAtMs: number;
					candidateOrderIds: Set<string>;
				}[] = [];
				for (const debt of debts) {
					for (const coid of debt.candidateOrderIds) {
						if (!activeCoids.has(coid)) {
							debt.candidateOrderIds.delete(coid);
						}
					}
					if (debt.shares > 1e-9 && debt.candidateOrderIds.size > 0) {
						liveDebts.push(debt);
					}
				}
				if (liveDebts.length > 0) {
					pendingLedgerDebtsByToken.set(tokenId, liveDebts);
				} else {
					pendingLedgerDebtsByToken.delete(tokenId);
				}
			}
		}
	}

	/**
	 * The planner input from the latest facts and the last account read.
	 * SNAPSHOT_CLOCK — the snapshot's `nowMs` is read with the facts, never
	 * earlier: the session's `input.nowMs` is taken at evaluation start, and
	 * facts that land after it carry later local stamps.
	 * Planning them against the earlier clock gave negative ages and blocked
	 * 208 of 211 candidate-a plans `stale_facts` (2026-12-13 02:02–02:19Z,
	 * `book age_ms=-8859/-8859`).
	 */
	function plannerInputFor(
		input: QuoteDecisionInput,
		pruneOrderMeta: boolean,
	): {
		plannerInput: MarketMakerInput;
		facts: MarketMakerMarketFacts | null;
	} {
		const activeIds = new Set(
			(input.ownFills ?? []).map((fill) => fill.clientOrderId),
		);
		for (const order of input.ownOrders) activeIds.add(order.clientOrderId);
		if (exposure?.snapshot?.status === "available") {
			for (const marker of exposure.snapshot.pending)
				activeIds.add(marker.clientOrderId);
		}
		if (!usesSnapshot)
			for (const id of recoveryOrderIds)
				if (!activeIds.has(id)) recoveryOrderIds.delete(id);
		for (const id of snapshotSharesByOrder.keys())
			if (!activeIds.has(id) && !recoveryOrderIds.has(id)) {
				snapshotSharesByOrder.delete(id);
				if (usesSnapshot) seenFillSharesByOrder.delete(id);
			}
		for (const id of activeIds) noteOrderAcknowledged(id);
		recordOwnFills(input.ownFills ?? []);
		reconcileOrderMetadata(input.ownOrders, pruneOrderMeta);
		const mergedRows =
			exposure === null
				? null
				: exposure.snapshot
					? withSessionFillSnapshot(
							exposure.snapshot,
							input.ownFills ?? [],
							deps.targetId,
						)
					: withSessionFills(
							exposure.rows,
							input.ownFills ?? [],
							deps.targetId,
							exposure.startedAtMs,
						);
		const baseAccount: MarketMakerAccountFacts | null =
			exposure === null || mergedRows === null || recoveryTrackingOverflow
				? null
				: marketMakerAccountFacts(
						mergedRows,
						deps.targetId,
						exposure.observedAtMs,
					);
		const fillTimestamps =
			lastFillAtByToken.size > 0
				? Object.fromEntries(lastFillAtByToken)
				: undefined;
		const account: MarketMakerAccountFacts | null =
			baseAccount === null
				? null
				: fillTimestamps === undefined
					? baseAccount
					: { ...baseAccount, lastFillAtByToken: fillTimestamps };
		const facts = deps.facts.current();
		const snapshotNowMs = Math.max(input.nowMs, deps.now());
		return {
			facts,
			plannerInput: {
				nowMs: snapshotNowMs,
				conditionId: deps.assignment.conditionId,
				tokens: plannerTokens(deps.assignment, facts),
				game:
					facts !== null && facts.conditionId === deps.assignment.conditionId
						? facts.game
						: null,
				account,
				ownOrders: input.ownOrders.map((order) => {
					const meta = isV1 ? orderMetaByOrderId.get(order.orderId) : undefined;
					return {
						orderId: order.orderId,
						tokenId: order.tokenId,
						level: order.level,
						limitPrice: order.limitPrice,
						shares: order.shares,
						placedAtMs: order.placedAtMs,
						...(meta !== undefined
							? {
									fairAtPlacement: meta.fairAtPlacement,
									gameStateKeyAtPlacement: meta.gameStateKeyAtPlacement,
								}
							: {}),
					};
				}),
			},
		};
	}

	function buildDecision(
		input: QuoteDecisionInput,
		plannerInput: MarketMakerInput,
		facts: MarketMakerMarketFacts | null,
		staleOrderIds: ReadonlySet<string>,
		pathKind: "evaluation" | "frame",
	): QuoteDecision {
		const evaluation = evaluateAlgorithm({
			definition: DEFINITION,
			input: plannerInput,
			config: deps.assignment.config,
			implementationRevision: deps.implementationRevision,
			assignmentId: deps.assignment.assignmentId,
			correlationId: input.correlationId,
		});
		const plan = (evaluation.decision.diagnostics.source_plan ??
			null) as MarketMakerPlan | null;
		const decision = evaluation.decision;
		const signature = hashCanonical({
			algorithm_version_id: evaluation.lineage.algorithm_version_id,
			status: decision.status === "blocked" ? "blocked" : "planned",
			reason: decision.reason,
			detail: plan?.detail ?? null,
			quotes: (plan?.quotes ?? []).map((quote) => ({
				token_id: quote.tokenId,
				level: quote.level,
				limit_price: quote.limitPrice,
				shares: quote.shares,
			})),
		});
		const firstBook = facts?.tokens.find(
			(token) => token.tokenId === deps.assignment.tokens[0]?.tokenId,
		)?.book;
		const spreadCents =
			firstBook && firstBook.bestBid !== null && firstBook.bestAsk !== null
				? Number(((firstBook.bestAsk - firstBook.bestBid) * 100).toFixed(4))
				: null;
		const evalFairA =
			pathKind === "evaluation" ? (plan?.diagnostics.fairA ?? null) : null;
		const evalGameKey =
			pathKind === "evaluation"
				? marketMakerGameStateKey(plannerInput.game)
				: null;
		const evalTokenAId = deps.assignment.tokens[0]?.tokenId;
		const evalTokenBId = deps.assignment.tokens[1]?.tokenId;
		return {
			status: decision.status,
			reason: decision.reason,
			detail: marketMakerDecisionDetail(plannerInput, plan),
			spreadCents,
			quoting: plan !== null && plan.quotes.length > 0,
			signature,
			orders: (plan?.intents ?? []).map((quote) => {
				const fairAtPlacement =
					isV1 &&
					evalFairA !== null &&
					evalGameKey !== null &&
					evalTokenAId !== undefined &&
					evalTokenBId !== undefined
						? quote.tokenId === evalTokenAId
							? evalFairA
							: quote.tokenId === evalTokenBId
								? Number((1 - evalFairA).toFixed(8))
								: null
						: null;
				return {
					tokenId: quote.tokenId,
					level: quote.level,
					outcome: quote.outcome,
					limitPrice: quote.limitPrice,
					shares: quote.shares,
					sizeUsdc: quote.sizeUsdc,
					...(fairAtPlacement !== null && evalGameKey !== null
						? {
								placementMeta: {
									fairAtPlacement,
									gameStateKeyAtPlacement: evalGameKey,
								},
							}
						: {}),
				};
			}),
			cancellations: (plan?.cancels ?? []).map((cancel) => ({
				orderId: cancel.orderId,
				tokenId: cancel.tokenId,
				reason: cancel.reason,
				...(staleOrderIds.has(cancel.orderId) ? { stale: true } : {}),
			})),
			lineage: evaluation.lineage,
			inputSnapshot: evaluation.inputSnapshot,
			record: {
				planner_digest: deps.plannerDigest,
				code_version: DEFINITION.codeVersion,
				trigger_kind: DEFINITION.nativeTrigger,
				trigger_reason: input.trigger.reason,
				trigger_observed_at_ms: input.trigger.observedAtMs,
				...(pathKind === "frame"
					? {
							frame_cancel: true,
							stale_check: MARKET_MAKER_STALE_CHECK_VERSION,
							stale_order_ids: [...staleOrderIds].sort(),
						}
					: {}),
				plan:
					plan === null
						? null
						: {
								status: plan.status,
								reason: plan.reason,
								detail: plan.detail,
								quotes: plan.quotes,
								cancels: plan.cancels,
								diagnostics: plan.diagnostics,
							},
				run_facts: evaluation.runFacts,
				book_quality: deps.facts.bookQuality?.() ?? null,
			},
		};
	}

	return {
		refreshAccount,
		getRecoverySnapshot: () => recoverySnapshot,
		getAccountingRevision: () => accountingRevision,
		noteOrderAcknowledged,
		async decide(input) {
			const { plannerInput, facts } = plannerInputFor(input, true);
			const decision = buildDecision(
				input,
				plannerInput,
				facts,
				new Set(),
				"evaluation",
			);
			pendingMetaBySlot.clear();
			const plan = (decision.record.plan ?? null) as Pick<
				MarketMakerPlan,
				"diagnostics"
			> | null;
			const fairA = plan?.diagnostics.fairA ?? null;
			const gameKey = marketMakerGameStateKey(plannerInput.game);
			const tokenAId = deps.assignment.tokens[0]?.tokenId;
			const tokenBId = deps.assignment.tokens[1]?.tokenId;
			if (
				isV1 &&
				fairA !== null &&
				gameKey !== null &&
				tokenAId !== undefined &&
				tokenBId !== undefined
			) {
				for (const order of decision.orders) {
					const fairAtPlacement =
						order.tokenId === tokenAId
							? fairA
							: order.tokenId === tokenBId
								? Number((1 - fairA).toFixed(8))
								: null;
					if (fairAtPlacement === null) continue;
					pendingMetaBySlot.set(`${order.tokenId}:${order.level}`, {
						limitPrice: order.limitPrice,
						shares: order.shares,
						fairAtPlacement,
						gameStateKeyAtPlacement: gameKey,
					});
				}
			}
			return decision;
		},
		frameCancels(input) {
			if (input.ownOrders.length === 0) return null;
			const { plannerInput, facts } = plannerInputFor(input, false);
			// Cheap pure pre-check: hash and build lineage only when something
			// would be cancelled.
			const plan = planTwoSidedQuotes(plannerInput, deps.assignment.config);
			if (plan.status !== "blocked" && plan.cancels.length === 0) return null;
			const stale = new Set(
				staleOwnedBids(plannerInput, deps.assignment.config).map(
					(cancel) => cancel.orderId,
				),
			);
			return buildDecision(input, plannerInput, facts, stale, "frame");
		},
		adoptOrders(rows) {
			for (const row of rows) {
				if (!row.order_id) continue;
				latestOrderPlacedAtMsByCoid.set(
					row.client_order_id,
					row.created_at.getTime(),
				);
				if (!isV1 || !row.placement_meta) continue;
				const fair = row.placement_meta.fairAtPlacement;
				const gameKey = row.placement_meta.gameStateKeyAtPlacement;
				if (
					typeof fair === "number" &&
					Number.isFinite(fair) &&
					typeof gameKey === "string" &&
					gameKey.length > 0
				) {
					orderMetaByOrderId.set(row.order_id, {
						fairAtPlacement: fair,
						gameStateKeyAtPlacement: gameKey,
					});
				}
			}
		},
	};
}
