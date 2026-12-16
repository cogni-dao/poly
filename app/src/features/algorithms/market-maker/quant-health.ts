// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Pure market-maker quant and health evaluator (`story.5043`).
 * Zero I/O, zero clocks, and outside `planner/` so `MARKET_MAKER_PLANNER_DIGEST` stays untouched.
 */

const DAY_MS = 86_400_000;
const NOON_MS = 43_200_000;
const POLYMARKET_MARKET_PREFIX = "prediction-market:polymarket:";

export const DEFAULT_CANCEL_P95_LIMIT_MS = 2_000;
export const DEFAULT_CANCEL_MIN_SAMPLES = 20;
export const DEFAULT_MARKOUT_HORIZON_MS = 60_000;
export const DEFAULT_MARKOUT_MIN_SAMPLES = 30;
export const DEFAULT_MARKOUT_ADVERSE_MEAN_MAX = -0.01;
export const DEFAULT_MARKOUT_ADVERSE_T_MAX = -2;

export type SampleDepthMilestone =
	| "below_canary"
	| "canary_10_games"
	| "first_look_30"
	| "edge_proof_100";

export type WriterGuardStatus = "applied" | "unavailable";

export type MakerQuantHaltReason =
	| "night_loss_budget"
	| "residual_exceeds_matched"
	| "cancel_p95_breach"
	| "adverse_markout_60s";

export type MakerQuantAlertReason = "unexpected_maker_open_orders";

export type MakerQuantVerdict =
	| "pass"
	| "observe"
	| "warn"
	| "halt"
	| "partial"
	| "insufficient_sample"
	| "not_final";

export interface MakerFillInput {
	readonly conditionId: string;
	readonly tokenId: string;
	readonly side: "BUY" | "SELL" | string;
	readonly shares: number;
	readonly price?: number;
	readonly notionalUsd?: number;
	readonly fillCount?: number;
	readonly timestampMs?: number;
	readonly title?: string | null;
	readonly slug?: string | null;
	readonly transactionHash?: string | null;
}

export interface MakerTradePrint {
	readonly tokenId: string;
	readonly price: number;
	readonly timestampMs: number;
	readonly size?: number;
}

export interface MarketMark {
	readonly closed: boolean | null;
	readonly outcome?: "winner" | "loser" | "unknown" | null;
	readonly tokenPrices?: Readonly<Record<string, number>> | null;
	readonly winnerTokenId?: string | null;
	readonly identityAmbiguous?: boolean;
	readonly title?: string | null;
	readonly slug?: string | null;
}

export interface MakerControlHealthInput {
	readonly algorithmsEndpointStatus: "available" | "unavailable";
	readonly algorithmsEndpointReason?: string | null;
	readonly desiredEnabled: boolean | null;
	readonly stopStatus: string | null;
	readonly observationStatus: string | null;
	readonly resolvedBuildSha: string | null;
	readonly buildShaSource: "observation" | "version" | "none";
	readonly makerOpenOrders: number | null;
	readonly makerOpenOrdersStatus: "available" | "open_orders_unavailable";
	readonly accountWideOpenOrders: number | null;
}

export interface CancelHealthInput {
	readonly status: "available" | "unavailable";
	readonly reason?: string | null;
	readonly buildSha?: string | null;
	readonly expectedBuildSha?: string | null;
	readonly observedAtMs?: number | null;
	readonly n: number;
	readonly censored: number;
	readonly p50Ms: number | null;
	readonly p95Ms: number | null;
	readonly allRecords?: number;
	readonly droppedOtherBuild?: number;
	readonly droppedOtherAccount?: number;
	readonly source?: "loki" | "telemetry_table" | "none";
}

