// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account-algorithms.v1.contract`
 * Purpose: Standardized account-scoped algorithm read/write policy and control
 *   contracts. Separates pure planner config (`MarketMakerPlannerConfigSchema`,
 *   matching `algorithm-registry.ts` `market-maker-config-v4`) from the lane
 *   selection and risk limits (`MarketMakerControlPolicySchema`).
 * Scope: Pure metadata and Zod schemas only. No handler, DB, env, or container.
 * Invariants:
 *   - DEFAULT_DISABLED: absent row means disabled; no environment seeding.
 *   - RISK_START_COLUMN_AUTHORITY: `canaryStartMs` is NOT part of editable
 *     `config.risk`; `poly_algorithm_controls.risk_start` is the sole risk epoch.
 *   - NO_VENUE_IN_POLICY: `venue` is resolved from the account's active wallet
 *     connection, never stored in algorithm policy.
 * Side-effects: none
 * Links: task.1791071091, story.5040, https://poly.cognidao.org/knowledge/capability-plane-contract
 * @public
 */

import { z } from "zod";

export const MARKET_MAKER_ALGORITHM_ID = "poly.market-maker.two-sided" as const;

export const MarketMakerPlannerConfigSchema = z
	.object({
		observationSlots: z.number().int().min(1).max(50).optional(),
		lookaheadMs: z.number().int().min(60_000).max(86_400_000).optional(),
		firstEntryWindowMs: z.number().int().min(1_000).max(60_000).optional(),
		pairSum: z.number().gt(0).lt(2),
		levels: z.union([z.literal(1), z.literal(2), z.literal(3)]),
		sizeShares: z.number().positive(),
		maxSpreadCents: z.number().positive(),
		inventoryCapShares: z.number().positive(),
		marketCapUsd: z.number().positive(),
		realizedLegCap: z.boolean(),
		engineVersion: z.enum(["v0", "v1", "v2"]).optional(),
		cancelP95Ms: z.number().finite().nullable().optional(),
		filledLegPauseMs: z.number().int().min(0).max(300_000).optional(),
		requoteTicks: z.number().int().min(0).max(10).optional(),
		levelStepTicks: z.number().int().min(1).optional(),
		levelSizeShares: z
			.array(z.number().finite().positive())
			.min(1)
			.max(3)
			.optional(),
	})
	.strict()
	.superRefine((cfg, ctx) => {
		if (cfg.engineVersion !== "v2") {
			if (cfg.levels !== 1) {
				ctx.addIssue({
					code: "custom",
					path: ["levels"],
					message: "levels > 1 requires engineVersion v2",
				});
			}
			if (cfg.levelStepTicks !== undefined) {
				ctx.addIssue({
					code: "custom",
					path: ["levelStepTicks"],
					message: "levelStepTicks requires engineVersion v2",
				});
			}
			if (cfg.levelSizeShares !== undefined) {
				ctx.addIssue({
					code: "custom",
					path: ["levelSizeShares"],
					message: "levelSizeShares requires engineVersion v2",
				});
			}
			return;
		}
		if (
			cfg.levelSizeShares !== undefined &&
			cfg.levelSizeShares.length !== cfg.levels
		) {
			ctx.addIssue({
				code: "custom",
				path: ["levelSizeShares"],
				message: "levelSizeShares length must match levels",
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

export const MarketMakerRiskPolicySchema = z
	.object({
		nightLossStopUsd: z.number().positive(),
		lossBudgetUsd: z.number().positive(),
		maxOpenCostUsd: z.number().positive(),
	})
	.strict();

export type MarketMakerRiskPolicy = z.infer<typeof MarketMakerRiskPolicySchema>;

export const MarketMakerControlPolicySchema = z
	.object({
		market: MarketMakerMarketSelectorSchema,
		config: MarketMakerPlannerConfigSchema,
		maxMarkets: z.number().int().min(1).max(20),
		risk: MarketMakerRiskPolicySchema,
	})
	.strict();

export type MarketMakerControlPolicy = z.infer<
	typeof MarketMakerControlPolicySchema
>;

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
