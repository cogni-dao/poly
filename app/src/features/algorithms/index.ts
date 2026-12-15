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
	COPY_TRADE_CONTROL,
	copyTradeDefinitions,
	copyTradePlugin,
	type MirrorReason,
	type MirrorTargetConfig,
	MirrorTargetConfigSchema,
	type SizingPolicy,
	SizingPolicySchema,
} from "./copy-trade";
export {
	LATE_SETTLE_CONTROL,
	LateSettleConfigSchema,
	LateSettleInputSchema,
	lateSettleDefinition,
	lateSettlePlugin,
} from "./late-settle";
export {
	DEFAULT_MARKET_MAKER_CONFIG,
	MARKET_MAKER_CONTROL,
	marketMakerDefinition,
	marketMakerPlugin,
} from "./market-maker";
export * from "./registry";
