#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/v3-stitched-r2-eval`
 * Purpose: Sterile offline evaluator for hosted EU `poly-sandbox` catalog backtest
 *   payloads (`?include=markets,fills`) comparing `v3` baseline, `MAKER_T0B rev 41`
 *   (`sellStrictTpCapGuard=true, sellMinTpCents=2, postSellCooldownMs=30000`),
 *   `oscillator-cycle`, `core`, and `bootMode=stitched` vs `reset` continuity
 *   (`story.5069`, `spike.5043`).
 * Scope: Pure analytical library + read-only JSON/Markdown CLI. Zero network I/O,
 *   zero local replays, zero edits to `app/` or `sidecars/`.
 * Invariants:
 *   - LOCKBOX_UNTOUCHED: rejects any payload touching `cd7425ab858c` or `split=lockbox|all`.
 *   - MARKET_INDEPENDENCE: rejects per-market slicing if `freeBalanceRejects !== 0`.
 *   - NO_FABRICATED_VALUES: `catalog-fills.json.gz` omits `midAtFill` and `side`, so
 *     `t1SplitAvailable` stays `false` and `T1+T3` (`m60`) is reported honestly alongside
 *     the passive resting-maker `T1 >= +0.5c/sh` bound.
 *   - EXACT_ACCOUNTING: `(T1+T3) + T2 + T4 + T5 + horizonIncompleteNetUsd == mtmNetUsdc`
 *     within `1e-9` USD on every arm and slice.
 *   - REPLAY_CHOOSES_NEVER_JUDGES: outputs carry the direction-only banner and binary gates.
 * Links: https://poly.cognidao.org/work/items/story.5069,
 *   https://poly.cognidao.org/work/items/spike.5043,
 *   https://poly.cognidao.org/knowledge/polymarket-edge-canon,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist
 * @internal
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const LOCKBOX_BOOT_IDS: ReadonlySet<string> = new Set(["cd7425ab858c"]);
export const REPLAY_NOTE =
	"REPLAY: CHOOSES AN EXPERIMENT, NEVER JUDGES A PRESET";
export const RECON_TOL_USD = 1e-9;
export const EPS = 1e-9;
export const PAIR_DUST_SHARES = 0.05;
export const PASSIVE_T1_LOWER_BOUND_CENTS = 0.5;
export const VOL_100K_USD = 100_000;

export type SliceId =
	| "ALL"
	| "EX_TOTALS"
	| "SPREADS_ONLY"
	| "EX_TOTALS_VOL100K"
	| "SPORTS_EX_TOTALS_VOL100K";

export const ALL_SLICES: readonly SliceId[] = [
	"ALL",
	"EX_TOTALS",
	"SPREADS_ONLY",
	"EX_TOTALS_VOL100K",
	"SPORTS_EX_TOTALS_VOL100K",
] as const;

export type PrimaryLossTerm =
	| "T3_INSTANT_TOX"
	| "T4_MACRO_DRIFT"
	| "T5_FEES"
	| "T1_SPREAD_PICKOFF"
	| "NO_LOSS_OR_ZERO_FILLS";

export interface RawHeldLeg {
	readonly tokenId: string;
	readonly outcome: string;
	readonly shares: number;
	readonly costUsdc: number;
}

export interface RawMarketRow {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly slug: string;
	readonly sport: string | null;
	readonly marketType: string | null;
	readonly negRisk: boolean;
	readonly volumeUsd: number | null;
	readonly liquidityUsd: number | null;
	readonly settled: boolean;
	readonly winnerTokenId: string | null;
	readonly fills: number;
	readonly costUsdc: number;
	readonly valueUsdc: number | null;
	readonly netUsdc: number | null;
	readonly feesUsdc: number;
	readonly makerRebateUsdc: number;
	readonly held: readonly RawHeldLeg[];
	readonly markout60sMeanCents: number | null;
	readonly markout300sMeanCents: number | null;
}

export interface RawFillRow {
	readonly t: number;
	readonly conditionId: string;
	readonly tokenId: string;
	readonly price: number;
	readonly shares: number;
	readonly markout60sCents: number | null;
	readonly markout300sCents: number | null;
}

export interface RawCatalogArm {
	readonly spec: string;
	readonly hash: string;
	readonly fillsCount: number;
	readonly marketsWithFills: number;
	readonly settledMarkets: number;
	readonly totalMarkets: number;
	readonly settledNetUsdc: number | null;
	readonly unsettledMarkets: number;
	readonly markout60sMeanCents: number | null;
	readonly markout300sMeanCents: number | null;
	readonly feesUsdc: number | null;
	readonly makerRebateUsdc: number | null;
	readonly cycles?: number;
	readonly postOnlyRejects?: number;
	readonly hedgeCapBound?: number;
	readonly frameCancelsSent?: number;
	readonly frameCancelsRaced?: number;
	readonly refusedByReason?: Readonly<Record<string, number>>;
	readonly markets?: readonly RawMarketRow[];
	readonly fills?: readonly RawFillRow[];
}

export interface RawCatalogHealth {
	readonly bootChanges: number;
	readonly tapeGaps: number;
	readonly feedGapUnknownEvents: number;
	readonly readErrors: number;
	readonly instrumentUpdates: number;
	readonly bookResets: number;
	readonly stateLostEvents: number;
	readonly accountFaults: number;
	readonly placeRefused: number;
	readonly freeBalanceRejects?: number;
	readonly bootHandoffsSeamless?: number;
	readonly bootHandoffsGapped?: number;
	readonly bootGapCanceledOrders?: number;
	readonly placeRefusedByReason?: Readonly<Record<string, number>>;
	readonly gammaRefreshOk?: boolean | null;
	readonly gammaRefreshErrors?: number;
}

export interface RawRootSummary {
	readonly root: string;
	readonly objects: number;
	readonly bytes: number;
	readonly newest: string;
}

export interface RawBacktestRun {
	readonly runId: string;
	readonly status: string;
	readonly phase?: string;
	readonly commitSha?: string | null;
	readonly envPrefix?: string | null;
	readonly bootId?: string | null;
	readonly sinceHours?: number | null;
	readonly manifest?: {
		readonly bootId?: string | null;
		readonly envPrefix?: string | null;
		readonly bootContinuityMode?: string | null;
		readonly datasetId?: string | null;
		readonly datasetSplit?: string | null;
		readonly commitSha?: string | null;
	} | null;
	readonly summary?: {
		readonly bootId?: string | null;
		readonly envPrefix?: string | null;
		readonly sinceHours?: number | null;
		readonly commitSha?: string | null;
		readonly durationSeconds?: number;
		readonly replaySeconds?: number | null;
		readonly setupSeconds?: number | null;
		readonly catalogDetailStatus?: string;
		readonly catalogFillsStatus?: string;
		readonly executionModel?: {
			readonly placeLatencyMs: number;
			readonly cancelLatencyMs: number;
			readonly frameCheckMs: number;
		};
		readonly externalSignalCounts?: Readonly<Record<string, number>>;
		readonly catalogHealth?: RawCatalogHealth | null;
		readonly roots?: readonly RawRootSummary[];
		readonly catalogArms?: readonly RawCatalogArm[] | null;
	} | null;
}

export interface ArmSliceMetrics {
	readonly runId: string;
	readonly bootLabel: string;
	readonly armSpec: string;
	readonly armLabel: string;
	readonly slice: SliceId;
	readonly totalMarkets: number;
	readonly filledMarkets: number;
	readonly settledMarkets: number;
	readonly settledFilledMarkets: number;
	readonly mtmFilledMarkets: number;
	readonly unpricedFilledMarkets: number;
	readonly fillsCount: number;
	readonly totalFillShares: number;
	readonly totalHeldShares: number;
	readonly inferredSellShares: number;
	readonly settledCostUsdc: number;
	readonly settledNetUsdc: number;
	readonly settledEdgePct: number | null;
	readonly mtmCostUsdc: number;
	readonly mtmNetUsdc: number;
	readonly mtmEdgePct: number | null;
	readonly makerRebateUsdc: number;
	readonly matchedPairShares: number;
	readonly unmatchedResidualShares: number;
	readonly matchedSharePct: number | null;
	readonly bothOutcomesMarkets: number;
	readonly medianPairCost: number | null;
	readonly t1SplitAvailable: false;
	readonly t1HalfSpreadLowerBoundCents: number;
	readonly m60Usd: number;
	readonly m60WeightedCents: number | null;
	readonly m60MeanUnweightedCents: number | null;
	readonly m60CoverageShares: number;
	readonly m60CoveragePct: number | null;
	readonly t3UpperBoundCents: number | null;
	readonly m300Usd: number;
	readonly m300WeightedCents: number | null;
	readonly m300MeanUnweightedCents: number | null;
	readonly m300CoverageShares: number;
	readonly t2IncentivesUsd: number;
	readonly t4MacroDriftUsd: number;
	readonly t4MacroDriftCentsPerFullShare: number | null;
	readonly t4FullCoverageShares: number;
	readonly d60to300Usd: number;
	readonly d300toSettleUsd: number;
	readonly d300FullCoverageShares: number;
	readonly t5FeesUsd: number;
	readonly horizonIncompleteNetUsd: number;
	readonly fiveTermReconErrUsd: number;
	readonly eventCountActive: number;
	readonly eventWins: number;
	readonly eventMeanUsd: number;
	readonly eventSeUsd: number;
	readonly settledEventCount: number;
	readonly settledEventWins: number;
	readonly settledEventMeanUsd: number;
	readonly settledEventSeUsd: number;
	readonly tEv: number | null;
	readonly exTop3Usd: number;
	readonly mtmTEv: number | null;
	readonly mtmExTop3Usd: number;
	readonly eventNetsBySlug: Readonly<Record<string, number>>;
	readonly settledEventNetsBySlug: Readonly<Record<string, number>>;
}

