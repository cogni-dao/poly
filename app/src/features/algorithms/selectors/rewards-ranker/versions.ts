// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/rewards-ranker/versions`
 * Purpose: Append-only version registry for the `rewards-ranker` selector.
 * Scope: Pure data plus `Object.hasOwn` resolver. Zero I/O, no clock.
 * Invariants:
 *   - FROZEN_VERSIONS — append-only; new calibrations ship as `rewards-ranker/v2`.
 *   - ABSENT_IS_PINNED — absent version resolves to `REWARDS_RANKER_ABSENT_VERSION`.
 *   - UNKNOWN_IS_REFUSED — unknown or prototype keys (`__proto__`, `toString`) return `null`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-versions,
 *   work/items/task.1791071197
 * @public
 */

import { MARKET_CLASSIFIER_VERSION } from "../market-classifier";
import {
	REWARDS_PRESELECT_V3_CONFIG,
	type RewardsPreselectConfig,
	selectRewardsSeedsToEnrich,
} from "./rules/preselect-seeds";
import {
	REWARDS_RANKER_CONFIG,
	REWARDS_RANKER_VERSION,
	type RewardsRankerConfig,
	type RewardsRankRequest,
	rankRewardsMarkets,
} from "./rules/rank-rewards";
import {
	computeEventProbSums,
	FLOAT_EPS,
	isEthicsOrDisputeBlocked,
	type RewardsV6CandidateInput,
	type RewardsV6PreselectSeed,
	type RewardsV6RankResult,
	tagRewardsCandidateMarketProfile,
} from "./v6-guards";

export const REWARDS_RANKER_V2_VERSION = "rewards-ranker/v2";
export const REWARDS_RANKER_V3_VERSION = "rewards-ranker/v3";
export const REWARDS_RANKER_V4_VERSION = "rewards-ranker/v4";
export const REWARDS_RANKER_V5_VERSION = "rewards-ranker/v5";
export const REWARDS_RANKER_V6_VERSION = "rewards-ranker/v6";

export interface RewardsRankerVersionConfig extends RewardsRankerConfig {
	/** Optional pure pre-enrichment seed selection rules (`rewards-ranker/v3+`). */
	readonly preselect?: RewardsPreselectConfig | undefined;
	/** Optional cross-bracket event probability sum upper bound (`rewards-ranker/v6+`, dimensionless `> 0`). */
	readonly maxEventSumProb?: number | null | undefined;
	/** Optional hard ethics & all-category UMA-dispute filter (`rewards-ranker/v6+`). */
	readonly blockEthicsAndDisputes?: boolean | undefined;
	/** Optional pure `market-classifier` version id for descriptive tagging (`rewards-ranker/v6+`). */
	readonly classifierVersion?: string | undefined;
}

/**
 * Append-only calibration (`task.1791071361`): evaluates jump toxicity over the
 * recent 6h window (filtering empty-book opening-bootstrap jumps 18–24h ago;
 * falling back to full series strictly when `< 2` points fall in 6h) and uses
 * opt-in uncalibrated ranking prior `adverseWeight: 0.25` (canceling the 4x
 * annualization on a single 6h jump while discounting sustained frequency 4x).
 */
export const REWARDS_RANKER_V2_CONFIG: RewardsRankerConfig = Object.freeze({
	...REWARDS_RANKER_CONFIG,
	jumpLookbackHours: 6,
	adverseWeight: 0.25,
});

/**
 * Append-only selector version (`task.1791071363`, `MOVE_THEN_CHANGE`): same
 * ranking parameters as `v2`, adding versioned pre-enrichment seed selection
 * moved out of `rewards-universe-source.ts`.
 */
export const REWARDS_RANKER_V3_CONFIG: RewardsRankerVersionConfig =
	Object.freeze({
		...REWARDS_RANKER_V2_CONFIG,
		preselect: REWARDS_PRESELECT_V3_CONFIG,
	});

/**
 * Append-only selector version (`task.1791071378`): same preselect and 6h jump
 * screen as `v3`, adding whale-skew guard (`maxBookImbalanceRatio: 5`) and
 * raising the two-sided modeled gross yield floor (`minDailyRewardUsd: 2.0`).
 */
export const REWARDS_RANKER_V4_CONFIG: RewardsRankerVersionConfig =
	Object.freeze({
		...REWARDS_RANKER_V3_CONFIG,
		maxBookImbalanceRatio: 5,
		minDailyRewardUsd: 2.0,
	});

