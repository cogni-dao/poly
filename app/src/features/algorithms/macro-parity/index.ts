// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/macro-parity`
 * Purpose: Pure barrel for the `poly.macro-parity` algorithm family.
 * Scope: Pure exports only. Never exports `./runtime`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5078
 * @public
 */

export { MACRO_PARITY_CONTROL } from "./control";
export {
	MacroParityConfigSchema,
	MacroParityInputSchema,
	macroParityDefinition,
	macroParityPlugin,
} from "./definition";
export { projectMacroParityTrace } from "./market-trace";
export {
	joinMacroParityInput,
	MACRO_PARITY_INPUT_CONTRACT,
	type MacroParityReferenceCurveTimes,
	type MacroParityRunFacts,
	type MacroParitySplitFacts,
	type MacroParitySplitReferenceCurve,
	splitMacroParityInput,
} from "./planner/input-split";
export {
	ceilToTick,
	DEFAULT_MACRO_PARITY_CONFIG,
	floorToTick,
	HARD_UPPER_TAIL_BAN_PRICE,
	isValidFeeDescriptor,
	MACRO_PARITY_ALGORITHM_ID,
	MACRO_PARITY_ALLOWED_SERIES,
	MACRO_PARITY_CODE_VERSION,
	MACRO_PARITY_CONFIG_CONTRACT,
	MACRO_PARITY_REASONS,
	MAX_KALSHI_STRIKES,
	type MacroParityBookTop,
	type MacroParityCancellation,
	type MacroParityConfig,
	type MacroParityDesiredOrder,
	type MacroParityExecutionMode,
	type MacroParityFeeDescriptor,
	type MacroParityInput,
	type MacroParityOpenOrder,
	type MacroParityPlan,
	type MacroParityReason,
	type MacroParityReferenceCurve,
	type MacroParitySeriesTicker,
	planMacroParityOrders,
	takerFeePerShare,
} from "./planner/plan";
export {
	buildMacroSurvivalCurve,
	DEFAULT_MAX_RAW_KALSHI_STRIKE_SPREAD,
	evalBracketConservative,
	evalBracketFromSurvival,
	type MacroBracketConservativeEval,
	type MacroBracketMidEval,
	type MacroKalshiStrikeQuote,
	type MacroSurvivalBracketOp,
	type MacroSurvivalBracketSpec,
	type MacroSurvivalCurve,
	pavNonIncreasing,
} from "./planner/survival-pav";
export { MACRO_PARITY_REASON_CLASSES } from "./reason-classes";
