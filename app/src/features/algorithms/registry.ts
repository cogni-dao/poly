// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/registry`
 * Purpose: The single pure runtime plugin registry for all Poly algorithm
 *   families. Every supported family registers here once.
 * Scope: Pure registration and lookup only. Zero I/O, zero DB/env/clock/
 *   logging/trading/executor imports.
 * Invariants:
 *   - ALGORITHM_DEFINED_ONCE — every supported family and algorithm ID is registered here.
 *   - REGISTRY_IS_THE_ONLY_PLANNER_SEAM — runtime code calls `evaluateAlgorithm()`, never raw family planners.
 * Side-effects: none.
 * Links: story.5042, https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @public
 */

import type {
	AlgorithmControlDescriptor,
	AlgorithmFamilyId,
	AlgorithmPlugin,
	PolyAlgorithmId,
	RegisteredAlgorithmDefinition,
} from "./contract";
import { copyTradeDefinitions, copyTradePlugin } from "./copy-trade/definition";
import {
	lateSettleDefinition,
	lateSettlePlugin,
} from "./late-settle/definition";
import {
	marketMakerDefinition,
	marketMakerPlugin,
} from "./market-maker/definition";

export * from "./contract";
export {
	algorithmIdForSizingKind,
	type FillAlgorithmConfig,
	fillAlgorithmConfig,
	type PositionGapAlgorithmConfig,
} from "./copy-trade/definition";
export type { LateSettleAlgorithmInput } from "./late-settle/definition";
export { MarketMakerConfigSchema } from "./market-maker/definition";

export const ALGORITHM_PLUGINS = Object.freeze({
	"copy-trade": copyTradePlugin,
	"market-maker": marketMakerPlugin,
	"late-settle": lateSettlePlugin,
} as const satisfies Record<AlgorithmFamilyId, AlgorithmPlugin>);

export const ALGORITHM_DEFINITIONS = Object.freeze({
	...copyTradeDefinitions,
	"poly.late-settle": lateSettleDefinition as RegisteredAlgorithmDefinition,
	"poly.market-maker.two-sided":
		marketMakerDefinition as RegisteredAlgorithmDefinition,
} as const satisfies Record<PolyAlgorithmId, RegisteredAlgorithmDefinition>);

export function getAlgorithmPlugin(
	family: string,
): AlgorithmPlugin | undefined {
	if (!Object.hasOwn(ALGORITHM_PLUGINS, family)) return undefined;
	return ALGORITHM_PLUGINS[family as AlgorithmFamilyId];
}

export function getAlgorithmControlDescriptor(
	algorithmId: string,
): AlgorithmControlDescriptor | undefined {
	for (const plugin of Object.values(ALGORITHM_PLUGINS)) {
		if (Object.hasOwn(plugin.definitions, algorithmId)) {
			return plugin.control;
		}
	}
	return undefined;
}