export interface PairedComparisonResult {
	readonly armLabel: string;
	readonly baselineLabel: string;
	readonly slice: SliceId;
	readonly nPairedEvents: number;
	readonly diffTotalUsd: number;
	readonly diffMeanUsd: number;
	readonly diffSeUsd: number;
	readonly tPaired: number | null;
	readonly nTrials: number;
	readonly tBonfOneSided: number;
	readonly tBonfTwoSided: number;
	readonly beatsBonfOneSided: boolean;
	readonly beatsBonfTwoSided: boolean;
	readonly settledDiffTotalUsd: number;
	readonly settledPairedEvents: number;
}

export interface PrimaryLossDiagnosis {
	readonly primaryLossTerm: PrimaryLossTerm;
	readonly m60Usd: number;
	readonly t4MacroDriftUsd: number;
	readonly t5FeesUsd: number;
	readonly rationale: string;
	readonly nextSingleLeverFix: string;
	readonly promotionGatePass: boolean;
	readonly promotionVerdict: "PASS" | "BLOCK RELEASE";
	readonly researchVerdict: "PASS" | "BASELINE_REJECTED" | "UNPROVEN";
	readonly failedGateReasons: readonly string[];
}

export interface StitchedVsResetComparison {
	readonly stitchedRunId: string;
	readonly resetRunId: string;
	readonly rootsExactMatch: boolean;
	readonly stitchedRoots: readonly string[];
	readonly resetRoots: readonly string[];
	readonly sharedRoots: readonly string[];
	readonly stitchedHealth: RawCatalogHealth | null;
	readonly resetHealth: RawCatalogHealth | null;
	readonly arms: readonly {
		readonly armLabel: string;
		readonly spec: string;
		readonly stitchedFills: number;
		readonly resetFills: number;
		readonly deltaFills: number;
		readonly stitchedSettledNetUsdc: number | null;
		readonly resetSettledNetUsdc: number | null;
		readonly stitchedM60Cents: number | null;
		readonly resetM60Cents: number | null;
		readonly stitchedM300Cents: number | null;
		readonly resetM300Cents: number | null;
	}[];
}

export interface OverlapAuditResult {
	readonly totalRunConditionPairs: number;
	readonly uniqueBootConditions: number;
	readonly uniqueConditions: number;
	readonly duplicateConditionCount: number;
	readonly overlappingRunsByCondition: readonly {
		readonly conditionId: string;
		readonly runs: readonly string[];
	}[];
}

export interface EvaluationBundle {
	readonly note: string;
	readonly lockboxBootExcluded: "preview/cd7425ab858c";
	readonly runs: readonly {
		readonly label: string;
		readonly runId: string;
		readonly status: string;
		readonly commitSha: string | null;
		readonly bootContinuityMode: string;
		readonly datasetId: string | null;
		readonly datasetSplit: string | null;
		readonly roots: readonly string[];
		readonly durationSeconds: number | null;
		readonly executionModel: RawBacktestRun["summary"] extends infer S
			? S extends { executionModel?: infer E }
				? E | null
				: null
			: null;
		readonly externalSignalCounts: Readonly<Record<string, number>> | null;
		readonly catalogHealth: RawCatalogHealth | null;
	}[];
	readonly nTrials: number;
	readonly tBonfOneSided: number;
	readonly tBonfTwoSided: number;
	readonly sliceMetrics: readonly ArmSliceMetrics[];
	readonly pairedComparisons: readonly PairedComparisonResult[];
	readonly diagnoses: readonly {
		readonly runId: string;
		readonly bootLabel: string;
		readonly armLabel: string;
		readonly slice: SliceId;
		readonly diagnosis: PrimaryLossDiagnosis;
	}[];
	readonly stitchedVsReset: StitchedVsResetComparison | null;
	readonly overlapAudit: OverlapAuditResult;
	readonly pooledSlices: readonly ArmSliceMetrics[];
	readonly pooledPairedComparisons: readonly PairedComparisonResult[];
	readonly pooledLabels: readonly string[];
	readonly pooledBareConditionOverlaps: number;
}

function clamp(v: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, v));
}

function isFiniteNum(v: unknown): v is number {
	return typeof v === "number" && Number.isFinite(v);
}

/** Inverse standard normal CDF (Acklam approximation, err < 1.15e-9). */
export function normInv(p: number): number {
	const pc = clamp(p, 1e-12, 1 - 1e-12);
	const [a0, a1, a2, a3, a4, a5] = [
		-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269,
		-30.66479806614716, 2.506628277459239,
	] as const;
	const [b0, b1, b2, b3, b4] = [
		-54.47609879822406, 161.5858368580409, -155.6989798598866,
		66.80131188771972, -13.28068155288572,
	] as const;
	const [c0, c1, c2, c3, c4, c5] = [
		-0.007784894002430293, -0.3223964580411365, -2.400758277161838,
		-2.549732539343734, 4.374664141464968, 2.938163982698783,
	] as const;
	const [d0, d1, d2, d3] = [
		0.007784695709041462, 0.3224671290700398, 2.445134137142996,
		3.754408661907416,
	] as const;
	const plow = 0.02425;
	const phigh = 1 - plow;
	if (pc < plow) {
		const q = Math.sqrt(-2 * Math.log(pc));
		return (
			(((((c0 * q + c1) * q + c2) * q + c3) * q + c4) * q + c5) /
			((((d0 * q + d1) * q + d2) * q + d3) * q + 1)
		);
	}
	if (pc <= phigh) {
		const q = pc - 0.5;
		const r = q * q;
		return (
			((((((a0 * r + a1) * r + a2) * r + a3) * r + a4) * r + a5) * q) /
			(((((b0 * r + b1) * r + b2) * r + b3) * r + b4) * r + 1)
		);
	}
	const q = Math.sqrt(-2 * Math.log(1 - pc));
	return -(
		(((((c0 * q + c1) * q + c2) * q + c3) * q + c4) * q + c5) /
		((((d0 * q + d1) * q + d2) * q + d3) * q + 1)
	);
}

/** Exact Bonferroni z-threshold for `nTrials` simultaneous tests. */
export function bonferroniThreshold(nTrials: number, twoSided = false): number {
	const alpha = (twoSided ? 0.025 : 0.05) / Math.max(1, nTrials);
	return normInv(1 - alpha);
}

/** Canonicalize sibling `-more-markets` events so correlated lines cluster once. */
export function canonicalEventSlug(slug: string): string {
	return slug
		.trim()
		.toLowerCase()
		.replace(/-more-markets$/, "");
}

/** Hard fail-closed lockbox hygiene guard (`preview/cd7425ab858c` 100% untouched). */
export function assertNonLockboxRun(run: RawBacktestRun): void {
	const rawCandidates: (string | null | undefined)[] = [
		run.bootId,
		run.envPrefix,
		run.summary?.bootId,
		run.summary?.envPrefix,
		run.manifest?.bootId,
		run.manifest?.envPrefix,
		...(run.summary?.roots ?? []).map((r) => r.root),
	];
	const candidates = rawCandidates
		.map((s) => (typeof s === "string" ? s.trim() : ""))
		.filter((s) => s.length > 0);
	if (candidates.length === 0) {
		throw new Error(
			`LOCKBOX_VIOLATION: run ${run.runId} has no boot/root/envPrefix provenance to verify lockbox exclusion`,
		);
	}
	for (const raw of candidates) {
		const lower = raw.toLowerCase();
		for (const locked of LOCKBOX_BOOT_IDS) {
			if (lower.includes(locked)) {
				throw new Error(
					`LOCKBOX_VIOLATION: run ${run.runId} references sealed lockbox boot "${locked}" via "${raw}"`,
				);
			}
		}
	}
	const split = run.manifest?.datasetSplit?.toLowerCase() ?? "";
	if (split === "lockbox" || split === "all") {
		throw new Error(
			`LOCKBOX_VIOLATION: run ${run.runId} used forbidden datasetSplit="${split}"`,
		);
	}
}

