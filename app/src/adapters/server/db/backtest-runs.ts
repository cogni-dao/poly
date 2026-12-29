// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/backtest-runs`
 * Purpose: Single writer and retention owner for `poly_backtest_runs`, the durable
 *   Postgres fact series read by `poly.backtest-health@1` (task.1791071317).
 * Scope: Bounded SQL helpers over a `postgres.js` service-role client (`serviceDb.$client`).
 *   No scheduling, no sandbox HTTP, no logging (callers own error logging and cadence).
 * Invariants:
 *   - SET_LOCAL_IN_TX: every statement runs inside `sql.begin(...)` after
 *     `SET LOCAL statement_timeout = '2s'` (same pattern as `twin-replay-orders.ts`).
 *   - TERMINAL_STATE_GUARD: `ON CONFLICT (environment, run_id) DO UPDATE` never regresses
 *     `done`, `failed`, or `stopped` back to `running`, and skips no-op writes with
 *     `IS DISTINCT FROM`.
 *   - STOP_PRESERVES_LINEAGE: `markBacktestRunStopped` updates only `status = 'running'`
 *     rows so stopping a run never clobbers `replay_engine`, `started_at`, or terminal rows.
 *   - BOUNDED_RETENTION: `pruneBacktestRuns` deletes rows where
 *     `COALESCE(completed_at, started_at) < cutoff` in `ctid LIMIT 500` batches.
 *   - NO_SECRETS_OR_STDERR: only typed counts, bounded error codes, and SHA digests.
 * Side-effects: short service-pool transactions on `poly_backtest_runs`.
 * Links: packages/db-schema/src/backtest-runs.ts,
 *   src/bootstrap/capabilities/backtest-health-reader.ts, work/items/task.1791071317
 * @public
 */

import type { Sql } from "postgres";
import {
	type BacktestPersistedArmSummary,
	BacktestPersistedArmSummarySchema,
	type BacktestReplayEngine,
	type BacktestRunState,
	type BacktestStartInput,
	type BacktestStartResponse,
	type BacktestStatusResponse,
	scrubBacktestOutput,
} from "@/features/backtest/contract";

export const BACKTEST_RUN_RETENTION_DAYS = 90;
export const BACKTEST_RUN_RETENTION_BATCH_SIZE = 500;
const MAX_TEXT_LEN = 128;
const MAX_HYPOTHESIS_LEN = 512;
const MAX_ARM_SPEC_LEN = 180;
const MAX_ARMS_SUMMARY_COUNT = 16;
/** Conservative UTF-8 cap leaving >= 1,692 B headroom beneath Postgres `octet_length(jsonb::text) <= 8192`. */
const MAX_ARMS_SUMMARY_JS_BYTES = 6500;
const PLANNER_SUMMARY_LINE_RE =
	/^summary (?!-pairing)([^:]+): fills ([0-9]+);(?:\s*markout 60s mean (n\/a|[+-]?[0-9]+(?:\.[0-9]+)?) c\/sh[^;]*;)?(?:\s*300s mean (n\/a|[+-]?[0-9]+(?:\.[0-9]+)?) c\/sh[^;]*;)?(?:\s*markets with fills ([0-9]+);)?(?:\s*settled ([0-9]+) net ([+-]?[0-9]+(?:\.[0-9]+)?) USDC)?/;

export interface BacktestRunRowInput {
	readonly environment: string;
	readonly runId: string;
	readonly replayEngine: BacktestReplayEngine;
	/** False when neither summary nor manifest named the engine; preserves stored engine on conflict. */
	readonly replayEngineKnown?: boolean;
	readonly status: BacktestRunState;
	readonly startedAt: Date;
	readonly completedAt: Date | null;
	readonly durationSeconds: number | null;
	readonly totalMarkets: number | null;
	readonly settledMarkets: number | null;
	readonly armCount: number | null;
	readonly accountFaults: number | null;
	readonly readErrors: number | null;
	readonly tapeGaps: number | null;
	readonly stateLostEvents: number | null;
	readonly feedGapUnknownEvents: number | null;
	readonly errorCode: string | null;
	readonly commitSha: string | null;
	readonly manifestSha256: string | null;
	readonly patchSha256: string | null;
	readonly hypothesis?: string | null;
	readonly bootId?: string | null;
	readonly envPrefix?: string | null;
	readonly bestSettledNetUsdc?: number | null;
	readonly bestM60Cents?: number | null;
	readonly armsSummary?: BacktestPersistedArmSummary[] | null;
}

