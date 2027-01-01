// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/macro-parity/definition`
 * Purpose: Pure `AlgorithmDefinition`, strict Zod schemas (20 config knobs with
 *   `ABSENT_IS_OLD` defaults, lossless split/join input envelope), and plugin
 *   registration for `poly.macro-parity`.
 * Scope: Pure validation and decision adapter only. Zero I/O, zero clocks.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5078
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
import { MACRO_PARITY_CONTROL } from "./control";
import { projectMacroParityTrace } from "./market-trace";
import {
	joinMacroParityInput,
	MACRO_PARITY_INPUT_CONTRACT,
	type MacroParityRunFacts,
	type MacroParitySplitFacts,
	splitMacroParityInput,
} from "./planner/input-split";
import {
	DEFAULT_MACRO_PARITY_CONFIG,
	HARD_UPPER_TAIL_BAN_PRICE,
	MACRO_PARITY_ALGORITHM_ID,
	MACRO_PARITY_ALLOWED_SERIES,
	MACRO_PARITY_CODE_VERSION,
	MACRO_PARITY_CONFIG_CONTRACT,
	MAX_KALSHI_STRIKES,
	type MacroParityConfig,
	type MacroParityInput,
	planMacroParityOrders,
} from "./planner/plan";
import { MACRO_PARITY_REASON_CLASSES } from "./reason-classes";

const finiteNumber = z.number().finite();
const nullableFinite = finiteNumber.nullable();

const MacroParitySeriesTickerSchema = z.enum(MACRO_PARITY_ALLOWED_SERIES);

export const MacroParityConfigSchema = z
	.object({
		executionMode: z
			.enum(["maker_only", "diagnostic_cross"])
			.default(DEFAULT_MACRO_PARITY_CONFIG.executionMode),
		useConservativeKalshiBounds: z
			.boolean()
			.default(DEFAULT_MACRO_PARITY_CONFIG.useConservativeKalshiBounds),
		minEdgeCents: finiteNumber
			.nonnegative()
			.default(DEFAULT_MACRO_PARITY_CONFIG.minEdgeCents),
		cancelEdgeCents: finiteNumber
			.nonnegative()
			.default(DEFAULT_MACRO_PARITY_CONFIG.cancelEdgeCents),
		maxKalshiStrikeSpreadCents: finiteNumber
			.positive()
			.default(DEFAULT_MACRO_PARITY_CONFIG.maxKalshiStrikeSpreadCents),
		minKalshiStrikes: z
			.number()
			.int()
			.min(2)
			.max(MAX_KALSHI_STRIKES)
			.default(DEFAULT_MACRO_PARITY_CONFIG.minKalshiStrikes),
		maxPolySpreadCents: finiteNumber
			.positive()
			.default(DEFAULT_MACRO_PARITY_CONFIG.maxPolySpreadCents),
		minEntryPrice: finiteNumber
			.gt(0)
			.max(0.95)
			.default(DEFAULT_MACRO_PARITY_CONFIG.minEntryPrice),
		maxEntryPrice: finiteNumber
			.gt(0)
			.lt(HARD_UPPER_TAIL_BAN_PRICE)
			.default(DEFAULT_MACRO_PARITY_CONFIG.maxEntryPrice),
		minLeadTimeSec: finiteNumber
			.nonnegative()
			.default(DEFAULT_MACRO_PARITY_CONFIG.minLeadTimeSec),
		maxCloseDeltaHours: finiteNumber
			.nonnegative()
			.default(DEFAULT_MACRO_PARITY_CONFIG.maxCloseDeltaHours),
		maxFeedAgeSec: finiteNumber
			.positive()
			.default(DEFAULT_MACRO_PARITY_CONFIG.maxFeedAgeSec),
		maxQuoteHoldSec: finiteNumber
			.positive()
			.default(DEFAULT_MACRO_PARITY_CONFIG.maxQuoteHoldSec),
		sizeShares: finiteNumber
			.positive()
			.default(DEFAULT_MACRO_PARITY_CONFIG.sizeShares),
		allowYesEntry: z
			.boolean()
			.default(DEFAULT_MACRO_PARITY_CONFIG.allowYesEntry),
		allowNoEntry: z.boolean().default(DEFAULT_MACRO_PARITY_CONFIG.allowNoEntry),
		enablePassiveExit: z
			.boolean()
			.default(DEFAULT_MACRO_PARITY_CONFIG.enablePassiveExit),
		crossSlippageCents: finiteNumber
			.nonnegative()
			.default(DEFAULT_MACRO_PARITY_CONFIG.crossSlippageCents),
		maxTakerFeeRate: finiteNumber
			.nonnegative()
			.default(DEFAULT_MACRO_PARITY_CONFIG.maxTakerFeeRate),
		minTopBookShares: finiteNumber
			.nonnegative()
			.default(DEFAULT_MACRO_PARITY_CONFIG.minTopBookShares),
	})
	.strict()
	.superRefine((cfg, ctx) => {
		if (cfg.minEntryPrice >= cfg.maxEntryPrice) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["maxEntryPrice"],
				message: "maxEntryPrice must be strictly greater than minEntryPrice",
			});
		}
		if (cfg.cancelEdgeCents > cfg.minEdgeCents) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["cancelEdgeCents"],
				message: "cancelEdgeCents must be less than or equal to minEdgeCents",
			});
		}
	});