/** Fail closed unless `?include=markets,fills` hydrated every arm cleanly. */
export function assertHydratedRun(run: RawBacktestRun): void {
	const detailStatus = run.summary?.catalogDetailStatus;
	const fillsStatus = run.summary?.catalogFillsStatus;
	if (detailStatus !== "included" || fillsStatus !== "included") {
		throw new Error(
			`HYDRATION_VIOLATION: run ${run.runId} has catalogDetailStatus=${String(detailStatus)} catalogFillsStatus=${String(fillsStatus)} (expected both "included")`,
		);
	}
	const arms = run.summary?.catalogArms;
	if (!Array.isArray(arms) || arms.length === 0) {
		throw new Error(
			`HYDRATION_VIOLATION: run ${run.runId} has no summary.catalogArms`,
		);
	}
	for (const arm of arms) {
		if (!Array.isArray(arm.markets) || !Array.isArray(arm.fills)) {
			throw new Error(
				`HYDRATION_VIOLATION: run ${run.runId} arm "${arm.spec}" is missing hydrated markets or fills arrays`,
			);
		}
	}
}

/** Verify market-level independence before per-market slicing (`freeBalanceRejects === 0`). */
export function assertMarketIndependence(run: RawBacktestRun): void {
	const fbr = run.summary?.catalogHealth?.freeBalanceRejects;
	if (fbr !== 0) {
		throw new Error(
			`MARKET_INDEPENDENCE_VIOLATION: run ${run.runId} has freeBalanceRejects=${String(fbr)} (expected 0)`,
		);
	}
}

/** Deterministic market-slice predicate over hydrated `catalog-detail.json.gz` rows. */
export function matchesSlice(market: RawMarketRow, slice: SliceId): boolean {
	const mt = (market.marketType ?? "").trim().toLowerCase();
	const vol = isFiniteNum(market.volumeUsd) ? market.volumeUsd : 0;
	switch (slice) {
		case "ALL":
			return true;
		case "EX_TOTALS":
			return mt === "moneyline" || mt === "spreads";
		case "SPREADS_ONLY":
			return mt === "spreads";
		case "EX_TOTALS_VOL100K":
			return mt !== "totals" && vol >= VOL_100K_USD;
		case "SPORTS_EX_TOTALS_VOL100K":
			return (mt === "moneyline" || mt === "spreads") && vol >= VOL_100K_USD;
	}
}

/** Human-readable short arm label preserving exact distinguishing config knobs. */
export function shortArmLabel(spec: string): string {
	if (spec === "poly-maker-core") return "v2_core";
	if (spec === "poly-maker-oscillator-cycle") return "oscillator_cycle";
	if (spec.startsWith("poly-maker-intelligent")) {
		const isOpen = spec.includes("entryPhase=always_open_until_expiry");
		const phase = isOpen ? "open" : "live";
		const hasNoSell = spec.includes("sellUnwindEnabled=false");
		const hasStrictTp = spec.includes("sellStrictTpCapGuard=true");
		const hasRegimeFreeze = spec.includes("regimeFreezeEnabled=true");
		const advMatch = /adverseFreezeCents=([0-9.]+)/.exec(spec);
		const adv = advMatch && Number(advMatch[1]) > 0 ? `_adv${advMatch[1]}` : "";
		const rf = hasRegimeFreeze ? "_regFrz" : "";
		if (hasNoSell) return `v3_noSELL_${phase}${rf}${adv}`;
		if (hasStrictTp) return `v3_rev41_strictTP_${phase}${rf}${adv}`;
		return `v3_baseline_rawSELL_${phase}${rf}${adv}`;
	}
	return spec.length > 48 ? `${spec.slice(0, 45)}...` : spec;
}

export function eventClusteredStats(values: readonly number[]): {
	readonly n: number;
	readonly wins: number;
	readonly total: number;
	readonly mean: number;
	readonly se: number;
	readonly t: number | null;
	readonly exTop3: number;
} {
	const n = values.length;
	if (n === 0) {
		return { n: 0, wins: 0, total: 0, mean: 0, se: 0, t: null, exTop3: 0 };
	}
	const wins = values.filter((v) => v > 0).length;
	const total = values.reduce((a, b) => a + b, 0);
	const mean = total / n;
	const variance =
		n > 1 ? values.reduce((a, v) => a + (v - mean) ** 2, 0) / (n - 1) : 0;
	const se = n > 1 ? Math.sqrt(variance) / Math.sqrt(n) : 0;
	const t = n > 1 && se > EPS ? mean / se : null;
	const sorted = [...values].sort((a, b) => b - a);
	const exTop3 = sorted.slice(3).reduce((a, b) => a + b, 0);
	return { n, wins, total, mean, se, t, exTop3 };
}

function median(values: readonly number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	const hi = sorted[mid];
	if (hi === undefined) return null;
	if (sorted.length % 2 === 1) return hi;
	const lo = sorted[mid - 1];
	return lo === undefined ? hi : (lo + hi) / 2;
}