export interface PersistedBacktestRunRow {
	readonly runId: string;
	readonly replayEngine: BacktestReplayEngine;
	readonly status: BacktestRunState;
	readonly startedAt: string;
	readonly completedAt: string | null;
	readonly updatedAt: string;
	readonly durationSeconds: number | null;
	readonly totalMarkets: number | null;
	readonly settledMarkets: number | null;
	readonly armCount: number | null;
	readonly errorCode: string | null;
	readonly commitSha: string | null;
	readonly manifestSha256: string | null;
	readonly patchSha256: string | null;
	readonly hypothesis: string | null;
	readonly bootId: string | null;
	readonly envPrefix: string | null;
	readonly bestSettledNetUsdc: number | null;
	readonly bestM60Cents: number | null;
	readonly armsSummary: BacktestPersistedArmSummary[] | null;
}

function parseDateOrNull(value: string | null | undefined): Date | null {
	if (!value) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? new Date(ms) : null;
}

function nonNegIntOrNull(value: number | null | undefined): number | null {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		return null;
	}
	return value;
}

function finiteOrNull(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	return Object.is(value, -0) ? 0 : value;
}

/** Surrogate-safe slice so Postgres UTF-8 / jsonb inserts never reject split code units. */
function sliceCodePoints(value: string, maxLen: number): string {
	if (value.length <= maxLen) return value;
	let out = "";
	for (const ch of value) {
		if (out.length + ch.length > maxLen) break;
		out += ch;
	}
	return out;
}

function boundedTextOrNull(
	value: string | null | undefined,
	maxLen = MAX_TEXT_LEN,
): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (trimmed.length === 0) return null;
	return sliceCodePoints(trimmed, maxLen);
}

function scrubbedHypothesisOrNull(
	value: string | null | undefined,
): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (trimmed.length === 0) return null;
	const scrubbed = scrubBacktestOutput(trimmed, MAX_HYPOTHESIS_LEN).trim();
	return scrubbed.length > 0
		? sliceCodePoints(scrubbed, MAX_HYPOTHESIS_LEN)
		: null;
}

function parseOptionalNumber(raw: string | undefined): number | null {
	if (!raw || raw === "n/a") return null;
	const n = Number(raw);
	return finiteOrNull(n);
}

function parseOptionalNonNegInt(raw: string | undefined): number | null {
	if (!raw) return null;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : null;
}

function capArmsSummaryBytes(
	arms: BacktestPersistedArmSummary[],
): BacktestPersistedArmSummary[] {
	let out = arms.slice(0, MAX_ARMS_SUMMARY_COUNT).map((arm) => ({
		...arm,
		spec: sliceCodePoints(arm.spec, MAX_ARM_SPEC_LEN),
	}));
	if (
		Buffer.byteLength(JSON.stringify(out), "utf8") <= MAX_ARMS_SUMMARY_JS_BYTES
	) {
		return out;
	}
	// Shorten specs first before dropping trailing arms.
	out = out.map((arm) => ({ ...arm, spec: sliceCodePoints(arm.spec, 64) }));
	while (
		out.length > 0 &&
		Buffer.byteLength(JSON.stringify(out), "utf8") > MAX_ARMS_SUMMARY_JS_BYTES
	) {
		out = out.slice(0, -1);
	}
	return out;
}