export interface MakerQuantEvaluationInput {
	readonly nowMs: number;
	readonly sinceMs: number;
	readonly untilMs: number;
	readonly nightStartMs: number;
	readonly fills: readonly MakerFillInput[];
	readonly nightFills: readonly MakerFillInput[];
	readonly marks: Readonly<Record<string, MarketMark>>;
	readonly tradesByCondition: Readonly<
		Record<string, readonly MakerTradePrint[]>
	>;
	readonly truncatedTradeConditions?: ReadonlySet<string>;
	readonly contaminatedConditions?: ReadonlySet<string>;
	readonly nightContaminatedConditions?: ReadonlySet<string>;
	readonly writerGuardStatus: WriterGuardStatus;
	readonly writerGuardReason?: string | null;
	readonly nightWriterGuardStatus?: WriterGuardStatus;
	readonly control: MakerControlHealthInput;
	readonly cancel: CancelHealthInput;
	readonly nightLossUsd?: number | null;
	readonly nightLossStopUsd?: number | null;
	readonly markoutHorizonMs?: number;
}

export interface MakerMarketPairSummary {
	readonly conditionId: string;
	readonly title: string | null;
	readonly slug: string | null;
	readonly fillCount: number;
	readonly twoSided: boolean;
	readonly closed: boolean | null;
	readonly matchedShares: number;
	readonly totalShares: number;
	readonly totalCostUsd: number;
	readonly pairCost: number | null;
	readonly matchedPnlUsd: number | null;
	readonly residualPnlUsd: number | null;
	readonly totalPnlUsd: number | null;
}

export interface MakerCohortSummary {
	readonly cohortMarkets: number;
	readonly twoSidedMarkets: number;
	readonly oneSidedMarkets: number;
	readonly markedMarkets: number;
	readonly unmarkedMarkets: number;
	readonly excludedContaminatedConditions: number;
	readonly totalFills: number;
	readonly totalMatchedShares: number;
	readonly totalCostUsd: number;
	readonly meanPairCost: number | null;
	readonly weightedPairCost: number | null;
	readonly pctTwoSided: number | null;
	readonly matchedPnlUsd: number | null;
	readonly residualPnlUsd: number | null;
	readonly markedCohortPnlUsd: number | null;
	readonly markets: readonly MakerMarketPairSummary[];
}

export interface MakerNightSafetySummary {
	readonly nightStartMs: number;
	readonly closedMarkets: number;
	readonly openMarkets: number;
	readonly unmarkedOpenMarkets: number;
	readonly realizedMatchedGainUsd: number;
	readonly conservativeResidualLossUsd: number;
	readonly nightLossUsd: number | null;
	readonly nightLossStopUsd: number | null;
}

export interface MakerMarkoutSummary {
	readonly horizonMs: number;
	readonly n: number;
	readonly mean: number | null;
	readonly std: number | null;
	readonly tStat: number | null;
}

export interface MakerQuantHealthReport {
	readonly window: {
		readonly nowMs: number;
		readonly sinceMs: number;
		readonly untilMs: number;
		readonly nightStartMs: number;
	};
	readonly tuningAllowed: false;
	readonly milestone: SampleDepthMilestone;
	readonly writerGuardStatus: WriterGuardStatus;
	readonly writerGuardReason: string | null;
	readonly cohort: MakerCohortSummary;
	readonly night: MakerNightSafetySummary;
	readonly markout60s: MakerMarkoutSummary;
	readonly markoutPartial: boolean;
	readonly control: MakerControlHealthInput;
	readonly cancel: CancelHealthInput & { readonly gateEligible: boolean };
	readonly unexpectedMakerOpenOrders: boolean;
	readonly haltReasons: readonly MakerQuantHaltReason[];
	readonly alerts: readonly MakerQuantAlertReason[];
	readonly pairVerdict: MakerQuantVerdict;
	readonly markoutVerdict: MakerQuantVerdict;
}

export interface AggregatedLeg {
	readonly conditionId: string;
	readonly tokenId: string;
	readonly shares: number;
	readonly notionalUsd: number;
	readonly vwap: number;
	readonly fillCount: number;
}

export interface ConditionAggregate {
	readonly conditionId: string;
	readonly legs: AggregatedLeg[];
	readonly fillCount: number;
	readonly title: string | null;
	readonly slug: string | null;
}

