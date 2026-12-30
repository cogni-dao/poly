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
 *   - REGISTRY_IS_THE_ONLY_PLANNER_SEAM — evaluation composes the contract's
 *     exported pieces over `ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"]`
 *     (`deriveAssignmentIds`, `deriveInputSnapshot`, `decideValidated`), the
 *     same pieces `evaluateAlgorithm` composes.
 *   - IDS_ON_DEMAND (bug.5283) — `config_hash` and `algorithm_version_id` are
 *     derived once when the runtime starts; the input snapshot id is derived
 *     only for a row or log line that carries it.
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
 *     build-time planner digest (`./planner-digest.ts`: the name-keyed git
 *     tree hash of `planner/` plus the market-ranker selector's rules).
 *   - SIGNATURE_IS_THE_PLAN — the write-on-change signature covers version,
 *     status, reason, detail and the desired quotes, never clocks or orderIds.
 * Side-effects: IO through the injected account reader only.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-04409ecf
 * @public
 */

import type { StreamingFeatureSnapshot } from "@/features/market-features";
import type {
	MarketExposureRow,
	QuoteDecision,
	QuoteDecisionInput,
	QuoteFrameInput,
} from "@/features/trading";
// Direct module import: the pure overlay without the barrel's DB-backed ledger.
import { withSessionFills } from "@/features/trading/quote-session";
import {
	ALGORITHM_DEFINITIONS,
	buildLineage,
	decideValidated,
	deriveAssignmentIds,
	deriveInputSnapshot,
	hashCanonical,
	invalidInputDecision,
} from "../../registry";
import {
	MARKET_MAKER_STALE_AFTER_MS,
	type MarketMakerAccountFacts,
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
import {
	type MarketMakerExternalSignals,
	type MarketMakerRewardsConfig,
	type MarketMakerRewardsFacts,
	type MarketMakerRewardsInput,
	planRewardsOverlay,
	staleOwnedRewardsBids,
} from "../rewards-overlay";
import type {
	MarketMakerExternalFairFact,
	MarketMakerV3Config,
	MarketMakerV3Input,
	MarketMakerV3OwnOrder,
	V3IntelligentPlan,
} from "../v3-intelligent";
import { planV3Intelligent, staleOwnedV3Bids } from "../v3-intelligent";

type MarketMakerCombinedInput = Omit<MarketMakerRewardsInput, "ownOrders"> & {
	readonly ownOrders: readonly MarketMakerV3OwnOrder[];
	readonly externalFair?: MarketMakerExternalFairFact | null | undefined;
	readonly features?: MarketMakerV3Input["features"];
	readonly streamingFeatures?: MarketMakerRewardsInput["streamingFeatures"];
	readonly retiredSellShares?: number | undefined;
	readonly retiredSellCostUsdc?: number | undefined;
	readonly lastSellAtMs?: number | null | undefined;
};

type MarketMakerCombinedConfig = Omit<
	MarketMakerRewardsConfig,
	"engineVersion"
> &
	Pick<
		MarketMakerV3Config,
		| "engineVersion"
		| "gamma"
		| "skewMaxLogit"
		| "maxFeedAgeMs"
		| "queueCostCents"
		| "adverseFreezeCents"
		| "sellUnwindEnabled"
		| "netExposureCap"
		| "regimeFreezeEnabled"
		| "sellStrictTpCapGuard"
		| "sellMinTpCents"
		| "postSellCooldownMs"
		| "cycleMode"
	>;

export type { MarketMakerExternalFairFact };

/** The market facts the feed supplies, in the planner's own types. */
export interface MarketMakerMarketFacts {
	readonly conditionId: string;
	/** `[outcome A, outcome B]`, same order as the assignment's tokens. */
	readonly tokens: readonly MarketMakerTokenFacts[];
	readonly game: MarketMakerGameState | null;
	/** Optional rewards metadata for `config.rewardsBand` (task.1791071363). */
	readonly rewards?: MarketMakerRewardsFacts | undefined;
	/** Optional external signals (e.g. METAR weather floor, task.1791071363). */
	readonly externalSignals?: MarketMakerExternalSignals | undefined;
	/** Optional market expiry ms for non-sports expiry entry mode. */
	readonly endDateMs?: number | null | undefined;
	/** Optional external fair-value anchor for `engineVersion: "v3"` (task.1791071405). */
	readonly externalFair?: MarketMakerExternalFairFact | null | undefined;
	/** Optional streaming microstructure features keyed by tokenId (story.5071; excluded from plannerTokens/hash). */
	readonly streamingFeatures?:
		| Readonly<Record<string, StreamingFeatureSnapshot>>
		| undefined;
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
	readonly config: MarketMakerCombinedConfig;
	/** Preserved from discovery/universe read so condition-only game reads retain period-gating semantics. */
	readonly requiresLivePeriod?: boolean;
	/**
	 * `makerConfigHash` of the lane's resolved entry config, taken before the
	 * guard's slot-cap rewrite (task.1791071163). Observation only: no decision,
	 * digest or version reads it.
	 */
	readonly entryConfigHash?: string;
}

export interface MarketMakerDeciderDeps {
	readonly assignment: MarketMakerAssignment;
	/** Ledger `target_id` of this family's rows in the market. */
	readonly targetId: string;
	readonly implementationRevision: string;
	readonly plannerDigest: string;
	readonly facts: MarketMakerFactsFeed;
	readonly recovering?: boolean;
	readonly readMarketExposure: () => Promise<readonly MarketExposureRow[]>;
	readonly now: () => number;
}

const DEFINITION = ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"];

/** Split exposure rows into this family's holdings and other algorithms' rows. */
export function marketMakerAccountFacts(
	rows: readonly MarketExposureRow[],
	ownTargetId: string,
	observedAtMs: number,
	options: {
		readonly hedgeCapBasis?: "unmatched" | undefined;
		readonly netExposureCap?: boolean | undefined;
		readonly sellStrictTpCapGuard?: boolean | undefined;
	} = {},
): MarketMakerAccountFacts {
	const ownRows = rows.filter(
		(row) =>
			row.target_id === ownTargetId &&
			row.token_id !== null &&
			row.executed_shares > 0,
	);
	const byToken = (a: { tokenId: string }, b: { tokenId: string }) =>
		a.tokenId < b.tokenId ? -1 : a.tokenId > b.tokenId ? 1 : 0;
	// bug.5273: with `hedgeCapBasis` set, one holding per token carries its lots,
	// merged across the token's rows and ordered by fill time, then client order
	// id (empty last). The two sort keys are dropped here, so no stamp reaches the
	// hashed facts. Key absent: holdings and facts are exactly as before.
	const holdings =
		options.hedgeCapBasis === "unmatched" ||
		options.netExposureCap === true ||
		options.sellStrictTpCapGuard === true
			? [...new Set(ownRows.map((row) => row.token_id as string))]
					.map((tokenId) => {
						const group = ownRows.filter((row) => row.token_id === tokenId);
						const allLots = group.every((row) => row.lots !== undefined);
						const lots = allLots
							? group
									.flatMap((row) => row.lots ?? [])
									.sort(
										(x, y) =>
											x.atMs - y.atMs ||
											(x.clientOrderId === "" ? 1 : 0) -
												(y.clientOrderId === "" ? 1 : 0) ||
											(x.clientOrderId < y.clientOrderId
												? -1
												: x.clientOrderId > y.clientOrderId
													? 1
													: 0),
									)
									.map((lot) => ({
										shares: lot.shares,
										costUsdc: lot.costUsdc,
									}))
							: undefined;
						return {
							tokenId,
							shares: group.reduce((sum, row) => sum + row.executed_shares, 0),
							costUsdc: group.reduce((sum, row) => sum + row.executed_usdc, 0),
							...(lots !== undefined ? { lots } : {}),
						};
					})
					.sort(byToken)
			: ownRows
					.map((row) => ({
						tokenId: row.token_id as string,
						shares: row.executed_shares,
						costUsdc: row.executed_usdc,
					}))
					.sort(byToken);
	const foreignExposure = rows
		.filter(
			(row) =>
				row.target_id !== ownTargetId &&
				(row.executed_shares > 0 || row.open_orders > 0),
		)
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
 * This family's inventory in the market per the last exposure read
 * (bug.5202 slot yield). Unknown is never zero: the runtime returns null
 * instead when no read landed, the last read failed, or the read is older
 * than `MARKET_MAKER_STALE_AFTER_MS.account`.
 */
export interface MarketMakerInventory {
	/** Own executed shares across both outcomes. */
	readonly shares: number;
	/** Own executed shares on `assignment.tokens[0]` (YES); null when ambiguous/unknown. */
	readonly yesShares?: number | null;
	/** Own executed shares on `assignment.tokens[1]` (NO); null when ambiguous/unknown. */
	readonly noShares?: number | null;
	/** Own open ledger rows the read counted. */
	readonly openOrders: number;
	/** Own fills or ledger increases not yet reconciled between the session and the ledger. */
	readonly unreconciledFills: number;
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
	/**
	 * FRAME_CANCELS — synchronous, no I/O: run the pure planner on the latest
	 * facts and the last account read. Returns the decision when it would cancel
	 * an owned order (a changed price or size, a refusal, or a block), with
	 * every rule-6 stale bid marked `stale`; null when it cancels nothing.
	 */
	frameCancels(input: QuoteFrameInput): QuoteDecision | null;
	/** Synchronous, no I/O: the last exposure read's own inventory, or null when unknown. */
	inventory(): MarketMakerInventory | null;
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
	let exposure: {
		rows: readonly MarketExposureRow[];
		startedAtMs: number;
		observedAtMs: number;
	} | null = null;
	/** The read in flight; a second caller joins it. */
	let reading: Promise<void> | null = null;
	/** True when the latest finished read failed (the last good read is kept). */
	let lastReadFailed = false;
	const isV1 = deps.assignment.config.engineVersion === "v1";
	const isV3 = deps.assignment.config.engineVersion === "v3";
	const isSellStrictGuard =
		isV3 && deps.assignment.config.sellStrictTpCapGuard === true;
	const isRewardsBand = deps.assignment.config.rewardsBand !== undefined;
	// The assignment is fixed for this runtime: parse the config and hash the
	// assignment ids once, never per evaluation (bug.5283).
	const ids = deriveAssignmentIds({
		definition: DEFINITION,
		config: deps.assignment.config,
		implementationRevision: deps.implementationRevision,
	});
	let baselineExposureKnown = false;
	// Until the first evaluation, every recovery read (including the one
	// after settlement) is part of the durable inventory baseline.
	let hydrating = deps.recovering === true;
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

	function refreshAccount(): Promise<void> {
		if (reading) return reading;
		const startedAtMs = deps.now();
		// A failed read keeps the last one; the planner blocks once it is older
		// than 60 s.
		const work = (async () => {
			const rows = await deps.readMarketExposure();
			const nextShares = sumOwnSharesByToken(rows);
			if (baselineExposureKnown && !hydrating) {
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
						const prevTs =
							lastFillAtByToken.get(tokenId) ?? Number.NEGATIVE_INFINITY;
						if (startedAtMs > prevTs) {
							lastFillAtByToken.set(tokenId, startedAtMs);
						}
					}
				}
			} else {
				if (hydrating)
					for (const row of rows) {
						if (row.target_id !== deps.targetId || !(row.executed_shares > 0))
							continue;
						const at = row.last_fill_increase_ms;
						if (
							!row.token_id ||
							at === undefined ||
							!Number.isSafeInteger(at) ||
							at < 0 ||
							at > deps.now()
						)
							throw new Error("fill_timing_unknown");
						lastFillAtByToken.set(
							row.token_id,
							Math.max(at, lastFillAtByToken.get(row.token_id) ?? 0),
						);
					}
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
		})();
		reading = work;
		work.then(
			() => {
				lastReadFailed = false;
			},
			() => {
				lastReadFailed = true;
			},
		);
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
		for (const fill of ownFills) {
			if (fill.side === "SELL") continue;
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
				seenFillSharesByOrder.get(fill.clientOrderId) ?? 0;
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
				pendingOwnSharesByToken.set(
					fill.tokenId,
					(pendingOwnSharesByToken.get(fill.tokenId) ?? 0) + remainingFill,
				);
				const prevTs =
					lastFillAtByToken.get(fill.tokenId) ?? Number.NEGATIVE_INFINITY;
				if (fill.observedAtMs > prevTs) {
					lastFillAtByToken.set(fill.tokenId, fill.observedAtMs);
				}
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
			const saved = order.placementMeta;
			if (
				saved &&
				typeof saved === "object" &&
				"fairAtPlacement" in saved &&
				"gameStateKeyAtPlacement" in saved &&
				typeof saved.fairAtPlacement === "number" &&
				saved.fairAtPlacement >= 0 &&
				saved.fairAtPlacement <= 1 &&
				typeof saved.gameStateKeyAtPlacement === "string"
			) {
				orderMetaByOrderId.set(order.orderId, {
					fairAtPlacement: saved.fairAtPlacement,
					gameStateKeyAtPlacement: saved.gameStateKeyAtPlacement,
				});
				continue;
			}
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
	function summarizeOwnSellRetirements(
		rows: readonly MarketExposureRow[] | null,
		ownTargetId: string,
	): {
		retiredSellShares: number;
		retiredSellCostUsdc: number;
		lastSellAtMs: number | null;
	} {
		let retiredSellShares = 0;
		let retiredSellCostUsdc = 0;
		let lastSellAtMs: number | null = null;
		let invalidLastSellAtMs: number | null = null;
		if (rows !== null) {
			for (const row of rows) {
				if (row.target_id !== ownTargetId) continue;
				if (
					row.retired_sell_shares !== undefined &&
					Number.isFinite(row.retired_sell_shares) &&
					row.retired_sell_shares > 0
				) {
					retiredSellShares += row.retired_sell_shares;
				}
				if (
					row.retired_sell_cost_usdc !== undefined &&
					Number.isFinite(row.retired_sell_cost_usdc) &&
					row.retired_sell_cost_usdc > 0
				) {
					retiredSellCostUsdc += row.retired_sell_cost_usdc;
				}
				if (row.last_sell_at_ms !== undefined) {
					if (
						!Number.isFinite(row.last_sell_at_ms) ||
						row.last_sell_at_ms < 0
					) {
						invalidLastSellAtMs = row.last_sell_at_ms;
					} else if (
						lastSellAtMs === null ||
						row.last_sell_at_ms > lastSellAtMs
					) {
						lastSellAtMs = row.last_sell_at_ms;
					}
				}
			}
		}
		return {
			retiredSellShares,
			retiredSellCostUsdc,
			lastSellAtMs: invalidLastSellAtMs ?? lastSellAtMs,
		};
	}

	function plannerInputFor(
		input: QuoteDecisionInput,
		pruneOrderMeta: boolean,
	): {
		plannerInput: MarketMakerInput;
		facts: MarketMakerMarketFacts | null;
	} {
		recordOwnFills(input.ownFills ?? []);
		reconcileOrderMetadata(input.ownOrders, pruneOrderMeta);
		const mergedRows =
			exposure === null
				? null
				: withSessionFills(
						exposure.rows,
						input.ownFills ?? [],
						deps.targetId,
						exposure.startedAtMs,
						isSellStrictGuard ? { trackSellRetirements: true } : undefined,
					);
		const sellRetirements = isSellStrictGuard
			? summarizeOwnSellRetirements(mergedRows, deps.targetId)
			: null;
		const baseAccount: MarketMakerAccountFacts | null =
			exposure === null || mergedRows === null
				? null
				: marketMakerAccountFacts(
						mergedRows,
						deps.targetId,
						exposure.observedAtMs,
						{
							hedgeCapBasis: deps.assignment.config.hedgeCapBasis,
							...(deps.assignment.config.netExposureCap !== undefined
								? { netExposureCap: deps.assignment.config.netExposureCap }
								: {}),
							...(deps.assignment.config.sellStrictTpCapGuard !== undefined
								? {
										sellStrictTpCapGuard:
											deps.assignment.config.sellStrictTpCapGuard,
									}
								: {}),
						},
					);
		const fillTimestamps =
			lastFillAtByToken.size > 0
				? Object.fromEntries(lastFillAtByToken)
				: undefined;
		// Light-leg take facts (TAKE_RESOLVES_ON_READ); absent unless set, so a
		// market without takes keeps its old input snapshot (ABSENT_IS_OLD).
		const takeFacts = {
			...(input.takeUnresolved === true ? { takeUnresolved: true } : {}),
			...(input.lastTakeNoFillAtMs !== undefined
				? { lastTakeNoFillAtMs: input.lastTakeNoFillAtMs }
				: {}),
		};
		const account: MarketMakerAccountFacts | null =
			baseAccount === null
				? null
				: {
						...baseAccount,
						...(fillTimestamps === undefined
							? {}
							: { lastFillAtByToken: fillTimestamps }),
						...takeFacts,
					};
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
						...(isV3 && order.side === "SELL" ? { side: "SELL" as const } : {}),
					};
				}),
				...(facts !== null &&
				facts.conditionId === deps.assignment.conditionId &&
				facts.rewards !== undefined
					? { rewards: facts.rewards }
					: {}),
				...(facts !== null &&
				facts.conditionId === deps.assignment.conditionId &&
				facts.externalSignals !== undefined
					? { externalSignals: facts.externalSignals }
					: {}),
				...(facts !== null &&
				facts.conditionId === deps.assignment.conditionId &&
				facts.endDateMs !== undefined
					? { endDateMs: facts.endDateMs }
					: {}),
				...(isV3 &&
				facts !== null &&
				facts.conditionId === deps.assignment.conditionId &&
				facts.externalFair !== undefined
					? { externalFair: facts.externalFair }
					: {}),
				...(isV3 &&
				(deps.assignment.config.regimeFreezeEnabled === true ||
					deps.assignment.config.cycleMode === "logit_oscillator") &&
				facts !== null &&
				facts.conditionId === deps.assignment.conditionId &&
				facts.streamingFeatures !== undefined
					? { features: facts.streamingFeatures }
					: {}),
				...(isRewardsBand &&
				deps.assignment.config.rewardsBand?.regimeFreezeEnabled === true &&
				facts !== null &&
				facts.conditionId === deps.assignment.conditionId &&
				facts.streamingFeatures !== undefined
					? { streamingFeatures: facts.streamingFeatures }
					: {}),
				...(sellRetirements !== null ? sellRetirements : {}),
			} as MarketMakerCombinedInput,
		};
	}

	function buildDecision(
		input: QuoteDecisionInput,
		plannerInput: MarketMakerCombinedInput,
		facts: MarketMakerMarketFacts | null,
		staleOrderIds: ReadonlySet<string>,
		pathKind: "evaluation" | "frame",
	): QuoteDecision {
		const parsedInput = DEFINITION.parseInput(plannerInput);
		const decision =
			!ids.revisionValid || !ids.parsedConfig.success || !parsedInput.success
				? invalidInputDecision()
				: decideValidated({
						definition: DEFINITION,
						// Decide on the validated input: no split and join on the hot
						// path. The differential test (market-maker-ids-on-demand.test.ts)
						// proves join(split(input)) strictly equals the input.
						input: parsedInput.data,
						split: null,
						config: ids.parsedConfig.data,
					});
		const v3Plan = isV3
			? ((decision.diagnostics.source_plan ?? null) as V3IntelligentPlan | null)
			: null;
		const sellUnwindUnsupported =
			isV3 &&
			v3Plan !== null &&
			v3Plan.sellIntents.length > 0 &&
			deps.assignment.config.sellUnwindEnabled !== true;
		const plan = isV3
			? null
			: ((decision.diagnostics.source_plan ?? null) as MarketMakerPlan | null);
		const firstBook = facts?.tokens.find(
			(token) => token.tokenId === deps.assignment.tokens[0]?.tokenId,
		)?.book;
		const spreadCents =
			firstBook && firstBook.bestBid !== null && firstBook.bestAsk !== null
				? Number(((firstBook.bestAsk - firstBook.bestBid) * 100).toFixed(4))
				: null;
		if (sellUnwindUnsupported && v3Plan !== null) {
			const detail = "sell_unwind_unsupported_on_buy_only_executor";
			const blockedCancels = plannerInput.ownOrders
				.slice()
				.sort((a, b) =>
					a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0,
				)
				.map((order) => ({
					orderId: order.orderId,
					tokenId: order.tokenId,
					level: order.level,
					reason: "invalid_input" as const,
				}));
			const signature = hashCanonical({
				algorithm_version_id: ids.algorithmVersionId,
				status: "blocked",
				reason: "invalid_input",
				detail,
				quotes: [],
			});
			return {
				status: "blocked",
				reason: "invalid_input",
				detail,
				spreadCents,
				quoting: false,
				signature,
				correlation_id: input.correlationId,
				carry() {
					const snapshot = deriveInputSnapshot(DEFINITION, parsedInput);
					return {
						lineage: buildLineage({
							definition: DEFINITION,
							ids,
							inputSnapshot: snapshot.inputSnapshot,
							assignmentId: deps.assignment.assignmentId,
							correlationId: input.correlationId,
						}),
						inputSnapshot: snapshot.inputSnapshot,
						runFacts: snapshot.runFacts,
					};
				},
				orders: [],
				cancellations: blockedCancels.map((cancel) => ({
					orderId: cancel.orderId,
					tokenId: cancel.tokenId,
					reason: cancel.reason,
					...(staleOrderIds.has(cancel.orderId) ? { stale: true } : {}),
				})),
				...(deps.assignment.entryConfigHash
					? { entryConfigHash: deps.assignment.entryConfigHash }
					: {}),
				plannerDigest: deps.plannerDigest,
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
					plan: {
						status: "blocked",
						reason: "invalid_input",
						detail,
						quotes: [],
						cancels: blockedCancels,
						diagnostics: {
							...v3Plan.diagnostics,
							blockedSellUnwindCount: v3Plan.sellIntents.length,
						},
					},
					book_quality: deps.facts.bookQuality?.() ?? null,
				},
			};
		}
		const activePlan = isV3 ? v3Plan : plan;
		const sellOrders =
			isV3 &&
			v3Plan !== null &&
			deps.assignment.config.sellUnwindEnabled === true
				? v3Plan.sellIntents.flatMap((sell) => {
						if (!(sell.sizeUsdc > 0)) return [];
						return [
							{
								tokenId: sell.tokenId,
								level: sell.level,
								outcome: sell.outcome,
								limitPrice: sell.limitPrice,
								shares: sell.shares,
								sizeUsdc: sell.sizeUsdc,
								side: "SELL" as const,
								positionBranch: "market_maker_unwind" as const,
							},
						];
					})
				: [];
		const signature = hashCanonical({
			algorithm_version_id: ids.algorithmVersionId,
			status: decision.status === "blocked" ? "blocked" : "planned",
			reason: decision.reason,
			detail: activePlan?.detail ?? null,
			quotes: (activePlan?.quotes ?? []).map((quote) => ({
				token_id: quote.tokenId,
				level: quote.level,
				limit_price: quote.limitPrice,
				shares: quote.shares,
			})),
			...(plan !== null && plan.takes.length > 0
				? {
						takes: plan.takes.map((take) => ({
							token_id: take.tokenId,
							limit_price: take.limitPrice,
							shares: take.shares,
						})),
					}
				: {}),
			...(sellOrders.length > 0
				? {
						sell_intents: sellOrders.map((sell) => ({
							token_id: sell.tokenId,
							level: sell.level,
							limit_price: sell.limitPrice,
							shares: sell.shares,
						})),
					}
				: {}),
		});
		return {
			status: decision.status,
			reason: decision.reason,
			detail: marketMakerDecisionDetail(
				plannerInput,
				activePlan as unknown as MarketMakerPlan | null,
			),
			spreadCents,
			quoting:
				(activePlan !== null && activePlan.quotes.length > 0) ||
				sellOrders.length > 0,
			signature,
			correlation_id: input.correlationId,
			// IDS_ON_DEMAND: hash the input only for a row or log line that
			// carries the snapshot id. An object-literal closure, not memoized.
			carry() {
				const snapshot = deriveInputSnapshot(DEFINITION, parsedInput);
				return {
					lineage: buildLineage({
						definition: DEFINITION,
						ids,
						inputSnapshot: snapshot.inputSnapshot,
						assignmentId: deps.assignment.assignmentId,
						correlationId: input.correlationId,
					}),
					inputSnapshot: snapshot.inputSnapshot,
					runFacts: snapshot.runFacts,
				};
			},
			orders: [
				...(activePlan?.intents ?? []).map((quote) => ({
					tokenId: quote.tokenId,
					level: quote.level,
					outcome: quote.outcome,
					limitPrice: quote.limitPrice,
					shares: quote.shares,
					sizeUsdc: quote.sizeUsdc,
					...(isV3
						? { positionBranch: "market_maker" as const }
						: isRewardsBand
							? { positionBranch: "rewards_maker" as const }
							: {}),
					...(isRewardsBand &&
					typeof plannerInput.endDateMs === "number" &&
					Number.isFinite(plannerInput.endDateMs)
						? { endDate: new Date(plannerInput.endDateMs).toISOString() }
						: {}),
				})),
				...sellOrders,
			],
			cancellations: (activePlan?.cancels ?? []).map((cancel) => ({
				orderId: cancel.orderId,
				tokenId: cancel.tokenId,
				reason: cancel.reason,
				...(staleOrderIds.has(cancel.orderId) ? { stale: true } : {}),
			})),
			// Frame decisions only cancel; only an evaluation sends a take.
			...(pathKind === "evaluation" && plan !== null && plan.takes.length > 0
				? {
						takes: plan.takes.map((take) => ({
							tokenId: take.tokenId,
							outcome: take.outcome,
							limitPrice: take.limitPrice,
							shares: take.shares,
							sizeUsdc: take.sizeUsdc,
						})),
					}
				: {}),
			...(deps.assignment.entryConfigHash
				? { entryConfigHash: deps.assignment.entryConfigHash }
				: {}),
			plannerDigest: deps.plannerDigest,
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
					activePlan === null
						? null
						: {
								status: activePlan.status,
								reason: activePlan.reason,
								detail: activePlan.detail,
								quotes: activePlan.quotes,
								cancels: activePlan.cancels,
								...(sellOrders.length > 0 && v3Plan !== null
									? { sellIntents: v3Plan.sellIntents }
									: {}),
								...(plan !== null && plan.takes.length > 0
									? { takes: plan.takes }
									: {}),
								diagnostics: activePlan.diagnostics,
							},
				book_quality: deps.facts.bookQuality?.() ?? null,
			},
		};
	}

	function inventory(): MarketMakerInventory | null {
		if (
			exposure === null ||
			lastReadFailed ||
			!(
				deps.now() - exposure.observedAtMs <=
				MARKET_MAKER_STALE_AFTER_MS.account
			)
		)
			return null;
		let shares = 0;
		let openOrders = 0;
		const token0Id =
			deps.assignment.tokens.length === 2
				? deps.assignment.tokens[0]?.tokenId
				: undefined;
		const token1Id =
			deps.assignment.tokens.length === 2
				? deps.assignment.tokens[1]?.tokenId
				: undefined;
		const tokensDistinct =
			token0Id !== undefined &&
			token1Id !== undefined &&
			token0Id.length > 0 &&
			token1Id.length > 0 &&
			token0Id !== token1Id;
		let yesShares: number | null = tokensDistinct ? 0 : null;
		let noShares: number | null = tokensDistinct ? 0 : null;
		for (const row of exposure.rows) {
			if (row.target_id !== deps.targetId) continue;
			if (row.executed_shares > 0) {
				shares += row.executed_shares;
				if (yesShares !== null && noShares !== null) {
					if (row.token_id === token0Id) yesShares += row.executed_shares;
					else if (row.token_id === token1Id) noShares += row.executed_shares;
					else {
						yesShares = null;
						noShares = null;
					}
				}
			}
			if (row.open_orders > 0) openOrders += row.open_orders;
		}
		let unreconciledFills = pendingOwnSharesByToken.size;
		for (const debts of pendingLedgerDebtsByToken.values())
			unreconciledFills += debts.length;
		return { shares, yesShares, noShares, openOrders, unreconciledFills };
	}

	return {
		refreshAccount,
		inventory,
		async decide(input) {
			// A frame can request cancellations before inventory admission.
			// Only the first admitted evaluation ends recovery.
			if (baselineExposureKnown) hydrating = false;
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
			return {
				...decision,
				orders: decision.orders.map((order) => {
					const placementMeta = pendingMetaBySlot.get(
						`${order.tokenId}:${order.level}`,
					);
					return placementMeta ? { ...order, placementMeta } : order;
				}),
			};
		},
		frameCancels(input) {
			if (input.ownOrders.length === 0) return null;
			const { plannerInput, facts } = plannerInputFor(input, false);
			if (isV3) {
				const v3Plan = planV3Intelligent(plannerInput, deps.assignment.config);
				if (v3Plan.status !== "blocked" && v3Plan.cancels.length === 0) {
					return null;
				}
				const stale = new Set(
					staleOwnedV3Bids(plannerInput, deps.assignment.config).map(
						(cancel) => cancel.orderId,
					),
				);
				return buildDecision(input, plannerInput, facts, stale, "frame");
			}
			const nonV3Config: MarketMakerRewardsConfig = {
				...deps.assignment.config,
				engineVersion: deps.assignment.config.engineVersion,
			};
			if (isRewardsBand) {
				const rewardsPlan = planRewardsOverlay(plannerInput, nonV3Config);
				if (
					rewardsPlan.status !== "blocked" &&
					rewardsPlan.cancels.length === 0
				) {
					return null;
				}
				const stale = new Set(
					staleOwnedRewardsBids(plannerInput, nonV3Config).map(
						(cancel) => cancel.orderId,
					),
				);
				return buildDecision(input, plannerInput, facts, stale, "frame");
			}
			// Cheap pure pre-check: hash and build lineage only when something
			// would be cancelled.
			const plan = planTwoSidedQuotes(plannerInput, nonV3Config);
			if (plan.status !== "blocked" && plan.cancels.length === 0) return null;
			const stale = new Set(
				staleOwnedBids(plannerInput, nonV3Config).map(
					(cancel) => cancel.orderId,
				),
			);
			return buildDecision(input, plannerInput, facts, stale, "frame");
		},
	};
}