export function extractCompactArmsSummary(
	summary: BacktestStatusResponse["summary"],
): BacktestPersistedArmSummary[] | null {
	if (!summary) return null;
	const catalogArms = summary.catalogArms;
	if (Array.isArray(catalogArms) && catalogArms.length > 0) {
		const isHydrated = summary.catalogDetailStatus === "included";
		const compact: BacktestPersistedArmSummary[] = catalogArms
			.slice(0, MAX_ARMS_SUMMARY_COUNT)
			.map((arm) => {
				let settledMarketsWithFills: number | null = null;
				let settledCostUsdc: number | null = null;
				let edgePct: number | null = null;
				const settledNetUsdc = finiteOrNull(arm.settledNetUsdc);
				if (isHydrated && Array.isArray(arm.markets)) {
					let count = 0;
					let cost = 0;
					for (const m of arm.markets) {
						if (m.settled) {
							const c = finiteOrNull(m.costUsdc);
							if (c !== null) cost += c;
							if ((nonNegIntOrNull(m.fills) ?? 0) > 0) count += 1;
						}
					}
					settledMarketsWithFills = count;
					settledCostUsdc = finiteOrNull(Math.round(cost * 1e6) / 1e6);
					if (
						settledNetUsdc !== null &&
						settledCostUsdc !== null &&
						settledCostUsdc > 0
					) {
						edgePct = finiteOrNull(
							Math.round((10000 * settledNetUsdc) / settledCostUsdc) / 100,
						);
					}
				}
				return {
					spec: sliceCodePoints(arm.spec, MAX_ARM_SPEC_LEN),
					fillsCount: nonNegIntOrNull(arm.fillsCount) ?? 0,
					settledMarkets: nonNegIntOrNull(arm.settledMarkets),
					marketsWithFills: nonNegIntOrNull(arm.marketsWithFills),
					settledMarketsWithFills,
					settledCostUsdc,
					settledNetUsdc,
					edgePct,
					m60: finiteOrNull(arm.markout60sMeanCents),
					m300: finiteOrNull(arm.markout300sMeanCents),
					feesUsdc: finiteOrNull(arm.feesUsdc),
					makerRebateUsdc: finiteOrNull(arm.makerRebateUsdc),
				};
			});
		const capped = capArmsSummaryBytes(compact);
		return capped.length > 0 ? capped : null;
	}

	const lines = summary.plannerSummary;
	if (!Array.isArray(lines) || lines.length === 0) return null;
	const fallback: BacktestPersistedArmSummary[] = [];
	for (const line of lines) {
		if (fallback.length >= MAX_ARMS_SUMMARY_COUNT) break;
		const match = PLANNER_SUMMARY_LINE_RE.exec(line);
		if (!match) continue;
		fallback.push({
			spec: sliceCodePoints(match[1]?.trim() ?? "", MAX_ARM_SPEC_LEN),
			fillsCount: parseOptionalNonNegInt(match[2]) ?? 0,
			settledMarkets: parseOptionalNonNegInt(match[6]),
			marketsWithFills: parseOptionalNonNegInt(match[5]),
			settledMarketsWithFills: null,
			settledCostUsdc: null,
			settledNetUsdc: parseOptionalNumber(match[7]),
			edgePct: null,
			m60: parseOptionalNumber(match[3]),
			m300: parseOptionalNumber(match[4]),
			feesUsdc: null,
			makerRebateUsdc: null,
		});
	}
	if (fallback.length === 0) return null;
	const capped = capArmsSummaryBytes(fallback);
	return capped.length > 0 ? capped : null;
}

function maxFinite(values: Array<number | null>): number | null {
	let best: number | null = null;
	for (const raw of values) {
		const v = finiteOrNull(raw);
		if (v === null) continue;
		if (best === null || v > best) best = v;
	}
	return best;
}

export function computeBestMetricsFromArms(
	arms: BacktestPersistedArmSummary[] | null,
): {
	readonly bestSettledNetUsdc: number | null;
	readonly bestM60Cents: number | null;
} {
	if (!arms || arms.length === 0) {
		return { bestSettledNetUsdc: null, bestM60Cents: null };
	}
	const anyHydrated = arms.some((a) => a.settledMarketsWithFills !== null);
	const eligibleNet = anyHydrated
		? arms.filter((a) => (a.settledMarketsWithFills ?? 0) >= 1)
		: arms.filter((a) => a.fillsCount >= 1 && (a.settledMarkets ?? 0) >= 1);
	const bestSettledNetUsdc = maxFinite(
		eligibleNet.map((a) => a.settledNetUsdc),
	);
	const bestM60Cents = maxFinite(
		arms.filter((a) => a.fillsCount >= 1).map((a) => a.m60),
	);
	return { bestSettledNetUsdc, bestM60Cents };
}

/** Build an initial `running` row when `startRun` launches a fresh sandbox backtest. */
export function buildBacktestRunRowFromStart(params: {
	readonly environment: string;
	readonly input: BacktestStartInput;
	readonly response: BacktestStartResponse;
	readonly now?: Date;
}): BacktestRunRowInput {
	const now = params.now ?? new Date();
	return {
		environment: params.environment,
		runId: params.response.runId,
		replayEngine: params.input.replayEngine,
		replayEngineKnown: true,
		status: "running",
		startedAt: parseDateOrNull(params.response.startedAt) ?? now,
		completedAt: null,
		durationSeconds: null,
		totalMarkets: null,
		settledMarkets: null,
		armCount: null,
		accountFaults: null,
		readErrors: null,
		tapeGaps: null,
		stateLostEvents: null,
		feedGapUnknownEvents: null,
		errorCode: null,
		commitSha: boundedTextOrNull(params.response.commitSha),
		manifestSha256: boundedTextOrNull(params.response.manifestSha256),
		patchSha256: boundedTextOrNull(params.response.patchSha256),
		hypothesis: scrubbedHypothesisOrNull(params.input.trial?.hypothesis),
		bootId: boundedTextOrNull(params.input.bootId),
		envPrefix: boundedTextOrNull(params.response.envPrefix),
		bestSettledNetUsdc: null,
		bestM60Cents: null,
		armsSummary: null,
	};
}

