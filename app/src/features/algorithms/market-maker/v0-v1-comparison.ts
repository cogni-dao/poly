// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Pure side-by-side calibration and `v0`-vs-`v1` comparison evaluator for
 * `poly.market-maker.two-sided` (`market-making-roadmap` P2-P3, `task.1791071103`).
 *
 * Invariants:
 * - ZERO_IO: pure calculations only; outside `planner/` so `MARKET_MAKER_PLANNER_DIGEST` stays untouched.
 * - REUSE_COHORT_MATH: delegates fill aggregation & mark resolution to `quant-health.ts`.
 * - HONEST_MARKOUT_SOURCE: keeps `book_mid` strictly separate from `trade_tape_proxy`
 *   and `missing`; never silently substitutes or zero-fills missing samples.
 * - FAIL_CLOSED_RECONCILIATION: reconciles Polymarket `/v2/activity` maker fills
 *   (never `/v2/trades` for fills) against saved ledger legs, filtering contamination
 *   on both sides and reporting `unavailable` on truncation or error.
 */

import {
	type CancelHealthInput,
	collectConditionGroups,
	DEFAULT_MARKOUT_MIN_SAMPLES,
	type MakerFillInput,
	type MakerTradePrint,
	type MarketMark,
	normalizeConditionKey,
	resolveLegMark,
} from "./quant-health";

export const RN1_WALLET_ADDRESS = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";

export const MARKOUT_HORIZONS_MS = Object.freeze({
	short30s: 30_000,
	long60s: 60_000,
});

export type MarkoutSource = "book_mid" | "trade_tape_proxy" | "missing";

export interface BookMidSample {
	readonly tokenId: string;
	readonly timestampMs: number;
	readonly mid: number;
}

export interface DualHorizonMarkoutReport {
	readonly horizonMs: number;
	readonly source: MarkoutSource;
	readonly n: number;
	readonly missingCount: number;
	readonly partial: boolean;
	readonly mean: number | null;
	readonly std: number | null;
	readonly tStat: number | null;
}

export interface LedgerLegSummary {
	readonly conditionId: string;
	readonly tokenId: string;
	readonly side: string;
	readonly fillsCount: number;
	readonly shares: number;
	readonly notionalUsd: number;
	readonly vwap: number;
}

export interface ActivityLedgerReconciliation {
	readonly status: "matched" | "drift" | "unavailable";
	readonly reason: string | null;
	readonly activityFillCount: number;
	readonly ledgerOrderRowCount: number | null;
	readonly activityShares: number;
	readonly ledgerShares: number | null;
	readonly sharesDelta: number | null;
	readonly activityConditionCount: number;
	readonly ledgerConditionCount: number | null;
	readonly onlyInActivityConditions: readonly string[];
	readonly onlyInLedgerConditions: readonly string[];
}

export interface MarketInventoryComparisonRow {
	readonly conditionId: string;
	readonly title: string | null;
	readonly slug: string | null;
	readonly twoSided: boolean;
	readonly settled: boolean;
	readonly closed: boolean | null;
	readonly fillCount: number;
	readonly matchedShares: number;
	readonly unmatchedShares: number;
	readonly matchedShareRatio: number;
	readonly matchedNotionalUsd: number;
	readonly unmatchedExposureUsd: number;
	readonly pairCost: number | null;
	readonly matchedPnlUsd: number | null;
	readonly residualPnlUsd: number | null;
	readonly totalPnlUsd: number | null;
	readonly rn1PairCost: number | null;
	readonly deltaPairCostCents: number | null;
}

export interface VersionCohortInventorySummary {
	readonly cohortMarkets: number;
	readonly settledMarkets: number;
	readonly markedMarkets: number;
	readonly unmarkedMarkets: number;
	readonly twoSidedMarkets: number;
	readonly oneSidedMarkets: number;
	readonly excludedContaminatedConditions: number;
	readonly totalFills: number;
	readonly totalMatchedShares: number;
	readonly totalUnmatchedShares: number;
	readonly matchedShareRatio: number | null;
	readonly totalCostUsd: number;
	readonly matchedNotionalUsd: number;
	readonly unmatchedExposureUsd: number;
	readonly weightedPairCost: number | null;
	readonly rn1OverlapMarkets: number;
	readonly rn1WeightedPairCost: number | null;
	readonly deltaVsRn1Cents: number | null;
	readonly matchedPnlUsd: number | null;
	readonly residualPnlUsd: number | null;
	readonly markedTotalPnlUsd: number | null;
	readonly markets: readonly MarketInventoryComparisonRow[];
}

export interface NetPnlRead {
	readonly status: "available" | "unavailable";
	readonly valueUsdc: number | null;
	readonly reason: string | null;
}