/** Normalizes condition IDs across ledger rows, Data API fills, and Gamma markets. */
export function normalizeConditionKey(raw: string): string {
	const trimmed = raw.trim().toLowerCase();
	if (trimmed.startsWith(POLYMARKET_MARKET_PREFIX)) {
		return trimmed.slice(POLYMARKET_MARKET_PREFIX.length);
	}
	return trimmed;
}

/** Computes the 12:00Z UTC night session start timestamp from an instant. */
export function computeMakerNightStartMs(nowMs: number): number {
	return Math.floor((nowMs - NOON_MS) / DAY_MS) * DAY_MS + NOON_MS;
}

/** Classifies sample depth for anti-peeking reporting gates. */
export function sampleDepthMilestone(
	cohortMarkets: number,
): SampleDepthMilestone {
	if (cohortMarkets < 10) return "below_canary";
	if (cohortMarkets < 30) return "canary_10_games";
	if (cohortMarkets < 100) return "first_look_30";
	return "edge_proof_100";
}

function isInHalfOpenWindow(
	timestampMs: number | undefined,
	sinceMs: number,
	untilMs: number,
): boolean {
	if (timestampMs === undefined) return true;
	return (
		Number.isFinite(timestampMs) &&
		timestampMs >= sinceMs &&
		timestampMs < untilMs
	);
}

function resolveNotionalUsd(fill: MakerFillInput): number | null {
	if (
		typeof fill.notionalUsd === "number" &&
		Number.isFinite(fill.notionalUsd)
	) {
		return fill.notionalUsd;
	}
	if (typeof fill.price === "number" && Number.isFinite(fill.price)) {
		return fill.price * fill.shares;
	}
	return null;
}

export function collectConditionGroups(
	fills: readonly MakerFillInput[],
	sinceMs: number,
	untilMs: number,
	externalContaminated?: ReadonlySet<string>,
): {
	readonly conditions: readonly ConditionAggregate[];
	readonly contaminated: ReadonlySet<string>;
	readonly excludedContaminatedConditions: number;
} {
	const contaminated = new Set<string>();
	if (externalContaminated) {
		for (const cid of externalContaminated) {
			contaminated.add(normalizeConditionKey(cid));
		}
	}

	const rawByCondition = new Map<
		string,
		{
			legs: Map<
				string,
				{ shares: number; notionalUsd: number; fillCount: number }
			>;
			fillCount: number;
			title: string | null;
			slug: string | null;
		}
	>();

	for (const fill of fills) {
		if (!isInHalfOpenWindow(fill.timestampMs, sinceMs, untilMs)) continue;
		const conditionId = normalizeConditionKey(fill.conditionId);
		if (!conditionId) continue;

		const side = fill.side.toUpperCase();
		if (side !== "BUY") {
			contaminated.add(conditionId);
			continue;
		}
		if (!Number.isFinite(fill.shares) || fill.shares <= 0) continue;
		const notional = resolveNotionalUsd(fill);
		if (notional === null || !Number.isFinite(notional)) continue;

		let cond = rawByCondition.get(conditionId);
		if (!cond) {
			cond = {
				legs: new Map(),
				fillCount: 0,
				title: fill.title ?? null,
				slug: fill.slug ?? null,
			};
			rawByCondition.set(conditionId, cond);
		} else {
			if (!cond.title && fill.title) cond.title = fill.title;
			if (!cond.slug && fill.slug) cond.slug = fill.slug;
		}

		const count = fill.fillCount ?? 1;
		cond.fillCount += count;
		const existing = cond.legs.get(fill.tokenId) ?? {
			shares: 0,
			notionalUsd: 0,
			fillCount: 0,
		};
		existing.shares += fill.shares;
		existing.notionalUsd += notional;
		existing.fillCount += count;
		cond.legs.set(fill.tokenId, existing);
	}

	const conditions: ConditionAggregate[] = [];
	let excludedContaminatedConditions = 0;

	const sortedKeys = [...rawByCondition.keys()].sort();
	for (const conditionId of sortedKeys) {
		if (contaminated.has(conditionId)) {
			excludedContaminatedConditions += 1;
			continue;
		}
		const raw = rawByCondition.get(conditionId);
		if (!raw) continue;
		const legs: AggregatedLeg[] = [];
		for (const tokenId of [...raw.legs.keys()].sort()) {
			const acc = raw.legs.get(tokenId);
			if (!acc || acc.shares <= 0) continue;
			legs.push({
				conditionId,
				tokenId,
				shares: acc.shares,
				notionalUsd: acc.notionalUsd,
				vwap: acc.notionalUsd / acc.shares,
				fillCount: acc.fillCount,
			});
		}
		if (legs.length === 0) continue;
		conditions.push({
			conditionId,
			legs,
			fillCount: raw.fillCount,
			title: raw.title,
			slug: raw.slug,
		});
	}

	return { conditions, contaminated, excludedContaminatedConditions };
}