/** Compute exact 5-term markout decomposition, pairing stats, and event-clustered edge. */
export function evaluateArmSlice(params: {
	readonly runId: string;
	readonly bootLabel: string;
	readonly arm: RawCatalogArm;
	readonly slice: SliceId;
}): ArmSliceMetrics {
	const { runId, bootLabel, arm, slice } = params;
	const markets = (arm.markets ?? []).filter((m) => matchesSlice(m, slice));
	const fillsByCond = new Map<string, RawFillRow[]>();
	for (const f of arm.fills ?? []) {
		const list = fillsByCond.get(f.conditionId);
		if (list) list.push(f);
		else fillsByCond.set(f.conditionId, [f]);
	}

	let filledMarkets = 0;
	let settledMarkets = 0;
	let settledFilledMarkets = 0;
	let mtmFilledMarkets = 0;
	let unpricedFilledMarkets = 0;
	let fillsCount = 0;
	let totalFillShares = 0;
	let totalHeldShares = 0;
	let inferredSellShares = 0;
	let settledCostUsdc = 0;
	let settledNetUsdc = 0;
	let mtmCostUsdc = 0;
	let mtmNetUsdc = 0;
	let feesUsdc = 0;
	let makerRebateUsdc = 0;
	let matchedPairShares = 0;
	let unmatchedResidualShares = 0;
	let bothOutcomesMarkets = 0;
	const pairCosts: number[] = [];

	let m60Usd = 0;
	let m60CoverageShares = 0;
	let m60UnweightedSum = 0;
	let m60UnweightedCount = 0;

	let m300Usd = 0;
	let m300CoverageShares = 0;
	let m300UnweightedSum = 0;
	let m300UnweightedCount = 0;

	let t4MacroDriftUsd = 0;
	let t4FullCoverageShares = 0;
	let d60to300Usd = 0;
	let d300toSettleUsd = 0;
	let d300FullCoverageShares = 0;
	let horizonIncompleteNetUsd = 0;

	const eventNets = new Map<string, number>();
	const settledEventNets = new Map<string, number>();

	for (const m of markets) {
		if (m.settled) settledMarkets += 1;
		if (m.fills <= 0) continue;
		filledMarkets += 1;
		fillsCount += m.fills;
		if (!isFiniteNum(m.netUsdc)) {
			unpricedFilledMarkets += 1;
			continue;
		}

		makerRebateUsdc += isFiniteNum(m.makerRebateUsdc) ? m.makerRebateUsdc : 0;
		const mFees = isFiniteNum(m.feesUsdc) ? m.feesUsdc : 0;
		feesUsdc += mFees;

		const mFills = fillsByCond.get(m.conditionId) ?? [];
		const mFillShares = mFills.reduce((s, f) => s + f.shares, 0);
		totalFillShares += mFillShares;

		let mHeld0 = 0;
		let mHeld1 = 0;
		let mHeldCost0 = 0;
		let mHeldCost1 = 0;
		const heldArr = m.held ?? [];
		if (heldArr[0]) {
			mHeld0 = heldArr[0].shares;
			mHeldCost0 = heldArr[0].costUsdc;
		}
		if (heldArr[1]) {
			mHeld1 = heldArr[1].shares;
			mHeldCost1 = heldArr[1].costUsdc;
		}
		const mHeldTotal = mHeld0 + mHeld1;
		totalHeldShares += mHeldTotal;
		if (mFills.length === m.fills) {
			inferredSellShares += Math.max(0, (mFillShares - mHeldTotal) / 2);
		}

		matchedPairShares += Math.min(mHeld0, mHeld1);
		unmatchedResidualShares += Math.abs(mHeld0 - mHeld1);
		if (mHeld0 > PAIR_DUST_SHARES && mHeld1 > PAIR_DUST_SHARES) {
			bothOutcomesMarkets += 1;
			pairCosts.push(mHeldCost0 / mHeld0 + mHeldCost1 / mHeld1);
		}

		let m60MktUsd = 0;
		let allM60Present = mFills.length === m.fills;
		let m300MktUsd = 0;
		let allM300Present = mFills.length === m.fills;
		for (const f of mFills) {
			if (isFiniteNum(f.markout60sCents)) {
				const usd = (f.shares * f.markout60sCents) / 100;
				m60Usd += usd;
				m60MktUsd += usd;
				m60CoverageShares += f.shares;
				m60UnweightedSum += f.markout60sCents;
				m60UnweightedCount += 1;
			} else {
				allM60Present = false;
			}
			if (isFiniteNum(f.markout300sCents)) {
				const usd = (f.shares * f.markout300sCents) / 100;
				m300Usd += usd;
				m300MktUsd += usd;
				m300CoverageShares += f.shares;
				m300UnweightedSum += f.markout300sCents;
				m300UnweightedCount += 1;
			} else {
				allM300Present = false;
			}
		}

		mtmFilledMarkets += 1;
		mtmCostUsdc += m.costUsdc;
		mtmNetUsdc += m.netUsdc;
		const ev = canonicalEventSlug(m.eventSlug || m.slug);
		eventNets.set(ev, (eventNets.get(ev) ?? 0) + m.netUsdc);
		if (m.settled) {
			settledFilledMarkets += 1;
			settledCostUsdc += m.costUsdc;
			settledNetUsdc += m.netUsdc;
			settledEventNets.set(ev, (settledEventNets.get(ev) ?? 0) + m.netUsdc);
		}
		const residualAfterM60 = m.netUsdc + mFees - m60MktUsd;
		if (allM60Present) {
			t4MacroDriftUsd += residualAfterM60;
			t4FullCoverageShares += mFillShares;
			if (allM300Present) {
				d60to300Usd += m300MktUsd - m60MktUsd;
				d300toSettleUsd += m.netUsdc + mFees - m300MktUsd;
				d300FullCoverageShares += mFillShares;
			}
		} else {
			horizonIncompleteNetUsd += residualAfterM60;
		}
	}

	const t2IncentivesUsd = 0;
	const t5FeesUsd = -feesUsdc;
	const reconSum =
		m60Usd +
		t2IncentivesUsd +
		t4MacroDriftUsd +
		t5FeesUsd +
		horizonIncompleteNetUsd;
	const fiveTermReconErrUsd = Math.abs(reconSum - mtmNetUsdc);

	const m60WeightedCents =
		m60CoverageShares > EPS ? (100 * m60Usd) / m60CoverageShares : null;
	const m300WeightedCents =
		m300CoverageShares > EPS ? (100 * m300Usd) / m300CoverageShares : null;
	const eventStats = eventClusteredStats([...eventNets.values()]);
	const settledEventStats = eventClusteredStats([...settledEventNets.values()]);

	return {
		runId,
		bootLabel,
		armSpec: arm.spec,
		armLabel: shortArmLabel(arm.spec),
		slice,
		totalMarkets: markets.length,
		filledMarkets,
		settledMarkets,
		settledFilledMarkets,
		mtmFilledMarkets,
		unpricedFilledMarkets,
		fillsCount,
		totalFillShares,
		totalHeldShares,
		inferredSellShares,
		settledCostUsdc,
		settledNetUsdc,
		settledEdgePct:
			settledCostUsdc > EPS ? (100 * settledNetUsdc) / settledCostUsdc : null,
		mtmCostUsdc,
		mtmNetUsdc,
		mtmEdgePct: mtmCostUsdc > EPS ? (100 * mtmNetUsdc) / mtmCostUsdc : null,
		makerRebateUsdc,
		matchedPairShares,
		unmatchedResidualShares,
		matchedSharePct:
			totalHeldShares > EPS
				? (100 * 2 * matchedPairShares) / totalHeldShares
				: null,
		bothOutcomesMarkets,
		medianPairCost: median(pairCosts),
		t1SplitAvailable: false,
		t1HalfSpreadLowerBoundCents: PASSIVE_T1_LOWER_BOUND_CENTS,
		m60Usd,
		m60WeightedCents,
		m60MeanUnweightedCents:
			m60UnweightedCount > 0 ? m60UnweightedSum / m60UnweightedCount : null,
		m60CoverageShares,
		m60CoveragePct:
			totalFillShares > EPS
				? (100 * m60CoverageShares) / totalFillShares
				: null,
		t3UpperBoundCents:
			m60WeightedCents !== null
				? m60WeightedCents - PASSIVE_T1_LOWER_BOUND_CENTS
				: null,
		m300Usd,
		m300WeightedCents,
		m300MeanUnweightedCents:
			m300UnweightedCount > 0 ? m300UnweightedSum / m300UnweightedCount : null,
		m300CoverageShares,
		t2IncentivesUsd,
		t4MacroDriftUsd,
		t4MacroDriftCentsPerFullShare:
			t4FullCoverageShares > EPS
				? (100 * t4MacroDriftUsd) / t4FullCoverageShares
				: null,
		t4FullCoverageShares,
		d60to300Usd,
		d300toSettleUsd,
		d300FullCoverageShares,
		t5FeesUsd,
		horizonIncompleteNetUsd,
		fiveTermReconErrUsd,
		eventCountActive: eventStats.n,
		eventWins: eventStats.wins,
		eventMeanUsd: eventStats.mean,
		eventSeUsd: eventStats.se,
		settledEventCount: settledEventStats.n,
		settledEventWins: settledEventStats.wins,
		settledEventMeanUsd: settledEventStats.mean,
		settledEventSeUsd: settledEventStats.se,
		tEv: settledEventStats.t,
		exTop3Usd: settledEventStats.exTop3,
		mtmTEv: eventStats.t,
		mtmExTop3Usd: eventStats.exTop3,
		eventNetsBySlug: Object.fromEntries(eventNets),
		settledEventNetsBySlug: Object.fromEntries(settledEventNets),
	};
}

/** Paired event-clustered comparison (`arm - baseline`) across the union of active events. */
export function computePairedComparison(params: {
	readonly arm: ArmSliceMetrics;
	readonly baseline: ArmSliceMetrics;
	readonly nTrials: number;
}): PairedComparisonResult {
	const { arm, baseline, nTrials } = params;
	const slugs = new Set([
		...Object.keys(arm.eventNetsBySlug),
		...Object.keys(baseline.eventNetsBySlug),
	]);
	const diffs: number[] = [];
	for (const slug of [...slugs].sort()) {
		diffs.push(
			(arm.eventNetsBySlug[slug] ?? 0) - (baseline.eventNetsBySlug[slug] ?? 0),
		);
	}
	const stats = eventClusteredStats(diffs);
	const settledSlugs = new Set([
		...Object.keys(arm.settledEventNetsBySlug),
		...Object.keys(baseline.settledEventNetsBySlug),
	]);
	let settledDiffTotalUsd = 0;
	for (const slug of settledSlugs) {
		settledDiffTotalUsd +=
			(arm.settledEventNetsBySlug[slug] ?? 0) -
			(baseline.settledEventNetsBySlug[slug] ?? 0);
	}
	const tBonfOneSided = bonferroniThreshold(nTrials, false);
	const tBonfTwoSided = bonferroniThreshold(nTrials, true);
	return {
		armLabel: arm.armLabel,
		baselineLabel: baseline.armLabel,
		slice: arm.slice,
		nPairedEvents: stats.n,
		diffTotalUsd: stats.total,
		diffMeanUsd: stats.mean,
		diffSeUsd: stats.se,
		tPaired: stats.t,
		nTrials,
		tBonfOneSided,
		tBonfTwoSided,
		beatsBonfOneSided: stats.t !== null && stats.t >= tBonfOneSided,
		beatsBonfTwoSided: stats.t !== null && Math.abs(stats.t) >= tBonfTwoSided,
		settledDiffTotalUsd,
		settledPairedEvents: settledSlugs.size,
	};
}