/**
 * Append-only selector version (`task.1791071387`): same preselect, 6h jump
 * screen, whale-skew guard (`maxBookImbalanceRatio: 5`), and $2.00/d gross
 * floor as `v4`, adding calm-pool turnover `EV_slot` filtering and ranking
 * (`estRew = 0.75 * gross`, `5%` turnover capture adverse cost with taker fee
 * curve when `feesEnabled !== false`, requiring unrounded `EV_slot > 0`).
 */
export const REWARDS_RANKER_V5_CONFIG: RewardsRankerVersionConfig =
	Object.freeze({
		...REWARDS_RANKER_V4_CONFIG,
		rewardUptimeFactor: 0.75,
		turnoverCaptureRate: 0.05,
		turnoverAdverseBaseRate: 0.01,
		turnoverFeeRateWhenEnabled: 0.01,
		minTurnoverEvDailyUsd: 0,
	});

/**
 * Append-only `v6` pre-enrichment config (`task.1791071396`): raises
 * `minHoursToExpiry` to `8` hours to match `REWARDS_RANKER_V6_CONFIG`.
 */
export const REWARDS_PRESELECT_V6_CONFIG: RewardsPreselectConfig =
	Object.freeze({
		...REWARDS_PRESELECT_V3_CONFIG,
		minHoursToExpiry: 8,
	});

/**
 * Append-only selector version (`task.1791071396`): inherits `v5` unchanged
 * (`wia-32d03d99` §4 retuning of `adverseWeight`/`turnoverCaptureRate` deferred
 * to `v7`), adding cross-bracket `maxEventSumProb: 1.03` coherence (`v6-guards.ts`
 * outside `rules/`), `minHoursToExpiry: 8` (ranker + preselect), reserve-slot
 * ethics & all-category UMA-dispute blocking, and descriptive `MarketProfile`
 * tagging (`market-classifier/v1`). Zero edits to `rules/*.ts` or digests.
 */
export const REWARDS_RANKER_V6_CONFIG: RewardsRankerVersionConfig =
	Object.freeze({
		...REWARDS_RANKER_V5_CONFIG,
		minHoursToExpiry: 8,
		preselect: REWARDS_PRESELECT_V6_CONFIG,
		maxEventSumProb: 1.03,
		blockEthicsAndDisputes: true,
		classifierVersion: MARKET_CLASSIFIER_VERSION,
	});

export const REWARDS_RANKER_VERSIONS: Readonly<
	Record<string, RewardsRankerVersionConfig>
> = Object.freeze({
	[REWARDS_RANKER_VERSION]: REWARDS_RANKER_CONFIG,
	[REWARDS_RANKER_V2_VERSION]: REWARDS_RANKER_V2_CONFIG,
	[REWARDS_RANKER_V3_VERSION]: REWARDS_RANKER_V3_CONFIG,
	[REWARDS_RANKER_V4_VERSION]: REWARDS_RANKER_V4_CONFIG,
	[REWARDS_RANKER_V5_VERSION]: REWARDS_RANKER_V5_CONFIG,
	[REWARDS_RANKER_V6_VERSION]: REWARDS_RANKER_V6_CONFIG,
});

export const REWARDS_RANKER_ABSENT_VERSION = REWARDS_RANKER_VERSION;
export const REWARDS_RANKER_LATEST_VERSION = REWARDS_RANKER_V2_VERSION;

export interface RewardsRankerVersion {
	readonly id: string;
	readonly config: RewardsRankerVersionConfig;
}

export interface RewardsV6RankRequest extends Omit<RewardsRankRequest, "markets"> {
	readonly markets: readonly RewardsV6CandidateInput[];
}

function roundTo4(n: number): number {
	if (!Number.isFinite(n)) return 0;
	const rounded = Number(n.toFixed(4));
	return rounded === 0 ? 0 : rounded;
}

/** Resolve a version string using `Object.hasOwn` so prototype keys fail closed as `null`. */
export function resolveRewardsRankerVersion(
	version: string | undefined,
): RewardsRankerVersion | null {
	const id = version ?? REWARDS_RANKER_ABSENT_VERSION;
	if (!Object.hasOwn(REWARDS_RANKER_VERSIONS, id)) return null;
	const config = REWARDS_RANKER_VERSIONS[id];
	return config ? { id, config } : null;
}

/**
 * Rank one reward-pool universe snapshot at a resolved version; stamps version id.
 * Fast path for `v1`–`v5` delegates directly to `rankRewardsMarkets` so prior
 * versions stay 100% byte-identical with zero extra keys.
 */
