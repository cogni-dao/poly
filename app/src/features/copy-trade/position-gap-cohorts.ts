// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/position-gap-cohorts`
 * Purpose: Derive durable quantity+price entitlement mutations before planning.
 * Scope: Pure cohort arithmetic. No database, provider, or execution IO.
 * Invariants: ALLOWANCE_NEVER_INCREASES_IN_PLACE, GROWTH_CREATES_A_COHORT,
 *   REDUCE_HIGHEST_PRICE_THEN_NEWEST, NO_DENOMINATOR_GROWTH,
 *   ENTRY_IS_THE_PLANNERS (story.5035: `market_entry` cohorts come only from a
 *   plan's `entries`; the projector never decides entry),
 *   GROWTH_ONLY_FOR_ENTERED_MARKETS (a target BUY after entry adds a
 *   `target_buy` cohort at the market's pinned ratio; nothing else grows),
 *   REDUCTION_PINNED (a token's allowance cap is its market's pinned ratio ×
 *   target gross shares), LEGACY_ROWS_ARE_INERT (cohorts of earlier versions
 *   carry no market key: never reduced, never planned),
 *   LINEAR_GROUPING (bug.5520: one pass per cohort, never tokens x cohorts),
 *   ORDER_EQUALS_LOCALE_COMPARE (cheap comparators only where provably
 *   identical to `String#localeCompare`; otherwise localeCompare itself).
 * Side-effects: none
 * Links: story.5015, task.1791070974, bug.5520, story.5035,
 *   https://poly.cognidao.org/knowledge/position-gap-market-entry
 * @public
 */

import { createHash } from "node:crypto";

const EPSILON = 1e-9;

/**
 * `market_entry` and `target_buy` are written by `position-gap-v3/market-entry-v1`.
 * `activation` and `config_increase` are rows of earlier versions: loaded, inert.
 */
export type PositionGapCohortSourceKind =
	| "activation"
	| "config_increase"
	| "market_entry"
	| "target_buy";

export interface PositionGapCohortState {
	id: string;
	cohortKey: string;
	sourceKind: PositionGapCohortSourceKind;
	conditionId: string;
	tokenId: string;
	marketId: string;
	outcome: string;
	targetDeltaShares: number;
	scaleAtCreation: number;
	allowedMirrorShares: number;
	benchmarkTargetVwap: number;
	acquiredShares: number;
	openOrderShares: number;
	remainingShares: number;
	createdAtMs: number;
	/** `source_provenance.market_key`; null on rows of earlier versions. */
	marketKey: string | null;
}

/** One gross target leg, with the market (event slug) it belongs to. */
export interface PositionGapTargetLeg {
	conditionId: string;
	tokenId: string;
	marketId: string;
	outcome: string;
	shares: number;
	marketKey: string | null;
}

/** A durably entered market: pinned ratio and the time its entry was written. */
export interface PositionGapEnteredMarket {
	ratio: number;
	enteredAtMs: number;
}

export interface PositionGapTargetActivity {
	fillId: string;
	side: "BUY" | "SELL";
	conditionId: string;
	tokenId: string;
	marketId: string;
	outcome: string;
	shares: number;
	price: number;
	observedAtMs: number;
}

export interface PositionGapCohortCreation {
	cohortKey: string;
	sourceKind: PositionGapCohortSourceKind;
	sourceEventId: string | null;
	sourceConfigRevision: string;
	conditionId: string;
	tokenId: string;
	marketId: string;
	outcome: string;
	targetDeltaShares: number;
	scaleAtCreation: number;
	allowedMirrorShares: number;
	benchmarkTargetVwap: number;
	remainingShares: number;
	createdAtMs: number;
	provenance: Record<string, unknown>;
}

export interface PositionGapCohortReduction {
	cohortId: string;
	cohortKey: string;
	previousAllowedMirrorShares: number;
	allowedMirrorShares: number;
	remainingShares: number;
	status: "reduced" | "over_target";
}

export interface PositionGapCohortProjection {
	creations: readonly PositionGapCohortCreation[];
	reductions: readonly PositionGapCohortReduction[];
	cohorts: readonly PositionGapCohortState[];
}

export interface ProjectPositionGapCohortsInput {
	existing: readonly PositionGapCohortState[];
	targetLegs: readonly PositionGapTargetLeg[];
	/** Entered markets by market key (`enteredPositionGapMarkets`). */
	enteredMarkets: ReadonlyMap<string, PositionGapEnteredMarket>;
	activity: readonly PositionGapTargetActivity[];
	snapshotId: string;
	snapshotHash: string;
	configRevision: string;
	nowMs: number;
}

type StringComparator = (left: string, right: string) => number;

const compareLocale: StringComparator = (left, right) =>
	left.localeCompare(right);

const compareCodeUnits: StringComparator = (left, right) =>
	left < right ? -1 : left > right ? 1 : 0;

/**
 * Strings drawn only from [0-9a-z] (lowercase hex addresses, sha256 keys,
 * decimal token ids, `0x` prefixes). In CLDR root/en collation these 36
 * characters each carry a distinct primary weight ordered exactly like their
 * UTF-16 code units, with no ignorables, contractions, or expansions — so the
 * first differing character decides, a strict prefix sorts first, and only
 * identical strings compare 0, in both orders. Anything else (uppercase,
 * punctuation such as `:` or `-`, non-ASCII) keeps localeCompare.
 */
const CODE_UNIT_SAFE = /^[0-9a-z]*$/;

/**
 * Guard against a runtime default locale that tailors this alphabet
 * (e.g. da "aa" after "z", lt "y" after "i", et "z" after "s", cs "ch").
 */
const LOCALE_MATCHES_CODE_UNITS = (() => {
	const probe = [
		..."0123456789abcdefghijklmnopqrstuvwxyz",
		"aa",
		"ab",
		"ch",
		"ci",
		"ll",
		"lm",
		"zz",
		"0x",
		"0x0",
		"10",
		"9",
	];
	const byLocale = [...probe].sort(compareLocale);
	const byCodeUnit = [...probe].sort(compareCodeUnits);
	return byLocale.every((value, index) => value === byCodeUnit[index]);
})();

/** Exact localeCompare order, via code-unit comparison when provably equal. */
function comparatorFor(values: Iterable<string>): StringComparator {
	if (!LOCALE_MATCHES_CODE_UNITS) return compareLocale;
	for (const value of values) {
		if (!CODE_UNIT_SAFE.test(value)) return compareLocale;
	}
	return compareCodeUnits;
}

function stableKey(parts: readonly string[]): string {
	return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

function assertFiniteNonnegative(value: number, name: string): void {
	if (!Number.isFinite(value) || value < 0) {
		throw new Error(
			`position-gap cohort ${name} must be finite and nonnegative`,
		);
	}
}

function growthCreation(params: {
	leg: PositionGapTargetLeg;
	marketKey: string;
	event: PositionGapTargetActivity;
	configRevision: string;
	targetDeltaShares: number;
	ratio: number;
	snapshotId: string;
	snapshotHash: string;
}): PositionGapCohortCreation | null {
	const allowedMirrorShares = params.targetDeltaShares * params.ratio;
	const benchmarkTargetVwap = params.event.price;
	if (
		allowedMirrorShares <= EPSILON ||
		!Number.isFinite(benchmarkTargetVwap) ||
		benchmarkTargetVwap <= 0 ||
		benchmarkTargetVwap >= 1
	) {
		return null;
	}
	const cohortKey = stableKey([
		"position-gap-v3",
		"target_buy",
		params.event.fillId,
		params.leg.conditionId,
		params.leg.tokenId,
	]);
	return {
		cohortKey,
		sourceKind: "target_buy",
		sourceEventId: params.event.fillId,
		sourceConfigRevision: params.configRevision,
		conditionId: params.leg.conditionId,
		tokenId: params.leg.tokenId,
		marketId: params.event.marketId,
		outcome: params.event.outcome,
		targetDeltaShares: params.targetDeltaShares,
		scaleAtCreation: params.ratio,
		allowedMirrorShares,
		benchmarkTargetVwap,
		remainingShares: allowedMirrorShares,
		createdAtMs: params.event.observedAtMs,
		provenance: {
			snapshot_id: params.snapshotId,
			snapshot_hash: params.snapshotHash,
			source_identity: params.event.fillId,
			market_key: params.marketKey,
			target_delta_shares: params.targetDeltaShares,
			scale_at_creation: params.ratio,
			benchmark_target_vwap: benchmarkTargetVwap,
			created_at_ms: params.event.observedAtMs,
		},
	};
}

/**
 * Entered markets read from durable `market_entry` cohorts: the pinned ratio
 * is the entry's `scale_at_creation`, the entry time its earliest row.
 */
export function enteredPositionGapMarkets(
	cohorts: readonly Pick<
		PositionGapCohortState,
		"sourceKind" | "marketKey" | "scaleAtCreation" | "createdAtMs"
	>[],
): ReadonlyMap<string, PositionGapEnteredMarket> {
	const markets = new Map<string, PositionGapEnteredMarket>();
	for (const cohort of cohorts) {
		if (cohort.sourceKind !== "market_entry" || cohort.marketKey === null) {
			continue;
		}
		const current = markets.get(cohort.marketKey);
		if (!current || cohort.createdAtMs < current.enteredAtMs) {
			markets.set(cohort.marketKey, {
				ratio: cohort.scaleAtCreation,
				enteredAtMs: cohort.createdAtMs,
			});
		}
	}
	return markets;
}

/**
 * Cohorts the planner follows: the entry and growth rows of entered markets.
 * Rows of earlier versions (no market key) and rows of other markets are not
 * this version's entitlement.
 */
export function isEnteredMarketCohort(
	cohort: Pick<PositionGapCohortState, "sourceKind" | "marketKey">,
	enteredMarkets: ReadonlyMap<string, PositionGapEnteredMarket>,
): boolean {
	return (
		(cohort.sourceKind === "market_entry" ||
			cohort.sourceKind === "target_buy") &&
		cohort.marketKey !== null &&
		enteredMarkets.has(cohort.marketKey)
	);
}

/** Durable cohort rows for the markets one plan entered. */
export function marketEntryCohortCreations(params: {
	entries: readonly Readonly<{
		marketKey: string;
		ratio: number;
		entryNeedUsdc: number;
		legs: readonly Readonly<{
			cohortId: string;
			conditionId: string;
			tokenId: string;
			targetShares: number;
			allowedMirrorShares: number;
			benchmarkTargetVwap: number;
		}>[];
	}>[];
	marketIdFor: (conditionId: string) => string;
	outcomeFor: (tokenId: string) => string;
	snapshotId: string;
	snapshotHash: string;
	configRevision: string;
	nowMs: number;
}): PositionGapCohortCreation[] {
	return params.entries.flatMap((entry) =>
		entry.legs.map((leg) => ({
			cohortKey: leg.cohortId,
			sourceKind: "market_entry" as const,
			sourceEventId: null,
			sourceConfigRevision: params.configRevision,
			conditionId: leg.conditionId,
			tokenId: leg.tokenId,
			marketId: params.marketIdFor(leg.conditionId),
			outcome: params.outcomeFor(leg.tokenId),
			targetDeltaShares: leg.targetShares,
			scaleAtCreation: entry.ratio,
			allowedMirrorShares: leg.allowedMirrorShares,
			benchmarkTargetVwap: leg.benchmarkTargetVwap,
			remainingShares: leg.allowedMirrorShares,
			createdAtMs: params.nowMs,
			provenance: {
				snapshot_id: params.snapshotId,
				snapshot_hash: params.snapshotHash,
				source_identity: entry.marketKey,
				market_key: entry.marketKey,
				entry_need_usdc: entry.entryNeedUsdc,
				target_delta_shares: leg.targetShares,
				scale_at_creation: entry.ratio,
				benchmark_target_vwap: leg.benchmarkTargetVwap,
				created_at_ms: params.nowMs,
			},
		})),
	);
}

/**
 * Project cohort state for the pure planner. Existing rows only shrink. The
 * only creation here is growth: an observed target BUY on a leg of an entered
 * market, after its entry, at the market's pinned ratio. Entry rows come from
 * the plan (`marketEntryCohortCreations`).
 */
export function projectPositionGapCohorts(
	input: ProjectPositionGapCohortsInput,
): PositionGapCohortProjection {
	for (const market of input.enteredMarkets.values()) {
		assertFiniteNonnegative(market.ratio, "ratio");
	}

	const existingKeys = new Set(
		input.existing.map((cohort) => cohort.cohortKey),
	);
	const legByToken = new Map(input.targetLegs.map((leg) => [leg.tokenId, leg]));
	const creations: PositionGapCohortCreation[] = [];

	const addCreation = (creation: PositionGapCohortCreation | null): void => {
		if (!creation || existingKeys.has(creation.cohortKey)) return;
		existingKeys.add(creation.cohortKey);
		creations.push(creation);
	};

	const compareFillId = comparatorFor(
		input.activity.map((event) => event.fillId),
	);
	for (const event of [...input.activity].sort(
		(left, right) =>
			left.observedAtMs - right.observedAtMs ||
			compareFillId(left.fillId, right.fillId),
	)) {
		if (event.side !== "BUY") continue;
		const leg = legByToken.get(event.tokenId);
		if (!leg || leg.marketKey === null) continue;
		const market = input.enteredMarkets.get(leg.marketKey);
		// A BUY at or before entry is already inside the entry's catch-up.
		if (!market || event.observedAtMs <= market.enteredAtMs) continue;
		addCreation(
			growthCreation({
				leg,
				marketKey: leg.marketKey,
				event,
				configRevision: input.configRevision,
				targetDeltaShares: Math.min(event.shares, leg.shares),
				ratio: market.ratio,
				snapshotId: input.snapshotId,
				snapshotHash: input.snapshotHash,
			}),
		);
	}

	const projected: PositionGapCohortState[] = [
		...input.existing.map((cohort) => ({ ...cohort })),
		...creations.map((creation) => ({
			id: creation.cohortKey,
			cohortKey: creation.cohortKey,
			sourceKind: creation.sourceKind,
			conditionId: creation.conditionId,
			tokenId: creation.tokenId,
			marketId: creation.marketId,
			outcome: creation.outcome,
			targetDeltaShares: creation.targetDeltaShares,
			scaleAtCreation: creation.scaleAtCreation,
			allowedMirrorShares: creation.allowedMirrorShares,
			benchmarkTargetVwap: creation.benchmarkTargetVwap,
			acquiredShares: 0,
			openOrderShares: 0,
			remainingShares: creation.remainingShares,
			createdAtMs: creation.createdAtMs,
			marketKey: marketKeyOf(creation.provenance),
		})),
	];

	// Group in one pass. Map insertion order = first appearance in `projected`,
	// and each group keeps `projected` order, matching the former per-token
	// `filter`; the stable sort below therefore sees identical input.
	// Only this version's rows of entered markets are reduced (REDUCTION_PINNED);
	// legacy rows stay inert.
	const cohortsByToken = new Map<string, PositionGapCohortState[]>();
	for (const cohort of projected) {
		if (!isEnteredMarketCohort(cohort, input.enteredMarkets)) continue;
		const group = cohortsByToken.get(cohort.tokenId);
		if (group) group.push(cohort);
		else cohortsByToken.set(cohort.tokenId, [cohort]);
	}
	const compareCohortKey = comparatorFor(
		projected.map((cohort) => cohort.cohortKey),
	);

	const reductions: PositionGapCohortReduction[] = [];
	for (const [tokenId, tokenCohorts] of cohortsByToken) {
		const leg = legByToken.get(tokenId);
		const marketKey = tokenCohorts[0]?.marketKey ?? null;
		const ratio =
			marketKey === null
				? 0
				: (input.enteredMarkets.get(marketKey)?.ratio ?? 0);
		const desiredMaximum =
			leg !== undefined && leg.marketKey === marketKey ? leg.shares * ratio : 0;
		let excess = Math.max(
			0,
			tokenCohorts.reduce(
				(sum, cohort) => sum + cohort.allowedMirrorShares,
				0,
			) - desiredMaximum,
		);
		for (const cohort of tokenCohorts.sort(
			(left, right) =>
				right.benchmarkTargetVwap - left.benchmarkTargetVwap ||
				right.createdAtMs - left.createdAtMs ||
				compareCohortKey(right.cohortKey, left.cohortKey),
		)) {
			if (excess <= EPSILON) break;
			const reducible = Math.max(
				0,
				cohort.allowedMirrorShares - cohort.acquiredShares,
			);
			const reduction = Math.min(excess, reducible);
			if (reduction <= EPSILON) continue;
			cohort.allowedMirrorShares -= reduction;
			cohort.remainingShares = Math.min(
				cohort.remainingShares,
				Math.max(
					0,
					cohort.allowedMirrorShares -
						cohort.acquiredShares -
						cohort.openOrderShares,
				),
			);
			const status =
				cohort.acquiredShares + cohort.openOrderShares >
				cohort.allowedMirrorShares + EPSILON
					? "over_target"
					: "reduced";
			reductions.push({
				cohortId: cohort.id,
				cohortKey: cohort.cohortKey,
				previousAllowedMirrorShares: cohort.allowedMirrorShares + reduction,
				allowedMirrorShares: cohort.allowedMirrorShares,
				remainingShares: cohort.remainingShares,
				status,
			});
			excess -= reduction;
		}
	}

	const compareConditionId = comparatorFor(
		projected.map((cohort) => cohort.conditionId),
	);
	const compareTokenId = comparatorFor(
		projected.map((cohort) => cohort.tokenId),
	);
	return {
		creations,
		reductions,
		cohorts: projected.sort(
			(left, right) =>
				compareConditionId(left.conditionId, right.conditionId) ||
				compareTokenId(left.tokenId, right.tokenId) ||
				left.createdAtMs - right.createdAtMs ||
				compareCohortKey(left.cohortKey, right.cohortKey),
		),
	};
}

function marketKeyOf(provenance: Record<string, unknown>): string | null {
	const value = provenance.market_key;
	return typeof value === "string" && value.length > 0 ? value : null;
}