export function resolveLegMark(
	mark: MarketMark | undefined,
	tokenId: string,
): number | null {
	if (!mark) return null;
	if (mark.identityAmbiguous === true) return null;
	if (mark.outcome === "unknown") return null;

	const mapped = mark.tokenPrices?.[tokenId];
	if (typeof mapped === "number" && Number.isFinite(mapped)) {
		return mapped;
	}
	if (
		mark.winnerTokenId &&
		(mark.outcome === "winner" || mark.outcome === "loser")
	) {
		return tokenId === mark.winnerTokenId ? 1 : 0;
	}
	return null;
}

function summarizeCohort(
	conditions: readonly ConditionAggregate[],
	marksByCondition: ReadonlyMap<string, MarketMark>,
	excludedContaminatedConditions: number,
): MakerCohortSummary {
	const markets: MakerMarketPairSummary[] = [];
	let twoSidedMarkets = 0;
	let oneSidedMarkets = 0;
	let markedMarkets = 0;
	let unmarkedMarkets = 0;
	let totalFills = 0;
	let totalMatchedShares = 0;
	let totalCostUsd = 0;
	let sumPairCost = 0;
	let weightedPairCostNumerator = 0;
	let matchedPnlSum = 0;
	let residualPnlSum = 0;

	for (const cond of conditions) {
		const mark = marksByCondition.get(cond.conditionId);
		const [legA, legB] = cond.legs;
		const twoSided =
			cond.legs.length === 2 && legA !== undefined && legB !== undefined;
		const matchedShares = twoSided ? Math.min(legA.shares, legB.shares) : 0;
		const pairCost = twoSided ? legA.vwap + legB.vwap : null;

		let marketCost = 0;
		let marketShares = 0;
		let allMarked = true;
		const markedLegs: Array<{
			readonly leg: AggregatedLeg;
			readonly price: number;
		}> = [];
		for (const leg of cond.legs) {
			marketCost += leg.notionalUsd;
			marketShares += leg.shares;
			const resolved = resolveLegMark(mark, leg.tokenId);
			if (resolved === null) {
				allMarked = false;
			} else {
				markedLegs.push({ leg, price: resolved });
			}
		}

		let marketMatchedPnl: number | null = null;
		let marketResidualPnl: number | null = null;
		let marketTotalPnl: number | null = null;

		if (allMarked) {
			markedMarkets += 1;
			const [markA, markB] = markedLegs;
			if (twoSided && pairCost !== null && markA && markB) {
				marketMatchedPnl =
					matchedShares * (markA.price + markB.price - pairCost);
			} else {
				marketMatchedPnl = 0;
			}
			let residual = 0;
			for (const entry of markedLegs) {
				residual +=
					(entry.leg.shares - matchedShares) * (entry.price - entry.leg.vwap);
			}
			marketResidualPnl = residual;
			marketTotalPnl = marketMatchedPnl + marketResidualPnl;
			matchedPnlSum += marketMatchedPnl;
			residualPnlSum += marketResidualPnl;
		} else {
			unmarkedMarkets += 1;
		}

		if (twoSided && pairCost !== null) {
			twoSidedMarkets += 1;
			sumPairCost += pairCost;
			totalMatchedShares += matchedShares;
			weightedPairCostNumerator += matchedShares * pairCost;
		} else {
			oneSidedMarkets += 1;
		}

		totalFills += cond.fillCount;
		totalCostUsd += marketCost;

		markets.push({
			conditionId: cond.conditionId,
			title: cond.title ?? mark?.title ?? null,
			slug: cond.slug ?? mark?.slug ?? null,
			fillCount: cond.fillCount,
			twoSided,
			closed: mark?.closed ?? null,
			matchedShares,
			totalShares: marketShares,
			totalCostUsd: marketCost,
			pairCost,
			matchedPnlUsd: marketMatchedPnl,
			residualPnlUsd: marketResidualPnl,
			totalPnlUsd: marketTotalPnl,
		});
	}

	const cohortMarkets = conditions.length;
	const hasAnyCohort = cohortMarkets > 0;
	const allUnmarked = hasAnyCohort && markedMarkets === 0;

	return {
		cohortMarkets,
		twoSidedMarkets,
		oneSidedMarkets,
		markedMarkets,
		unmarkedMarkets,
		excludedContaminatedConditions,
		totalFills,
		totalMatchedShares,
		totalCostUsd,
		meanPairCost: twoSidedMarkets > 0 ? sumPairCost / twoSidedMarkets : null,
		weightedPairCost:
			totalMatchedShares > 0
				? weightedPairCostNumerator / totalMatchedShares
				: null,
		pctTwoSided: hasAnyCohort ? twoSidedMarkets / cohortMarkets : null,
		matchedPnlUsd: !hasAnyCohort ? 0 : allUnmarked ? null : matchedPnlSum,
		residualPnlUsd: !hasAnyCohort ? 0 : allUnmarked ? null : residualPnlSum,
		markedCohortPnlUsd: !hasAnyCohort
			? 0
			: allUnmarked
				? null
				: matchedPnlSum + residualPnlSum,
		markets,
	};
}