export function rankRewardsAtVersion(
	version: RewardsRankerVersion,
	request: RewardsV6RankRequest,
): RewardsV6RankResult {
	const cfg = version.config;
	const coherenceCap =
		typeof cfg.maxEventSumProb === "number" &&
		Number.isFinite(cfg.maxEventSumProb) &&
		cfg.maxEventSumProb > 0
			? cfg.maxEventSumProb
			: null;
	const blockEthics = cfg.blockEthicsAndDisputes === true;
	const classifierVersion = cfg.classifierVersion;

	if (
		coherenceCap === null &&
		!blockEthics &&
		classifierVersion === undefined
	) {
		return {
			...rankRewardsMarkets(request, cfg),
			version: version.id,
		};
	}

	const siblingSums =
		coherenceCap !== null ? computeEventProbSums(request.markets) : null;
	const surviving: RewardsV6CandidateInput[] = [];
	const byConditionId = new Map<string, RewardsV6CandidateInput>();
	const effectiveSumByConditionId = new Map<string, number | null>();
	let extraMissingField = 0;
	let ethicsBlocked = 0;
	let eventIncoherent = 0;

	for (const candidate of request.markets) {
		// Preserve exact legacy precedence for sports/identity/closed before v6 guards.
		if (
			candidate.isSports === true ||
			!candidate.conditionId.trim() ||
			!candidate.eventSlug.trim() ||
			!candidate.question.trim() ||
			candidate.closed === true
		) {
			surviving.push(candidate);
			continue;
		}
		if (
			coherenceCap !== null &&
			candidate.eventProbSum !== undefined &&
			candidate.eventProbSum !== null &&
			(typeof candidate.eventProbSum !== "number" ||
				!Number.isFinite(candidate.eventProbSum) ||
				candidate.eventProbSum < 0)
		) {
			extraMissingField += 1;
			continue;
		}
		if (blockEthics && isEthicsOrDisputeBlocked(candidate)) {
			ethicsBlocked += 1;
			continue;
		}
		if (coherenceCap !== null && siblingSums !== null) {
			const explicitValid =
				typeof candidate.eventProbSum === "number" &&
				Number.isFinite(candidate.eventProbSum) &&
				candidate.eventProbSum >= 0
					? candidate.eventProbSum
					: null;
			const siblingSum =
				siblingSums.get(candidate.eventSlug.trim().toLowerCase()) ?? null;
			const effectiveSum =
				explicitValid !== null && siblingSum !== null
					? Math.max(explicitValid, siblingSum)
					: (explicitValid ?? siblingSum);
			effectiveSumByConditionId.set(candidate.conditionId, effectiveSum);
			if (effectiveSum !== null && effectiveSum > coherenceCap + FLOAT_EPS) {
				eventIncoherent += 1;
				continue;
			}
		}
		byConditionId.set(candidate.conditionId, candidate);
		surviving.push(candidate);
	}

	const base = rankRewardsMarkets({ ...request, markets: surviving }, cfg);
	const ranked = base.ranked.map((row) => {
		const raw = byConditionId.get(row.conditionId);
		const rawSum = effectiveSumByConditionId.get(row.conditionId);
		const marketProfile =
			raw !== undefined
				? tagRewardsCandidateMarketProfile(classifierVersion, raw, row)
				: undefined;
		const metrics =
			coherenceCap !== null
				? {
						...row.metrics,
						eventProbSum:
							rawSum !== null && rawSum !== undefined ? roundTo4(rawSum) : null,
					}
				: row.metrics;
		return {
			...row,
			metrics,
			...(marketProfile !== undefined ? { marketProfile } : {}),
		};
	});

	return {
		version: version.id,
		scoringSlotCapUsd: base.scoringSlotCapUsd,
		ranked,
		excludedByReason: {
			...base.excludedByReason,
			missing_field: base.excludedByReason.missing_field + extraMissingField,
			...(coherenceCap !== null ? { event_incoherent: eventIncoherent } : {}),
			...(blockEthics ? { ethics_or_dispute_blocked: ethicsBlocked } : {}),
		},
	};
}

/** Pre-select raw seeds using the version's pure `preselect` config (defaults to v3). */
export function selectRewardsSeedsAtVersion<T extends RewardsV6PreselectSeed>(
	version: RewardsRankerVersion,
	seeds: readonly T[],
	options: {
		readonly maxEnrich: number;
		readonly nowMs: number;
		readonly samplingOnlyIds?: ReadonlySet<string> | undefined;
	},
): T[] {
	const filtered =
		version.config.blockEthicsAndDisputes === true
			? seeds.filter((seed) => !isEthicsOrDisputeBlocked(seed))
			: seeds;
	return selectRewardsSeedsToEnrich(
		filtered,
		options,
		version.config.preselect ?? REWARDS_PRESELECT_V3_CONFIG,
	);
}