export interface MakerLaneEvaluationInput {
	readonly label: "v0_prod" | "v1_candidate";
	readonly env: "production" | "candidate-a";
	readonly billingAccountId: string;
	readonly walletAddress: string | null;
	readonly buildSha: string | null;
	readonly plannerDigest: string | null;
	readonly plannerDigestConflict?: boolean | undefined;
	readonly plannerDigestUnavailableReason?: string | null | undefined;
	readonly engineVersion: "v0" | "v1" | "unknown";
	readonly realizedLegCap?: boolean | null | undefined;
	readonly sinceMs: number;
	readonly untilMs: number;
	readonly fills: readonly MakerFillInput[];
	readonly activityTruncated?: boolean;
	readonly activityError?: string | null;
	readonly rn1Fills?: readonly MakerFillInput[];
	readonly ledgerLegs?: readonly LedgerLegSummary[] | null;
	readonly ledgerFillsTruncated?: boolean;
	readonly ledgerUnavailableReason?: string | null;
	readonly writerGuardStatus: "applied" | "unavailable";
	readonly writerGuardReason?: string | null;
	readonly marks: Readonly<Record<string, MarketMark>>;
	readonly bookMidSamplesByCondition?: Readonly<
		Record<string, readonly BookMidSample[]>
	>;
	readonly tradesByCondition?: Readonly<
		Record<string, readonly MakerTradePrint[]>
	>;
	readonly truncatedTradeConditions?: ReadonlySet<string>;
	readonly contaminatedConditions?: ReadonlySet<string>;
	readonly cancel: CancelHealthInput;
	readonly windowNetPnl: NetPnlRead;
	readonly kpiNetPnl7d: NetPnlRead & {
		readonly metricId: string | null;
		readonly goalBound: boolean | null;
	};
}

export interface MakerLaneComparisonSnapshot {
	readonly label: "v0_prod" | "v1_candidate";
	readonly env: "production" | "candidate-a";
	readonly billingAccountId: string;
	readonly walletAddress: string | null;
	readonly buildSha: string | null;
	readonly plannerDigest: string | null;
	readonly plannerDigestConflict: boolean;
	readonly plannerDigestUnavailableReason: string | null;
	readonly engineVersion: "v0" | "v1" | "unknown";
	readonly realizedLegCap: boolean | null;
	readonly writerGuard: {
		readonly status: "applied" | "unavailable";
		readonly reason: string | null;
	};
	readonly cancel: CancelHealthInput & { readonly gatePassed: boolean };
	readonly inventory: VersionCohortInventorySummary;
	readonly markout30s: DualHorizonMarkoutReport;
	readonly markout60s: DualHorizonMarkoutReport;
	readonly reconciliation: ActivityLedgerReconciliation;
	readonly windowNetPnl: NetPnlRead;
	readonly kpiNetPnl7d: NetPnlRead & {
		readonly metricId: string | null;
		readonly goalBound: boolean | null;
	};
}

export interface VersionComparisonReport {
	readonly generatedAtIso: string;
	readonly window: { readonly sinceMs: number; readonly untilMs: number };
	readonly v0: MakerLaneComparisonSnapshot;
	readonly v1: MakerLaneComparisonSnapshot;
	readonly deltas: {
		readonly cancelP95Ms: number | null;
		readonly weightedPairCostCents: number | null;
		readonly matchedShareRatio: number | null;
		readonly unmatchedExposureUsd: number;
		readonly markout30sCents: number | null;
		readonly markout60sCents: number | null;
		readonly markedTotalPnlUsd: number | null;
		readonly windowNetPnlUsdc: number | null;
		readonly kpiNetPnl7dUsdc: number | null;
	};
	readonly v2PromotionGate: {
		readonly ready: boolean;
		readonly prodGoalBound: boolean;
		readonly candidateGoalBound: boolean | null;
		readonly unmetPrerequisites: readonly string[];
	};
}

const MARKOUT_WINDOW_MS = 5_000;
const CANCEL_P95_GATE_MS = 2_000;
const CANCEL_MIN_SAMPLES = 20;
const CANARY_MIN_MARKETS = 10;
const CANARY_MIN_FILLS = 150;
const SHARES_RECONCILE_EPS = 1e-4;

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

