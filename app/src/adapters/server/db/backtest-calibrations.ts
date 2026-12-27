// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/backtest-calibrations`
 * Purpose: Service-role DB adapter for `poly_backtest_calibrations`
 *   (task.1791071327, Rev 3 design).
 * Scope: Bounded SQL helpers over `serviceDb.$client`. No HTTP or scheduling.
 * Invariants:
 *   - SET_LOCAL_IN_TX: every statement runs inside `sql.begin(...)` after
 *     `SET LOCAL statement_timeout = '2s'`.
 *   - IMMUTABLE_INSERT: `ON CONFLICT (environment, calibration_id) DO NOTHING`
 *     returns `{ inserted: false }` so callers emit `409 calibration_exists`.
 *   - BOUNDED_RETENTION: `pruneBacktestCalibrations` removes rows where
 *     `evaluated_at < cutoff` in `ctid LIMIT 500` batches.
 * Links: packages/db-schema/src/backtest-calibrations.ts,
 *   src/bootstrap/capabilities/backtest-accuracy-reader.ts
 * @public
 */

import type { Sql } from "postgres";
import type {
	BacktestCalibrationInput,
	BacktestCalibrationRecord,
	CalibrationAlgorithmId,
} from "@/features/backtest/calibration-contract";

export const BACKTEST_CALIBRATION_RETENTION_DAYS = 180;
export const BACKTEST_CALIBRATION_RETENTION_BATCH_SIZE = 500;

function toIso(value: unknown): string {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "string") {
		const ms = Date.parse(value);
		return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
	}
	return String(value);
}

function toNullableNumber(value: unknown): number | null {
	if (value === null || value === undefined) return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

function toNonNegInt(value: unknown): number {
	const n = Number(value);
	return Number.isInteger(n) && n >= 0 ? n : 0;
}

function mapRow(row: Record<string, unknown>): BacktestCalibrationRecord {
	return {
		environment: String(row.environment),
		calibrationId: String(row.calibration_id),
		algorithmId: String(row.algorithm_id) as CalibrationAlgorithmId,
		cohortId: String(row.cohort_id),
		cohortSha256: String(row.cohort_sha256),
		backtestRunId:
			row.backtest_run_id === null || row.backtest_run_id === undefined
				? null
				: String(row.backtest_run_id),
		armSpec:
			row.arm_spec === null || row.arm_spec === undefined
				? null
				: String(row.arm_spec),
		armHash:
			row.arm_hash === null || row.arm_hash === undefined
				? null
				: String(row.arm_hash),
		commitSha:
			row.commit_sha === null || row.commit_sha === undefined
				? null
				: String(row.commit_sha),
		policyHash: String(row.policy_hash),
		plannerDigest:
			row.planner_digest === null || row.planner_digest === undefined
				? null
				: String(row.planner_digest),
		configHash:
			row.config_hash === null || row.config_hash === undefined
				? null
				: String(row.config_hash),
		evaluatedAt: toIso(row.evaluated_at),
		windowStart: toIso(row.window_start),
		windowEnd: toIso(row.window_end),
		overlapMarkets: toNonNegInt(row.overlap_markets),
		liveSettledMarkets: toNonNegInt(row.live_settled_markets),
		liveFills:
			row.live_fills === null || row.live_fills === undefined
				? null
				: toNonNegInt(row.live_fills),
		backtestFills:
			row.backtest_fills === null || row.backtest_fills === undefined
				? null
				: toNonNegInt(row.backtest_fills),
		liveCostUsdc: toNullableNumber(row.live_cost_usdc),
		backtestCostUsdc: toNullableNumber(row.backtest_cost_usdc),
		liveEdgePct: toNullableNumber(row.live_edge_pct),
		backtestEdgePct: toNullableNumber(row.backtest_edge_pct),
		edgeBiasPct: toNullableNumber(row.edge_bias_pct),
		edgeWmaePct: toNullableNumber(row.edge_wmae_pct),
		fillRatio: toNullableNumber(row.fill_ratio),
		liveRewardsUsdc: toNullableNumber(row.live_rewards_usdc),
		modeledRewardsUsdc: toNullableNumber(row.modeled_rewards_usdc),
		rewardsRatio: toNullableNumber(row.rewards_ratio),
		stalePolicy: row.stale_policy === true,
		createdAt: toIso(row.created_at),
	};
}

const rowsOf = (result: unknown): Record<string, unknown>[] =>
	(Array.isArray(result)
		? result
		: ((result as { rows?: unknown[] } | null)?.rows ?? [])) as Record<
		string,
		unknown
	>[];

export async function insertBacktestCalibration(
	sql: Sql,
	params: {
		readonly environment: string;
		readonly input: BacktestCalibrationInput;
	},
): Promise<
	| { readonly inserted: true; readonly record: BacktestCalibrationRecord }
	| { readonly inserted: false }
> {
	const { environment, input } = params;
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const result = await tx.unsafe(
			`
INSERT INTO poly_backtest_calibrations (
	environment,
	calibration_id,
	algorithm_id,
	cohort_id,
	cohort_sha256,
	backtest_run_id,
	arm_spec,
	arm_hash,
	commit_sha,
	policy_hash,
	planner_digest,
	config_hash,
	evaluated_at,
	window_start,
	window_end,
	overlap_markets,
	live_settled_markets,
	live_fills,
	backtest_fills,
	live_cost_usdc,
	backtest_cost_usdc,
	live_edge_pct,
	backtest_edge_pct,
	edge_bias_pct,
	edge_wmae_pct,
	fill_ratio,
	live_rewards_usdc,
	modeled_rewards_usdc,
	rewards_ratio,
	stale_policy
) VALUES (
	$1::text, $2::text, $3::text, $4::text, $5::text,
	$6::text, $7::text, $8::text, $9::text, $10::text,
	$11::text, $12::text, $13::timestamptz, $14::timestamptz, $15::timestamptz,
	$16::integer, $17::integer, $18::integer, $19::integer, $20::double precision,
	$21::double precision, $22::double precision, $23::double precision, $24::double precision, $25::double precision,
	$26::double precision, $27::double precision, $28::double precision, $29::double precision, $30::boolean
)
ON CONFLICT (environment, calibration_id) DO NOTHING
RETURNING *
`,
			[
				environment,
				input.calibrationId,
				input.algorithmId,
				input.cohortId,
				input.cohortSha256,
				input.backtestRunId ?? null,
				input.armSpec ?? null,
				input.armHash ?? null,
				input.commitSha ?? null,
				input.policyHash,
				input.plannerDigest ?? null,
				input.configHash ?? null,
				new Date(Date.parse(input.evaluatedAt)).toISOString(),
				new Date(Date.parse(input.windowStart)).toISOString(),
				new Date(Date.parse(input.windowEnd)).toISOString(),
				input.overlapMarkets,
				input.liveSettledMarkets,
				input.liveFills ?? null,
				input.backtestFills ?? null,
				input.liveCostUsdc ?? null,
				input.backtestCostUsdc ?? null,
				input.liveEdgePct ?? null,
				input.backtestEdgePct ?? null,
				input.edgeBiasPct ?? null,
				input.edgeWmaePct ?? null,
				input.fillRatio ?? null,
				input.liveRewardsUsdc ?? null,
				input.modeledRewardsUsdc ?? null,
				input.rewardsRatio ?? null,
				input.stalePolicy ?? false,
			],
		);
		const rows = rowsOf(result);
		const row = rows[0];
		if (!row) return { inserted: false };
		return { inserted: true, record: mapRow(row) };
	});
}

