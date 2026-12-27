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
	REWARDS_RANKER_CONFIG,
	REWARDS_RANKER_VERSION,
	type RewardsRankerConfig,
	type RewardsRankRequest,
	type RewardsRankResult,
	rankRewardsMarkets,
} from "./rules/rank-rewards";

export const REWARDS_RANKER_V2_VERSION = "rewards-ranker/v2";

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

export const REWARDS_RANKER_VERSIONS: Readonly<
	Record<string, RewardsRankerConfig>
> = Object.freeze({
	[REWARDS_RANKER_VERSION]: REWARDS_RANKER_CONFIG,
	[REWARDS_RANKER_V2_VERSION]: REWARDS_RANKER_V2_CONFIG,
});

export const REWARDS_RANKER_ABSENT_VERSION = REWARDS_RANKER_VERSION;
export const REWARDS_RANKER_LATEST_VERSION = REWARDS_RANKER_V2_VERSION;

export interface RewardsRankerVersion {
	readonly id: string;
	readonly config: RewardsRankerConfig;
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
