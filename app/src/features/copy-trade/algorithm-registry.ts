// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/algorithm-registry`
 * Purpose: The only runtime planner seam for Poly copy-trading algorithms.
 * Scope: Pure validation, deterministic hashing, and decision projection. No
 *   DB, network, clock, environment, logging, auth, ledger, or venue calls.
 * Invariants:
 *   - ALGORITHM_DEFINED_ONCE — every supported family is registered here.
 *   - VERSION_BINDS_BEHAVIOR — algorithm version identity binds code,
 *     input-contract, config-schema, and the exact validated config hash.
 *   - SAME_INPUT_SAME_OUTPUT — evaluation is deterministic and side-effect free.
 *   - VENUE_BLIND_DECISION — output names economic actions only. Provider,
 *     order type, signing, submission, persistence, and presentation belong to
 *     the shared runtime.
 *   - INVALID_FACTS_FAIL_CLOSED — invalid inputs return a blocked decision and
 *     never reach a planner.
 * Side-effects: none.
 * Links: story.5019, https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @public
 */

import { createHash } from "node:crypto";
import { type Fill, FillSchema } from "@cogni/poly-market-provider";
import { z } from "zod";

import {
	joinLateSettleInput,
	LATE_SETTLE_INPUT_CONTRACT_V1,
	type LateSettleInput,
	splitLateSettleInput,
} from "./late-settle/input-split";
import {
	type LateSettleConfig,
	type LateSettlePlan,
	lateSettleAdmissionConfigIssue,
	planLateSettle,
} from "./late-settle/plan";
import {
	joinMarketMakerInput,
	MARKET_MAKER_INPUT_CONTRACT_V1,
	splitMarketMakerInput,
} from "./market-maker/input-split";
import {
	type MarketMakerConfig,
	type MarketMakerInput,
	type MarketMakerPlan,
	planTwoSidedQuotes,
} from "./market-maker/plan";
import { planMirrorFromFill } from "./plan-mirror";
import { planPositionGapBook } from "./position-gap-v3/batch-plan";
import {
	joinPositionGapInput,
	POSITION_GAP_INPUT_CONTRACT_V3,
	splitPositionGapInput,
} from "./position-gap-v3/input-split";
import type {
	PositionGapBookInputV1,
	PositionGapBookPlanV1,
} from "./position-gap-v3/model";
import {
	type MirrorTargetConfig,
	MirrorTargetConfigSchema,
	type PlanMirrorInput,
	RuntimeStateSchema,
} from "./types";

export const POLY_ALGORITHM_IDS = [
	"poly.copy-mirror.min-bet",
	"poly.copy-mirror.target-percentile",
	"poly.copy-mirror.target-percentile-scaled",
	"poly.copy-mirror.fill-exact",
	"poly.copy-mirror.position-gap",
	// Target-free family (task.1791071059): no target wallet, no fill trigger.
	"poly.late-settle",
	// Independent (target-free) family, task.1791071054: two-sided post-only quotes.
	"poly.market-maker.two-sided",
] as const;

export type PolyAlgorithmId = (typeof POLY_ALGORITHM_IDS)[number];

/**
 * Registered native trigger kinds (poly-algorithm-contract §Required input
 * envelope). `book_change` fires on a book frame for either outcome token, an
 * owned order's fill or cancel, or a game-state change.
 */
export type AlgorithmTriggerKind =
	| "target_fill"
	| "portfolio_reconcile"
	| "book_change";

export const AlgorithmLineageSchema = z
	.object({
		algorithm_id: z.enum(POLY_ALGORITHM_IDS),
		algorithm_version_id: z.string().regex(/^sha256:[a-f0-9]{64}$/),
		config_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
		input_snapshot_id: z.string().regex(/^sha256:[a-f0-9]{64}$/),
		assignment_id: z.string().min(1),
		correlation_id: z.string().min(1),
	})
	.strict();

export type AlgorithmLineage = z.infer<typeof AlgorithmLineageSchema>;

export type CanonicalAlgorithmOrder = Readonly<{
	market_id: string;
	condition_id: string | null;
	token_id: string;
	outcome: string | null;
	side: "BUY" | "SELL";
	size_usdc: number;
	shares: number | null;
	limit_price: number;
	position_branch: string | null;
}>;

export type CanonicalAlgorithmCancellation = Readonly<{
	order_id: string;
	reason: string;
	condition_id: string | null;
	token_id: string | null;
}>;

export type CanonicalAlgorithmDecision = Readonly<{
	status: "ready" | "skipped" | "blocked";
	reason: string;
	orders: readonly CanonicalAlgorithmOrder[];
	cancellations: readonly CanonicalAlgorithmCancellation[];
	diagnostics: Readonly<Record<string, unknown>>;
}>;