/** Identify the #1 remaining loss term and evaluate binary promotion / research gates. */
export function diagnosePrimaryLossTerm(
	metrics: ArmSliceMetrics,
	tBonfOneSided: number,
): PrimaryLossDiagnosis {
	const failedGateReasons: string[] = [];
	if (metrics.settledFilledMarkets < 100) {
		failedGateReasons.push(
			`settledFilledMarkets=${metrics.settledFilledMarkets} < 100`,
		);
	}
	if (metrics.settledNetUsdc <= 0) {
		failedGateReasons.push(
			`settledNetUsdc=${metrics.settledNetUsdc.toFixed(2)} <= 0`,
		);
	}
	const settledStats = eventClusteredStats(
		Object.values(metrics.settledEventNetsBySlug),
	);
	const tReq = Math.max(3, tBonfOneSided);
	if (settledStats.t === null || settledStats.t < tReq) {
		failedGateReasons.push(
			`tEv=${settledStats.t === null ? "null" : settledStats.t.toFixed(2)} < max(3, tBonf)=${tReq.toFixed(2)}`,
		);
	}
	if (settledStats.exTop3 <= 0) {
		failedGateReasons.push(`exTop3Usd=${settledStats.exTop3.toFixed(2)} <= 0`);
	}
	const promotionGatePass = failedGateReasons.length === 0;
	const researchVerdict: PrimaryLossDiagnosis["researchVerdict"] =
		promotionGatePass
			? "PASS"
			: metrics.fillsCount === 0 || metrics.settledFilledMarkets < 30
				? "UNPROVEN"
				: "BASELINE_REJECTED";

	if (metrics.fillsCount === 0 || metrics.mtmNetUsdc >= 0) {
		return {
			primaryLossTerm: "NO_LOSS_OR_ZERO_FILLS",
			m60Usd: metrics.m60Usd,
			t4MacroDriftUsd: metrics.t4MacroDriftUsd,
			t5FeesUsd: metrics.t5FeesUsd,
			rationale:
				metrics.fillsCount === 0
					? "Zero fills observed in slice (fail-closed or outside active window)."
					: `MTM net P&L is non-negative (${metrics.mtmNetUsdc.toFixed(2)} USD); check settled power and exTop3 before promoting.`,
			nextSingleLeverFix:
				metrics.fillsCount === 0
					? "Verify externalFair coverage and active live overlap before tuning planner knobs."
					: "Accumulate >=100 settled OOS events on frozen preview paper arm with live /v2/activity reconciliation.",
			promotionGatePass,
			promotionVerdict: promotionGatePass ? "PASS" : "BLOCK RELEASE",
			researchVerdict,
			failedGateReasons,
		};
	}

	const m60Loss = Math.max(0, -metrics.m60Usd);
	const t4Loss = Math.max(0, -metrics.t4MacroDriftUsd);
	const t5Loss = Math.max(0, -metrics.t5FeesUsd);
	let primaryLossTerm: PrimaryLossTerm = "T3_INSTANT_TOX";
	let rationale: string;
	let nextSingleLeverFix: string;

	if (t5Loss > m60Loss && t5Loss > t4Loss) {
		primaryLossTerm = "T5_FEES";
		rationale = `T5 fees (${metrics.t5FeesUsd.toFixed(2)} USD) dominate remaining loss.`;
		nextSingleLeverFix =
			"Eliminate taker fees; enforce strictly post-only maker placement.";
	} else if (m60Loss >= t4Loss && m60Loss > 0) {
		primaryLossTerm = "T3_INSTANT_TOX";
		const m60c =
			metrics.m60WeightedCents !== null
				? `${metrics.m60WeightedCents.toFixed(2)}c/sh`
				: "n/a";
		const t3ub =
			metrics.t3UpperBoundCents !== null
				? `${metrics.t3UpperBoundCents.toFixed(2)}c/sh`
				: "n/a";
		rationale = `Short-horizon markout T1+T3 (m60=${metrics.m60Usd.toFixed(2)} USD, ${m60c}; passive T1>=+0.50c/sh implies T3<=${t3ub}) exceeds T4 macro drift (${metrics.t4MacroDriftUsd.toFixed(2)} USD).`;
		nextSingleLeverFix =
			"Enable single-lever pre-fill toxicity gate (`regimeFreezeEnabled=true` or `adverseFreezeCents=3`) on `v3` opening legs in `app/src/features/algorithms/market-maker/v3-intelligent.ts` and validate `m60` lift before any execution scaling.";
	} else {
		primaryLossTerm = "T4_MACRO_DRIFT";
		const t4c =
			metrics.t4MacroDriftCentsPerFullShare !== null
				? `${metrics.t4MacroDriftCentsPerFullShare.toFixed(2)}c/sh`
				: "n/a";
		rationale = `Post-60s macro drift T4 (${metrics.t4MacroDriftUsd.toFixed(2)} USD, ${t4c}; d60->300=${metrics.d60to300Usd.toFixed(2)}, d300->settle=${metrics.d300toSettleUsd.toFixed(2)}) exceeds short-horizon T1+T3 (${metrics.m60Usd.toFixed(2)} USD).`;
		nextSingleLeverFix =
			"Tighten single-lever directional residual risk (`adverseFreezeCents=3` or stricter `inventoryCapShares` / `entryPhase=live` filter) so unmatched inventory does not drift through game resolution.";
	}

	return {
		primaryLossTerm,
		m60Usd: metrics.m60Usd,
		t4MacroDriftUsd: metrics.t4MacroDriftUsd,
		t5FeesUsd: metrics.t5FeesUsd,
		rationale,
		nextSingleLeverFix,
		promotionGatePass,
		promotionVerdict: promotionGatePass ? "PASS" : "BLOCK RELEASE",
		researchVerdict,
		failedGateReasons,
	};
}

/** Compare paired `bootMode=stitched` vs `bootMode=reset` runs over the same window. */
export function compareStitchedVsReset(
	stitchedRun: RawBacktestRun,
	resetRun: RawBacktestRun,
): StitchedVsResetComparison {
	const stitchedRoots = (stitchedRun.summary?.roots ?? [])
		.map((r) => r.root)
		.sort();
	const resetRoots = (resetRun.summary?.roots ?? []).map((r) => r.root).sort();
	const resetSet = new Set(resetRoots);
	const sharedRoots = stitchedRoots.filter((r) => resetSet.has(r));
	const rootsExactMatch =
		stitchedRoots.length === resetRoots.length &&
		stitchedRoots.every((r, i) => r === resetRoots[i]);

	const resetBySpec = new Map(
		(resetRun.summary?.catalogArms ?? []).map((a) => [a.spec, a]),
	);
	const arms = (stitchedRun.summary?.catalogArms ?? []).map((sa) => {
		const ra = resetBySpec.get(sa.spec);
		return {
			armLabel: shortArmLabel(sa.spec),
			spec: sa.spec,
			stitchedFills: sa.fillsCount,
			resetFills: ra?.fillsCount ?? 0,
			deltaFills: sa.fillsCount - (ra?.fillsCount ?? 0),
			stitchedSettledNetUsdc: sa.settledNetUsdc,
			resetSettledNetUsdc: ra?.settledNetUsdc ?? null,
			stitchedM60Cents: sa.markout60sMeanCents,
			resetM60Cents: ra?.markout60sMeanCents ?? null,
			stitchedM300Cents: sa.markout300sMeanCents,
			resetM300Cents: ra?.markout300sMeanCents ?? null,
		};
	});

	return {
		stitchedRunId: stitchedRun.runId,
		resetRunId: resetRun.runId,
		rootsExactMatch,
		stitchedRoots,
		resetRoots,
		sharedRoots,
		stitchedHealth: stitchedRun.summary?.catalogHealth ?? null,
		resetHealth: resetRun.summary?.catalogHealth ?? null,
		arms,
	};
}

function extractRunRootsAndConditions(
	label: string,
	run: RawBacktestRun,
): {
	readonly roots: readonly string[];
	readonly conditionIds: ReadonlySet<string>;
} {
	const roots = [
		...new Set(
			(run.summary?.roots ?? [])
				.map((r) => (typeof r.root === "string" ? r.root.trim() : ""))
				.filter((r) => r.length > 0),
		),
	].sort();
	if (roots.length === 0) {
		throw new Error(
			`OVERLAP_AUDIT_UNAVAILABLE: run "${label}" (${run.runId}) has no summary.roots`,
		);
	}
	const arms = run.summary?.catalogArms;
	if (!Array.isArray(arms) || arms.length === 0) {
		throw new Error(
			`OVERLAP_AUDIT_UNAVAILABLE: run "${label}" (${run.runId}) has no summary.catalogArms`,
		);
	}
	const conditionIds = new Set<string>();
	for (const arm of arms) {
		if (!Array.isArray(arm.markets)) {
			throw new Error(
				`OVERLAP_AUDIT_UNAVAILABLE: run "${label}" (${run.runId}) arm "${arm.spec}" is missing markets`,
			);
		}
		for (const m of arm.markets) {
			conditionIds.add(m.conditionId);
		}
	}
	return { roots, conditionIds };
}

/** Audit cross-run `conditionId` overlap so pooled claims never double-count markets. */
export function auditCrossRunOverlap(
	labeledRuns: readonly {
		readonly label: string;
		readonly run: RawBacktestRun;
	}[],
): OverlapAuditResult {
	let totalRunConditionPairs = 0;
	const bootConds = new Set<string>();
	const runsByCond = new Map<string, Set<string>>();

	for (const { label, run } of labeledRuns) {
		const { roots, conditionIds } = extractRunRootsAndConditions(label, run);
		for (const conditionId of conditionIds) {
			totalRunConditionPairs += 1;
			for (const root of roots) {
				bootConds.add(`${root}:${conditionId}`);
			}
			const set = runsByCond.get(conditionId) ?? new Set<string>();
			set.add(label);
			runsByCond.set(conditionId, set);
		}
	}

	const overlappingRunsByCondition: {
		readonly conditionId: string;
		readonly runs: readonly string[];
	}[] = [];
	for (const [conditionId, set] of runsByCond) {
		if (set.size > 1) {
			overlappingRunsByCondition.push({
				conditionId,
				runs: [...set].sort(),
			});
		}
	}
	overlappingRunsByCondition.sort((a, b) =>
		a.conditionId < b.conditionId ? -1 : a.conditionId > b.conditionId ? 1 : 0,
	);

	return {
		totalRunConditionPairs,
		uniqueBootConditions: bootConds.size,
		uniqueConditions: runsByCond.size,
		duplicateConditionCount: overlappingRunsByCondition.length,
		overlappingRunsByCondition,
	};
}