/** Build a row from a polled `BacktestStatusResponse` (terminal or running). */
export function buildBacktestRunRowFromStatus(params: {
	readonly environment: string;
	readonly status: BacktestStatusResponse;
	readonly now?: Date;
}): BacktestRunRowInput {
	const now = params.now ?? new Date();
	const s = params.status;
	const summary = s.summary;
	const manifest = s.manifest ?? null;
	const explicitEngine = summary?.replayEngine ?? manifest?.replayEngine;
	const replayEngineKnown = explicitEngine !== undefined;
	const replayEngine: BacktestReplayEngine = explicitEngine ?? "legacy";
	const startedAt =
		parseDateOrNull(s.startedAt) ??
		parseDateOrNull(summary?.startedAt) ??
		parseDateOrNull(manifest?.createdAt) ??
		now;
	const completedAt =
		s.status === "done"
			? (parseDateOrNull(summary?.finishedAt) ??
				parseDateOrNull(s.updatedAt) ??
				now)
			: s.status === "failed" || s.status === "stopped"
				? (parseDateOrNull(s.updatedAt) ?? now)
				: null;
	// All catalog arms replay the same market cohort; arm 0 carries total/settled counts.
	const firstArm = summary?.catalogArms?.[0] ?? null;
	const health = summary?.catalogHealth ?? null;
	const armsSummary = extractCompactArmsSummary(summary);
	const { bestSettledNetUsdc, bestM60Cents } =
		computeBestMetricsFromArms(armsSummary);
	return {
		environment: params.environment,
		runId: s.runId,
		replayEngine,
		replayEngineKnown,
		status: s.status,
		startedAt,
		completedAt,
		durationSeconds: nonNegIntOrNull(summary?.durationSeconds),
		totalMarkets: nonNegIntOrNull(firstArm?.totalMarkets),
		settledMarkets: nonNegIntOrNull(firstArm?.settledMarkets),
		armCount: summary?.catalogArms
			? summary.catalogArms.length
			: (armsSummary?.length ?? null),
		accountFaults: nonNegIntOrNull(health?.accountFaults),
		readErrors: nonNegIntOrNull(health?.readErrors),
		tapeGaps: nonNegIntOrNull(health?.tapeGaps),
		stateLostEvents: nonNegIntOrNull(health?.stateLostEvents),
		feedGapUnknownEvents: nonNegIntOrNull(health?.feedGapUnknownEvents),
		errorCode: boundedTextOrNull(s.errorCode),
		commitSha: boundedTextOrNull(s.commitSha),
		manifestSha256: boundedTextOrNull(manifest?.manifestSha256),
		patchSha256: boundedTextOrNull(
			summary?.patchSha256 ?? manifest?.patchSha256,
		),
		hypothesis: scrubbedHypothesisOrNull(
			s.hypothesis ?? manifest?.trial?.hypothesis,
		),
		bootId: boundedTextOrNull(summary?.bootId ?? manifest?.bootId ?? s.bootId),
		envPrefix: boundedTextOrNull(
			summary?.envPrefix ?? manifest?.envPrefix ?? s.envPrefix,
		),
		bestSettledNetUsdc,
		bestM60Cents,
		armsSummary,
	};
}

const ARMS_SUMMARY_PICK_SQL = `CASE
	WHEN EXCLUDED.arms_summary IS NULL THEN poly_backtest_runs.arms_summary
	WHEN poly_backtest_runs.arms_summary IS NULL THEN EXCLUDED.arms_summary
	WHEN (
		CASE
			WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(EXCLUDED.arms_summary) AS e WHERE jsonb_typeof(e->'settledCostUsdc') = 'number') THEN 3
			WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(EXCLUDED.arms_summary) AS e WHERE jsonb_typeof(e->'feesUsdc') = 'number' OR jsonb_typeof(e->'makerRebateUsdc') = 'number') THEN 2
			ELSE 1
		END
	) >= (
		CASE
			WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(poly_backtest_runs.arms_summary) AS e WHERE jsonb_typeof(e->'settledCostUsdc') = 'number') THEN 3
			WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(poly_backtest_runs.arms_summary) AS e WHERE jsonb_typeof(e->'feesUsdc') = 'number' OR jsonb_typeof(e->'makerRebateUsdc') = 'number') THEN 2
			ELSE 1
		END
	) THEN EXCLUDED.arms_summary
	ELSE poly_backtest_runs.arms_summary
END`;

