// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/metar-lock`
 * Purpose: Pure barrel for the `poly.metar-lock` algorithm family.
 * Scope: Pure exports only. Never exports `./runtime`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5073
 * @public
 */

export { METAR_LOCK_CONTROL } from "./control";
export {
	type MetarLockAnyConfig,
	MetarLockConfigSchema,
	type MetarLockDailyHighConfig,
	MetarLockDailyHighConfigSchema,
	MetarLockInputSchema,
	metarLockDefinition,
	metarLockPlugin,
} from "./definition";
export {
	joinMetarLockInput,
	METAR_LOCK_INPUT_CONTRACT,
	type MetarLockRunFacts,
	type MetarLockSplitFacts,
	splitMetarLockInput,
} from "./planner/input-split";
export {
	computeLocalHour,
	DEFAULT_METAR_LOCK_CONFIG,
	deriveMetarLockState,
	floorToTick,
	HARD_UPPER_TAIL_BAN_PRICE,
	MAX_BOOK_AGE_SEC,
	MAX_METAR_AGE_SEC,
	MAX_METAR_OBS_COUNT,
	METAR_LOCK_ALGORITHM_ID,
	METAR_LOCK_CODE_VERSION,
	METAR_LOCK_CONFIG_CONTRACT,
	METAR_LOCK_REASONS,
	type MetarLockBookTop,
	type MetarLockCancellation,
	type MetarLockConfig,
	type MetarLockDerivedState,
	type MetarLockDesiredOrder,
	type MetarLockExecutionMode,
	type MetarLockInput,
	type MetarLockObs,
	type MetarLockOpenOrder,
	type MetarLockPlan,
	type MetarLockReason,
	type MetarLockSignalKind,
	type MetarLockTempUnit,
	MIN_MAKER_BID_DEPTH_SHARES,
	planMetarLockOrders,
} from "./planner/plan";
export {
	bracketContainsDailyLow,
	classifyDailyLowEventSlug,
	DEFAULT_METAR_DAILY_LOW_CONFIG,
	deriveDailyLowState,
	METAR_DAILY_LOW_CODE_VERSION,
	METAR_DAILY_LOW_CONFIG_CONTRACT,
	METAR_DAILY_LOW_REASONS,
	type MetarDailyLowCancellation,
	type MetarDailyLowConfig,
	type MetarDailyLowDerivedState,
	type MetarDailyLowDesiredOrder,
	type MetarDailyLowInput,
	type MetarDailyLowPlan,
	type MetarDailyLowReason,
	type MetarDailyLowSignalKind,
	type MetarTemperatureMode,
	planMetarDailyLowOrders,
	roundTenthsToWholeDailyLow,
	roundUsdcDailyLow,
	sortedOrdersDailyLow,
	validBookTopDailyLow,
} from "./post-trough";
export {
	joinMetarDailyLowInput,
	MetarDailyLowConfigSchema,
	MetarDailyLowInputSchema,
	type MetarDailyLowRunFacts,
	type MetarDailyLowSplitFacts,
	splitMetarDailyLowInput,
	type ValidatedMetarDailyLowConfig,
} from "./post-trough-schema";
export {
	DAILY_LOW_REASON_CLASSES,
	METAR_LOCK_ALL_REASON_CLASSES,
	METAR_LOCK_REASON_CLASSES,
} from "./reason-classes";