export type AlgorithmEvaluation = Readonly<{
	lineage: AlgorithmLineage;
	inputSnapshot: AlgorithmInputSnapshot;
	/**
	 * Per-run observations (clock, quotes, refresh stamps) that the input id does
	 * not hash. `null` when the family hashes its whole input. Replay rebuilds the
	 * planner input with the definition's `joinInput(canonical_input, runFacts)`.
	 */
	runFacts: unknown;
	decision: CanonicalAlgorithmDecision;
}>;

/** Immutable, content-addressed planner evidence persisted before dispatch. */
export type AlgorithmInputSnapshot = Readonly<{
	input_snapshot_id: `sha256:${string}`;
	algorithm_id: PolyAlgorithmId;
	input_contract_version: string;
	canonical_input: unknown;
	quality: Readonly<Record<string, unknown>>;
}>;

type ParseResult<T> =
	| Readonly<{ success: true; data: T }>
	| Readonly<{ success: false }>;

export interface AlgorithmDefinition<TInput, TConfig> {
	readonly algorithmId: PolyAlgorithmId;
	readonly codeVersion: string;
	readonly inputContractVersion: string;
	readonly configSchemaVersion: string;
	/** Native trigger; set by families registered after the trigger list existed. */
	readonly nativeTrigger?: AlgorithmTriggerKind;
	parseInput(value: unknown): ParseResult<TInput>;
	parseConfig(value: unknown): ParseResult<TConfig>;
	decide(input: TInput, config: TConfig): CanonicalAlgorithmDecision;
	/**
	 * Optional. Splits a validated input into hashed decision facts and per-run
	 * facts. Both or neither of `splitInput` and `joinInput` must exist.
	 * `decide` always receives `joinInput(facts, runFacts)`, so a replay that joins
	 * stored facts reads the same bytes as the run did.
	 */
	splitInput?(input: TInput): { facts: unknown; runFacts: unknown };
	joinInput?(facts: unknown, runFacts: unknown): TInput;
}

type RegisteredAlgorithmDefinition = AlgorithmDefinition<unknown, unknown>;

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

function schemaParser<T>(
	schema: z.ZodType<T>,
): (value: unknown) => ParseResult<T> {
	return (value) => {
		const parsed = schema.safeParse(value);
		return parsed.success
			? { success: true, data: parsed.data }
			: { success: false };
	};
}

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

const positionGapDefinition: AlgorithmDefinition<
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

export type LateSettleAlgorithmInput = LateSettleInput;

const LateSettleConfigSchema = z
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
		diagnosticCanary: z.boolean().optional(),
		pricingLossRate: z.number().min(0).lt(1),
		pricingLossProvenance: z.string().nullable().optional(),
		settlementCost: z
			.object({
				fixedUsdc: z.number().finite().nonnegative(),
				perShareUsdc: z.number().finite().nonnegative(),
				provenance: z.string(),
			})
			.strict()
			.nullable()
			.optional(),
		cashReturnForecast: z
			.object({
				hours: z.number().finite().positive(),
				basis: z.literal("reservation_to_confirmed_cash_return"),
				provenance: z.string(),
			})
			.strict()
			.nullable()
			.optional(),
		verifierProfile: z
			.object({
				id: z.literal("gamma-sports-moneyline"),
				ruleRevision: z.literal("score-final-v1"),
			})
			.strict()
			.nullable()
			.optional(),
		forecastResolutionHours: z.number().positive(),
		forecastProvenance: z.string().min(1),
	})
	.strict();

const finiteNumber = z.number().finite();
const nullableFinite = finiteNumber.nullable();