function summarizeMarkoutHorizon(input: {
	readonly fills: readonly MakerFillInput[];
	readonly sinceMs: number;
	readonly untilMs: number;
	readonly horizonMs: number;
	readonly contaminated: ReadonlySet<string>;
	readonly bookMidSamplesByCondition: Readonly<
		Record<string, readonly BookMidSample[]>
	>;
	readonly tradesByCondition: Readonly<
		Record<string, readonly MakerTradePrint[]>
	>;
	readonly truncatedTradeConditions: ReadonlySet<string>;
}): DualHorizonMarkoutReport {
	const midDeltas: number[] = [];
	const proxyDeltas: number[] = [];
	let missingCount = 0;
	let partial = false;
	const truncatedTradeConditions = new Set(
		Array.from(input.truncatedTradeConditions, normalizeConditionKey),
	);

	// Pre-index & sort per (condition, tokenId) once to stay O(P log P + F).
	const sortedMidsByKey = new Map<string, readonly BookMidSample[]>();
	for (const [rawCid, list] of Object.entries(
		input.bookMidSamplesByCondition,
	)) {
		const cid = normalizeConditionKey(rawCid);
		const byToken = new Map<string, BookMidSample[]>();
		for (const s of list) {
			if (!Number.isFinite(s.mid) || !Number.isFinite(s.timestampMs)) continue;
			const arr = byToken.get(s.tokenId);
			if (arr) arr.push(s);
			else byToken.set(s.tokenId, [s]);
		}
		for (const [tokenId, arr] of byToken) {
			arr.sort((a, b) => a.timestampMs - b.timestampMs);
			sortedMidsByKey.set(`${cid}|${tokenId}`, arr);
		}
	}

	const sortedTradesByKey = new Map<string, readonly MakerTradePrint[]>();
	for (const [rawCid, list] of Object.entries(input.tradesByCondition)) {
		const cid = normalizeConditionKey(rawCid);
		const byToken = new Map<string, MakerTradePrint[]>();
		for (const p of list) {
			if (!Number.isFinite(p.price) || !Number.isFinite(p.timestampMs))
				continue;
			const arr = byToken.get(p.tokenId);
			if (arr) arr.push(p);
			else byToken.set(p.tokenId, [p]);
		}
		for (const [tokenId, arr] of byToken) {
			arr.sort((a, b) => a.timestampMs - b.timestampMs);
			sortedTradesByKey.set(`${cid}|${tokenId}`, arr);
		}
	}

	const resolveFromMids = (
		samples: readonly BookMidSample[],
		fillTs: number,
		targetTs: number,
	): number | null => {
		let closest: BookMidSample | null = null;
		let bestDist = Number.POSITIVE_INFINITY;
		for (const s of samples) {
			if (s.timestampMs <= fillTs) continue;
			if (s.timestampMs > targetTs + MARKOUT_WINDOW_MS) break;
			const dist = Math.abs(s.timestampMs - targetTs);
			if (dist <= MARKOUT_WINDOW_MS && dist < bestDist) {
				closest = s;
				bestDist = dist;
			}
		}
		return closest ? closest.mid : null;
	};

	const resolveFromTrades = (
		prints: readonly MakerTradePrint[],
		fillTs: number,
		targetTs: number,
	): number | null => {
		let weightedSum = 0;
		let weightTotal = 0;
		let lastBeforeTarget: MakerTradePrint | null = null;
		for (const p of prints) {
			if (p.timestampMs <= fillTs) continue;
			if (p.timestampMs > targetTs + MARKOUT_WINDOW_MS) break;
			if (p.timestampMs <= targetTs) lastBeforeTarget = p;
			if (Math.abs(p.timestampMs - targetTs) <= MARKOUT_WINDOW_MS) {
				const w =
					typeof p.size === "number" && Number.isFinite(p.size) && p.size > 0
						? p.size
						: 1;
				weightedSum += p.price * w;
				weightTotal += w;
			}
		}
		if (weightTotal > 0) return weightedSum / weightTotal;
		return lastBeforeTarget ? lastBeforeTarget.price : null;
	};

	for (const fill of input.fills) {
		if (fill.side.toUpperCase() !== "BUY") continue;
		if (
			fill.timestampMs === undefined ||
			!Number.isFinite(fill.timestampMs) ||
			fill.timestampMs < input.sinceMs ||
			fill.timestampMs >= input.untilMs ||
			typeof fill.price !== "number" ||
			!Number.isFinite(fill.price)
		) {
			continue;
		}
		const cid = normalizeConditionKey(fill.conditionId);
		if (!cid || input.contaminated.has(cid)) continue;
		const targetTs = fill.timestampMs + input.horizonMs;
		if (targetTs > input.untilMs) {
			missingCount += 1;
			continue;
		}

		const key = `${cid}|${fill.tokenId}`;
		const mids = sortedMidsByKey.get(key);
		if (mids) {
			const mid = resolveFromMids(mids, fill.timestampMs, targetTs);
			if (mid !== null) {
				midDeltas.push(mid - fill.price);
				continue;
			}
		}

		if (truncatedTradeConditions.has(cid)) partial = true;
		const prints = sortedTradesByKey.get(key);
		if (prints) {
			const proxy = resolveFromTrades(prints, fill.timestampMs, targetTs);
			if (proxy !== null) {
				proxyDeltas.push(proxy - fill.price);
				continue;
			}
		}
		missingCount += 1;
	}

	const useMid = midDeltas.length > 0;
	const source: MarkoutSource = useMid
		? "book_mid"
		: proxyDeltas.length > 0
			? "trade_tape_proxy"
			: "missing";
	// Never mix trade-tape proxies into a book_mid markout average.
	const chosen = useMid ? midDeltas : proxyDeltas;
	if (useMid && proxyDeltas.length > 0) {
		missingCount += proxyDeltas.length;
		partial = true;
	}
	if (missingCount > 0 && chosen.length > 0) {
		partial = true;
	}
	const n = chosen.length;
	if (n === 0) {
		return {
			horizonMs: input.horizonMs,
			source: "missing",
			n: 0,
			missingCount,
			partial,
			mean: null,
			std: null,
			tStat: null,
		};
	}
	const mean = chosen.reduce((a, b) => a + b, 0) / n;
	if (n < 2) {
		return {
			horizonMs: input.horizonMs,
			source,
			n,
			missingCount,
			partial,
			mean,
			std: null,
			tStat: null,
		};
	}
	const variance =
		chosen.reduce((acc, d) => acc + (d - mean) ** 2, 0) / (n - 1);
	const std = Math.sqrt(variance);
	const se = std / Math.sqrt(n);
	return {
		horizonMs: input.horizonMs,
		source,
		n,
		missingCount,
		partial,
		mean,
		std,
		tStat: se > 0 ? mean / se : null,
	};
}

