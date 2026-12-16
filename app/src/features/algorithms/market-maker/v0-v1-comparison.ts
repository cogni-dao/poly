// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Pure side-by-side calibration and `v0`-vs-`v1` comparison evaluator for
 * `poly.market-maker.two-sided` (`market-making-roadmap` P2–P4, `task.1791071079`).
 *
 * Invariants:
 * - ZERO_IO: pure calculations only; outside `planner/` so `MARKET_MAKER_PLANNER_DIGEST` stays untouched.
 * - HONEST_MARKOUT_SOURCE: keeps `book_mid` strictly separate from `trade_tape_proxy`
 *   and `missing`; never substitutes or zero-fills missing samples.
 * - ACTIVITY_RECONCILIATION: reconciles Polymarket Data API `/v2/activity` maker
 *   fills (never `/v2/trades` for fills) against saved order-ledger leg aggregates.
 */

import {
	type CancelHealthInput,
	type MakerFillInput,
	type MakerTradePrint,
	type MarketMark,
	normalizeConditionKey,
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
	readonly ledgerFillCount: number | null;
	readonly fillCountDelta: number | null;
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

export interface MakerLaneEvaluationInput {
	readonly label: "v0_prod" | "v1_candidate";
	readonly env: "production" | "candidate-a";
	readonly billingAccountId: string;
	readonly walletAddress: string | null;
	readonly buildSha: string | null;
	readonly plannerDigest: string | null;
	readonly engineVersion: "v0" | "v1" | "unknown";
	readonly sinceMs: number;
	readonly untilMs: number;
	readonly fills: readonly MakerFillInput[];
	readonly rn1Fills?: readonly MakerFillInput[];
	readonly ledgerLegs?: readonly LedgerLegSummary[] | null;
	readonly ledgerUnavailableReason?: string | null;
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
	readonly algoNetPnlUsdc: number | null;
	readonly algoNetPnlStatus: "available" | "unavailable";
	readonly algoNetPnlReason: string | null;
}

export interface MakerLaneComparisonSnapshot {
	readonly label: "v0_prod" | "v1_candidate";
	readonly env: "production" | "candidate-a";
	readonly billingAccountId: string;
	readonly walletAddress: string | null;
	readonly buildSha: string | null;
	readonly plannerDigest: string | null;
	readonly engineVersion: "v0" | "v1" | "unknown";
	readonly cancel: CancelHealthInput & { readonly gatePassed: boolean };
	readonly inventory: VersionCohortInventorySummary;
	readonly markout30s: DualHorizonMarkoutReport;
	readonly markout60s: DualHorizonMarkoutReport;
	readonly reconciliation: ActivityLedgerReconciliation;
	readonly algoNetPnl: {
		readonly status: "available" | "unavailable";
		readonly valueUsdc: number | null;
		readonly reason: string | null;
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
		readonly algoNetPnlUsdc: number | null;
	};
	readonly v2PromotionGate: {
		readonly ready: boolean;
		readonly unmetPrerequisites: readonly string[];
	};
}

const MARKOUT_WINDOW_MS = 5_000;
const CANCEL_P95_GATE_MS = 2_000;
const CANARY_MIN_MARKETS = 10;

interface LegStats {
	tokenId: string;
	shares: number;
	notionalUsd: number;
	fillsCount: number;
}

function aggregateBuyLegs(
	fills: readonly MakerFillInput[],
	sinceMs: number,
	untilMs: number,
	contaminated: ReadonlySet<string>,
): Map<
	string,
	{
		readonly legs: Map<string, LegStats>;
		readonly fillsCount: number;
		readonly title: string | null;
		readonly slug: string | null;
	}
> {
	const out = new Map<
		string,
		{
			legs: Map<string, LegStats>;
			fillsCount: number;
			title: string | null;
			slug: string | null;
		}
	>();
	for (const fill of fills) {
		if (fill.side.toUpperCase() !== "BUY") continue;
		if (
			fill.timestampMs !== undefined &&
			(!Number.isFinite(fill.timestampMs) ||
				fill.timestampMs < sinceMs ||
				fill.timestampMs >= untilMs)
		) {
			continue;
		}
		const cid = normalizeConditionKey(fill.conditionId);
		if (!cid || contaminated.has(cid)) continue;
		if (!Number.isFinite(fill.shares) || fill.shares <= 0) continue;
		const notional =
			typeof fill.notionalUsd === "number" && Number.isFinite(fill.notionalUsd)
				? fill.notionalUsd
				: typeof fill.price === "number" && Number.isFinite(fill.price)
					? fill.shares * fill.price
					: Number.NaN;
		if (!Number.isFinite(notional)) continue;

		let cond = out.get(cid);
		if (!cond) {
			cond = {
				legs: new Map(),
				fillsCount: 0,
				title: fill.title ?? null,
				slug: fill.slug ?? null,
			};
			out.set(cid, cond);
		}
		cond.fillsCount += fill.fillCount ?? 1;
		cond.title ??= fill.title ?? null;
		cond.slug ??= fill.slug ?? null;

		const existing = cond.legs.get(fill.tokenId);
		if (existing) {
			existing.shares += fill.shares;
			existing.notionalUsd += notional;
			existing.fillsCount += fill.fillCount ?? 1;
		} else {
			cond.legs.set(fill.tokenId, {
				tokenId: fill.tokenId,
				shares: fill.shares,
				notionalUsd: notional,
				fillsCount: fill.fillCount ?? 1,
			});
		}
	}
	return out;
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

	const resolveFromMids = (
		samples: readonly BookMidSample[],
		tokenId: string,
		fillTs: number,
		targetTs: number,
	): number | null => {
		const tokenSamples = samples
			.filter(
				(s) =>
					s.tokenId === tokenId &&
					s.timestampMs > fillTs &&
					s.timestampMs <= targetTs + MARKOUT_WINDOW_MS &&
					Number.isFinite(s.mid),
			)
			.sort((a, b) => a.timestampMs - b.timestampMs);
		if (tokenSamples.length === 0) return null;
		let closest: BookMidSample | null = null;
		let bestDist = Number.POSITIVE_INFINITY;
		for (const s of tokenSamples) {
			const dist = Math.abs(s.timestampMs - targetTs);
			if (dist <= MARKOUT_WINDOW_MS && dist < bestDist) {
				closest = s;
				bestDist = dist;
			}
		}
		if (closest) return closest.mid;
		return null;
	};

	const resolveFromTrades = (
		prints: readonly MakerTradePrint[],
		tokenId: string,
		fillTs: number,
		targetTs: number,
	): number | null => {
		const tokenPrints = prints
			.filter(
				(p) =>
					p.tokenId === tokenId &&
					p.timestampMs > fillTs &&
					p.timestampMs <= targetTs + MARKOUT_WINDOW_MS &&
					Number.isFinite(p.price),
			)
			.sort((a, b) => a.timestampMs - b.timestampMs);
		if (tokenPrints.length === 0) return null;
		let weightedSum = 0;
		let weightTotal = 0;
		for (const p of tokenPrints) {
			if (Math.abs(p.timestampMs - targetTs) <= MARKOUT_WINDOW_MS) {
				const w = p.size && p.size > 0 ? p.size : 1;
				weightedSum += p.price * w;
				weightTotal += w;
			}
		}
		if (weightTotal > 0) return weightedSum / weightTotal;
		const before = tokenPrints.filter((p) => p.timestampMs <= targetTs);
		return before.at(-1)?.price ?? null;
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
		if (targetTs > input.untilMs) continue;

		const bookSamples = input.bookMidSamplesByCondition[cid];
		if (bookSamples && bookSamples.length > 0) {
			const mid = resolveFromMids(
				bookSamples,
				fill.tokenId,
				fill.timestampMs,
				targetTs,
			);
			if (mid !== null) {
				midDeltas.push(mid - fill.price);
				continue;
			}
		}

		if (input.truncatedTradeConditions.has(cid)) partial = true;
		const prints = input.tradesByCondition[cid];
		if (prints && prints.length > 0) {
			const proxy = resolveFromTrades(
				prints,
				fill.tokenId,
				fill.timestampMs,
				targetTs,
			);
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

/** Reconcile Data API `/v2/activity` BUY fills with account ledger legs. */
export function reconcileActivityWithLedger(
	activityFills: readonly MakerFillInput[],
	sinceMs: number,
	untilMs: number,
	contaminated: ReadonlySet<string>,
	ledgerLegs: readonly LedgerLegSummary[] | null | undefined,
	unavailableReason: string | null = null,
): ActivityLedgerReconciliation {
	const filtered = activityFills.filter((f) => {
		const cid = normalizeConditionKey(f.conditionId);
		return (
			f.side.toUpperCase() === "BUY" &&
			cid.length > 0 &&
			!contaminated.has(cid) &&
			(f.timestampMs === undefined ||
				(f.timestampMs >= sinceMs && f.timestampMs < untilMs))
		);
	});
	const actConditions = new Set(
		filtered.map((f) => normalizeConditionKey(f.conditionId)),
	);
	const actCount = filtered.reduce((sum, f) => sum + (f.fillCount ?? 1), 0);
	const actShares = filtered.reduce((sum, f) => sum + f.shares, 0);

	if (!ledgerLegs) {
		return {
			status: "unavailable",
			reason: unavailableReason ?? "ledger_snapshot_unavailable",
			activityFillCount: actCount,
			ledgerFillCount: null,
			fillCountDelta: null,
			activityShares: actShares,
			ledgerShares: null,
			sharesDelta: null,
			activityConditionCount: actConditions.size,
			ledgerConditionCount: null,
			onlyInActivityConditions: [...actConditions].sort(),
			onlyInLedgerConditions: [],
		};
	}

	const buyLegs = ledgerLegs.filter((l) => l.side.toUpperCase() === "BUY");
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
	const fillDelta = actCount - ledgerCount;
	const sharesDelta = actShares - ledgerShares;
	const matched =
		fillDelta === 0 &&
		Math.abs(sharesDelta) < 1e-6 &&
		onlyInActivity.length === 0 &&
		onlyInLedger.length === 0;

	return {
		status: matched ? "matched" : "drift",
		reason: matched ? null : "activity_ledger_mismatch",
		activityFillCount: actCount,
		ledgerFillCount: ledgerCount,
		fillCountDelta: fillDelta,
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
	const contaminated = input.contaminatedConditions ?? new Set<string>();
	const byCond = aggregateBuyLegs(
		input.fills,
		input.sinceMs,
		input.untilMs,
		contaminated,
	);
	const rn1ByCond = aggregateBuyLegs(
		input.rn1Fills ?? [],
		0,
		Number.POSITIVE_INFINITY,
		new Set(),
	);

	const rows: MarketInventoryComparisonRow[] = [];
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
	let hasAnyResidualMark = false;

	for (const [cid, cond] of [...byCond.entries()].sort((a, b) =>
		a[0].localeCompare(b[0]),
	)) {
		const legs = [...cond.legs.values()].sort((a, b) =>
			a.tokenId.localeCompare(b.tokenId),
		);
		const legSharesTotal = legs.reduce((s, l) => s + l.shares, 0);
		const condCost = legs.reduce((s, l) => s + l.notionalUsd, 0);
		totalFills += cond.fillsCount;
		totalCostUsd += condCost;

		const mark = input.marks[cid];
		const rn1 = rn1ByCond.get(cid);
		let rn1PairCost: number | null = null;
		if (rn1 && rn1.legs.size >= 2) {
			const [ra, rb] = [...rn1.legs.values()];
			if (ra && rb && ra.shares > 0 && rb.shares > 0) {
				rn1PairCost = ra.notionalUsd / ra.shares + rb.notionalUsd / rb.shares;
			}
		}

		if (legs.length >= 2) {
			twoSidedMarkets += 1;
			const [legA, legB] = legs;
			if (!legA || !legB) continue;
			const vwapA = legA.notionalUsd / legA.shares;
			const vwapB = legB.notionalUsd / legB.shares;
			const matchedShares = Math.min(legA.shares, legB.shares);
			const unmatchedShares = Math.abs(legA.shares - legB.shares);
			const pairCost = vwapA + vwapB;
			const condMatchedNotional = matchedShares * pairCost;
			const excessLeg = legA.shares >= legB.shares ? legA : legB;
			const excessVwap = legA.shares >= legB.shares ? vwapA : vwapB;
			const condUnmatchedUsd = unmatchedShares * excessVwap;
			const matchedPnl = matchedShares * (1 - pairCost);

			totalMatchedShares += matchedShares;
			totalUnmatchedShares += unmatchedShares;
			matchedNotionalUsd += condMatchedNotional;
			unmatchedExposureUsd += condUnmatchedUsd;
			pairWeightSum += condMatchedNotional;
			matchedPnlSum += matchedPnl;

			let residualPnlUsd: number | null = null;
			if (unmatchedShares <= 1e-9) {
				residualPnlUsd = 0;
				hasAnyResidualMark = true;
			} else if (
				mark?.tokenPrices &&
				typeof mark.tokenPrices[excessLeg.tokenId] === "number"
			) {
				const markPrice = mark.tokenPrices[excessLeg.tokenId] as number;
				residualPnlUsd = unmatchedShares * (markPrice - excessVwap);
				residualPnlSum += residualPnlUsd;
				hasAnyResidualMark = true;
			}

			if (rn1PairCost !== null) {
				rn1OverlapMarkets += 1;
				rn1WeightShares += matchedShares;
				rn1WeightCost += matchedShares * rn1PairCost;
				ourOverlapCost += condMatchedNotional;
			}

			rows.push({
				conditionId: cid,
				title: cond.title ?? mark?.title ?? null,
				slug: cond.slug ?? mark?.slug ?? null,
				twoSided: true,
				closed: mark?.closed ?? null,
				fillCount: cond.fillsCount,
				matchedShares,
				unmatchedShares,
				matchedShareRatio:
					legSharesTotal > 0 ? (2 * matchedShares) / legSharesTotal : 0,
				matchedNotionalUsd: condMatchedNotional,
				unmatchedExposureUsd: condUnmatchedUsd,
				pairCost,
				matchedPnlUsd: matchedPnl,
				residualPnlUsd,
				totalPnlUsd:
					residualPnlUsd === null ? null : matchedPnl + residualPnlUsd,
				rn1PairCost,
				deltaPairCostCents:
					rn1PairCost === null ? null : (pairCost - rn1PairCost) * 100,
			});
		} else if (legs[0]) {
			oneSidedMarkets += 1;
			const leg = legs[0];
			const vwap = leg.notionalUsd / leg.shares;
			totalUnmatchedShares += leg.shares;
			unmatchedExposureUsd += leg.notionalUsd;
			let residualPnlUsd: number | null = null;
			if (
				mark?.tokenPrices &&
				typeof mark.tokenPrices[leg.tokenId] === "number"
			) {
				residualPnlUsd =
					leg.shares * ((mark.tokenPrices[leg.tokenId] as number) - vwap);
				residualPnlSum += residualPnlUsd;
				hasAnyResidualMark = true;
			}
			rows.push({
				conditionId: cid,
				title: cond.title ?? mark?.title ?? null,
				slug: cond.slug ?? mark?.slug ?? null,
				twoSided: false,
				closed: mark?.closed ?? null,
				fillCount: cond.fillsCount,
				matchedShares: 0,
				unmatchedShares: leg.shares,
				matchedShareRatio: 0,
				matchedNotionalUsd: 0,
				unmatchedExposureUsd: leg.notionalUsd,
				pairCost: null,
				matchedPnlUsd: 0,
				residualPnlUsd,
				totalPnlUsd: residualPnlUsd,
				rn1PairCost,
				deltaPairCostCents: null,
			});
		}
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
		contaminated,
		bookMidSamplesByCondition: input.bookMidSamplesByCondition ?? {},
		tradesByCondition: input.tradesByCondition ?? {},
		truncatedTradeConditions: input.truncatedTradeConditions ?? new Set(),
	});
	const markout60s = summarizeMarkoutHorizon({
		fills: input.fills,
		sinceMs: input.sinceMs,
		untilMs: input.untilMs,
		horizonMs: MARKOUT_HORIZONS_MS.long60s,
		contaminated,
		bookMidSamplesByCondition: input.bookMidSamplesByCondition ?? {},
		tradesByCondition: input.tradesByCondition ?? {},
		truncatedTradeConditions: input.truncatedTradeConditions ?? new Set(),
	});

	const cancelGatePassed =
		input.cancel.status === "available" &&
		input.cancel.p95Ms !== null &&
		input.cancel.p95Ms <= CANCEL_P95_GATE_MS;

	return {
		label: input.label,
		env: input.env,
		billingAccountId: input.billingAccountId,
		walletAddress: input.walletAddress,
		buildSha: input.buildSha,
		plannerDigest: input.plannerDigest,
		engineVersion: input.engineVersion,
		cancel: { ...input.cancel, gatePassed: cancelGatePassed },
		inventory: {
			cohortMarkets: rows.length,
			twoSidedMarkets,
			oneSidedMarkets,
			excludedContaminatedConditions: contaminated.size,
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
			matchedPnlUsd: twoSidedMarkets > 0 ? matchedPnlSum : null,
			residualPnlUsd: hasAnyResidualMark ? residualPnlSum : null,
			markedTotalPnlUsd:
				twoSidedMarkets > 0 && hasAnyResidualMark
					? matchedPnlSum + residualPnlSum
					: hasAnyResidualMark
						? residualPnlSum
						: null,
			markets: rows,
		},
		markout30s,
		markout60s,
		reconciliation: reconcileActivityWithLedger(
			input.fills,
			input.sinceMs,
			input.untilMs,
			contaminated,
			input.ledgerLegs,
			input.ledgerUnavailableReason ?? null,
		),
		algoNetPnl: {
			status: input.algoNetPnlStatus,
			valueUsdc: input.algoNetPnlUsdc,
			reason: input.algoNetPnlReason,
		},
	};
}

/** Pure: compare prod `v0` against candidate `v1` and check `v2` promotion prerequisites. */
export function compareMarketMakerVersions(input: {
	readonly generatedAtIso: string;
	readonly window: { readonly sinceMs: number; readonly untilMs: number };
	readonly v0: MakerLaneEvaluationInput;
	readonly v1: MakerLaneEvaluationInput;
}): VersionComparisonReport {
	const v0 = evaluateMakerLaneSnapshot(input.v0);
	const v1 = evaluateMakerLaneSnapshot(input.v1);

	const unmetPrerequisites: string[] = [];
	if (v1.inventory.cohortMarkets < CANARY_MIN_MARKETS) {
		unmetPrerequisites.push(
			`v1_cohort_markets_${v1.inventory.cohortMarkets}_lt_${CANARY_MIN_MARKETS}`,
		);
	}
	if (!v1.cancel.gatePassed) {
		unmetPrerequisites.push(
			`v1_cancel_p95_${String(v1.cancel.p95Ms)}_gt_${CANCEL_P95_GATE_MS}ms`,
		);
	}
	if (v1.markout30s.mean === null || v1.markout30s.mean < 0) {
		unmetPrerequisites.push(
			v1.markout30s.mean === null
				? "v1_markout_30s_missing"
				: `v1_markout_30s_negative:${v1.markout30s.mean.toFixed(4)}`,
		);
	}
	if (v1.markout60s.mean === null || v1.markout60s.mean < 0) {
		unmetPrerequisites.push(
			v1.markout60s.mean === null
				? "v1_markout_60s_missing"
				: `v1_markout_60s_negative:${v1.markout60s.mean.toFixed(4)}`,
		);
	}
	if (v1.algoNetPnl.status !== "available") {
		unmetPrerequisites.push(
			`v1_algo_net_pnl_${v1.algoNetPnl.reason ?? "unavailable"}`,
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
			algoNetPnlUsdc: diff(v1.algoNetPnl.valueUsdc, v0.algoNetPnl.valueUsdc),
		},
		v2PromotionGate: {
			ready: unmetPrerequisites.length === 0,
			unmetPrerequisites,
		},
	};
}