const MacroParityBracketSpecSchema = z
	.object({
		op: z.enum(["eq", "between", "le", "lt", "ge", "gt"]),
		lo10: z.number().int(),
		hi10: z.number().int().nullable(),
		unit: z.enum(["tenths", "jobs"]).optional(),
	})
	.strict()
	.superRefine((br, ctx) => {
		if (br.unit === "jobs") {
			if (br.op === "eq") {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["op"],
					message: "jobs bracket does not support eq op",
				});
			}
			if (!Number.isFinite(br.lo10) || Math.abs(br.lo10) % 1000 !== 0) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["lo10"],
					message: "jobs bracket lo10 must be an integer multiple of 1000",
				});
			}
			if (br.op === "between") {
				if (
					br.hi10 === null ||
					!Number.isFinite(br.hi10) ||
					Math.abs(br.hi10) % 1000 !== 0 ||
					br.hi10 <= br.lo10
				) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: ["hi10"],
						message:
							"jobs between bracket requires integer hi10 > lo10 in multiples of 1000",
					});
				}
			} else if (br.hi10 !== null) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["hi10"],
					message: "one-sided bracket requires hi10 === null",
				});
			}
			return;
		}
		if (br.op === "eq" && br.hi10 !== br.lo10) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["hi10"],
				message: "eq bracket requires hi10 === lo10",
			});
		}
		if (br.op === "between" && (br.hi10 === null || br.hi10 <= br.lo10)) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["hi10"],
				message: "between bracket requires integer hi10 > lo10",
			});
		}
		if (
			(br.op === "le" || br.op === "lt" || br.op === "ge" || br.op === "gt") &&
			br.hi10 !== null
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["hi10"],
				message: "one-sided bracket requires hi10 === null",
			});
		}
	});

const MacroKalshiStrikeQuoteSchema = z
	.object({
		k10: z.number().int(),
		yesBid: finiteNumber,
		yesAsk: finiteNumber,
	})
	.strict();

const MacroParityReferenceCurveSchema = z
	.object({
		seriesTicker: MacroParitySeriesTickerSchema,
		eventTicker: z.string().min(1),
		strikes: z.array(MacroKalshiStrikeQuoteSchema).max(MAX_KALSHI_STRIKES),
		observedAtMs: nullableFinite,
		receiptAtMs: nullableFinite,
	})
	.strict();

const MacroParityFeeDescriptorSchema = z
	.object({
		r: finiteNumber.nonnegative(),
		e: finiteNumber.nonnegative(),
		to: z.boolean(),
	})
	.strict();

const MacroParityBookTopSchema = z
	.object({
		bestBid: finiteNumber,
		bestAsk: finiteNumber,
		bestBidShares: nullableFinite.optional(),
		bestAskShares: nullableFinite.optional(),
	})
	.strict();

const MacroParityOpenOrderSchema = z
	.object({
		orderId: z.string().min(1),
		tokenId: z.string().min(1),
		side: z.enum(["BUY", "SELL"]),
		price: finiteNumber.positive(),
		shares: finiteNumber.positive(),
		placedAtMs: finiteNumber,
	})
	.strict();