/**
 * Reconcile Data API `/v2/activity` maker BUY fills with `poly.account.maker-ledger-snapshot.v1` legs.
 * Fails closed (`unavailable`) when activity or ledger reads errored or truncated.
 */
export function reconcileActivityWithLedger(input: {
	readonly activityFills: readonly MakerFillInput[];
	readonly sinceMs: number;
	readonly untilMs: number;
	readonly contaminated: ReadonlySet<string>;
	readonly activityTruncated?: boolean;
	readonly activityError?: string | null;
	readonly ledgerLegs?: readonly LedgerLegSummary[] | null;
	readonly ledgerFillsTruncated?: boolean;
	readonly ledgerUnavailableReason?: string | null;
}): ActivityLedgerReconciliation {
	const filtered = input.activityFills.filter((f) => {
		const cid = normalizeConditionKey(f.conditionId);
		return (
			f.side.toUpperCase() === "BUY" &&
			cid.length > 0 &&
			!input.contaminated.has(cid) &&
			Number.isFinite(f.shares) &&
			f.shares > 0 &&
			(f.timestampMs === undefined ||
				(f.timestampMs >= input.sinceMs && f.timestampMs < input.untilMs))
		);
	});
	const actConditions = new Set(
		filtered.map((f) => normalizeConditionKey(f.conditionId)),
	);
	const actCount = filtered.reduce((sum, f) => sum + (f.fillCount ?? 1), 0);
	const actShares = filtered.reduce((sum, f) => sum + f.shares, 0);

	if (input.activityError) {
		return {
			status: "unavailable",
			reason: `activity_error:${input.activityError}`,
			activityFillCount: actCount,
			ledgerOrderRowCount: null,
			activityShares: actShares,
			ledgerShares: null,
			sharesDelta: null,
			activityConditionCount: actConditions.size,
			ledgerConditionCount: null,
			onlyInActivityConditions: [...actConditions].sort(),
			onlyInLedgerConditions: [],
		};
	}
	if (input.activityTruncated) {
		return {
			status: "unavailable",
			reason: "activity_truncated",
			activityFillCount: actCount,
			ledgerOrderRowCount: null,
			activityShares: actShares,
			ledgerShares: null,
			sharesDelta: null,
			activityConditionCount: actConditions.size,
			ledgerConditionCount: null,
			onlyInActivityConditions: [...actConditions].sort(),
			onlyInLedgerConditions: [],
		};
	}
	if (!input.ledgerLegs) {
		return {
			status: "unavailable",
			reason: input.ledgerUnavailableReason ?? "ledger_snapshot_unavailable",
			activityFillCount: actCount,
			ledgerOrderRowCount: null,
			activityShares: actShares,
			ledgerShares: null,
			sharesDelta: null,
			activityConditionCount: actConditions.size,
			ledgerConditionCount: null,
			onlyInActivityConditions: [...actConditions].sort(),
			onlyInLedgerConditions: [],
		};
	}
	if (input.ledgerFillsTruncated) {
		return {
			status: "unavailable",
			reason: "ledger_fills_truncated",
			activityFillCount: actCount,
			ledgerOrderRowCount: null,
			activityShares: actShares,
			ledgerShares: null,
			sharesDelta: null,
			activityConditionCount: actConditions.size,
			ledgerConditionCount: null,
			onlyInActivityConditions: [...actConditions].sort(),
			onlyInLedgerConditions: [],
		};
	}

	const buyLegs = input.ledgerLegs.filter((l) => {
		const cid = normalizeConditionKey(l.conditionId);
		return (
			l.side.toUpperCase() === "BUY" &&
			cid.length > 0 &&
			!input.contaminated.has(cid)
		);
	});
	const ledgerConditions = new Set(
		buyLegs.map((l) => normalizeConditionKey(l.conditionId)),
	);
	const ledgerCount = buyLegs.reduce((sum, l) => sum + l.fillsCount, 0);
	const ledgerShares = buyLegs.reduce((sum, l) => sum + l.shares, 0);
	const onlyInActivity = [...actConditions]
		.filter((c) => !ledgerConditions.has(c))
		.sort();
	const onlyInLedger = [...ledgerConditions]
		.filter((c) => !actConditions.has(c))
		.sort();
	const sharesDelta = actShares - ledgerShares;
	const matched =
		Math.abs(sharesDelta) <= SHARES_RECONCILE_EPS &&
		onlyInActivity.length === 0 &&
		onlyInLedger.length === 0;

	return {
		status: matched ? "matched" : "drift",
		reason: matched ? null : "activity_ledger_mismatch",
		activityFillCount: actCount,
		ledgerOrderRowCount: ledgerCount,
		activityShares: actShares,
		ledgerShares,
		sharesDelta,
		activityConditionCount: actConditions.size,
		ledgerConditionCount: ledgerConditions.size,
		onlyInActivityConditions: onlyInActivity,
		onlyInLedgerConditions: onlyInLedger,
	};
}

