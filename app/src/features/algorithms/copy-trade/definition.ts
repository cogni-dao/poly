// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/copy-trade/definition`
 * Purpose: Pure `AlgorithmDefinition`s and plugin registration for the five
 *   `poly.copy-mirror.*` families (4 fill-mirror + `position-gap`).
 * Scope: Pure validation and decision adapters only. Zero I/O.
 * @public
 */

import { type Fill, FillSchema } from "@cogni/poly-market-provider";
import { z } from "zod";
import {
	type AlgorithmDefinition,
	type AlgorithmPlugin,
	type CanonicalAlgorithmDecision,
	type ParseResult,
	type PolyAlgorithmId,
	type RegisteredAlgorithmDefinition,
	schemaParser,
} from "../contract";
import { COPY_TRADE_CONTROL } from "./control";
import { planMirrorFromFill } from "./planner/plan-mirror";
import { planPositionGapBook } from "./planner/position-gap-v3/batch-plan";
import {
	joinPositionGapInput,
	POSITION_GAP_INPUT_CONTRACT_V3,
	splitPositionGapInput,
} from "./planner/position-gap-v3/input-split";
import type {
	PositionGapBookInputV1,
	PositionGapBookPlanV1,
} from "./planner/position-gap-v3/model";
import {
	type MirrorTargetConfig,
	MirrorTargetConfigSchema,
	type PlanMirrorInput,
	RuntimeStateSchema,
} from "./planner/types";

const FillAlgorithmInputSchema = z
	.object({
		fill: z.custom<Fill>((value) => FillSchema.safeParse(value).success),
		state: RuntimeStateSchema,
		/** Runtime-observed holding for SELL-close decisions; null means no safe close. */
		sell_position_shares: z.number().nonnegative().nullable().default(null),
		min_shares: z.number().positive().optional(),
		min_usdc_notional: z.number().positive().optional(),
		tick_size: z.number().positive().optional(),
		/** maker-only-placement: best ask at plan time; null = empty ask side. */
		best_ask: z.number().gt(0).lt(1).nullable().optional(),
		now_ms: z.number().finite().optional(),
	})
	.strict();

type FillAlgorithmInput = Omit<
	PlanMirrorInput,
	"config" | "client_order_id"
> & { readonly sell_position_shares: number | null };

const FillAlgorithmConfigSchema = MirrorTargetConfigSchema.pick({
	sizing: true,
	position_followup: true,
	min_target_side_fraction: true,
	vwap_tolerance: true,
	buy_slippage_allowance: true,
}).strict();

export type FillAlgorithmConfig = z.infer<typeof FillAlgorithmConfigSchema>;

const PositionGapConfigSchema = z
	.object({
		config_revision: z.string().min(1),
		configured_budget_usdc: z.number().positive().nullable(),
	})
	.strict();

export type PositionGapAlgorithmConfig = z.infer<
	typeof PositionGapConfigSchema
>;

function positionGapInputParser(
	value: unknown,
): ParseResult<PositionGapBookInputV1> {
	if (!value || typeof value !== "object") return { success: false };
	const candidate = value as Partial<PositionGapBookInputV1>;
	if (
		typeof candidate.nowMs !== "number" ||
		!candidate.snapshot ||
		candidate.snapshot.complete !== true ||
		!Array.isArray(candidate.venues) ||
		!Array.isArray(candidate.cohorts) ||
		!Array.isArray(candidate.holdings) ||
		!Array.isArray(candidate.openBuyOrders) ||
		!Array.isArray(candidate.unmanagedBuyExposure)
	) {
		return { success: false };
	}
	return { success: true, data: value as PositionGapBookInputV1 };
}

