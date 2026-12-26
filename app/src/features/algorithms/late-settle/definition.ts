// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/late-settle/definition`
 * Purpose: Pure `AlgorithmDefinition` and plugin registration for `poly.late-settle`.
 * Scope: Pure validation and decision adapter only. Zero I/O.
 * @public
 */

import { z } from "zod";
import {
	type AlgorithmDefinition,
	type AlgorithmPlugin,
	type CanonicalAlgorithmDecision,
	type CanonicalAlgorithmOrder,
	type RegisteredAlgorithmDefinition,
	schemaParser,
} from "../contract";
import type { AlgorithmMarketTraceInput } from "../market-trace-types";
import { LATE_SETTLE_CONTROL } from "./control";
import { projectLateSettleTrace } from "./market-trace";
import {
	joinLateSettleInput,
	LATE_SETTLE_INPUT_CONTRACT_V1,
	type LateSettleInput,
	splitLateSettleInput,
} from "./planner/input-split";
import {
	type LateSettleConfig,
	type LateSettlePlan,
	planLateSettle,
} from "./planner/plan";

export type LateSettleAlgorithmInput = LateSettleInput;

export const LateSettleConfigSchema = z
	.object({
		// MAKER_ONLY: never 0.999 or above.
		levels: z.array(z.number().gt(0).lt(0.999)).min(1).max(5),
		marginPerShare: z.number().nonnegative(),
		perMarketFraction: z.number().gt(0).max(1),
		allocatedCashUsdc: z.number().nonnegative(),
		resultMaxAgeSec: z.number().positive(),
		bookMaxAgeSec: z.number().positive(),
		maxFinalAgeSec: z.number().positive(),
		tailStopRate: z.number().min(0).lt(1),
		pricingLossRate: z.number().min(0).lt(1),
		forecastResolutionHours: z.number().positive(),
		forecastProvenance: z.string().min(1),
	})
	.strict();

const finiteNumber = z.number().finite();
const nullableFinite = finiteNumber.nullable();

const LateSettleResultFactSchema = z
	.object({
		sourceId: z.string().min(1),
		sourceUri: z.string().min(1),
		eventId: z.string(),
		gameId: z.string(),
		winnerTokenId: z.string(),
		status: z.literal("final"),
		pendingReview: z.boolean().nullable(),
		publishedAtMs: finiteNumber,
		observedAtMs: finiteNumber,
	})
	.strict();

/** Strict: a malformed input fails parsing (→ blocked), never throws in the planner. */
export const LateSettleInputSchema = z
	.object({
		nowMs: finiteNumber,
		committedCashUsdc: finiteNumber.nonnegative(),
		tailHistory: z
			.object({
				entered: z.number().int().nonnegative(),
				toZero: z.number().int().nonnegative(),
			})
			.strict()
			.nullable(),
		candidates: z.array(
			z
				.object({
					conditionId: z.string(),
					slug: z.string(),
					// Empty when no fact maps a token; the planner refuses the row.
					winningTokenId: z.string(),
					losingTokenId: z.string(),
					bestAsk: nullableFinite,
					tickSize: nullableFinite,
					minOrderShares: nullableFinite,
					makerFeePerShare: nullableFinite,
					bookObservedAtMs: nullableFinite,
					resultFact: LateSettleResultFactSchema.nullable(),
					placedLevels: z.array(finiteNumber),
					heldCostUsdc: finiteNumber.nonnegative(),
				})
				.strict(),
		),
	})
	.strict();

const lateSettleInputParser = schemaParser(
	LateSettleInputSchema as z.ZodType<LateSettleAlgorithmInput>,
);

function lateSettleDecision(
	input: LateSettleAlgorithmInput,
	config: LateSettleConfig,
): CanonicalAlgorithmDecision {
	const plan: LateSettlePlan = planLateSettle({ input, config });
	const orders: CanonicalAlgorithmOrder[] = plan.rows.flatMap((row) =>
		row.reason === "allocated" &&
		row.level !== null &&
		row.shares !== null &&
		row.notionalUsdc !== null
			? [
					{
						market_id: `prediction-market:polymarket:${row.conditionId}`,
						condition_id: row.conditionId,
						token_id: row.tokenId,
						outcome: null,
						side: "BUY" as const,
						size_usdc: row.notionalUsdc,
						shares: row.shares,
						limit_price: row.level,
						position_branch: "late_settle",
					},
				]
			: [],
	);
	return {
		status: orders.length > 0 ? "ready" : "skipped",
		reason:
			orders.length > 0
				? "allocated"
				: plan.reasonCounts.tail_stop > 0
					? "tail_stop"
					: "no_eligible_market",
		orders,
		cancellations: [],
		diagnostics: { source_plan: plan },
	};
}

export const lateSettleDefinition: AlgorithmDefinition<
	LateSettleAlgorithmInput,
	LateSettleConfig
> = Object.freeze({
	algorithmId: "poly.late-settle",
	codeVersion: "late-settle/ladder-v4",
	inputContractVersion: LATE_SETTLE_INPUT_CONTRACT_V1,
	configSchemaVersion: "late-settle-config-v2",
	parseInput: lateSettleInputParser,
	parseConfig: schemaParser(
		LateSettleConfigSchema as z.ZodType<LateSettleConfig>,
	),
	decide: lateSettleDecision,
	projectMarketTrace: (input: AlgorithmMarketTraceInput) =>
		projectLateSettleTrace(input, (raw) => {
			const parsed = LateSettleConfigSchema.safeParse(raw);
			return parsed.success ? (parsed.data as LateSettleConfig) : null;
		}),
	splitInput: splitLateSettleInput,
	joinInput(facts: unknown, runFacts: unknown) {
		return joinLateSettleInput(
			facts as Parameters<typeof joinLateSettleInput>[0],
			runFacts as Parameters<typeof joinLateSettleInput>[1],
		);
	},
});

export const lateSettlePlugin: AlgorithmPlugin = Object.freeze({
	family: "late-settle",
	control: LATE_SETTLE_CONTROL,
	definitions: Object.freeze({
		"poly.late-settle": lateSettleDefinition as RegisteredAlgorithmDefinition,
	}),
});