/**
 * Pool strictly non-overlapping `(root, conditionId)` runs by `(armSpec, slice)`.
 * Fails closed (`POOL_OVERLAP_VIOLATION`) if any pooled run repeats any `(root, conditionId)`.
 */
export function poolNonOverlappingSlices(params: {
	readonly labeledRuns: readonly {
		readonly label: string;
		readonly run: RawBacktestRun;
	}[];
	readonly sliceMetrics: readonly ArmSliceMetrics[];
	readonly poolLabel?: string;
}): {
	readonly pooledSlices: ArmSliceMetrics[];
	readonly bareConditionOverlaps: number;
} {
	const { labeledRuns, sliceMetrics, poolLabel = "POOLED_DISJOINT" } = params;
	const seenBootConds = new Set<string>();
	const seenConds = new Set<string>();
	let bareConditionOverlaps = 0;

	for (const { label, run } of labeledRuns) {
		const { roots, conditionIds } = extractRunRootsAndConditions(label, run);
		for (const conditionId of conditionIds) {
			for (const root of roots) {
				const bk = `${root}:${conditionId}`;
				if (seenBootConds.has(bk)) {
					throw new Error(
						`POOL_OVERLAP_VIOLATION: run "${label}" duplicates (${bk}) in pooled cohort`,
					);
				}
				seenBootConds.add(bk);
			}
			if (seenConds.has(conditionId)) {
				bareConditionOverlaps += 1;
			} else {
				seenConds.add(conditionId);
			}
		}
	}

	const labelSet = new Set(labeledRuns.map((x) => x.label));
	const grouped = new Map<string, ArmSliceMetrics[]>();
	for (const m of sliceMetrics) {
		if (!labelSet.has(m.bootLabel)) continue;
		const key = `${m.armSpec}::${m.slice}`;
		const list = grouped.get(key);
		if (list) list.push(m);
		else grouped.set(key, [m]);
	}

	const pooledSlices: ArmSliceMetrics[] = [];
	for (const list of grouped.values()) {
		const first = list[0];
		if (!first) continue;
		const sum = (pick: (x: ArmSliceMetrics) => number): number =>
			list.reduce((acc, x) => acc + pick(x), 0);

		const totalMarkets = sum((x) => x.totalMarkets);
		const filledMarkets = sum((x) => x.filledMarkets);
		const settledMarkets = sum((x) => x.settledMarkets);
		const settledFilledMarkets = sum((x) => x.settledFilledMarkets);
		const mtmFilledMarkets = sum((x) => x.mtmFilledMarkets);
		const unpricedFilledMarkets = sum((x) => x.unpricedFilledMarkets);
		const fillsCount = sum((x) => x.fillsCount);
		const totalFillShares = sum((x) => x.totalFillShares);
		const totalHeldShares = sum((x) => x.totalHeldShares);
		const inferredSellShares = sum((x) => x.inferredSellShares);
		const settledCostUsdc = sum((x) => x.settledCostUsdc);
		const settledNetUsdc = sum((x) => x.settledNetUsdc);
		const mtmCostUsdc = sum((x) => x.mtmCostUsdc);
		const mtmNetUsdc = sum((x) => x.mtmNetUsdc);
		const makerRebateUsdc = sum((x) => x.makerRebateUsdc);
		const matchedPairShares = sum((x) => x.matchedPairShares);
		const unmatchedResidualShares = sum((x) => x.unmatchedResidualShares);
		const bothOutcomesMarkets = sum((x) => x.bothOutcomesMarkets);
		const m60Usd = sum((x) => x.m60Usd);
		const m60CoverageShares = sum((x) => x.m60CoverageShares);
		const m300Usd = sum((x) => x.m300Usd);
		const m300CoverageShares = sum((x) => x.m300CoverageShares);
		const t2IncentivesUsd = sum((x) => x.t2IncentivesUsd);
		const t4MacroDriftUsd = sum((x) => x.t4MacroDriftUsd);
		const t4FullCoverageShares = sum((x) => x.t4FullCoverageShares);
		const d60to300Usd = sum((x) => x.d60to300Usd);
		const d300toSettleUsd = sum((x) => x.d300toSettleUsd);
		const d300FullCoverageShares = sum((x) => x.d300FullCoverageShares);
		const t5FeesUsd = sum((x) => x.t5FeesUsd);
		const horizonIncompleteNetUsd = sum((x) => x.horizonIncompleteNetUsd);

		const mergedEventNets = new Map<string, number>();
		const mergedSettledEventNets = new Map<string, number>();
		for (const x of list) {
			for (const [slug, val] of Object.entries(x.eventNetsBySlug)) {
				mergedEventNets.set(slug, (mergedEventNets.get(slug) ?? 0) + val);
			}
			for (const [slug, val] of Object.entries(x.settledEventNetsBySlug)) {
				mergedSettledEventNets.set(
					slug,
					(mergedSettledEventNets.get(slug) ?? 0) + val,
				);
			}
		}

		const evStats = eventClusteredStats([...mergedEventNets.values()]);
		const settledEvStats = eventClusteredStats([
			...mergedSettledEventNets.values(),
		]);
		const m60WeightedCents =
			m60CoverageShares > EPS ? (100 * m60Usd) / m60CoverageShares : null;
		const m300WeightedCents =
			m300CoverageShares > EPS ? (100 * m300Usd) / m300CoverageShares : null;
		const reconSum =
			m60Usd +
			t2IncentivesUsd +
			t4MacroDriftUsd +
			t5FeesUsd +
			horizonIncompleteNetUsd;
		const fiveTermReconErrUsd = Math.abs(reconSum - mtmNetUsdc);
		if (fiveTermReconErrUsd > RECON_TOL_USD) {
			throw new Error(
				`FIVE_TERM_RECON_FAIL: ${poolLabel}/${first.armLabel}/${first.slice} err=${fiveTermReconErrUsd}`,
			);
		}

		pooledSlices.push({
			runId: list.map((x) => x.runId.slice(0, 8)).join("+"),
			bootLabel: poolLabel,
			armSpec: first.armSpec,
			armLabel: first.armLabel,
			slice: first.slice,
			totalMarkets,
			filledMarkets,
			settledMarkets,
			settledFilledMarkets,
			mtmFilledMarkets,
			unpricedFilledMarkets,
			fillsCount,
			totalFillShares,
			totalHeldShares,
			inferredSellShares,
			settledCostUsdc,
			settledNetUsdc,
			settledEdgePct:
				settledCostUsdc > EPS ? (100 * settledNetUsdc) / settledCostUsdc : null,
			mtmCostUsdc,
			mtmNetUsdc,
			mtmEdgePct: mtmCostUsdc > EPS ? (100 * mtmNetUsdc) / mtmCostUsdc : null,
			makerRebateUsdc,
			matchedPairShares,
			unmatchedResidualShares,
			matchedSharePct:
				totalHeldShares > EPS
					? (100 * 2 * matchedPairShares) / totalHeldShares
					: null,
			bothOutcomesMarkets,
			medianPairCost: null,
			t1SplitAvailable: false,
			t1HalfSpreadLowerBoundCents: PASSIVE_T1_LOWER_BOUND_CENTS,
			m60Usd,
			m60WeightedCents,
			m60MeanUnweightedCents: null,
			m60CoverageShares,
			m60CoveragePct:
				totalFillShares > EPS
					? (100 * m60CoverageShares) / totalFillShares
					: null,
			t3UpperBoundCents:
				m60WeightedCents !== null
					? m60WeightedCents - PASSIVE_T1_LOWER_BOUND_CENTS
					: null,
			m300Usd,
			m300WeightedCents,
			m300MeanUnweightedCents: null,
			m300CoverageShares,
			t2IncentivesUsd,
			t4MacroDriftUsd,
			t4MacroDriftCentsPerFullShare:
				t4FullCoverageShares > EPS
					? (100 * t4MacroDriftUsd) / t4FullCoverageShares
					: null,
			t4FullCoverageShares,
			d60to300Usd,
			d300toSettleUsd,
			d300FullCoverageShares,
			t5FeesUsd,
			horizonIncompleteNetUsd,
			fiveTermReconErrUsd,
			eventCountActive: evStats.n,
			eventWins: evStats.wins,
			eventMeanUsd: evStats.mean,
			eventSeUsd: evStats.se,
			settledEventCount: settledEvStats.n,
			settledEventWins: settledEvStats.wins,
			settledEventMeanUsd: settledEvStats.mean,
			settledEventSeUsd: settledEvStats.se,
			tEv: settledEvStats.t,
			exTop3Usd: settledEvStats.exTop3,
			mtmTEv: evStats.t,
			mtmExTop3Usd: evStats.exTop3,
			eventNetsBySlug: Object.fromEntries(mergedEventNets),
			settledEventNetsBySlug: Object.fromEntries(mergedSettledEventNets),
		});
	}

	return { pooledSlices, bareConditionOverlaps };
}

