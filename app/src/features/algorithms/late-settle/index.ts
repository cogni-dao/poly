// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/late-settle`
 * Purpose: Strictly pure public barrel for the `late-settle` algorithm family.
 * Scope: Re-exports pure control descriptors, definition, schemas, defaults,
 *   and types only. Runtime modules live under `./runtime`.
 * @public
 */

export { LATE_SETTLE_CONTROL } from "./control";
export {
	type LateSettleAlgorithmInput,
	LateSettleConfigSchema,
	LateSettleInputSchema,
	lateSettleDefinition,
	lateSettlePlugin,
} from "./definition";
export {
	joinLateSettleInput,
	LATE_SETTLE_INPUT_CONTRACT_V1,
	type LateSettleFactsV1,
	type LateSettleInput,
	type LateSettleQuoteRunFact,
	type LateSettleRunFactsV1,
	splitLateSettleInput,
} from "./planner/input-split";
export {
	DEFAULT_LATE_SETTLE_CONFIG,
	LATE_SETTLE_REASONS,
	type LateSettleCandidate,
	type LateSettleConfig,
	type LateSettlePlan,
	type LateSettleReason,
	type LateSettleResultFact,
	type LateSettleRow,
	levelKey,
} from "./planner/plan";
