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
 *   - REGISTRY_IS_THE_ONLY_PLANNER_SEAM — runtime code composes the contract's exported pieces (`evaluateAlgorithm()` or `deriveAssignmentIds()`, `deriveInputSnapshot()`, `decideValidated()`), never raw family planners.
 * Side-effects: none.
 * Links: story.5042, https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @public
 */

import type {
	AlgorithmControlDescriptor,
	AlgorithmDecisionClass,
	AlgorithmFamilyId,
	AlgorithmPlugin,
	PolyAlgorithmId,
	RegisteredAlgorithmDefinition,
} from "./contract";
import {
	lateSettleDefinition,
	lateSettlePlugin,
} from "./late-settle/definition";
import {
	marketMakerDefinition,
	marketMakerPlugin,
} from "./market-maker/definition";
import {
	rewardsMakerDefinition,
	rewardsMakerPlugin,
} from "./rewards-maker/definition";

export * from "./contract";
export type { LateSettleAlgorithmInput } from "./late-settle/definition";
export { MarketMakerConfigSchema } from "./market-maker/definition";
export {
	RewardsMakerConfigSchema,
	RewardsMakerInputSchema,
} from "./rewards-maker/definition";

export const ALGORITHM_PLUGINS = Object.freeze({
	"market-maker": marketMakerPlugin,
	"late-settle": lateSettlePlugin,
	"rewards-maker": rewardsMakerPlugin,
} as const satisfies Record<AlgorithmFamilyId, AlgorithmPlugin>);

export const ALGORITHM_DEFINITIONS = Object.freeze({
	"poly.late-settle": lateSettleDefinition as RegisteredAlgorithmDefinition,
	"poly.market-maker.two-sided":
		marketMakerDefinition as RegisteredAlgorithmDefinition,
	"poly.rewards-maker": rewardsMakerDefinition as RegisteredAlgorithmDefinition,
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

/**
 * Pure class of one saved decision row (poly-algorithm-contract §Reason classes).
 * Outcome `error` is always a failure. A placed decision with no reason acts.
 * A reason the family does not map, or an unknown algorithm, reads `unclassified`.
 */
export function classifyAlgorithmDecision(decision: {
	readonly algorithmId: string | null;
	readonly outcome: string;
	readonly reason: string | null;
}): AlgorithmDecisionClass {
	if (decision.outcome === "error") return "failure";
	const definitions: Readonly<Record<string, RegisteredAlgorithmDefinition>> =
		ALGORITHM_DEFINITIONS;
	const definition =
		decision.algorithmId !== null &&
		Object.hasOwn(definitions, decision.algorithmId)
			? definitions[decision.algorithmId]
			: undefined;
	if (decision.reason === null || decision.reason === "") {
		return decision.outcome === "placed" ? "acting" : "unclassified";
	}
	const classes = definition?.reasonClasses;
	if (classes === undefined || !Object.hasOwn(classes, decision.reason)) {
		return "unclassified";
	}
	return classes[decision.reason] ?? "unclassified";
}