export const MacroParityInputSchema = z
	.object({
		conditionId: z.string().min(1),
		eventId: z.string().min(1),
		eventSlug: z.string().min(1),
		bracketLabel: z.string().min(1),
		seriesTicker: MacroParitySeriesTickerSchema,
		bracket: MacroParityBracketSpecSchema,
		yesTokenId: z.string().min(1),
		noTokenId: z.string().min(1),
		tickSize: nullableFinite,
		minOrderShares: nullableFinite,
		polyCloseUtcMs: finiteNumber,
		kalshiCloseUtcMs: finiteNumber,
		referenceCurve: MacroParityReferenceCurveSchema.nullable(),
		feeDescriptor: MacroParityFeeDescriptorSchema.nullable(),
		heldTokenId: z.string().min(1).nullable(),
		heldShares: finiteNumber.nonnegative(),
		yesShares: finiteNumber.nonnegative(),
		noShares: finiteNumber.nonnegative(),
		nowMs: finiteNumber,
		acceptingOrders: z.boolean(),
		umaDisputed: z.boolean().nullable(),
		pendingReview: z.boolean().nullable(),
		yesBook: MacroParityBookTopSchema.nullable(),
		noBook: MacroParityBookTopSchema.nullable(),
		yesBookObservedAtMs: nullableFinite,
		noBookObservedAtMs: nullableFinite,
		openOrders: z.array(MacroParityOpenOrderSchema),
		firstEntryFilledAtMs: nullableFinite,
		slotCapacityUsd: nullableFinite,
	})
	.strict();

function macroParityDecision(
	input: MacroParityInput,
	config: MacroParityConfig,
): CanonicalAlgorithmDecision {
	const plan = planMacroParityOrders({ input, config });
	const orders: CanonicalAlgorithmOrder[] = plan.orders.map((order) => ({
		market_id: `prediction-market:polymarket:${input.conditionId}`,
		condition_id: input.conditionId,
		token_id: order.tokenId,
		outcome: order.outcome,
		side: order.side,
		size_usdc: order.sizeUsdc,
		shares: order.shares,
		limit_price: order.limitPrice,
		position_branch: order.positionBranch,
	}));
	return {
		status: plan.status,
		reason: plan.reason,
		orders,
		cancellations: plan.cancellations.map((cancellation) => ({
			order_id: cancellation.orderId,
			reason: cancellation.reason,
			condition_id: input.conditionId,
			token_id: cancellation.tokenId,
		})),
		diagnostics: plan.diagnostics,
	};
}

export const macroParityDefinition: AlgorithmDefinition<
	MacroParityInput,
	MacroParityConfig
> = Object.freeze({
	algorithmId: MACRO_PARITY_ALGORITHM_ID,
	codeVersion: MACRO_PARITY_CODE_VERSION,
	inputContractVersion: MACRO_PARITY_INPUT_CONTRACT,
	configSchemaVersion: MACRO_PARITY_CONFIG_CONTRACT,
	nativeTrigger: "book_change",
	parseInput: schemaParser(
		MacroParityInputSchema as z.ZodType<MacroParityInput>,
	),
	parseConfig: schemaParser(
		MacroParityConfigSchema as z.ZodType<MacroParityConfig>,
	),
	decide: macroParityDecision,
	projectMarketTrace: (input: AlgorithmMarketTraceInput) =>
		projectMacroParityTrace(input, (raw) => {
			const parsed = MacroParityConfigSchema.safeParse(raw);
			return parsed.success ? (parsed.data as MacroParityConfig) : null;
		}),
	splitInput: splitMacroParityInput,
	joinInput(facts: unknown, runFacts: unknown) {
		return joinMacroParityInput(
			facts as MacroParitySplitFacts,
			runFacts as MacroParityRunFacts,
		);
	},
	reasonClasses: MACRO_PARITY_REASON_CLASSES,
});

export const macroParityPlugin: AlgorithmPlugin = Object.freeze({
	family: "macro-parity",
	control: MACRO_PARITY_CONTROL,
	definitions: Object.freeze({
		"poly.macro-parity": macroParityDefinition as RegisteredAlgorithmDefinition,
	}),
});