function nullableString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function fillDecision(
	input: FillAlgorithmInput,
	config: FillAlgorithmConfig,
): CanonicalAlgorithmDecision {
	if (config.sizing.kind === "position_gap") {
		return {
			status: "blocked",
			reason: "invalid_input",
			orders: [],
			cancellations: [],
			diagnostics: {},
		};
	}
	if (input.fill.side === "SELL") {
		const tokenId = nullableString(input.fill.attributes?.asset) ?? "";
		if (
			input.sell_position_shares === null ||
			input.sell_position_shares <= 0
		) {
			return {
				status: "skipped",
				reason: "sell_without_position",
				orders: [],
				cancellations: [],
				diagnostics: { position_branch: "sell_close" },
			};
		}
		const sizeUsdc =
			config.sizing.kind === "mirror_fill_exact"
				? input.fill.size_usdc
				: config.sizing.max_usdc_per_condition;
		return {
			status: "ready",
			reason: "sell_closed_position",
			orders: [
				{
					market_id: input.fill.market_id,
					condition_id: nullableString(input.fill.attributes?.condition_id),
					token_id: tokenId,
					outcome: input.fill.outcome,
					side: "SELL",
					size_usdc: sizeUsdc,
					shares: null,
					limit_price: input.fill.price,
					position_branch: "sell_close",
				},
			],
			cancellations: [],
			diagnostics: {
				position_branch: "sell_close",
				sell_position_shares: input.sell_position_shares,
			},
		};
	}
	const plannerConfig: MirrorTargetConfig = {
		target_id: "00000000-0000-4000-8000-000000000000",
		target_wallet: input.fill.target_wallet,
		billing_account_id: "algorithm-runtime",
		created_by_user_id: "algorithm-runtime",
		placement: { kind: "mirror_limit" },
		...config,
	};
	const plan = planMirrorFromFill({
		...input,
		config: plannerConfig,
		client_order_id:
			"0x0000000000000000000000000000000000000000000000000000000000000000",
	});
	if (plan.kind === "skip") {
		return {
			status: "skipped",
			reason: plan.reason,
			orders: [],
			cancellations: [],
			diagnostics: { position_branch: plan.position_branch },
		};
	}
	const attrs = plan.intent.attributes ?? {};
	return {
		status: "ready",
		reason: plan.reason,
		orders: [
			{
				market_id: plan.intent.market_id,
				condition_id: nullableString(attrs.condition_id),
				token_id: nullableString(attrs.token_id) ?? "",
				outcome: plan.intent.outcome,
				side: plan.intent.side,
				size_usdc: plan.intent.size_usdc,
				shares: null,
				limit_price: plan.intent.limit_price,
				position_branch: plan.position_branch,
			},
		],
		cancellations: [],
		diagnostics: {
			position_branch: plan.position_branch,
			wrong_side_holding_detected: plan.wrong_side_holding_detected === true,
		},
	};
}

function positionGapDecision(
	input: PositionGapBookInputV1,
): CanonicalAlgorithmDecision {
	const plan: PositionGapBookPlanV1 = planPositionGapBook(input);
	return {
		status:
			plan.status === "blocked"
				? "blocked"
				: plan.intents.length === 0 && plan.cancellations.length === 0
					? "skipped"
					: "ready",
		reason:
			plan.blockReason ??
			(plan.intents.length === 0 && plan.cancellations.length === 0
				? "no_feasible_position"
				: "allocated"),
		orders: plan.intents.map((intent) => ({
			market_id: `prediction-market:polymarket:${intent.conditionId}`,
			condition_id: intent.conditionId,
			token_id: intent.tokenId,
			outcome: null,
			side: intent.side,
			size_usdc: intent.notionalUsdc,
			shares: intent.shares,
			limit_price: intent.limitPrice,
			position_branch: "position_gap",
		})),
		cancellations: plan.cancellations.map((cancel) => ({
			order_id: cancel.orderId,
			reason: cancel.reason,
			condition_id: cancel.conditionId,
			token_id: cancel.tokenId,
		})),
		diagnostics: {
			plan_status: plan.status,
			snapshot_id: plan.snapshotId,
			planned_order_count: plan.intents.length,
			planned_cancellation_count: plan.cancellations.length,
			source_plan: plan,
		},
	};
}

const fillInputParser = schemaParser(FillAlgorithmInputSchema) as (
	value: unknown,
) => ParseResult<FillAlgorithmInput>;
const fillConfigParser = schemaParser(FillAlgorithmConfigSchema);