function summarizeNightSafety(
	nightConditions: readonly ConditionAggregate[],
	marksByCondition: ReadonlyMap<string, MarketMark>,
	nightStartMs: number,
	nightLossUsd: number | null,
	nightLossStopUsd: number | null,
): MakerNightSafetySummary {
	let closedMarkets = 0;
	let openMarkets = 0;
	let unmarkedOpenMarkets = 0;
	let realizedMatchedGainUsd = 0;
	let closedResidualPnl = 0;

	for (const cond of nightConditions) {
		const mark = marksByCondition.get(cond.conditionId);
		const [legA, legB] = cond.legs;
		const twoSided =
			cond.legs.length === 2 && legA !== undefined && legB !== undefined;
		const matchedShares = twoSided ? Math.min(legA.shares, legB.shares) : 0;
		const pairCost = twoSided ? legA.vwap + legB.vwap : null;

		if (mark?.closed === true) {
			closedMarkets += 1;
			if (twoSided && pairCost !== null) {
				const markA = resolveLegMark(mark, legA.tokenId);
				const markB = resolveLegMark(mark, legB.tokenId);
				if (markA !== null && markB !== null) {
					realizedMatchedGainUsd += matchedShares * (markA + markB - pairCost);
				}
			}
			for (const leg of cond.legs) {
				const excessShares = leg.shares - matchedShares;
				const excessMark = resolveLegMark(mark, leg.tokenId) ?? 0;
				closedResidualPnl +=
					excessShares * excessMark - excessShares * leg.vwap;
			}
		} else {
			openMarkets += 1;
			const anyUnmarked = cond.legs.some(
				(leg) => resolveLegMark(mark, leg.tokenId) === null,
			);
			if (anyUnmarked) unmarkedOpenMarkets += 1;
		}
	}

	return {
		nightStartMs,
		closedMarkets,
		openMarkets,
		unmarkedOpenMarkets,
		realizedMatchedGainUsd,
		conservativeResidualLossUsd: Math.max(0, -closedResidualPnl),
		nightLossUsd,
		nightLossStopUsd,
	};
}

const MARKOUT_TOLERANCE_MS = 5_000;

