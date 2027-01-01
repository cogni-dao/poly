// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/macro-parity-ranker/versions`
 * Purpose: Append-only version registry for the `macro-parity-ranker` selector.
 * Scope: Pure data plus `Object.hasOwn` resolver. Zero I/O, zero clocks.
 * Invariants:
 *   - FROZEN_VERSIONS — append-only; new calibrations ship as new version ids.
 *   - ABSENT_IS_PINNED — absent version resolves to `MACRO_PARITY_RANKER_ABSENT_VERSION`.
 *   - UNKNOWN_IS_REFUSED — unknown or prototype keys (`__proto__`, `toString`) return `null`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   work/items/story.5078
 * @public
 */

import {
	MACRO_PARITY_RANKER_CONFIG,
	MACRO_PARITY_RANKER_VERSION,
	type MacroParityRankerConfig,
	type MacroParityRankRequest,
	type MacroParityRankResult,
	rankUsMacroParityMarkets,
} from "./rules/rank-us-macro-parity";

export const MACRO_PARITY_RANKER_VERSIONS: Readonly<
	Record<string, MacroParityRankerConfig>
> = Object.freeze({
	[MACRO_PARITY_RANKER_VERSION]: MACRO_PARITY_RANKER_CONFIG,
});

export const MACRO_PARITY_RANKER_ABSENT_VERSION = MACRO_PARITY_RANKER_VERSION;

export interface MacroParityRankerVersion {
	readonly id: string;
	readonly config: MacroParityRankerConfig;
}

/** Resolve a version string using `Object.hasOwn` so prototype keys fail closed as `null`. */
export function resolveMacroParityRankerVersion(
	version: string | undefined,
): MacroParityRankerVersion | null {
	const id = version ?? MACRO_PARITY_RANKER_ABSENT_VERSION;
	if (!Object.hasOwn(MACRO_PARITY_RANKER_VERSIONS, id)) return null;
	const config = MACRO_PARITY_RANKER_VERSIONS[id];
	return config ? { id, config } : null;
}

/** Rank one complete US macro universe snapshot at a resolved version. */
export function rankMacroParityAtVersion(
	version: MacroParityRankerVersion,
	request: MacroParityRankRequest,
): MacroParityRankResult {
	const base = rankUsMacroParityMarkets(request, version.config);
	return {
		...base,
		version: version.id,
	};
}
