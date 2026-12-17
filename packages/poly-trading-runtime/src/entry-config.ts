// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Existing entry mechanics shared by web sessions and passive replay. */
import type {
	MarketMakerMarketSelectorConfig,
	MarketMakerPlannerConfig,
} from "@cogni/poly-node-contracts";
import { MarketMakerConfigSchema } from "./market-maker/definition";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	type MarketMakerConfig,
} from "./market-maker/planner/plan";
export function marketMakerSlateSize(
	maxMarkets: number | undefined,
	venue: "paper" | "live" = "paper",
): number {
	if (maxMarkets === undefined || !Number.isFinite(maxMarkets)) return 1;
	return Math.min(
		venue === "live" ? 20 : 50,
		Math.max(1, Math.floor(maxMarkets)),
	);
}
export function resolveMarketMakerEntryConfig(
	policyConfig: MarketMakerPlannerConfig,
	market: MarketMakerMarketSelectorConfig,
	maxMarkets: number | undefined,
	venue: "live" | "paper",
): MarketMakerConfig | null {
	const observationDefault = marketMakerSlateSize(
		maxMarkets ??
			(market.kind === "ranked_universe" ? market.liveSlots : undefined),
		venue,
	);
	const resolved: MarketMakerConfig = {
		...DEFAULT_MARKET_MAKER_CONFIG,
		...policyConfig,
		observationSlots: policyConfig.observationSlots ?? observationDefault,
		lookaheadMs:
			policyConfig.lookaheadMs ?? DEFAULT_MARKET_MAKER_CONFIG.lookaheadMs,
		firstEntryWindowMs:
			policyConfig.firstEntryWindowMs ??
			DEFAULT_MARKET_MAKER_CONFIG.firstEntryWindowMs,
	};
	return !MarketMakerConfigSchema.safeParse(resolved).success ||
		resolved.observationSlots > (venue === "live" ? 20 : 50)
		? null
		: resolved;
}