function fillDefinition(
	algorithmId: Exclude<
		PolyAlgorithmId,
		| "poly.copy-mirror.position-gap"
		| "poly.late-settle"
		| "poly.market-maker.two-sided"
	>,
	codeVersion: string,
): AlgorithmDefinition<FillAlgorithmInput, FillAlgorithmConfig> {
	return Object.freeze({
		algorithmId,
		codeVersion,
		inputContractVersion: "fill-facts-v2",
		configSchemaVersion: "fill-config-v1",
		parseInput: fillInputParser,
		parseConfig(value: unknown): ParseResult<FillAlgorithmConfig> {
			const parsed = fillConfigParser(value);
			if (
				!parsed.success ||
				algorithmIdForSizingKind(parsed.data.sizing.kind) !== algorithmId
			) {
				return { success: false };
			}
			return parsed;
		},
		decide(input: FillAlgorithmInput, config: FillAlgorithmConfig) {
			return fillDecision(input, config);
		},
	});
}

export const positionGapDefinition: AlgorithmDefinition<
	PositionGapBookInputV1,
	PositionGapAlgorithmConfig
> = Object.freeze({
	algorithmId: "poly.copy-mirror.position-gap",
	codeVersion: "position-gap-v3/book-plan-v1",
	inputContractVersion: POSITION_GAP_INPUT_CONTRACT_V3,
	configSchemaVersion: "position-gap-config-v1",
	parseInput: positionGapInputParser,
	parseConfig: schemaParser(PositionGapConfigSchema),
	decide: positionGapDecision,
	splitInput: splitPositionGapInput,
	joinInput(facts: unknown, runFacts: unknown) {
		return joinPositionGapInput(
			facts as Parameters<typeof joinPositionGapInput>[0],
			runFacts as Parameters<typeof joinPositionGapInput>[1],
		);
	},
});

export function algorithmIdForSizingKind(
	kind:
		| "min_bet"
		| "target_percentile"
		| "target_percentile_scaled"
		| "mirror_fill_exact"
		| "position_gap",
): PolyAlgorithmId {
	switch (kind) {
		case "min_bet":
			return "poly.copy-mirror.min-bet";
		case "target_percentile":
			return "poly.copy-mirror.target-percentile";
		case "target_percentile_scaled":
			return "poly.copy-mirror.target-percentile-scaled";
		case "mirror_fill_exact":
			return "poly.copy-mirror.fill-exact";
		case "position_gap":
			return "poly.copy-mirror.position-gap";
	}
}

export function fillAlgorithmConfig(
	target: z.infer<typeof MirrorTargetConfigSchema>,
): FillAlgorithmConfig {
	return FillAlgorithmConfigSchema.parse({
		sizing: target.sizing,
		position_followup: target.position_followup,
		min_target_side_fraction: target.min_target_side_fraction,
		vwap_tolerance: target.vwap_tolerance,
		buy_slippage_allowance: target.buy_slippage_allowance,
	});
}

export const copyTradeDefinitions = Object.freeze({
	"poly.copy-mirror.min-bet": fillDefinition(
		"poly.copy-mirror.min-bet",
		"min-bet-v2",
	) as RegisteredAlgorithmDefinition,
	"poly.copy-mirror.target-percentile": fillDefinition(
		"poly.copy-mirror.target-percentile",
		"target-percentile-v2",
	) as RegisteredAlgorithmDefinition,
	"poly.copy-mirror.target-percentile-scaled": fillDefinition(
		"poly.copy-mirror.target-percentile-scaled",
		// v3 (story.5028): optional `sizing.min_entry_price` entry-price floor.
		"target-percentile-scaled-v3",
	) as RegisteredAlgorithmDefinition,
	"poly.copy-mirror.fill-exact": fillDefinition(
		"poly.copy-mirror.fill-exact",
		"fill-exact-v1",
	) as RegisteredAlgorithmDefinition,
	"poly.copy-mirror.position-gap":
		positionGapDefinition as RegisteredAlgorithmDefinition,
});

export const copyTradePlugin: AlgorithmPlugin = Object.freeze({
	family: "copy-trade",
	control: COPY_TRADE_CONTROL,
	definitions: copyTradeDefinitions,
});