function resolveMarkoutSamplePrice(
	sortedTrades: readonly MakerTradePrint[],
	tokenId: string,
	fillTimestampMs: number,
	targetTs: number,
): number | null {
	let weightedShares = 0;
	let weightedNotional = 0;
	let lastBeforeTarget: MakerTradePrint | null = null;

	for (const trade of sortedTrades) {
		if (trade.tokenId !== tokenId) continue;
		if (trade.timestampMs <= fillTimestampMs) continue;
		if (!Number.isFinite(trade.price)) continue;

		// Parity with market-maker-canary-read.mjs: size-weighted prints in [target ± 5s],
		// else the latest print inside (fillTs, targetTs]; never unbounded hours later.
		if (Math.abs(trade.timestampMs - targetTs) <= MARKOUT_TOLERANCE_MS) {
			const sz =
				typeof trade.size === "number" &&
				Number.isFinite(trade.size) &&
				trade.size > 0
					? trade.size
					: 1;
			weightedShares += sz;
			weightedNotional += sz * trade.price;
		}
		if (trade.timestampMs <= targetTs) {
			lastBeforeTarget = trade;
		} else if (trade.timestampMs > targetTs + MARKOUT_TOLERANCE_MS) {
			break;
		}
	}

	if (weightedShares > 0) return weightedNotional / weightedShares;
	return lastBeforeTarget ? lastBeforeTarget.price : null;
}

function summarizeMarkout60s(
	fills: readonly MakerFillInput[],
	sinceMs: number,
	untilMs: number,
	contaminated: ReadonlySet<string>,
	tradesByCondition: ReadonlyMap<string, readonly MakerTradePrint[]>,
	truncatedTradeConditions: ReadonlySet<string>,
	horizonMs: number,
): {
	readonly markout60s: MakerMarkoutSummary;
	readonly markoutPartial: boolean;
} {
	let markoutPartial = false;
	const sortedTradesByCond = new Map<string, readonly MakerTradePrint[]>();
	const getSortedTrades = (conditionId: string): readonly MakerTradePrint[] => {
		const cached = sortedTradesByCond.get(conditionId);
		if (cached) return cached;
		const raw = tradesByCondition.get(conditionId) ?? [];
		const sorted = [...raw].sort((a, b) => a.timestampMs - b.timestampMs);
		sortedTradesByCond.set(conditionId, sorted);
		return sorted;
	};

	const deltas: number[] = [];
	for (const fill of fills) {
		if (fill.side.toUpperCase() !== "BUY") continue;
		if (fill.timestampMs === undefined || !Number.isFinite(fill.timestampMs)) {
			continue;
		}
		if (!isInHalfOpenWindow(fill.timestampMs, sinceMs, untilMs)) continue;
		if (typeof fill.price !== "number" || !Number.isFinite(fill.price)) {
			continue;
		}
		const conditionId = normalizeConditionKey(fill.conditionId);
		if (!conditionId || contaminated.has(conditionId)) continue;

		if (truncatedTradeConditions.has(conditionId)) {
			markoutPartial = true;
		}

		const targetTs = fill.timestampMs + horizonMs;
		if (targetTs > untilMs) continue;

		const trades = getSortedTrades(conditionId);
		const laterPrice = resolveMarkoutSamplePrice(
			trades,
			fill.tokenId,
			fill.timestampMs,
			targetTs,
		);
		if (laterPrice !== null) {
			deltas.push(laterPrice - fill.price);
		}
	}

	const n = deltas.length;
	if (n === 0) {
		return {
			markout60s: { horizonMs, n: 0, mean: null, std: null, tStat: null },
			markoutPartial,
		};
	}

	let sum = 0;
	for (const d of deltas) sum += d;
	const mean = sum / n;
	if (n < 2) {
		return {
			markout60s: { horizonMs, n, mean, std: null, tStat: null },
			markoutPartial,
		};
	}

	let sumSq = 0;
	for (const d of deltas) {
		const diff = d - mean;
		sumSq += diff * diff;
	}
	const std = Math.sqrt(sumSq / (n - 1));
	const se = std / Math.sqrt(n);
	const tStat = se > 0 ? mean / se : null;

	return {
		markout60s: { horizonMs, n, mean, std, tStat },
		markoutPartial,
	};
}