export async function listBacktestCalibrations(
	sql: Sql,
	params: {
		readonly environment: string;
		readonly algorithmId?: CalibrationAlgorithmId;
		readonly limit: number;
	},
): Promise<BacktestCalibrationRecord[]> {
	const limit = Math.max(1, Math.min(50, Math.trunc(params.limit)));
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const result = params.algorithmId
			? await tx.unsafe(
					`
SELECT *
FROM poly_backtest_calibrations
WHERE environment = $1::text
  AND algorithm_id = $2::text
ORDER BY evaluated_at DESC
LIMIT $3::integer
`,
					[params.environment, params.algorithmId, limit],
				)
			: await tx.unsafe(
					`
SELECT *
FROM poly_backtest_calibrations
WHERE environment = $1::text
ORDER BY evaluated_at DESC
LIMIT $2::integer
`,
					[params.environment, limit],
				);
		return rowsOf(result).map(mapRow);
	});
}

export async function pruneBacktestCalibrations(
	sql: Sql,
	cutoffIso: string,
	batchSize: number = BACKTEST_CALIBRATION_RETENTION_BATCH_SIZE,
): Promise<number> {
	const bounded = Math.max(1, Math.min(5_000, Math.trunc(batchSize)));
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const result = await tx.unsafe(
			`
DELETE FROM poly_backtest_calibrations
WHERE ctid IN (
	SELECT ctid
	FROM poly_backtest_calibrations
	WHERE evaluated_at < $1::timestamptz
	ORDER BY evaluated_at ASC
	LIMIT $2::integer
)
`,
			[cutoffIso, bounded],
		);
		const r = result as {
			count?: number | string;
			rowCount?: number | null;
		} | null;
		const raw = r?.count ?? r?.rowCount;
		const n = typeof raw === "string" ? Number(raw) : raw;
		return typeof n === "number" && Number.isFinite(n) ? n : 0;
	});
}

export async function calibrationExists(
	sql: Sql,
	params: {
		readonly environment: string;
		readonly calibrationId: string;
	},
): Promise<boolean> {
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const result = await tx.unsafe(
			`
SELECT 1 AS found
FROM poly_backtest_calibrations
WHERE environment = $1::text
  AND calibration_id = $2::text
LIMIT 1
`,
			[params.environment, params.calibrationId],
		);
		return rowsOf(result).length > 0;
	});
}

/**
 * Verify that `wallet` is an active, unrevoked `privy_live` trading wallet
 * registered to an account with controls for `(environment, algorithmId)`.
 * Must run on `serviceDb.$client` (`BYPASSRLS`) in its own short tx outside HTTP calls.
 */
export async function isLiveCalibrationWallet(
	sql: Sql,
	params: {
		readonly environment: string;
		readonly algorithmId: CalibrationAlgorithmId;
		readonly wallet: string;
	},
): Promise<boolean> {
	const walletLower = params.wallet.trim().toLowerCase();
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const result = await tx.unsafe(
			`
SELECT 1 AS found
FROM poly_wallet_connections w
JOIN poly_algorithm_controls c
  ON c.billing_account_id = w.billing_account_id
WHERE w.kind = 'privy_live'
  AND w.revoked_at IS NULL
  AND NULLIF(w.funder_address, '') IS NOT NULL
  AND lower(w.funder_address) = $1::text
  AND c.algorithm_id = $2::text
  AND c.environment = $3::text
LIMIT 1
`,
			[walletLower, params.algorithmId, params.environment],
		);
		return rowsOf(result).length > 0;
	});
}