/** Pure: compute inventory breakdown, pair cost, and dual-horizon markout for one lane. */
export function evaluateMakerLaneSnapshot(
	input: MakerLaneEvaluationInput,
): MakerLaneComparisonSnapshot {
	const marksMap = new Map<string, MarketMark>();
	for (const [rawCid, mark] of Object.entries(input.marks)) {
		marksMap.set(normalizeConditionKey(rawCid), mark);
	}

	const cohort = collectConditionGroups(
		input.fills,
		input.sinceMs,
		input.untilMs,
		input.contaminatedConditions,
	);
	const rn1Cohort = collectConditionGroups(
		input.rn1Fills ?? [],
		0,
		Number.POSITIVE_INFINITY,
	);
	const rn1ByCond = new Map(
		rn1Cohort.conditions.map((c) => [c.conditionId, c]),
	);

	const rows: MarketInventoryComparisonRow[] = [];
	let settledMarkets = 0;
	let markedMarkets = 0;
	let unmarkedMarkets = 0;
	let twoSidedMarkets = 0;
	let oneSidedMarkets = 0;
	let totalFills = 0;
	let totalMatchedShares = 0;
	let totalUnmatchedShares = 0;
	let totalCostUsd = 0;
	let matchedNotionalUsd = 0;
	let unmatchedExposureUsd = 0;
	let pairWeightSum = 0;
	let rn1OverlapMarkets = 0;
	let rn1WeightShares = 0;
	let rn1WeightCost = 0;
	let ourOverlapCost = 0;
	let matchedPnlSum = 0;
	let residualPnlSum = 0;

	for (const cond of cohort.conditions) {
		const [legA, legB] = cond.legs;
		const twoSided =
			cond.legs.length === 2 && legA !== undefined && legB !== undefined;
		const matchedShares = twoSided ? Math.min(legA.shares, legB.shares) : 0;
		const pairCost = twoSided ? legA.vwap + legB.vwap : null;
		const legSharesTotal = cond.legs.reduce((s, l) => s + l.shares, 0);
		const condCost = cond.legs.reduce((s, l) => s + l.notionalUsd, 0);
		const unmatchedShares = cond.legs.reduce(
			(s, l) => s + Math.max(0, l.shares - matchedShares),
			0,
		);
		const condMatchedNotional =
			pairCost === null ? 0 : matchedShares * pairCost;
		const condUnmatchedUsd = cond.legs.reduce(
			(s, l) => s + Math.max(0, l.shares - matchedShares) * l.vwap,
			0,
		);

		totalFills += cond.fillCount;
		totalMatchedShares += matchedShares;
		totalUnmatchedShares += unmatchedShares;
		totalCostUsd += condCost;
		matchedNotionalUsd += condMatchedNotional;
		unmatchedExposureUsd += condUnmatchedUsd;
		if (twoSided) twoSidedMarkets += 1;
		else oneSidedMarkets += 1;
		if (pairCost !== null) pairWeightSum += condMatchedNotional;

		const mark = marksMap.get(cond.conditionId);
		let allMarked = cond.legs.length > 0;
		const markedLegs: Array<{
			readonly leg: (typeof cond.legs)[number];
			readonly price: number;
		}> = [];
		for (const leg of cond.legs) {
			const px = resolveLegMark(mark, leg.tokenId);
			if (px === null) {
				allMarked = false;
			} else {
				markedLegs.push({ leg, price: px });
			}
		}

		let matchedPnlUsd: number | null = null;
		let residualPnlUsd: number | null = null;
		let totalPnlUsd: number | null = null;
		if (allMarked) {
			markedMarkets += 1;
			if (mark?.closed === true) settledMarkets += 1;
			const [markA, markB] = markedLegs;
			matchedPnlUsd =
				twoSided && pairCost !== null && markA && markB
					? matchedShares * (markA.price + markB.price - pairCost)
					: 0;
			let residual = 0;
			for (const entry of markedLegs) {
				residual +=
					(entry.leg.shares - matchedShares) * (entry.price - entry.leg.vwap);
			}
			residualPnlUsd = residual;
			totalPnlUsd = matchedPnlUsd + residualPnlUsd;
			matchedPnlSum += matchedPnlUsd;
			residualPnlSum += residualPnlUsd;
		} else {
			unmarkedMarkets += 1;
		}

		const rn1 = rn1ByCond.get(cond.conditionId);
		let rn1PairCost: number | null = null;
		if (rn1 && rn1.legs.length === 2 && rn1.legs[0] && rn1.legs[1]) {
			rn1PairCost = rn1.legs[0].vwap + rn1.legs[1].vwap;
		}
		if (pairCost !== null && rn1PairCost !== null && matchedShares > 0) {
			rn1OverlapMarkets += 1;
			rn1WeightShares += matchedShares;
			rn1WeightCost += matchedShares * rn1PairCost;
			ourOverlapCost += condMatchedNotional;
		}

		rows.push({
			conditionId: cond.conditionId,
			title: cond.title ?? mark?.title ?? null,
			slug: cond.slug ?? mark?.slug ?? null,
			twoSided,
			settled: allMarked && mark?.closed === true,
			closed: mark?.closed ?? null,
			fillCount: cond.fillCount,
			matchedShares,
			unmatchedShares,
			matchedShareRatio:
				legSharesTotal > 0 ? (2 * matchedShares) / legSharesTotal : 0,
			matchedNotionalUsd: condMatchedNotional,
			unmatchedExposureUsd: condUnmatchedUsd,
			pairCost,
			matchedPnlUsd,
			residualPnlUsd,
			totalPnlUsd,
			rn1PairCost,
			deltaPairCostCents:
				pairCost !== null && rn1PairCost !== null
					? (pairCost - rn1PairCost) * 100
					: null,
		});
	}

	const totalSharesAll = 2 * totalMatchedShares + totalUnmatchedShares;
	const weightedPairCost =
		totalMatchedShares > 0 ? pairWeightSum / totalMatchedShares : null;
	const rn1WeightedPairCost =
		rn1WeightShares > 0 ? rn1WeightCost / rn1WeightShares : null;
	const ourOverlapWeighted =
		rn1WeightShares > 0 ? ourOverlapCost / rn1WeightShares : null;

	const markout30s = summarizeMarkoutHorizon({
		fills: input.fills,
		sinceMs: input.sinceMs,
		untilMs: input.untilMs,
		horizonMs: MARKOUT_HORIZONS_MS.short30s,
		contaminated: cohort.contaminated,
		bookMidSamplesByCondition: input.bookMidSamplesByCondition ?? {},
		tradesByCondition: input.tradesByCondition ?? {},
		truncatedTradeConditions: input.truncatedTradeConditions ?? new Set(),
	});
	const markout60s = summarizeMarkoutHorizon({
		fills: input.fills,
		sinceMs: input.sinceMs,
		untilMs: input.untilMs,
		horizonMs: MARKOUT_HORIZONS_MS.long60s,
		contaminated: cohort.contaminated,
		bookMidSamplesByCondition: input.bookMidSamplesByCondition ?? {},
		tradesByCondition: input.tradesByCondition ?? {},
		truncatedTradeConditions: input.truncatedTradeConditions ?? new Set(),
	});

	const cancelGatePassed =
		input.cancel.status === "available" &&
		input.cancel.n >= CANCEL_MIN_SAMPLES &&
		buildShaPrefixMatch(input.cancel.buildSha, input.cancel.expectedBuildSha) &&
		input.cancel.p95Ms !== null &&
		input.cancel.p95Ms <= CANCEL_P95_GATE_MS;

	return {
		label: input.label,
		env: input.env,
		billingAccountId: input.billingAccountId,
		walletAddress: input.walletAddress,
		buildSha: input.buildSha,
		plannerDigest: input.plannerDigest,
		plannerDigestConflict: input.plannerDigestConflict ?? false,
		plannerDigestUnavailableReason:
			input.plannerDigestUnavailableReason ?? null,
		engineVersion: input.engineVersion,
		realizedLegCap: input.realizedLegCap ?? null,
		writerGuard: {
			status: input.writerGuardStatus,
			reason: input.writerGuardReason ?? null,
		},
		cancel: { ...input.cancel, gatePassed: cancelGatePassed },
		inventory: {
			cohortMarkets: rows.length,
			settledMarkets,
			markedMarkets,
			unmarkedMarkets,
			twoSidedMarkets,
			oneSidedMarkets,
			excludedContaminatedConditions: cohort.excludedContaminatedConditions,
			totalFills,
			totalMatchedShares,
			totalUnmatchedShares,
			matchedShareRatio:
				totalSharesAll > 0 ? (2 * totalMatchedShares) / totalSharesAll : null,
			totalCostUsd,
			matchedNotionalUsd,
			unmatchedExposureUsd,
			weightedPairCost,
			rn1OverlapMarkets,
			rn1WeightedPairCost,
			deltaVsRn1Cents:
				ourOverlapWeighted !== null && rn1WeightedPairCost !== null
					? (ourOverlapWeighted - rn1WeightedPairCost) * 100
					: null,
			matchedPnlUsd: markedMarkets > 0 ? matchedPnlSum : null,
			residualPnlUsd: markedMarkets > 0 ? residualPnlSum : null,
			markedTotalPnlUsd:
				markedMarkets > 0 ? matchedPnlSum + residualPnlSum : null,
			markets: rows,
		},
		markout30s,
		markout60s,
		reconciliation: reconcileActivityWithLedger({
			activityFills: input.fills,
			sinceMs: input.sinceMs,
			untilMs: input.untilMs,
			contaminated: cohort.contaminated,
			activityTruncated: input.activityTruncated ?? false,
			activityError: input.activityError ?? null,
			ledgerLegs: input.ledgerLegs ?? null,
			ledgerFillsTruncated: input.ledgerFillsTruncated ?? false,
			ledgerUnavailableReason: input.ledgerUnavailableReason ?? null,
		}),
		windowNetPnl: input.windowNetPnl,
		kpiNetPnl7d: input.kpiNetPnl7d,
	};
}