export const UPSERT_BACKTEST_RUN_SQL = `
INSERT INTO poly_backtest_runs (
	environment,
	run_id,
	replay_engine,
	status,
	started_at,
	completed_at,
	updated_at,
	duration_seconds,
	total_markets,
	settled_markets,
	arm_count,
	account_faults,
	read_errors,
	tape_gaps,
	state_lost_events,
	feed_gap_unknown_events,
	error_code,
	commit_sha,
	manifest_sha256,
	patch_sha256,
	hypothesis,
	boot_id,
	env_prefix,
	best_settled_net_usdc,
	best_m60_cents,
	arms_summary
) VALUES (
	$1::text,
	$2::text,
	$3::text,
	$4::text,
	$5::timestamptz,
	$6::timestamptz,
	now(),
	$7::integer,
	$8::integer,
	$9::integer,
	$10::integer,
	$11::integer,
	$12::integer,
	$13::integer,
	$14::integer,
	$15::integer,
	$16::text,
	$17::text,
	$18::text,
	$19::text,
	$21::text,
	$22::text,
	$23::text,
	$24::double precision,
	$25::double precision,
	$26::jsonb
)
ON CONFLICT (environment, run_id) DO UPDATE SET
	replay_engine = CASE WHEN $20::boolean THEN EXCLUDED.replay_engine ELSE poly_backtest_runs.replay_engine END,
	status = EXCLUDED.status,
	started_at = LEAST(poly_backtest_runs.started_at, EXCLUDED.started_at),
	completed_at = COALESCE(poly_backtest_runs.completed_at, EXCLUDED.completed_at),
	updated_at = now(),
	duration_seconds = COALESCE(EXCLUDED.duration_seconds, poly_backtest_runs.duration_seconds),
	total_markets = COALESCE(EXCLUDED.total_markets, poly_backtest_runs.total_markets),
	settled_markets = COALESCE(EXCLUDED.settled_markets, poly_backtest_runs.settled_markets),
	arm_count = COALESCE(EXCLUDED.arm_count, poly_backtest_runs.arm_count),
	account_faults = COALESCE(EXCLUDED.account_faults, poly_backtest_runs.account_faults),
	read_errors = COALESCE(EXCLUDED.read_errors, poly_backtest_runs.read_errors),
	tape_gaps = COALESCE(EXCLUDED.tape_gaps, poly_backtest_runs.tape_gaps),
	state_lost_events = COALESCE(EXCLUDED.state_lost_events, poly_backtest_runs.state_lost_events),
	feed_gap_unknown_events = COALESCE(EXCLUDED.feed_gap_unknown_events, poly_backtest_runs.feed_gap_unknown_events),
	error_code = COALESCE(EXCLUDED.error_code, poly_backtest_runs.error_code),
	commit_sha = COALESCE(EXCLUDED.commit_sha, poly_backtest_runs.commit_sha),
	manifest_sha256 = COALESCE(EXCLUDED.manifest_sha256, poly_backtest_runs.manifest_sha256),
	patch_sha256 = COALESCE(EXCLUDED.patch_sha256, poly_backtest_runs.patch_sha256),
	hypothesis = COALESCE(EXCLUDED.hypothesis, poly_backtest_runs.hypothesis),
	boot_id = COALESCE(EXCLUDED.boot_id, poly_backtest_runs.boot_id),
	env_prefix = COALESCE(EXCLUDED.env_prefix, poly_backtest_runs.env_prefix),
	best_settled_net_usdc = CASE WHEN (${ARMS_SUMMARY_PICK_SQL}) IS DISTINCT FROM poly_backtest_runs.arms_summary THEN EXCLUDED.best_settled_net_usdc ELSE COALESCE(poly_backtest_runs.best_settled_net_usdc, EXCLUDED.best_settled_net_usdc) END,
	best_m60_cents = CASE WHEN (${ARMS_SUMMARY_PICK_SQL}) IS DISTINCT FROM poly_backtest_runs.arms_summary THEN EXCLUDED.best_m60_cents ELSE COALESCE(poly_backtest_runs.best_m60_cents, EXCLUDED.best_m60_cents) END,
	arms_summary = ${ARMS_SUMMARY_PICK_SQL}
WHERE (
	poly_backtest_runs.status = 'running'
	OR EXCLUDED.status = poly_backtest_runs.status
)
AND (
	poly_backtest_runs.replay_engine,
	poly_backtest_runs.status,
	poly_backtest_runs.completed_at,
	poly_backtest_runs.duration_seconds,
	poly_backtest_runs.total_markets,
	poly_backtest_runs.settled_markets,
	poly_backtest_runs.arm_count,
	poly_backtest_runs.account_faults,
	poly_backtest_runs.read_errors,
	poly_backtest_runs.tape_gaps,
	poly_backtest_runs.state_lost_events,
	poly_backtest_runs.feed_gap_unknown_events,
	poly_backtest_runs.error_code,
	poly_backtest_runs.commit_sha,
	poly_backtest_runs.manifest_sha256,
	poly_backtest_runs.patch_sha256,
	poly_backtest_runs.hypothesis,
	poly_backtest_runs.boot_id,
	poly_backtest_runs.env_prefix,
	poly_backtest_runs.best_settled_net_usdc,
	poly_backtest_runs.best_m60_cents,
	poly_backtest_runs.arms_summary
) IS DISTINCT FROM (
	CASE WHEN $20::boolean THEN EXCLUDED.replay_engine ELSE poly_backtest_runs.replay_engine END,
	EXCLUDED.status,
	COALESCE(poly_backtest_runs.completed_at, EXCLUDED.completed_at),
	COALESCE(EXCLUDED.duration_seconds, poly_backtest_runs.duration_seconds),
	COALESCE(EXCLUDED.total_markets, poly_backtest_runs.total_markets),
	COALESCE(EXCLUDED.settled_markets, poly_backtest_runs.settled_markets),
	COALESCE(EXCLUDED.arm_count, poly_backtest_runs.arm_count),
	COALESCE(EXCLUDED.account_faults, poly_backtest_runs.account_faults),
	COALESCE(EXCLUDED.read_errors, poly_backtest_runs.read_errors),
	COALESCE(EXCLUDED.tape_gaps, poly_backtest_runs.tape_gaps),
	COALESCE(EXCLUDED.state_lost_events, poly_backtest_runs.state_lost_events),
	COALESCE(EXCLUDED.feed_gap_unknown_events, poly_backtest_runs.feed_gap_unknown_events),
	COALESCE(EXCLUDED.error_code, poly_backtest_runs.error_code),
	COALESCE(EXCLUDED.commit_sha, poly_backtest_runs.commit_sha),
	COALESCE(EXCLUDED.manifest_sha256, poly_backtest_runs.manifest_sha256),
	COALESCE(EXCLUDED.patch_sha256, poly_backtest_runs.patch_sha256),
	COALESCE(EXCLUDED.hypothesis, poly_backtest_runs.hypothesis),
	COALESCE(EXCLUDED.boot_id, poly_backtest_runs.boot_id),
	COALESCE(EXCLUDED.env_prefix, poly_backtest_runs.env_prefix),
	CASE WHEN (${ARMS_SUMMARY_PICK_SQL}) IS DISTINCT FROM poly_backtest_runs.arms_summary THEN EXCLUDED.best_settled_net_usdc ELSE COALESCE(poly_backtest_runs.best_settled_net_usdc, EXCLUDED.best_settled_net_usdc) END,
	CASE WHEN (${ARMS_SUMMARY_PICK_SQL}) IS DISTINCT FROM poly_backtest_runs.arms_summary THEN EXCLUDED.best_m60_cents ELSE COALESCE(poly_backtest_runs.best_m60_cents, EXCLUDED.best_m60_cents) END,
	${ARMS_SUMMARY_PICK_SQL}
)
`;

