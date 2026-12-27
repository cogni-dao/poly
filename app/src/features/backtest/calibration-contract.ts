// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/backtest/calibration-contract`
 * Purpose: Strict Zod wire contracts for `POST/GET /api/v1/poly/backtest/calibrations`
 *   (task.1791071327, updated in task.1791071375 for server-computed writes).
 * Scope: Pure validation schemas and deterministic ID/hash helpers only. Zero I/O.
 * Invariants:
 *   - SERVER_COMPUTED_ONLY: `BacktestCalibrationComputeRequestSchema` is `.strict()` and
 *     rejects `stalePolicy`, `calibrationId`, `environment`, provenance hashes, and all
 *     metric numbers so callers cannot forge or squat KPI rows.
 *   - FINITE_NUMBERS_ONLY: all numeric fields require `.finite()` (never NaN/Inf).
 *   - CROSS_FIELD_CONSISTENCY: `windowEnd >= windowStart` (compute request requires `>` and
 *     `<= 90 d`), `overlapMarkets <= liveSettledMarkets`, and `edgeBiasPct` matches
 *     `backtestEdgePct - liveEdgePct` (null iff either edge is null).
 * @public
 */

import { z } from "zod";
import { BacktestRunIdSchema, canonicalJson, sha256Hex } from "./contract";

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
		armSpec: z.string().min(1).max(2048).nullable().optional(),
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

export const CALIBRATION_MAX_WINDOW_DAYS = 90;
const WALLET_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const COHORT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Untrusted trigger payload for `POST /api/v1/poly/backtest/calibrations`.
 * Server derives `calibrationId`, `stalePolicy`, `cohortSha256`, `policyHash`,
 * `plannerDigest`, `configHash`, `commitSha`, `armSpec`, `armHash`, `evaluatedAt`,
 * `environment`, and all metrics from immutable backtest outputs + Polymarket Data API v2.
 */
export const BacktestCalibrationComputeRequestSchema = z
	.strictObject({
		backtestRunId: BacktestRunIdSchema,
		armIndex: z.number().int().min(0).max(19).optional().default(0),
		wallet: z
			.string()
			.regex(WALLET_ADDRESS_RE, "wallet must be a 0x-prefixed 20-byte address"),
		algorithmId: CalibrationAlgorithmIdSchema,
		cohortId: z
			.string()
			.regex(COHORT_ID_RE, "cohortId must match [A-Za-z0-9._:-]{1,128}")
			.optional(),
		windowStart: IsoTimestampSchema,
		windowEnd: IsoTimestampSchema,
		includeRewardsWindow: z.boolean().optional().default(false),
	})
	.superRefine((val, ctx) => {
		const startMs = Date.parse(val.windowStart);
		const endMs = Date.parse(val.windowEnd);
		if (!Number.isFinite(startMs) || startMs < 0) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["windowStart"],
				message: "windowStart must be at or after Unix epoch",
			});
			return;
		}
		if (!Number.isFinite(endMs) || endMs <= startMs) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["windowEnd"],
				message: "windowEnd must be strictly after windowStart",
			});
			return;
		}
		if (endMs - startMs > CALIBRATION_MAX_WINDOW_DAYS * 86_400_000) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["windowEnd"],
				message: `calibration window cannot exceed ${CALIBRATION_MAX_WINDOW_DAYS} days`,
			});
		}
		if (val.includeRewardsWindow && val.algorithmId !== "poly.rewards-maker") {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["includeRewardsWindow"],
				message:
					"includeRewardsWindow is only supported for poly.rewards-maker",
			});
		}
	});

export type BacktestCalibrationComputeRequest = z.infer<
	typeof BacktestCalibrationComputeRequestSchema
>;

/**
 * Deterministic `cal:<64 lowercase hex>` identifier (`68` chars, safe against `+HH:MM` offsets).
 * Omits `cohortId` so the first valid write claims the canonical slot and duplicates return `409`.
 */
export function deriveDeterministicCalibrationId(args: {
	readonly algorithmId: CalibrationAlgorithmId;
	readonly armIndex: number;
	readonly backtestRunId: string;
	readonly includeRewardsWindow: boolean;
	readonly wallet: string;
	readonly windowStart: string;
	readonly windowEnd: string;
}): string {
	const digest = sha256Hex(
		canonicalJson({
			algorithmId: args.algorithmId,
			armIndex: args.armIndex,
			backtestRunId: args.backtestRunId.trim().toLowerCase(),
			includeRewardsWindow: args.includeRewardsWindow,
			wallet: args.wallet.trim().toLowerCase(),
			windowEnd: new Date(Date.parse(args.windowEnd)).toISOString(),
			windowStart: new Date(Date.parse(args.windowStart)).toISOString(),
		}),
	);
	return `cal:${digest}`;
}

export function deriveDefaultCohortId(args: {
	readonly algorithmId: CalibrationAlgorithmId;
	readonly windowStart: string;
	readonly windowEnd: string;
}): string {
	const startDate = new Date(Date.parse(args.windowStart))
		.toISOString()
		.slice(0, 10);
	const endDate = new Date(Date.parse(args.windowEnd))
		.toISOString()
		.slice(0, 10);
	return `${args.algorithmId}:${startDate}_${endDate}`;
}

/**
 * Stable policy hash across weekly rolling runs of the same strategy, arm, and commit.
 * Intentionally excludes per-run `manifestSha256` (recorded separately in `plannerDigest`).
 */
export function computeCalibrationPolicyHash(args: {
	readonly algorithmId: CalibrationAlgorithmId;
	readonly armHash: string | null;
	readonly armSpec: string | null;
	readonly commitSha: string | null;
}): string {
	const digest = sha256Hex(
		canonicalJson({
			algorithmId: args.algorithmId,
			armHash: args.armHash,
			armSpec: args.armSpec,
			commitSha: args.commitSha,
		}),
	);
	return `sha256:${digest}`;
}