/** Evaluate a loaded collection of non-lockbox runs into one structured JSON report. */
export function buildEvaluationBundle(params: {
	readonly labeledRuns: readonly {
		readonly label: string;
		readonly run: RawBacktestRun;
	}[];
	readonly nTrials?: number;
	readonly stitchedLabel?: string;
	readonly resetLabel?: string;
	readonly poolLabels?: readonly string[];
}): EvaluationBundle {
	const { labeledRuns, stitchedLabel, resetLabel, poolLabels } = params;
	for (const { run } of labeledRuns) {
		assertNonLockboxRun(run);
		assertMarketIndependence(run);
		assertHydratedRun(run);
	}

	const sliceMetrics: ArmSliceMetrics[] = [];
	const pairedComparisons: PairedComparisonResult[] = [];
	let countedArms = 0;

	for (const { label, run } of labeledRuns) {
		const arms = run.summary?.catalogArms ?? [];
		countedArms += arms.length;
		const bySlice = new Map<SliceId, ArmSliceMetrics[]>();
		for (const slice of ALL_SLICES) {
			const list: ArmSliceMetrics[] = [];
			for (const arm of arms) {
				const m = evaluateArmSlice({
					runId: run.runId,
					bootLabel: label,
					arm,
					slice,
				});
				if (m.fiveTermReconErrUsd > RECON_TOL_USD) {
					throw new Error(
						`FIVE_TERM_RECON_FAIL: ${label}/${m.armLabel}/${slice} err=${m.fiveTermReconErrUsd}`,
					);
				}
				sliceMetrics.push(m);
				list.push(m);
			}
			bySlice.set(slice, list);
		}
		const nTrials = params.nTrials ?? Math.max(1, countedArms);
		for (const slice of ALL_SLICES) {
			const list = bySlice.get(slice) ?? [];
			const baseline =
				list.find((a) => a.armLabel.startsWith("v3_baseline_rawSELL_live")) ??
				list[0];
			if (!baseline) continue;
			for (const arm of list) {
				if (arm.armSpec === baseline.armSpec) continue;
				pairedComparisons.push(
					computePairedComparison({ arm, baseline, nTrials }),
				);
			}
		}
	}

	const nTrials = params.nTrials ?? Math.max(1, countedArms);
	const tBonfOneSided = bonferroniThreshold(nTrials, false);
	const tBonfTwoSided = bonferroniThreshold(nTrials, true);

	// Refresh nTrials / thresholds consistently across all paired comparisons.
	const normalizedPaired = pairedComparisons.map((p) => ({
		...p,
		nTrials,
		tBonfOneSided,
		tBonfTwoSided,
		beatsBonfOneSided: p.tPaired !== null && p.tPaired >= tBonfOneSided,
		beatsBonfTwoSided:
			p.tPaired !== null && Math.abs(p.tPaired) >= tBonfTwoSided,
	}));

	const diagnoses = sliceMetrics.map((m) => ({
		runId: m.runId,
		bootLabel: m.bootLabel,
		armLabel: m.armLabel,
		slice: m.slice,
		diagnosis: diagnosePrimaryLossTerm(m, tBonfOneSided),
	}));

	let stitchedVsReset: StitchedVsResetComparison | null = null;
	const stitchedEntry = stitchedLabel
		? labeledRuns.find((x) => x.label === stitchedLabel)
		: labeledRuns.find(
				(x) =>
					x.label.includes("stitched") &&
					!x.label.includes("dev") &&
					!x.label.includes("val"),
			);
	const resetEntry = resetLabel
		? labeledRuns.find((x) => x.label === resetLabel)
		: labeledRuns.find((x) => x.label.includes("reset"));
	if (stitchedEntry && resetEntry) {
		stitchedVsReset = compareStitchedVsReset(stitchedEntry.run, resetEntry.run);
	}

	const runs = labeledRuns.map(({ label, run }) => ({
		label,
		runId: run.runId,
		status: run.status,
		commitSha: run.commitSha ?? run.summary?.commitSha ?? null,
		bootContinuityMode: run.manifest?.bootContinuityMode ?? "reset",
		datasetId: run.manifest?.datasetId ?? null,
		datasetSplit: run.manifest?.datasetSplit ?? null,
		roots: (run.summary?.roots ?? []).map((r) => r.root),
		durationSeconds: run.summary?.durationSeconds ?? null,
		executionModel: run.summary?.executionModel ?? null,
		externalSignalCounts: run.summary?.externalSignalCounts ?? null,
		catalogHealth: run.summary?.catalogHealth ?? null,
	}));

	const poolRuns =
		poolLabels && poolLabels.length > 0
			? labeledRuns.filter((x) => poolLabels.includes(x.label))
			: [];
	const pooled =
		poolRuns.length > 0
			? poolNonOverlappingSlices({
					labeledRuns: poolRuns,
					sliceMetrics,
				})
			: { pooledSlices: [], bareConditionOverlaps: 0 };
	const pooledPairedComparisons: PairedComparisonResult[] = [];
	for (const slice of ALL_SLICES) {
		const list = pooled.pooledSlices.filter((m) => m.slice === slice);
		const baseline =
			list.find((a) => a.armLabel.startsWith("v3_baseline_rawSELL_live")) ??
			list[0];
		if (!baseline) continue;
		for (const arm of list) {
			if (arm.armSpec === baseline.armSpec) continue;
			pooledPairedComparisons.push(
				computePairedComparison({ arm, baseline, nTrials }),
			);
		}
	}

	return {
		note: REPLAY_NOTE,
		lockboxBootExcluded: "preview/cd7425ab858c",
		runs,
		nTrials,
		tBonfOneSided,
		tBonfTwoSided,
		sliceMetrics,
		pairedComparisons: normalizedPaired,
		diagnoses,
		stitchedVsReset,
		overlapAudit: auditCrossRunOverlap(labeledRuns),
		pooledSlices: pooled.pooledSlices,
		pooledPairedComparisons,
		pooledLabels: poolRuns.map((x) => x.label),
		pooledBareConditionOverlaps: pooled.bareConditionOverlaps,
	};
}

function fmtUsd(v: number | null): string {
	if (v === null || !Number.isFinite(v)) return "n/a";
	return `${v >= 0 ? "+" : "-"}$${Math.abs(v).toFixed(2)}`;
}