export const MARK_BACKTEST_RUN_STOPPED_SQL = `
UPDATE poly_backtest_runs
SET
	status = 'stopped',
	completed_at = $3::timestamptz,
	updated_at = now()
WHERE environment = $1::text
  AND run_id = $2::text
  AND status = 'running'
`;

export const MARK_BACKTEST_RUN_LOST_SQL = `
UPDATE poly_backtest_runs
SET
	status = 'failed',
	error_code = 'process_lost',
	completed_at = COALESCE(completed_at, $3::timestamptz),
	updated_at = now()
WHERE environment = $1::text
  AND run_id = $2::text
  AND status = 'running'
`;

export const PRUNE_BACKTEST_RUNS_SQL = `
DELETE FROM poly_backtest_runs
WHERE ctid IN (
	SELECT ctid FROM poly_backtest_runs
	WHERE COALESCE(completed_at, started_at) < $1::timestamptz
	ORDER BY COALESCE(completed_at, started_at)
	LIMIT $2::integer
)
`;

export const LIST_RUNNING_BACKTEST_RUNS_SQL = `
SELECT run_id
FROM poly_backtest_runs
WHERE environment = $1::text
  AND status = 'running'
ORDER BY started_at ASC
LIMIT $2::integer
`;

export const HAS_BACKTEST_RUN_FOR_ENV_SQL = `
SELECT 1 AS present
FROM poly_backtest_runs
WHERE environment = $1::text
LIMIT 1
`;

function affectedCount(result: unknown): number {
	const count = result as {
		count?: number | null;
		rowCount?: number | null;
	} | null;
	if (typeof count?.count === "number") return count.count;
	if (typeof count?.rowCount === "number") return count.rowCount;
	return 0;
}

function rowsOf(result: unknown): Record<string, unknown>[] {
	const rows = Array.isArray(result)
		? result
		: (((result as { rows?: unknown[] } | null)?.rows ?? []) as unknown[]);
	return rows.filter(
		(r): r is Record<string, unknown> => r !== null && typeof r === "object",
	);
}