function buildShaPrefixMatch(
	observed: string | null | undefined,
	expected: string | null | undefined,
): boolean {
	if (!observed || !expected) return false;
	const a = observed.trim().toLowerCase();
	const b = expected.trim().toLowerCase();
	if (a.length < 7 || b.length < 7) return false;
	return a.startsWith(b) || b.startsWith(a);
}

function isCancelGateEligible(
	cancel: CancelHealthInput,
	nightStartMs: number,
): boolean {
	if (cancel.status !== "available") return false;
	if (cancel.n < DEFAULT_CANCEL_MIN_SAMPLES) return false;
	if (!buildShaPrefixMatch(cancel.buildSha, cancel.expectedBuildSha)) {
		return false;
	}
	if (
		typeof cancel.observedAtMs !== "number" ||
		!Number.isFinite(cancel.observedAtMs) ||
		cancel.observedAtMs < nightStartMs
	) {
		return false;
	}
	return true;
}

function resolvePairVerdict(
	writerGuardStatus: WriterGuardStatus,
	algorithmsEndpointStatus: "available" | "unavailable",
	haltReasons: readonly MakerQuantHaltReason[],
	cohort: MakerCohortSummary,
): MakerQuantVerdict {
	if (
		writerGuardStatus !== "applied" ||
		algorithmsEndpointStatus !== "available"
	) {
		return "not_final";
	}
	if (
		haltReasons.includes("residual_exceeds_matched") ||
		haltReasons.includes("night_loss_budget")
	) {
		return "halt";
	}
	if (
		cohort.cohortMarkets < 10 ||
		(cohort.unmarkedMarkets > 0 && cohort.markedMarkets === 0)
	) {
		return "insufficient_sample";
	}
	if (cohort.meanPairCost !== null && cohort.meanPairCost > 1.0) {
		return "warn";
	}
	if (
		cohort.meanPairCost !== null &&
		cohort.meanPairCost <= 0.985 &&
		(cohort.markedCohortPnlUsd ?? 0) > 0
	) {
		return "pass";
	}
	return "observe";
}

function resolveMarkoutVerdict(
	writerGuardStatus: WriterGuardStatus,
	algorithmsEndpointStatus: "available" | "unavailable",
	markoutPartial: boolean,
	haltReasons: readonly MakerQuantHaltReason[],
	markout60s: MakerMarkoutSummary,
): MakerQuantVerdict {
	if (
		writerGuardStatus !== "applied" ||
		algorithmsEndpointStatus !== "available"
	) {
		return "not_final";
	}
	if (markoutPartial) {
		return "partial";
	}
	if (haltReasons.includes("adverse_markout_60s")) {
		return "halt";
	}
	if (markout60s.n < DEFAULT_MARKOUT_MIN_SAMPLES) {
		return "insufficient_sample";
	}
	if ((markout60s.mean ?? 0) >= 0) {
		return "pass";
	}
	return "observe";
}

/**
 * Evaluates pair accounting, closed-market residual losses, 60s markout, cancel health,
 * control/open-order invariants, and anti-peeking milestones from pure inputs.
 */