function fmtPct(v: number | null): string {
	if (v === null || !Number.isFinite(v)) return "n/a";
	return `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
}

function fmtCents(v: number | null): string {
	if (v === null || !Number.isFinite(v)) return "n/a";
	return `${v >= 0 ? "+" : ""}${v.toFixed(2)}c`;
}

function fmtNum(v: number | null, digits = 2): string {
	if (v === null || !Number.isFinite(v)) return "n/a";
	return v.toFixed(digits);
}

/** Render a concise Markdown evaluation report from an `EvaluationBundle`. */
export function renderMarkdownReport(bundle: EvaluationBundle): string {
	const lines: string[] = [
		"# Hosted EU `poly-sandbox` v3 & Stitched R2 Evaluation",
		"",
		`> ${bundle.note} · Lockbox \`${bundle.lockboxBootExcluded}\` untouched · Trials \`N=${bundle.nTrials}\` (\`t_Bonf 1s=${bundle.tBonfOneSided.toFixed(3)}\`, \`2s=${bundle.tBonfTwoSided.toFixed(3)}\`)`,
		"",
		"## Runs & Health",
		"",
		"| Label | Run ID | Mode | Roots | Dur (s) | Ext Signals | Health (bc/seamless/gapped/gapCancel/br/tg/fbr) |",
		"| --- | --- | --- | --- | ---: | --- | --- |",
	];
	for (const r of bundle.runs) {
		const h = r.catalogHealth;
		const healthStr = h
			? `${h.bootChanges}/${h.bootHandoffsSeamless ?? "-"}/${h.bootHandoffsGapped ?? "-"}/${h.bootGapCanceledOrders ?? "-"}/${h.bookResets}/${h.tapeGaps}/${h.freeBalanceRejects ?? "-"}`
			: "n/a";
		const extStr = r.externalSignalCounts
			? Object.entries(r.externalSignalCounts)
					.map(([k, v]) => `${k.split(":")[0]}=${v}`)
					.join(",")
			: "none";
		lines.push(
			`| \`${r.label}\` | \`${r.runId}\` | \`${r.bootContinuityMode}\` | ${r.roots.join(", ")} | ${r.durationSeconds ?? "n/a"} | ${extStr} | ${healthStr} |`,
		);
	}

	if (bundle.stitchedVsReset) {
		const s = bundle.stitchedVsReset;
		lines.push(
			"",
			"## `bootMode=stitched` vs `reset` Continuity",
			"",
			`- Roots exact match: \`${s.rootsExactMatch}\` (shared: ${s.sharedRoots.length}/${s.stitchedRoots.length})`,
			`- Stitched run: \`${s.stitchedRunId}\` vs Reset run: \`${s.resetRunId}\``,
			"",
			"| Arm | Stitched Fills | Reset Fills | Delta | Stitched Settled Net | Reset Settled Net | Stitched m60 | Reset m60 |",
			"| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
		);
		for (const a of s.arms) {
			lines.push(
				`| \`${a.armLabel}\` | ${a.stitchedFills} | ${a.resetFills} | ${a.deltaFills >= 0 ? "+" : ""}${a.deltaFills} | ${fmtUsd(a.stitchedSettledNetUsdc)} | ${fmtUsd(a.resetSettledNetUsdc)} | ${fmtCents(a.stitchedM60Cents)} | ${fmtCents(a.resetM60Cents)} |`,
			);
		}
	}

	lines.push(
		"",
		"## 5-Term Markout & Edge Table (`T1+T3=m60`, `T2=$0`, `T5=-fees`, `T4=60s->end`)",
		"",
		"> `catalog-fills.json.gz` omits `midAtFill` and `side` (`t1SplitAvailable=false`), so `T1` vs `T3` cannot be separated directly without fabricating `mid_t`. Table reports exact `T1+T3` (`m60`), passive bound `T3 <= m60 - 0.50c/sh`, exact `T4` macro drift, exact `T5`, and `horizonIncompleteNetUsd` (`fiveTermReconErrUsd <= 1e-9`).",
		"",
		"| Run | Arm | Slice | Mkts (Fill/Set) | Fills (SellSh) | Settled Net (%) | MTM Net (%) | m60 (c/sh, $) | m300 (c/sh) | T4 Drift ($) | T5 ($) | Inc ($) | exTop3 | t_ev |",
		"| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
	);
	for (const m of bundle.sliceMetrics) {
		if (m.fillsCount === 0 && m.slice !== "ALL") continue;
		lines.push(
			`| \`${m.bootLabel}\` | \`${m.armLabel}\` | \`${m.slice}\` | ${m.filledMarkets}/${m.settledFilledMarkets} | ${m.fillsCount} (${m.inferredSellShares.toFixed(1)}) | ${fmtUsd(m.settledNetUsdc)} (${fmtPct(m.settledEdgePct)}) | ${fmtUsd(m.mtmNetUsdc)} (${fmtPct(m.mtmEdgePct)}) | ${fmtCents(m.m60WeightedCents)} (${fmtUsd(m.m60Usd)}) | ${fmtCents(m.m300WeightedCents)} | ${fmtUsd(m.t4MacroDriftUsd)} | ${fmtUsd(m.t5FeesUsd)} | ${fmtUsd(m.horizonIncompleteNetUsd)} | ${fmtUsd(m.exTop3Usd)} | ${fmtNum(m.tEv)} |`,
		);
	}

	if (bundle.pooledSlices.length > 0) {
		lines.push(
			"",
			`## Non-Overlapping Pooled Cohort (${bundle.pooledLabels.join(" + ")})`,
			"",
			`- Bare cross-boot \`conditionId\` overlaps: ${bundle.pooledBareConditionOverlaps}`,
			"",
			"| Arm | Slice | Mkts (Fill/Set) | Fills (SellSh) | Settled Net (%) | MTM Net (%) | m60 (c/sh, $) | m300 (c/sh) | T4 Drift ($) | T5 ($) | Inc ($) | exTop3 | t_ev |",
			"| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
		);
		for (const m of bundle.pooledSlices) {
			if (m.fillsCount === 0 && m.slice !== "ALL") continue;
			lines.push(
				`| \`${m.armLabel}\` | \`${m.slice}\` | ${m.filledMarkets}/${m.settledFilledMarkets} | ${m.fillsCount} (${m.inferredSellShares.toFixed(1)}) | ${fmtUsd(m.settledNetUsdc)} (${fmtPct(m.settledEdgePct)}) | ${fmtUsd(m.mtmNetUsdc)} (${fmtPct(m.mtmEdgePct)}) | ${fmtCents(m.m60WeightedCents)} (${fmtUsd(m.m60Usd)}) | ${fmtCents(m.m300WeightedCents)} | ${fmtUsd(m.t4MacroDriftUsd)} | ${fmtUsd(m.t5FeesUsd)} | ${fmtUsd(m.horizonIncompleteNetUsd)} | ${fmtUsd(m.exTop3Usd)} | ${fmtNum(m.tEv)} |`,
			);
		}
		if (bundle.pooledPairedComparisons.length > 0) {
			lines.push(
				"",
				"### Pooled Paired Event-Clustered Comparisons",
				"",
				"| Arm vs Baseline | Slice | n_ev | Diff Total | Mean ± SE | t_paired | t_Bonf (1s/2s) | Pass 1s |",
				"| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |",
			);
			for (const p of bundle.pooledPairedComparisons) {
				if (p.nPairedEvents === 0) continue;
				lines.push(
					`| \`${p.armLabel}\` vs \`${p.baselineLabel}\` | \`${p.slice}\` | ${p.nPairedEvents} | ${fmtUsd(p.diffTotalUsd)} | ${fmtUsd(p.diffMeanUsd)} ± $${p.diffSeUsd.toFixed(2)} | ${fmtNum(p.tPaired)} | ${p.tBonfOneSided.toFixed(3)}/${p.tBonfTwoSided.toFixed(3)} | ${p.beatsBonfOneSided ? "PASS" : "FAIL"} |`,
				);
			}
		}
	}

	lines.push(
		"",
		"## Cross-Run Overlap Audit",
		"",
		`- Total run-condition pairs: ${bundle.overlapAudit.totalRunConditionPairs}`,
		`- Unique \`(root, conditionId)\`: ${bundle.overlapAudit.uniqueBootConditions}`,
		`- Unique \`conditionId\`: ${bundle.overlapAudit.uniqueConditions}`,
		`- Overlapping \`conditionId\`s across runs: ${bundle.overlapAudit.duplicateConditionCount}`,
		"",
	);
	return lines.join("\n");
}

function parseCliArgs(argv: readonly string[]): {
	inputs: string[];
	outMd: string | null;
	outJson: string | null;
	nTrials: number | undefined;
	stitchedLabel: string | undefined;
	resetLabel: string | undefined;
	poolLabels: string[];
} {
	const inputs: string[] = [];
	const poolLabels: string[] = [];
	let outMd: string | null = null;
	let outJson: string | null = null;
	let nTrials: number | undefined;
	let stitchedLabel: string | undefined;
	let resetLabel: string | undefined;

	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		const next = (): string => {
			i += 1;
			const val = argv[i];
			if (!val) throw new Error(`${flag} requires a value`);
			return val;
		};
		switch (flag) {
			case "--inputs": {
				const raw = next();
				for (const item of raw.split(",")) {
					const trimmed = item.trim();
					if (trimmed) inputs.push(trimmed);
				}
				break;
			}
			case "--out-md":
				outMd = next();
				break;
			case "--out-json":
				outJson = next();
				break;
			case "--n-trials": {
				const n = Number(next());
				if (!Number.isInteger(n) || n < 1) {
					throw new Error("--n-trials must be a positive integer");
				}
				nTrials = n;
				break;
			}
			case "--stitched-label":
				stitchedLabel = next();
				break;
			case "--reset-label":
				resetLabel = next();
				break;
			case "--pool-labels": {
				const raw = next();
				for (const item of raw.split(",")) {
					const trimmed = item.trim();
					if (trimmed) poolLabels.push(trimmed);
				}
				break;
			}
			default:
				if (flag && !flag.startsWith("--")) {
					inputs.push(flag);
				} else {
					throw new Error(`unknown flag: ${String(flag)}`);
				}
		}
	}
	if (inputs.length === 0) {
		throw new Error("at least one input JSON file is required (--inputs)");
	}
	return {
		inputs,
		outMd,
		outJson,
		nTrials,
		stitchedLabel,
		resetLabel,
		poolLabels,
	};
}

function main(): void {
	const args = parseCliArgs(process.argv.slice(2));
	const labeledRuns = args.inputs.map((filePath) => {
		const raw = JSON.parse(readFileSync(filePath, "utf8")) as RawBacktestRun;
		const base = path.basename(filePath, path.extname(filePath));
		return { label: base, run: raw };
	});
	const bundle = buildEvaluationBundle({
		labeledRuns,
		...(args.nTrials !== undefined ? { nTrials: args.nTrials } : {}),
		...(args.stitchedLabel !== undefined
			? { stitchedLabel: args.stitchedLabel }
			: {}),
		...(args.resetLabel !== undefined ? { resetLabel: args.resetLabel } : {}),
		...(args.poolLabels.length > 0 ? { poolLabels: args.poolLabels } : {}),
	});
	const md = renderMarkdownReport(bundle);
	if (args.outJson) {
		mkdirSync(path.dirname(args.outJson), { recursive: true });
		writeFileSync(args.outJson, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
	}
	if (args.outMd) {
		mkdirSync(path.dirname(args.outMd), { recursive: true });
		writeFileSync(args.outMd, `${md}\n`, "utf8");
	}
	if (!args.outMd && !args.outJson) {
		process.stdout.write(`${md}\n`);
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
	main();
}
