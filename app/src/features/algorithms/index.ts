// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms`
 * Purpose: Strictly pure public barrel for Poly's algorithm plugin contract,
 *   family registry, and pure family metadata/schemas.
 * Scope: Zero I/O. Never re-exports runtime loops, DB stores, or `features/trading`.
 * @public
 */

export * from "./contract";
export {
	LATE_SETTLE_CONTROL,
	LateSettleConfigSchema,
	LateSettleInputSchema,
	lateSettleDefinition,
	lateSettlePlugin,
} from "./late-settle";
export {
	DEFAULT_MACRO_PARITY_CONFIG,
	MACRO_PARITY_CONTROL,
	macroParityDefinition,
	macroParityPlugin,
} from "./macro-parity";
export {
	DEFAULT_MARKET_MAKER_CONFIG,
	MARKET_MAKER_CONTROL,
	marketMakerDefinition,
	marketMakerPlugin,
} from "./market-maker";
export {
	computeStepNetEntryProbA,
	computeTrackingPnlAtPrice,
	DEFAULT_ORDER_DEDUPE_TOLERANCE,
	dedupeDesiredQuotesAgainstResting,
	findActivePositionStep,
	formatPositionDirectionSummary,
	formatStandingOrderLabel,
	replayPositionTimeline,
} from "./market-trace-position";
export {
	formatTraceUtcAxis,
	type RenderTraceSvgOptions,
	renderAlgorithmMarketTraceSvg,
} from "./market-trace-svg";
export * from "./market-trace-types";
export {
	DEFAULT_METAR_LOCK_CONFIG,
	METAR_LOCK_CONTROL,
	metarLockDefinition,
	metarLockPlugin,
} from "./metar-lock";
export * from "./registry";
export {
	DEFAULT_WEATHER_PARITY_CONFIG,
	WEATHER_PARITY_CONTROL,
	weatherParityDefinition,
	weatherParityPlugin,
} from "./weather-parity";