export function evaluateMakerQuantHealth(
	input: MakerQuantEvaluationInput,
): MakerQuantHealthReport {
	const marksByCondition = new Map<string, MarketMark>();
	for (const [cid, mark] of Object.entries(input.marks)) {
		marksByCondition.set(normalizeConditionKey(cid), mark);
	}

	const tradesByCondition = new Map<string, readonly MakerTradePrint[]>();
	for (const [cid, trades] of Object.entries(input.tradesByCondition)) {
		tradesByCondition.set(normalizeConditionKey(cid), trades);
	}

	const truncatedSet = new Set<string>();
	if (input.truncatedTradeConditions) {
		for (const cid of input.truncatedTradeConditions) {
			truncatedSet.add(normalizeConditionKey(cid));
		}
	}

	const cohortGroups = collectConditionGroups(
		input.fills,
		input.sinceMs,
		input.untilMs,
		input.contaminatedConditions,
	);
	const cohort = summarizeCohort(
		cohortGroups.conditions,
		marksByCondition,
		cohortGroups.excludedContaminatedConditions,
	);

	const nightGroups = collectConditionGroups(
		input.nightFills,
		input.nightStartMs,
		input.untilMs,
		input.nightContaminatedConditions ?? input.contaminatedConditions,
	);
	const night = summarizeNightSafety(
		nightGroups.conditions,
		marksByCondition,
		input.nightStartMs,
		input.nightLossUsd ?? null,
		input.nightLossStopUsd ?? null,
	);

	const horizonMs = input.markoutHorizonMs ?? DEFAULT_MARKOUT_HORIZON_MS;
	const { markout60s, markoutPartial } = summarizeMarkout60s(
		input.fills,
		input.sinceMs,
		input.untilMs,
		cohortGroups.contaminated,
		tradesByCondition,
		truncatedSet,
		horizonMs,
	);

	const gateEligible = isCancelGateEligible(input.cancel, input.nightStartMs);
	const cancelP95Breach =
		gateEligible &&
		(input.cancel.p95Ms === null
			? input.cancel.censored > 0
			: input.cancel.p95Ms > DEFAULT_CANCEL_P95_LIMIT_MS);

	const nightGuardApplied =
		(input.nightWriterGuardStatus ?? input.writerGuardStatus) === "applied";

	const haltReasons: MakerQuantHaltReason[] = [];
	if (
		night.nightLossUsd !== null &&
		night.nightLossStopUsd !== null &&
		night.nightLossUsd >= night.nightLossStopUsd
	) {
		haltReasons.push("night_loss_budget");
	}
	if (
		nightGuardApplied &&
		night.closedMarkets > 0 &&
		night.conservativeResidualLossUsd >
			Math.max(0, night.realizedMatchedGainUsd)
	) {
		haltReasons.push("residual_exceeds_matched");
	}
	if (cancelP95Breach) {
		haltReasons.push("cancel_p95_breach");
	}
	if (
		input.writerGuardStatus === "applied" &&
		!markoutPartial &&
		markout60s.n >= DEFAULT_MARKOUT_MIN_SAMPLES &&
		markout60s.mean !== null &&
		markout60s.mean < DEFAULT_MARKOUT_ADVERSE_MEAN_MAX &&
		markout60s.tStat !== null &&
		markout60s.tStat <= DEFAULT_MARKOUT_ADVERSE_T_MAX
	) {
		haltReasons.push("adverse_markout_60s");
	}

	const unexpectedMakerOpenOrders =
		input.control.stopStatus === "confirmed" &&
		input.control.makerOpenOrders !== null &&
		input.control.makerOpenOrders > 0;

	const alerts: MakerQuantAlertReason[] = [];
	if (unexpectedMakerOpenOrders) {
		alerts.push("unexpected_maker_open_orders");
	}

	const pairVerdict = resolvePairVerdict(
		input.writerGuardStatus,
		input.control.algorithmsEndpointStatus,
		haltReasons,
		cohort,
	);
	const markoutVerdict = resolveMarkoutVerdict(
		input.writerGuardStatus,
		input.control.algorithmsEndpointStatus,
		markoutPartial,
		haltReasons,
		markout60s,
	);

	return {
		window: {
			nowMs: input.nowMs,
			sinceMs: input.sinceMs,
			untilMs: input.untilMs,
			nightStartMs: input.nightStartMs,
		},
		tuningAllowed: false,
		milestone: sampleDepthMilestone(cohort.cohortMarkets),
		writerGuardStatus: input.writerGuardStatus,
		writerGuardReason: input.writerGuardReason ?? null,
		cohort,
		night,
		markout60s,
		markoutPartial,
		control: input.control,
		cancel: {
			...input.cancel,
			gateEligible,
		},
		unexpectedMakerOpenOrders,
		haltReasons,
		alerts,
		pairVerdict,
		markoutVerdict,
	};
}
