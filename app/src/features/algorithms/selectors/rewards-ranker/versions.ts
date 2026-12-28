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

import {
	REWARDS_PRESELECT_V3_CONFIG,
	type RewardsPreselectConfig,
	type RewardsPreselectSeed,
	selectRewardsSeedsToEnrich,
} from "./rules/preselect-seeds";
import {
	REWARDS_RANKER_CONFIG,
	REWARDS_RANKER_VERSION,
	type RewardsRankerConfig,
	type RewardsRankRequest,
	type RewardsRankResult,
	rankRewardsMarkets,
} from "./rules/rank-rewards";

export const REWARDS_RANKER_V2_VERSION = "rewards-ranker/v2";
export const REWARDS_RANKER_V3_VERSION = "rewards-ranker/v3";
export const REWARDS_RANKER_V4_VERSION = "rewards-ranker/v4";
export const REWARDS_RANKER_V5_VERSION = "rewards-ranker/v5";

export interface RewardsRankerVersionConfig extends RewardsRankerConfig {
	/** Optional pure pre-enrichment seed selection rules (`rewards-ranker/v3+`). */
	readonly preselect?: RewardsPreselectConfig | undefined;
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

export const REWARDS_RANKER_VERSIONS: Readonly<
	Record<string, RewardsRankerVersionConfig>
> = Object.freeze({
	[REWARDS_RANKER_VERSION]: REWARDS_RANKER_CONFIG,
	[REWARDS_RANKER_V2_VERSION]: REWARDS_RANKER_V2_CONFIG,
	[REWARDS_RANKER_V3_VERSION]: REWARDS_RANKER_V3_CONFIG,
	[REWARDS_RANKER_V4_VERSION]: REWARDS_RANKER_V4_CONFIG,
	[REWARDS_RANKER_V5_VERSION]: REWARDS_RANKER_V5_CONFIG,
});

export const REWARDS_RANKER_ABSENT_VERSION = REWARDS_RANKER_VERSION;
export const REWARDS_RANKER_LATEST_VERSION = REWARDS_RANKER_V2_VERSION;

export interface RewardsRankerVersion {
	readonly id: string;
	readonly config: RewardsRankerVersionConfig;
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

/** Rank one reward-pool universe snapshot at a resolved version; stamps version id. */
export function rankRewardsAtVersion(
	version: RewardsRankerVersion,
	request: RewardsRankRequest,
): RewardsRankResult {
	return {
		...rankRewardsMarkets(request, version.config),
		version: version.id,
	};
}

/** Pre-select raw seeds using the version's pure `preselect` config (defaults to v3). */
export function selectRewardsSeedsAtVersion<T extends RewardsPreselectSeed>(
	version: RewardsRankerVersion,
	seeds: readonly T[],
	options: {
		readonly maxEnrich: number;
		readonly nowMs: number;
		readonly samplingOnlyIds?: ReadonlySet<string> | undefined;
	},
): T[] {
	return selectRewardsSeedsToEnrich(
		seeds,
		options,
		version.config.preselect ?? REWARDS_PRESELECT_V3_CONFIG,
	);
}
