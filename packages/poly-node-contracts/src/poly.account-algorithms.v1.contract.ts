// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account-algorithms.v1.contract`
 * Purpose: Standardized account-scoped algorithm read/write policy and control
 *   contracts. Separates pure planner config (`MarketMakerPlannerConfigSchema`,
 *   matching `algorithm-registry.ts` `market-maker-config-v6`) from the lane
 *   selection and lane bounds (`MarketMakerControlPolicySchema`).
 * Scope: Pure metadata and Zod schemas only. No handler, DB, env, or container.
 * Invariants:
 *   - DEFAULT_DISABLED: absent row means disabled; no environment seeding.
 *   - RISK_START_COLUMN_AUTHORITY: `poly_algorithm_controls.risk_start` is
 *     persisted control metadata; bespoke per-algorithm `config.risk` stops
 *     are purged (`story.5046`) and spend/exposure limits live above algorithms
 *     at wallet grants (`authorizeIntent`).
 *   - NO_VENUE_IN_POLICY: `venue` is resolved from the account's active wallet
 *     connection, never stored in algorithm policy.
 * Side-effects: none
 * Links: task.1791071091, story.5040, story.5046, https://poly.cognidao.org/knowledge/capability-plane-contract
 * @public
 */

import { z } from "zod";

export const MARKET_MAKER_ALGORITHM_ID = "poly.market-maker.two-sided" as const;

export const MarketMakerEquitySizingConfigSchema = z
	.object({
		fractionOfEquity: z.number().finite().gt(0).max(1),
		maxMarketCapUsd: z.number().finite().positive(),
		tailGuardGamma: z.number().finite().nonnegative(),
		bookDepthFraction: z.number().finite().gt(0).max(1),
		maxFloorMultiplier: z.number().finite().min(1),
	})
	.strict();

export const MarketMakerPlannerConfigSchema = z
	.object({
		observationSlots: z.number().int().min(1).max(50).optional(),
		lookaheadMs: z.number().int().min(60_000).max(86_400_000).optional(),
		firstEntryWindowMs: z.number().int().min(1_000).max(60_000).optional(),
		pairSum: z.number().gt(0).lt(2),
		levels: z.literal(1),
		sizeShares: z.number().positive(),
		maxSpreadCents: z.number().positive(),
		inventoryCapShares: z.number().positive(),
		marketCapUsd: z.number().positive(),
		realizedLegCap: z.boolean(),
		engineVersion: z.enum(["v0", "v1"]).optional(),
		fairWindowMs: z.number().int().min(0).max(5_000).optional(),
		latencyOffsetScale: z.number().finite().min(0).max(5).optional(),
		inventorySkewTicks: z.number().finite().min(0).max(20).optional(),
		maxCancelP95Ms: z.number().int().positive().nullable().optional(),
		cancelP95Ms: z.number().finite().nullable().optional(),
		filledLegPauseMs: z.number().int().min(0).max(300_000).optional(),
		requoteTicks: z.number().int().min(0).max(10).optional(),
		minHalfSpreadCents: z.number().int().min(1).max(20).optional(),
		velocityPauseCents: z.number().int().min(1).max(20).optional(),
		minFairPrice: z.number().gt(0).lt(1).optional(),
		maxFairPrice: z.number().gt(0).lt(1).optional(),
		maxUnhedgedCostUsd: z.number().positive().optional(),
		maxHedgePairSum: z.number().gt(0).lt(2).optional(),
		residualPairCap: z.boolean().optional(),
		equitySizing: MarketMakerEquitySizingConfigSchema.optional(),
	})
	.strict()
	.superRefine((cfg, ctx) => {
		if (
			cfg.minFairPrice !== undefined &&
			cfg.maxFairPrice !== undefined &&
			cfg.minFairPrice >= cfg.maxFairPrice
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["maxFairPrice"],
				message: "maxFairPrice must be greater than minFairPrice",
			});
		}
	});

export type MarketMakerPlannerConfig = z.infer<
	typeof MarketMakerPlannerConfigSchema
>;

