// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/backtest/calibration-contract`
 * Purpose: Strict Zod wire contracts for `POST/GET /api/v1/poly/backtest/calibrations`
 *   (task.1791071327, Rev 3 design).
 * Scope: Pure validation schemas only. Zero I/O.
 * Invariants:
 *   - SERVER_STAMPED_ENVIRONMENT: `.strict()` rejects caller-supplied `environment`.
 *   - FINITE_NUMBERS_ONLY: all numeric fields require `.finite()` (never NaN/Inf).
 *   - CROSS_FIELD_CONSISTENCY: `windowEnd >= windowStart`,
 *     `overlapMarkets <= liveSettledMarkets`, and `edgeBiasPct` matches
 *     `backtestEdgePct - liveEdgePct` (null iff either edge is null).
 * @public
 */

import { z } from "zod";

export const CALIBRATION_ALGORITHM_IDS = [
	"poly.market-maker.two-sided",
	"poly.rewards-maker",
] as const;

export const CalibrationAlgorithmIdSchema = z.enum(CALIBRATION_ALGORITHM_IDS);
export type CalibrationAlgorithmId = z.infer<
	typeof CalibrationAlgorithmIdSchema
>;

const Sha256PrefixedSchema = z
	.string()
	.regex(/^sha256:[a-f0-9]{64}$/, "must be sha256:<64 lowercase hex>");

const ISO_TS_RE =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const IsoTimestampSchema = z
	.string()
	.min(10)
	.max(64)
	.regex(ISO_TS_RE, "must be an ISO-8601 timestamp with timezone")
	.refine((v) => Number.isFinite(Date.parse(v)), {
		message: "must be a valid ISO timestamp",
	});

const NullableFinite = z.number().finite().nullable().optional();
const NullableNonNegFinite = z.number().finite().min(0).nullable().optional();
const NullableNonNegInt = z
	.number()
	.int()
	.min(0)
	.max(2_147_483_647)
	.nullable()
	.optional();

export const BacktestCalibrationInputSchema = z
	.strictObject({
		calibrationId: z
			.string()
			.min(1)
			.max(128)
			.regex(/^[A-Za-z0-9._:-]+$/),
		algorithmId: CalibrationAlgorithmIdSchema,
		cohortId: z.string().min(1).max(128),
		cohortSha256: Sha256PrefixedSchema,
		backtestRunId: z.string().min(1).max(128).nullable().optional(),
		armSpec: z.string().min(1).max(512).nullable().optional(),
		armHash: z.string().min(1).max(128).nullable().optional(),
		commitSha: z
			.string()
			.regex(/^[a-f0-9]{40}$/)
			.nullable()
			.optional(),
		policyHash: z.string().min(1).max(128),
		plannerDigest: z.string().min(1).max(128).nullable().optional(),
		configHash: z.string().min(1).max(128).nullable().optional(),
		evaluatedAt: IsoTimestampSchema,
		windowStart: IsoTimestampSchema,
		windowEnd: IsoTimestampSchema,
		overlapMarkets: z.number().int().min(0).max(1_000_000),
		liveSettledMarkets: z.number().int().min(0).max(1_000_000),
		liveFills: NullableNonNegInt,
		backtestFills: NullableNonNegInt,
		liveCostUsdc: NullableNonNegFinite,
		backtestCostUsdc: NullableNonNegFinite,
		liveEdgePct: NullableFinite,
		backtestEdgePct: NullableFinite,
		edgeBiasPct: NullableFinite,
		edgeWmaePct: NullableNonNegFinite,
		fillRatio: NullableNonNegFinite,
		liveRewardsUsdc: NullableNonNegFinite,
		modeledRewardsUsdc: NullableNonNegFinite,
		rewardsRatio: NullableNonNegFinite,
		stalePolicy: z.boolean().optional().default(false),
	})
	.superRefine((val, ctx) => {
		const startMs = Date.parse(val.windowStart);
		const endMs = Date.parse(val.windowEnd);
		if (endMs < startMs) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["windowEnd"],
				message: "windowEnd must be >= windowStart",
			});
		}
		if (val.overlapMarkets > val.liveSettledMarkets) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["overlapMarkets"],
				message: "overlapMarkets must be <= liveSettledMarkets",
			});
		}
		const liveEdge = val.liveEdgePct ?? null;
		const btEdge = val.backtestEdgePct ?? null;
		const bias = val.edgeBiasPct ?? null;
		if (liveEdge === null || btEdge === null) {
			if (bias !== null) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["edgeBiasPct"],
					message:
						"edgeBiasPct must be null when liveEdgePct or backtestEdgePct is null",
				});
			}
		} else if (bias === null) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["edgeBiasPct"],
				message:
					"edgeBiasPct must be provided when both liveEdgePct and backtestEdgePct are present",
			});
		} else if (Math.abs(bias - (btEdge - liveEdge)) > 1e-6) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["edgeBiasPct"],
				message: "edgeBiasPct must equal backtestEdgePct - liveEdgePct",
			});
		}
	});

export type BacktestCalibrationInput = z.infer<
	typeof BacktestCalibrationInputSchema
>;

export const BacktestCalibrationRecordSchema = z.object({
	environment: z.string(),
	calibrationId: z.string(),
	algorithmId: CalibrationAlgorithmIdSchema,
	cohortId: z.string(),
	cohortSha256: z.string(),
	backtestRunId: z.string().nullable(),
	armSpec: z.string().nullable(),
	armHash: z.string().nullable(),
	commitSha: z.string().nullable(),
	policyHash: z.string(),
	plannerDigest: z.string().nullable(),
	configHash: z.string().nullable(),
	evaluatedAt: z.string(),
	windowStart: z.string(),
	windowEnd: z.string(),
	overlapMarkets: z.number().int().nonnegative(),
	liveSettledMarkets: z.number().int().nonnegative(),
	liveFills: z.number().int().nonnegative().nullable(),
	backtestFills: z.number().int().nonnegative().nullable(),
	liveCostUsdc: z.number().finite().nullable(),
	backtestCostUsdc: z.number().finite().nullable(),
	liveEdgePct: z.number().finite().nullable(),
	backtestEdgePct: z.number().finite().nullable(),
	edgeBiasPct: z.number().finite().nullable(),
	edgeWmaePct: z.number().finite().nullable(),
	fillRatio: z.number().finite().nullable(),
	liveRewardsUsdc: z.number().finite().nullable(),
	modeledRewardsUsdc: z.number().finite().nullable(),
	rewardsRatio: z.number().finite().nullable(),
	stalePolicy: z.boolean(),
	createdAt: z.string(),
});

export type BacktestCalibrationRecord = z.infer<
	typeof BacktestCalibrationRecordSchema
>;

export const BacktestCalibrationListResponseSchema = z.object({
	calibrations: z.array(BacktestCalibrationRecordSchema),
});