const LateSettleResultFactSchema = z
	.object({
		verifierProfileId: z.string().optional(),
		ruleRevision: z.string().optional(),
		sport: z.string().optional(),
		protocolVersion: z.string().nullable().optional(),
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
const LateSettleInputSchema = z
	.object({
		nowMs: finiteNumber,
		assignmentStopped: z.boolean().nullable().optional(),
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
	const unavailableReason =
		lateSettleAdmissionConfigIssue(config) ??
		(input.assignmentStopped === null
			? "assignment_stop_unavailable"
			: input.tailHistory === null
				? "tail_history_unavailable"
				: input.assignmentStopped !== true &&
						input.tailHistory.entered === 0 &&
						config.diagnosticCanary !== true
					? "empty_tail_history_requires_canary"
					: null);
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
		status: unavailableReason
			? "blocked"
			: orders.length > 0
				? "ready"
				: "skipped",
		reason:
			unavailableReason ??
			(orders.length > 0
				? "allocated"
				: input.assignmentStopped === true || plan.reasonCounts.tail_stop > 0
					? "tail_stop"
					: "no_eligible_market"),
		orders,
		cancellations: [],
		diagnostics: { source_plan: plan },
	};
}

const lateSettleDefinition: AlgorithmDefinition<
	LateSettleAlgorithmInput,
	LateSettleConfig
> = Object.freeze({
	algorithmId: "poly.late-settle",
	codeVersion: "late-settle/ladder-v5",
	inputContractVersion: LATE_SETTLE_INPUT_CONTRACT_V1,
	configSchemaVersion: "late-settle-config-v3",
	parseInput: lateSettleInputParser,
	parseConfig: schemaParser(
		LateSettleConfigSchema as z.ZodType<LateSettleConfig>,
	),
	decide: lateSettleDecision,
	splitInput: splitLateSettleInput,
	joinInput(facts: unknown, runFacts: unknown) {
		return joinLateSettleInput(
			facts as Parameters<typeof joinLateSettleInput>[0],
			runFacts as Parameters<typeof joinLateSettleInput>[1],
		);
	},
});

const MarketMakerConfigSchema = z
	.object({
		pairSum: z.number().gt(0).lt(2),
		levels: z.literal(1),
		sizeShares: z.number().positive(),
		maxSpreadCents: z.number().positive(),
		inventoryCapShares: z.number().positive(),
		marketCapUsd: z.number().positive(),
	})
	.strict();

function marketMakerInputParser(value: unknown): ParseResult<MarketMakerInput> {
	if (!value || typeof value !== "object") return { success: false };
	const candidate = value as Partial<MarketMakerInput>;
	if (
		typeof candidate.nowMs !== "number" ||
		!Number.isFinite(candidate.nowMs) ||
		typeof candidate.conditionId !== "string" ||
		!Array.isArray(candidate.tokens) ||
		!Array.isArray(candidate.ownOrders)
	) {
		return { success: false };
	}
	return { success: true, data: value as MarketMakerInput };
}

function marketMakerDecision(
	input: MarketMakerInput,
	config: MarketMakerConfig,
): CanonicalAlgorithmDecision {
	const plan: MarketMakerPlan = planTwoSidedQuotes(input, config);
	const marketId = `prediction-market:polymarket:${input.conditionId}`;
	return {
		status:
			plan.status === "blocked"
				? "blocked"
				: plan.intents.length > 0 || plan.cancels.length > 0
					? "ready"
					: "skipped",
		reason: plan.reason,
		orders: plan.intents.map((quote) => ({
			market_id: marketId,
			condition_id: input.conditionId,
			token_id: quote.tokenId,
			outcome: quote.outcome,
			side: "BUY" as const,
			size_usdc: quote.sizeUsdc,
			shares: quote.shares,
			limit_price: quote.limitPrice,
			position_branch: "market_maker",
		})),
		cancellations: plan.cancels.map((cancel) => ({
			order_id: cancel.orderId,
			reason: cancel.reason,
			condition_id: input.conditionId,
			token_id: cancel.tokenId,
		})),
		diagnostics: { source_plan: plan },
	};
}

const marketMakerDefinition: AlgorithmDefinition<
	MarketMakerInput,
	MarketMakerConfig
> = Object.freeze({
	algorithmId: "poly.market-maker.two-sided",
	codeVersion: "market-maker/two-sided-v0.1",
	inputContractVersion: MARKET_MAKER_INPUT_CONTRACT_V1,
	configSchemaVersion: "market-maker-config-v2",
	nativeTrigger: "book_change",
	parseInput: marketMakerInputParser,
	parseConfig: schemaParser(
		MarketMakerConfigSchema as z.ZodType<MarketMakerConfig>,
	),
	decide: marketMakerDecision,
	splitInput: splitMarketMakerInput,
	joinInput(facts: unknown, runFacts: unknown) {
		return joinMarketMakerInput(
			facts as Parameters<typeof joinMarketMakerInput>[0],
			runFacts as Parameters<typeof joinMarketMakerInput>[1],
		);
	},
});

export const ALGORITHM_DEFINITIONS = Object.freeze({
	"poly.copy-mirror.min-bet": fillDefinition(
		"poly.copy-mirror.min-bet",
		"min-bet-v2",
	),
	"poly.copy-mirror.target-percentile": fillDefinition(
		"poly.copy-mirror.target-percentile",
		"target-percentile-v2",
	),
	"poly.copy-mirror.target-percentile-scaled": fillDefinition(
		"poly.copy-mirror.target-percentile-scaled",
		// v3 (story.5028): optional `sizing.min_entry_price` entry-price floor.
		"target-percentile-scaled-v3",
	),
	"poly.copy-mirror.fill-exact": fillDefinition(
		"poly.copy-mirror.fill-exact",
		"fill-exact-v1",
	),
	"poly.copy-mirror.position-gap": positionGapDefinition,
	"poly.late-settle": lateSettleDefinition,
	"poly.market-maker.two-sided": marketMakerDefinition,
} as const satisfies Record<PolyAlgorithmId, RegisteredAlgorithmDefinition>);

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

export function evaluateAlgorithm(args: {
	definition: RegisteredAlgorithmDefinition;
	input: unknown;
	config: unknown;
	/** Exact deployed/local Git SHA supplied by the runtime composition root. */
	implementationRevision: string;
	assignmentId: string;
	correlationId: string;
}): AlgorithmEvaluation {
	const implementationRevision = z
		.string()
		.regex(/^[a-f0-9]{40}$/)
		.safeParse(args.implementationRevision);
	const parsedConfig = args.definition.parseConfig(args.config);
	const parsedInput = args.definition.parseInput(args.input);
	const configHash = hashCanonical(
		parsedConfig.success
			? parsedConfig.data
			: { invalid_config_for: args.definition.algorithmId },
	);
	const split =
		parsedInput.success &&
		args.definition.splitInput &&
		args.definition.joinInput
			? args.definition.splitInput(parsedInput.data)
			: null;
	const runFacts = split ? split.runFacts : null;
	const canonicalInput = parsedInput.success
		? split
			? split.facts
			: parsedInput.data
		: { invalid_input_for: args.definition.algorithmId };
	const inputSnapshotId = hashCanonical({
		algorithm_id: args.definition.algorithmId,
		input_contract_version: args.definition.inputContractVersion,
		canonical_input: canonicalInput,
	});
	const inputSnapshot: AlgorithmInputSnapshot = {
		input_snapshot_id: inputSnapshotId,
		algorithm_id: args.definition.algorithmId,
		input_contract_version: args.definition.inputContractVersion,
		canonical_input: canonicalInput,
		quality: { validation: parsedInput.success ? "validated" : "invalid" },
	};
	const versionId = hashCanonical({
		algorithm_id: args.definition.algorithmId,
		implementation_revision: implementationRevision.success
			? implementationRevision.data
			: args.implementationRevision,
		code_version: args.definition.codeVersion,
		input_contract_version: args.definition.inputContractVersion,
		config_schema_version: args.definition.configSchemaVersion,
		config_hash: configHash,
	});
	const lineage = AlgorithmLineageSchema.parse({
		algorithm_id: args.definition.algorithmId,
		algorithm_version_id: versionId,
		config_hash: configHash,
		input_snapshot_id: inputSnapshotId,
		assignment_id: args.assignmentId,
		correlation_id: args.correlationId,
	});
	if (
		!implementationRevision.success ||
		!parsedConfig.success ||
		!parsedInput.success
	) {
		return {
			lineage,
			inputSnapshot,
			runFacts,
			decision: {
				status: "blocked",
				reason: "invalid_input",
				orders: [],
				cancellations: [],
				diagnostics: {},
			},
		};
	}
	try {
		const decision = args.definition.decide(
			split && args.definition.joinInput
				? args.definition.joinInput(split.facts, split.runFacts)
				: parsedInput.data,
			parsedConfig.data,
		);
		if (decision.status === "blocked" && decision.reason === "invalid_input") {
			return {
				lineage,
				inputSnapshot,
				runFacts,
				decision: {
					status: "blocked",
					reason: "invalid_input",
					orders: [],
					cancellations: [],
					diagnostics: {},
				},
			};
		}
		return {
			lineage,
			inputSnapshot,
			runFacts,
			decision,
		};
	} catch {
		return {
			lineage,
			inputSnapshot,
			runFacts,
			decision: {
				status: "blocked",
				reason: "invalid_input",
				orders: [],
				cancellations: [],
				diagnostics: {},
			},
		};
	}
}

export function hashCanonical(value: unknown): `sha256:${string}` {
	return `sha256:${createHash("sha256").update(stableJson(value)).digest("hex")}`;
}

function stableJson(value: unknown): string {
	if (value === null || typeof value !== "object") {
		if (typeof value === "number" && !Number.isFinite(value)) {
			return JSON.stringify(String(value));
		}
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map(stableJson).join(",")}]`;
	}
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record)
		.filter((key) => record[key] !== undefined)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
		.join(",")}}`;
}