/** Pure: compare prod `v0` against candidate `v1` and enforce `v1` canary graduation gates (`market-making-roadmap` P3, `market-maker-pricing-engine` §Calibration). */
export function compareMarketMakerVersions(input: {
	readonly generatedAtIso: string;
	readonly window: { readonly sinceMs: number; readonly untilMs: number };
	readonly v0: MakerLaneEvaluationInput;
	readonly v1: MakerLaneEvaluationInput;
}): VersionComparisonReport {
	const v0 = evaluateMakerLaneSnapshot(input.v0);
	const v1 = evaluateMakerLaneSnapshot(input.v1);

	const unmetPrerequisites: string[] = [];
	if (v0.writerGuard.status !== "applied") {
		unmetPrerequisites.push(
			`v0_writer_guard_${v0.writerGuard.reason ?? "unavailable"}`,
		);
	}
	if (v0.engineVersion !== "v0") {
		unmetPrerequisites.push(`v0_engine_version_${v0.engineVersion}`);
	}
	if (v0.realizedLegCap !== false) {
		unmetPrerequisites.push("v0_realized_leg_cap_non_compliant");
	}
	if (v0.plannerDigestUnavailableReason) {
		unmetPrerequisites.push(
			`v0_planner_digest_${v0.plannerDigestUnavailableReason}`,
		);
	} else if (!v0.plannerDigest) {
		unmetPrerequisites.push("v0_planner_digest_missing");
	}
	if (v0.plannerDigestConflict) {
		unmetPrerequisites.push("v0_multiple_planner_digests_in_window");
	}
	if (v0.inventory.settledMarkets < 1 || v0.inventory.totalFills < 1) {
		unmetPrerequisites.push("v0_baseline_insufficient");
	}
	if (v0.reconciliation.status !== "matched") {
		unmetPrerequisites.push(
			`v0_reconciliation_${v0.reconciliation.reason ?? v0.reconciliation.status}`,
		);
	}
	if (v1.writerGuard.status !== "applied") {
		unmetPrerequisites.push(
			`v1_writer_guard_${v1.writerGuard.reason ?? "unavailable"}`,
		);
	}
	if (v1.engineVersion !== "v1") {
		unmetPrerequisites.push(`v1_engine_version_${v1.engineVersion}`);
	}
	if (v1.realizedLegCap !== false) {
		unmetPrerequisites.push("v1_realized_leg_cap_non_compliant");
	}
	if (v1.plannerDigestUnavailableReason) {
		unmetPrerequisites.push(
			`v1_planner_digest_${v1.plannerDigestUnavailableReason}`,
		);
	} else if (!v1.plannerDigest) {
		unmetPrerequisites.push("v1_planner_digest_missing");
	}
	if (v1.plannerDigestConflict) {
		unmetPrerequisites.push("v1_multiple_planner_digests_in_window");
	}
	if (v1.inventory.settledMarkets < CANARY_MIN_MARKETS) {
		unmetPrerequisites.push(
			`v1_settled_markets_${v1.inventory.settledMarkets}_lt_${CANARY_MIN_MARKETS}`,
		);
	}
	if (v1.inventory.totalFills < CANARY_MIN_FILLS) {
		unmetPrerequisites.push(
			`v1_fills_${v1.inventory.totalFills}_lt_${CANARY_MIN_FILLS}`,
		);
	}
	if (v1.reconciliation.status !== "matched") {
		unmetPrerequisites.push(
			`v1_reconciliation_${v1.reconciliation.reason ?? v1.reconciliation.status}`,
		);
	}
	if (!v1.cancel.gatePassed) {
		unmetPrerequisites.push(
			`v1_cancel_p95_gate_failed(n=${v1.cancel.n},p95=${String(v1.cancel.p95Ms)})`,
		);
	}
	if (v1.markout30s.source !== "book_mid") {
		unmetPrerequisites.push(`v1_markout_30s_source_${v1.markout30s.source}`);
	} else if (v1.markout30s.mean === null || v1.markout30s.partial) {
		unmetPrerequisites.push(
			v1.markout30s.mean === null
				? "v1_markout_30s_missing"
				: "v1_markout_30s_partial",
		);
	} else if (v1.markout30s.n < DEFAULT_MARKOUT_MIN_SAMPLES) {
		unmetPrerequisites.push(
			`v1_markout_30s_n_${v1.markout30s.n}_lt_${DEFAULT_MARKOUT_MIN_SAMPLES}`,
		);
	} else if (v1.markout30s.mean < 0) {
		unmetPrerequisites.push(
			`v1_markout_30s_negative:${v1.markout30s.mean.toFixed(4)}`,
		);
	}
	if (v1.markout60s.source !== "book_mid") {
		unmetPrerequisites.push(`v1_markout_60s_source_${v1.markout60s.source}`);
	} else if (v1.markout60s.mean === null || v1.markout60s.partial) {
		unmetPrerequisites.push(
			v1.markout60s.mean === null
				? "v1_markout_60s_missing"
				: "v1_markout_60s_partial",
		);
	} else if (v1.markout60s.n < DEFAULT_MARKOUT_MIN_SAMPLES) {
		unmetPrerequisites.push(
			`v1_markout_60s_n_${v1.markout60s.n}_lt_${DEFAULT_MARKOUT_MIN_SAMPLES}`,
		);
	} else if (v1.markout60s.mean < 0) {
		unmetPrerequisites.push(
			`v1_markout_60s_negative:${v1.markout60s.mean.toFixed(4)}`,
		);
	}
	const hasValidV0Baseline =
		v0.inventory.settledMarkets >= 1 && v0.inventory.totalFills >= 1;
	if (hasValidV0Baseline) {
		const adverseSelectionImproved =
			v1.markout60s.source === "book_mid" &&
			v0.markout60s.source === "book_mid" &&
			v1.markout60s.mean !== null &&
			v0.markout60s.mean !== null &&
			v1.markout60s.mean > v0.markout60s.mean;
		const matchRatioImproved =
			v1.inventory.matchedShareRatio !== null &&
			v0.inventory.matchedShareRatio !== null &&
			v1.inventory.matchedShareRatio > v0.inventory.matchedShareRatio;
		const unmatchedPerMarketImproved =
			v1.inventory.cohortMarkets > 0 &&
			v0.inventory.cohortMarkets > 0 &&
			v1.inventory.unmatchedExposureUsd / v1.inventory.cohortMarkets <
				v0.inventory.unmatchedExposureUsd / v0.inventory.cohortMarkets;
		if (
			!adverseSelectionImproved &&
			!matchRatioImproved &&
			!unmatchedPerMarketImproved
		) {
			unmetPrerequisites.push("v1_not_improved_vs_v0");
		}
	}
	if (v1.windowNetPnl.status !== "available") {
		unmetPrerequisites.push(
			`v1_window_net_pnl_${v1.windowNetPnl.reason ?? "unavailable"}`,
		);
	}
	const prodKpi =
		v0.env === "production"
			? v0.kpiNetPnl7d
			: v1.env === "production"
				? v1.kpiNetPnl7d
				: null;
	const prodGoalBound = prodKpi?.goalBound === true;
	if (!prodGoalBound || prodKpi === null || prodKpi.status !== "available") {
		unmetPrerequisites.push(
			!prodGoalBound || prodKpi === null
				? "prod_goal_dao_profit_kpi_unbound"
				: `prod_kpi_net_pnl_${prodKpi.reason ?? "unavailable"}`,
		);
	}

	const diff = (a: number | null, b: number | null) =>
		a !== null && b !== null ? a - b : null;

	return {
		generatedAtIso: input.generatedAtIso,
		window: input.window,
		v0,
		v1,
		deltas: {
			cancelP95Ms: diff(v1.cancel.p95Ms, v0.cancel.p95Ms),
			weightedPairCostCents:
				v1.inventory.weightedPairCost !== null &&
				v0.inventory.weightedPairCost !== null
					? (v1.inventory.weightedPairCost - v0.inventory.weightedPairCost) *
						100
					: null,
			matchedShareRatio: diff(
				v1.inventory.matchedShareRatio,
				v0.inventory.matchedShareRatio,
			),
			unmatchedExposureUsd:
				v1.inventory.unmatchedExposureUsd - v0.inventory.unmatchedExposureUsd,
			markout30sCents:
				v1.markout30s.mean !== null && v0.markout30s.mean !== null
					? (v1.markout30s.mean - v0.markout30s.mean) * 100
					: null,
			markout60sCents:
				v1.markout60s.mean !== null && v0.markout60s.mean !== null
					? (v1.markout60s.mean - v0.markout60s.mean) * 100
					: null,
			markedTotalPnlUsd: diff(
				v1.inventory.markedTotalPnlUsd,
				v0.inventory.markedTotalPnlUsd,
			),
			windowNetPnlUsdc: diff(
				v1.windowNetPnl.valueUsdc,
				v0.windowNetPnl.valueUsdc,
			),
			kpiNetPnl7dUsdc: diff(v1.kpiNetPnl7d.valueUsdc, v0.kpiNetPnl7d.valueUsdc),
		},
		v2PromotionGate: {
			ready: unmetPrerequisites.length === 0,
			prodGoalBound,
			candidateGoalBound: v1.kpiNetPnl7d.goalBound,
			unmetPrerequisites,
		},
	};
}