/** Idempotently insert or advance one backtest run row inside a 2 s bounded transaction. */
export async function upsertBacktestRun(
	sql: Sql,
	row: BacktestRunRowInput,
): Promise<number> {
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(UPSERT_BACKTEST_RUN_SQL, [
			row.environment,
			row.runId,
			row.replayEngine,
			row.status,
			row.startedAt.toISOString(),
			row.completedAt ? row.completedAt.toISOString() : null,
			row.durationSeconds,
			row.totalMarkets,
			row.settledMarkets,
			row.armCount,
			row.accountFaults,
			row.readErrors,
			row.tapeGaps,
			row.stateLostEvents,
			row.feedGapUnknownEvents,
			row.errorCode,
			row.commitSha,
			row.manifestSha256,
			row.patchSha256,
			row.replayEngineKnown ?? true,
			scrubbedHypothesisOrNull(row.hypothesis),
			boundedTextOrNull(row.bootId),
			boundedTextOrNull(row.envPrefix),
			finiteOrNull(row.bestSettledNetUsdc),
			finiteOrNull(row.bestM60Cents),
			row.armsSummary && row.armsSummary.length > 0
				? JSON.stringify(capArmsSummaryBytes(row.armsSummary))
				: null,
		]);
		return affectedCount(res);
	});
}

/** Transition a `running` row whose sandbox dir vanished (404) to `failed` / `process_lost`. */
export async function markBacktestRunLost(
	sql: Sql,
	params: {
		readonly environment: string;
		readonly runId: string;
		readonly completedAt?: Date;
	},
): Promise<number> {
	const completedAt = params.completedAt ?? new Date();
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(MARK_BACKTEST_RUN_LOST_SQL, [
			params.environment,
			params.runId,
			completedAt.toISOString(),
		]);
		return affectedCount(res);
	});
}

/** Transition a `running` row to `stopped` without altering lineage columns or terminal rows. */
export async function markBacktestRunStopped(
	sql: Sql,
	params: {
		readonly environment: string;
		readonly runId: string;
		readonly completedAt?: Date;
	},
): Promise<number> {
	const completedAt = params.completedAt ?? new Date();
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(MARK_BACKTEST_RUN_STOPPED_SQL, [
			params.environment,
			params.runId,
			completedAt.toISOString(),
		]);
		return affectedCount(res);
	});
}

/** Delete at most `limit` rows older than `cutoffIso` using `COALESCE(completed_at, started_at)`. */
export async function pruneBacktestRuns(
	sql: Sql,
	cutoffIso: string,
	limit: number = BACKTEST_RUN_RETENTION_BATCH_SIZE,
): Promise<number> {
	const safeLimit = Number.isFinite(limit)
		? Math.max(
				1,
				Math.min(Math.trunc(limit), BACKTEST_RUN_RETENTION_BATCH_SIZE),
			)
		: BACKTEST_RUN_RETENTION_BATCH_SIZE;
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(PRUNE_BACKTEST_RUNS_SQL, [
			cutoffIso,
			safeLimit,
		]);
		return affectedCount(res);
	});
}

/** Return up to `limit` oldest `running` runIds for this environment (uses partial index). */
export async function listRunningBacktestRunIds(
	sql: Sql,
	environment: string,
	limit = 10,
): Promise<string[]> {
	const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 50));
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(LIST_RUNNING_BACKTEST_RUNS_SQL, [
			environment,
			safeLimit,
		]);
		return rowsOf(res)
			.map((r) => r.run_id)
			.filter((id): id is string => typeof id === "string" && id.length > 0);
	});
}

/** Return true when at least one row already exists for `environment`. */
export async function hasBacktestRunForEnv(
	sql: Sql,
	environment: string,
): Promise<boolean> {
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(HAS_BACKTEST_RUN_FOR_ENV_SQL, [environment]);
		return rowsOf(res).length > 0;
	});
}

export const LIST_PERSISTED_BACKTEST_RUNS_SQL = `
SELECT
	run_id,
	replay_engine,
	status,
	started_at,
	completed_at,
	updated_at,
	duration_seconds,
	total_markets,
	settled_markets,
	arm_count,
	error_code,
	commit_sha,
	manifest_sha256,
	patch_sha256,
	hypothesis,
	boot_id,
	env_prefix,
	best_settled_net_usdc,
	best_m60_cents,
	arms_summary
FROM poly_backtest_runs
WHERE environment = $1::text
ORDER BY started_at DESC, run_id DESC
LIMIT $2::integer
`;

export const GET_PERSISTED_BACKTEST_RUN_SQL = `
SELECT
	run_id,
	replay_engine,
	status,
	started_at,
	completed_at,
	updated_at,
	duration_seconds,
	total_markets,
	settled_markets,
	arm_count,
	error_code,
	commit_sha,
	manifest_sha256,
	patch_sha256,
	hypothesis,
	boot_id,
	env_prefix,
	best_settled_net_usdc,
	best_m60_cents,
	arms_summary
FROM poly_backtest_runs
WHERE environment = $1::text
  AND run_id = $2::text
LIMIT 1
`;