export const MarketMakerMarketSelectorSchema = z.discriminatedUnion("kind", [
	z
		.object({
			kind: z.literal("condition"),
			conditionId: z.string().min(1).max(128),
		})
		.strict(),
	z.object({ kind: z.literal("first_live_nba_moneyline") }).strict(),
	z.object({ kind: z.literal("live_nba_moneyline_and_total") }).strict(),
	z.object({ kind: z.literal("live_soccer_then_nba") }).strict(),
	z
		.object({
			kind: z.literal("ranked_universe"),
			liveSlots: z.number().int().min(0).max(20),
			paperSlots: z.number().int().min(0).max(50),
			sports: z
				.array(z.string().trim().min(1).max(32))
				.min(1)
				.max(50)
				.optional(),
		})
		.strict(),
]);

export type MarketMakerMarketSelectorConfig = z.infer<
	typeof MarketMakerMarketSelectorSchema
>;

export const MarketMakerControlPolicySchema = z
	.object({
		market: MarketMakerMarketSelectorSchema,
		config: MarketMakerPlannerConfigSchema,
		maxMarkets: z.number().int().min(1).max(20),
	})
	.strict();

export type MarketMakerControlPolicy = z.infer<
	typeof MarketMakerControlPolicySchema
>;

/**
 * Strip any legacy `risk` stop object from persisted `poly_algorithm_controls.config`
 * JSONB (`story.5046`) without mutating the caller's object.
 */
export function stripLegacyMarketMakerRisk(raw: unknown): unknown {
	if (raw && typeof raw === "object" && !Array.isArray(raw) && "risk" in raw) {
		const { risk: _legacyRisk, ...rest } = raw as Record<string, unknown>;
		return rest;
	}
	return raw;
}

/**
 * Parse a persisted or legacy market-maker control policy while gracefully
 * stripping any legacy `risk` block (`story.5046`) so existing DB rows stay
 * valid with zero per-algorithm risk stops exposed in `effectiveConfig`.
 */
export function parseMarketMakerControlPolicy(raw: unknown) {
	return MarketMakerControlPolicySchema.safeParse(
		stripLegacyMarketMakerRisk(raw),
	);
}

export const PolyAccountAlgorithmsConfigureInputSchema = z
	.object({
		billing_account_id: z.string().min(1).max(128),
		algorithm_id: z.literal(MARKET_MAKER_ALGORITHM_ID),
		action: z.literal("configure"),
		expected_revision: z.number().int().nonnegative(),
		idempotency_key: z.string().min(1).max(128),
		config: MarketMakerControlPolicySchema,
		canary_start_ms: z
			.number()
			.int()
			.nonnegative()
			.max(8_640_000_000_000_000)
			.optional(),
	})
	.strict();

export const PolyAccountAlgorithmsEnableInputSchema = z
	.object({
		billing_account_id: z.string().min(1).max(128),
		algorithm_id: z.literal(MARKET_MAKER_ALGORITHM_ID),
		action: z.literal("enable"),
		expected_revision: z.number().int().positive(),
		idempotency_key: z.string().min(1).max(128),
	})
	.strict();

export const PolyAccountAlgorithmsDisableInputSchema = z
	.object({
		billing_account_id: z.string().min(1).max(128),
		algorithm_id: z.literal(MARKET_MAKER_ALGORITHM_ID),
		action: z.literal("disable"),
		expected_revision: z.number().int().nonnegative(),
		idempotency_key: z.string().min(1).max(128),
	})
	.strict();

export const PolyAccountAlgorithmsApplyInputSchema = z.discriminatedUnion(
	"action",
	[
		PolyAccountAlgorithmsConfigureInputSchema,
		PolyAccountAlgorithmsEnableInputSchema,
		PolyAccountAlgorithmsDisableInputSchema,
	],
);

export type PolyAccountAlgorithmsApplyInput = z.infer<
	typeof PolyAccountAlgorithmsApplyInputSchema
>;

export const PolyAccountAlgorithmsApplyOutputSchema = z.object({
	revision: z.number().int().positive(),
	status: z.enum(["accepted", "confirming", "confirmed", "unavailable"]),
});

export type PolyAccountAlgorithmsApplyOutput = z.infer<
	typeof PolyAccountAlgorithmsApplyOutputSchema
>;
