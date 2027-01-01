// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/macro-parity-ranker`
 * Purpose: Public barrel for the pure versioned `macro-parity-ranker` selector.
 * Scope: Re-exports only. Zero I/O, zero clocks, zero algorithm-family or guard imports.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   work/items/story.5078
 * @public
 */

export const MACRO_PARITY_RANKER_SELECTOR_ID = "macro-parity-ranker";

export {
	DEFAULT_MACRO_PARITY_ALLOWED_SERIES,
	DEFAULT_MACRO_PARITY_BLOCKED_SERIES,
	isMacroEthicsBanned,
	MACRO_PARITY_RANKER_CONFIG,
	MACRO_PARITY_RANKER_VERSION,
	type MacroBracketOp,
	type MacroParityCandidateInput,
	type MacroParityExclusionCounts,
	type MacroParityExclusionReason,
	type MacroParityHeldMarket,
	type MacroParityKeepEntry,
	type MacroParityRankedMarket,
	type MacroParityRankerConfig,
	type MacroParityRankRequest,
	type MacroParityRankResult,
	type ParsedMacroBracket,
	parseMacroBracketOp,
	rankUsMacroParityMarkets,
} from "./rules/rank-us-macro-parity";
export {
	MACRO_PARITY_RANKER_ABSENT_VERSION,
	MACRO_PARITY_RANKER_VERSIONS,
	type MacroParityRankerVersion,
	rankMacroParityAtVersion,
	resolveMacroParityRankerVersion,
} from "./versions";