function isoOrNull(value: unknown): string | null {
	if (value instanceof Date && Number.isFinite(value.getTime())) {
		return value.toISOString();
	}
	if (typeof value === "string" && value.length > 0) {
		const ms = Date.parse(value);
		return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
	}
	return null;
}

function parsePersistedArms(
	raw: unknown,
): BacktestPersistedArmSummary[] | null {
	const parsed =
		typeof raw === "string"
			? (() => {
					try {
						return JSON.parse(raw);
					} catch {
						return null;
					}
				})()
			: raw;
	if (!Array.isArray(parsed)) return null;
	const out: BacktestPersistedArmSummary[] = [];
	for (const item of parsed.slice(0, MAX_ARMS_SUMMARY_COUNT)) {
		const check = BacktestPersistedArmSummarySchema.safeParse(item);
		if (check.success) out.push(check.data);
	}
	return out.length > 0 ? out : null;
}

function mapPersistedRow(
	r: Record<string, unknown>,
): PersistedBacktestRunRow | null {
	const runId = typeof r.run_id === "string" ? r.run_id : null;
	const startedAt = isoOrNull(r.started_at);
	const updatedAt = isoOrNull(r.updated_at) ?? startedAt;
	const replayEngine =
		r.replay_engine === "catalog" || r.replay_engine === "legacy"
			? r.replay_engine
			: null;
	const status =
		r.status === "running" ||
		r.status === "done" ||
		r.status === "failed" ||
		r.status === "stopped"
			? r.status
			: null;
	if (!runId || !startedAt || !updatedAt || !replayEngine || !status) {
		return null;
	}
	return {
		runId,
		replayEngine,
		status,
		startedAt,
		completedAt: isoOrNull(r.completed_at),
		updatedAt,
		durationSeconds: nonNegIntOrNull(
			typeof r.duration_seconds === "number" ? r.duration_seconds : null,
		),
		totalMarkets: nonNegIntOrNull(
			typeof r.total_markets === "number" ? r.total_markets : null,
		),
		settledMarkets: nonNegIntOrNull(
			typeof r.settled_markets === "number" ? r.settled_markets : null,
		),
		armCount: nonNegIntOrNull(
			typeof r.arm_count === "number" ? r.arm_count : null,
		),
		errorCode: boundedTextOrNull(
			typeof r.error_code === "string" ? r.error_code : null,
		),
		commitSha: boundedTextOrNull(
			typeof r.commit_sha === "string" ? r.commit_sha : null,
		),
		manifestSha256: boundedTextOrNull(
			typeof r.manifest_sha256 === "string" ? r.manifest_sha256 : null,
		),
		patchSha256: boundedTextOrNull(
			typeof r.patch_sha256 === "string" ? r.patch_sha256 : null,
		),
		hypothesis: boundedTextOrNull(
			typeof r.hypothesis === "string" ? r.hypothesis : null,
			MAX_HYPOTHESIS_LEN,
		),
		bootId: boundedTextOrNull(typeof r.boot_id === "string" ? r.boot_id : null),
		envPrefix: boundedTextOrNull(
			typeof r.env_prefix === "string" ? r.env_prefix : null,
		),
		bestSettledNetUsdc: finiteOrNull(r.best_settled_net_usdc),
		bestM60Cents: finiteOrNull(r.best_m60_cents),
		armsSummary: parsePersistedArms(r.arms_summary),
	};
}

/** Return up to `limit` (clamped 1..100) newest persisted backtest run summaries. */
export async function listPersistedBacktestRuns(
	sql: Sql,
	params: { readonly environment: string; readonly limit?: number },
): Promise<PersistedBacktestRunRow[]> {
	const rawLimit = params.limit ?? 50;
	const safeLimit = Number.isFinite(rawLimit)
		? Math.max(1, Math.min(Math.trunc(rawLimit), 100))
		: 50;
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(LIST_PERSISTED_BACKTEST_RUNS_SQL, [
			params.environment,
			safeLimit,
		]);
		return rowsOf(res)
			.map(mapPersistedRow)
			.filter((r): r is PersistedBacktestRunRow => r !== null);
	});
}

/** Return one persisted backtest run summary by `(environment, runId)`, or `null`. */
export async function getPersistedBacktestRun(
	sql: Sql,
	params: { readonly environment: string; readonly runId: string },
): Promise<PersistedBacktestRunRow | null> {
	return sql.begin(async (tx) => {
		await tx.unsafe("SET LOCAL statement_timeout = '2s'");
		const res = await tx.unsafe(GET_PERSISTED_BACKTEST_RUN_SQL, [
			params.environment,
			params.runId,
		]);
		const first = rowsOf(res)[0];
		return first ? mapPersistedRow(first) : null;
	});
}
