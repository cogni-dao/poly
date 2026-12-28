// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/market-classifier/versions`
 * Purpose: Append-only version registry for the pure `market-classifier` selector.
 * Scope: Pure data plus `Object.hasOwn` resolver. Zero I/O, no clock, no env.
 * Invariants:
 *   - FROZEN_VERSIONS — append-only; new calibrations ship as `market-classifier/v2`.
 *   - ABSENT_IS_OLD — `undefined` resolves via `??` to `MARKET_CLASSIFIER_ABSENT_VERSION`.
 *   - UNKNOWN_IS_REFUSED — empty string `""`, unknown ids, and prototype keys
 *     (`__proto__`, `toString`, `constructor`, `valueOf`, `hasOwnProperty`) return `null`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   https://poly.cognidao.org/work/items/task.1791071395
 * @public
 */

import {
	classifyMarket,
	MARKET_CLASSIFIER_CONFIG,
	MARKET_CLASSIFIER_VERSION,
	type MarketClassifierConfig,
	type MarketClassifierInput,
	type MarketProfile,
} from "./rules/classify-market";

export const MARKET_CLASSIFIER_VERSIONS: Readonly<
	Record<string, MarketClassifierConfig>
> = Object.freeze({
	[MARKET_CLASSIFIER_VERSION]: MARKET_CLASSIFIER_CONFIG,
});

/** Pinned default when `version` is `undefined`. Never auto-bumps to "latest" (`ABSENT_IS_OLD`). */
export const MARKET_CLASSIFIER_ABSENT_VERSION = MARKET_CLASSIFIER_VERSION;

export const MARKET_CLASSIFIER_LATEST_VERSION = MARKET_CLASSIFIER_VERSION;

export interface MarketClassifierVersion {
	readonly id: string;
	readonly config: MarketClassifierConfig;
}

/** Resolve a version string via `??` and `Object.hasOwn` so empty/unknown/prototype keys fail closed as `null`. */
export function resolveMarketClassifierVersion(
	version: string | undefined,
): MarketClassifierVersion | null {
	const id = version ?? MARKET_CLASSIFIER_ABSENT_VERSION;
	if (!Object.hasOwn(MARKET_CLASSIFIER_VERSIONS, id)) return null;
	const config = MARKET_CLASSIFIER_VERSIONS[id];
	return config ? { id, config } : null;
}

/** Canonical replay entrypoint: classify one snapshot at a resolved version and stamp `version.id`. */
export function classifyMarketAtVersion(
	version: MarketClassifierVersion,
	input: MarketClassifierInput,
): MarketProfile {
	const profile = classifyMarket(input, version.config);
	return Object.freeze({
		version: version.id,
		vertical: profile.vertical,
		structure: profile.structure,
		state: profile.state,
	});
}
