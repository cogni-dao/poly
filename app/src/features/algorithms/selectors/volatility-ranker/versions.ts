// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/volatility-ranker/versions`
 * Purpose: Append-only version registry for the `volatility-ranker` selector.
 *   Mirrors `market-ranker/versions.ts` so future backtests, paper arms, and
 *   Strategy #1 research can pin and replay exact scoring configurations.
 * Scope: Pure data plus `Object.hasOwn` resolver. Zero I/O, no clock.
 * Invariants:
 *   - FROZEN_VERSIONS — append-only; WS cadence (PR #2) ships as `volatility-ranker/v2`.
 *   - ABSENT_IS_PINNED — absent version resolves to `VOLATILITY_RANKER_ABSENT_VERSION`.
 *   - UNKNOWN_IS_REFUSED — unknown or prototype keys (`__proto__`, `toString`) return `null`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/story.5066, work/items/task.1791071329
 * @public
 */

import {
	rankVolatilityMarkets,
	VOLATILITY_RANKER_CONFIG,
	VOLATILITY_RANKER_V2_CONFIG,
	VOLATILITY_RANKER_V2_VERSION,
	VOLATILITY_RANKER_VERSION,
	type VolatilityRankerConfig,
	type VolatilityRankRequest,
	type VolatilityRankResult,
} from "./rules/score-volatility";

export const VOLATILITY_RANKER_VERSIONS: Readonly<
	Record<string, VolatilityRankerConfig>
> = Object.freeze({
	[VOLATILITY_RANKER_VERSION]: VOLATILITY_RANKER_CONFIG,
	[VOLATILITY_RANKER_V2_VERSION]: VOLATILITY_RANKER_V2_CONFIG,
});

/** Pinned default when selector receives `undefined`. Never auto-bumps to "latest" (`ABSENT_IS_OLD`). */
export const VOLATILITY_RANKER_ABSENT_VERSION = VOLATILITY_RANKER_VERSION;

/** Explicit latest version wired as `/volatility` HTTP default in `bootstrap/volatility.ts`. */
export const VOLATILITY_RANKER_LATEST_VERSION = VOLATILITY_RANKER_V2_VERSION;

export interface VolatilityRankerVersion {
	readonly id: string;
	readonly config: VolatilityRankerConfig;
}

/** Resolve a version string using `Object.hasOwn` so prototype keys fail closed as `null`. */
export function resolveVolatilityRankerVersion(
	version: string | undefined,
): VolatilityRankerVersion | null {
	const id = version ?? VOLATILITY_RANKER_ABSENT_VERSION;
	if (!Object.hasOwn(VOLATILITY_RANKER_VERSIONS, id)) return null;
	const config = VOLATILITY_RANKER_VERSIONS[id];
	return config ? { id, config } : null;
}

/** Rank one candidate snapshot at a resolved version; stamps the resolved version id. */
export function rankVolatilityAtVersion(
	version: VolatilityRankerVersion,
	request: VolatilityRankRequest,
): VolatilityRankResult {
	return {
		...rankVolatilityMarkets(request, version.config),
		version: version.id,
	};
}
