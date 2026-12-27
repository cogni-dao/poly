// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/backtest-calibration-service`
 * Purpose: Server-side live-vs-backtest accuracy calibration orchestration
 *   (`POST /api/v1/poly/backtest/calibrations`, task.1791071375).
 * Scope: Reads completed unpatched hosted backtest runs via `SandboxBacktestCapability`,
 *   fetches unfiltered public Polymarket Data API v2 `/v2/activity` via `boundedFetch`,
 *   computes metrics using `@features/backtest/calibration-math`, and builds a validated
 *   `BacktestCalibrationInput`. Zero DB access (callers run short 2s DB txs separately
 *   to respect `SHARED_TIER_SERVICE_POOL_MAX = 1`).
 * Invariants:
 *   - HARDCODED_DATA_API_ORIGIN: zero SSRF; only `https://data-api.polymarket.com/v2/activity`.
 *   - UNFILTERED_ACTIVITY_FETCH: omits `type` and sets `exclude_deposits_withdrawals=false`
 *     so `SPLIT`/`MERGE`/`CONVERSION` and unknown types fail closed (`422`) after exact
 *     UTC `[startSec, endSec)` filtering (never masked by upstream filtering or widened
 *     `floor`/`ceil` query edge rounding).
 *   - FAIL_CLOSED_PROVENANCE: rejects patched runs, algorithm mismatches, unavailable
 *     manifests/markets, truncation, overlapping pages, cursor cycles, and invalid payloads.
 *   - STABLE_POLICY_HASH: `policyHash` excludes per-run `manifestSha256` (recorded separately
 *     in `plannerDigest`, distinct from `poly_algorithm_observations.planner_digest`).
 *   - CANCEL_NON_OK_BODY: cancels `res.body` on `!res.ok` (compensating for `boundedFetch`
 *     returning raw non-OK responses).
 * Links: app/src/features/backtest/calibration-contract.ts,
 *   app/src/features/backtest/calibration-math.ts,
 *   app/src/bootstrap/capabilities/sandbox-backtest.ts
 * @public
 */

import {
	type PolymarketActivityV2,
	PolymarketActivityV2ResponseSchema,
} from "@cogni/poly-market-provider/adapters/polymarket";
import {
	type BacktestCalibrationComputeRequest,
	type BacktestCalibrationInput,
	BacktestCalibrationInputSchema,
	computeCalibrationPolicyHash,
	deriveDefaultCohortId,
	deriveDeterministicCalibrationId,
} from "@/features/backtest/calibration-contract";
import {
	computeBacktestAccuracyMetrics,
	type LiveRewardActivityRow,
	type LiveTradeActivityRow,
} from "@/features/backtest/calibration-math";
import type { SandboxBacktestCapability } from "./sandbox-backtest";
import { boundedFetch } from "./wallet-pnl-calculator";

export const DATA_API_V2_ACTIVITY_URL =
	"https://data-api.polymarket.com/v2/activity";
export const CALIBRATION_DATA_API_PAGE_LIMIT = 1_000;
export const CALIBRATION_DATA_API_MAX_PAGES = 10;
export const CALIBRATION_DATA_API_MAX_ROWS = 10_000;
export const CALIBRATION_DATA_API_MAX_CURSOR_LEN = 4_096;
export const CALIBRATION_DATA_API_PER_CALL_TIMEOUT_MS = 8_000;
export const CALIBRATION_DATA_API_TOTAL_TIMEOUT_MS = 25_000;
export const CALIBRATION_DATA_API_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/**
 * Only these named non-production environments may store calibration rows for
 * wallets not registered in `poly_wallet_connections` JOIN `poly_algorithm_controls`
 * (always stamped `stalePolicy: true`). `production`, `"unknown"`, `"local"`, and
 * any other value fail closed with `422 wallet_not_registered`.
 */
export const NON_PROD_UNVERIFIED_WALLET_ENVS: ReadonlySet<string> = new Set([
	"candidate-a",
	"preview",
	"development",
	"test",
]);

export function isUnverifiedWalletAllowedEnv(environment: string): boolean {
	return NON_PROD_UNVERIFIED_WALLET_ENVS.has(environment);
}

const COMMIT_SHA_RE = /^[a-f0-9]{40}$/;
const TOKEN_ID_RE = /^[0-9]+$/;
const DISALLOWED_ACTIVITY_TYPES = new Set(["SPLIT", "MERGE", "CONVERSION"]);
const IGNORED_ACTIVITY_TYPES = new Set([
	"REDEEM",
	"MAKER_REBATE",
	"DEPOSIT",
	"WITHDRAWAL",
]);

export type CalibrationServiceError = {
	readonly ok: false;
	readonly status: 404 | 409 | 422 | 502 | 503 | 504;
	readonly error: string;
	readonly message: string;
};

export type FetchLiveActivityResult =
	| {
			readonly ok: true;
			readonly rows: readonly PolymarketActivityV2[];
			readonly pages: number;
	  }
	| CalibrationServiceError;

export type ComputeBacktestCalibrationResult =
	| {
			readonly ok: true;
			readonly input: BacktestCalibrationInput;
			readonly patched: false;
	  }
	| CalibrationServiceError;

function isTimeoutOrAbortError(err: unknown): boolean {
	if (typeof err !== "object" || err === null) return false;
	const name = (err as { name?: unknown }).name;
	return name === "TimeoutError" || name === "AbortError";
}

function normalizeOptionalString(
	value: string | null | undefined,
): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function normalizeCommitSha(value: string | null | undefined): string | null {
	const trimmed = normalizeOptionalString(value)?.toLowerCase() ?? null;
	return trimmed && COMMIT_SHA_RE.test(trimmed) ? trimmed : null;
}

export async function fetchLiveActivityUnfiltered(params: {
	readonly wallet: string;
	readonly startSec: number;
	readonly endSec: number;
	readonly fetchImpl?: typeof fetch;
	readonly signal?: AbortSignal;
	readonly nowMs?: () => number;
	readonly maxPages?: number;
	readonly maxRows?: number;
	readonly pageLimit?: number;
	readonly perCallTimeoutMs?: number;
	readonly totalTimeoutMs?: number;
	readonly maxResponseBytes?: number;
}): Promise<FetchLiveActivityResult> {
	const walletLower = params.wallet.trim().toLowerCase();
	const queryStart = Math.max(0, Math.floor(params.startSec));
	const queryEnd = Math.max(queryStart, Math.ceil(params.endSec));
	const maxPages = params.maxPages ?? CALIBRATION_DATA_API_MAX_PAGES;
	const maxRows = params.maxRows ?? CALIBRATION_DATA_API_MAX_ROWS;
	const pageLimit = params.pageLimit ?? CALIBRATION_DATA_API_PAGE_LIMIT;
	const perCallTimeoutMs =
		params.perCallTimeoutMs ?? CALIBRATION_DATA_API_PER_CALL_TIMEOUT_MS;
	const totalTimeoutMs =
		params.totalTimeoutMs ?? CALIBRATION_DATA_API_TOTAL_TIMEOUT_MS;
	const maxResponseBytes =
		params.maxResponseBytes ?? CALIBRATION_DATA_API_MAX_RESPONSE_BYTES;
	const nowMs = params.nowMs ?? (() => Date.now());
	const safeFetch = boundedFetch(params.fetchImpl ?? fetch, maxResponseBytes);

	const totalDeadlineMs = nowMs() + totalTimeoutMs;
	const collected: PolymarketActivityV2[] = [];
	const priorPages = new Set<string>();
	const seenCursors = new Set<string>();
	let cursor: string | null = null;
	let totalScanned = 0;

	for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
		if (params.signal?.aborted) {
			return {
				ok: false,
				status: 504,
				error: "live_activity_timeout",
				message: "Polymarket activity request aborted",
			};
		}
		const remainingMs = totalDeadlineMs - nowMs();
		if (remainingMs <= 0) {
			return {
				ok: false,
				status: 504,
				error: "live_activity_timeout",
				message: "Polymarket activity fetch exceeded total deadline",
			};
		}
		const timeoutSignal = AbortSignal.timeout(
			Math.max(1, Math.floor(Math.min(perCallTimeoutMs, remainingMs))),
		);
		const callSignal = params.signal
			? AbortSignal.any([params.signal, timeoutSignal])
			: timeoutSignal;

		const url = new URL(DATA_API_V2_ACTIVITY_URL);
		url.searchParams.set("user", walletLower);
		url.searchParams.set("start", String(queryStart));
		url.searchParams.set("end", String(queryEnd));
		url.searchParams.set("limit", String(pageLimit));
		url.searchParams.set("exclude_deposits_withdrawals", "false");
		if (cursor !== null) {
			url.searchParams.set("cursor", cursor);
		}

		let rawBody: unknown;
		try {
			const res = await safeFetch(url.toString(), {
				headers: { accept: "application/json" },
				signal: callSignal,
			});
			if (!res.ok) {
				await res.body?.cancel().catch(() => undefined);
				return {
					ok: false,
					status: 502,
					error: "live_activity_upstream_error",
					message: `Polymarket Data API v2 returned HTTP ${res.status}`,
				};
			}
			rawBody = (await res.json()) as unknown;
		} catch (err) {
			if (params.signal?.aborted || isTimeoutOrAbortError(err)) {
				return {
					ok: false,
					status: 504,
					error: "live_activity_timeout",
					message: "Polymarket Data API v2 request timed out",
				};
			}
			return {
				ok: false,
				status: 502,
				error: "live_activity_upstream_error",
				message: "Polymarket Data API v2 request failed",
			};
		}

		const parsed = PolymarketActivityV2ResponseSchema.safeParse(rawBody);
		if (!parsed.success) {
			return {
				ok: false,
				status: 502,
				error: "live_activity_invalid_payload",
				message: "Polymarket Data API v2 payload failed schema validation",
			};
		}
		const page = parsed.data;
		const batchSerialized: string[] = [];
		for (const row of page.data) {
			if (row.proxy_wallet.trim().toLowerCase() !== walletLower) {
				return {
					ok: false,
					status: 502,
					error: "live_activity_invalid_payload",
					message: "Polymarket Data API v2 row wallet mismatch",
				};
			}
			const serialized = JSON.stringify(row);
			if (priorPages.has(serialized)) {
				return {
					ok: false,
					status: 502,
					error: "live_activity_overlapping_pages",
					message: "Polymarket Data API v2 returned overlapping pages",
				};
			}
			batchSerialized.push(serialized);
		}
		for (const serialized of batchSerialized) {
			priorPages.add(serialized);
		}

		const { has_more: hasMore, next_cursor: nextCursor } = page.pagination;
		if (page.data.length === 0 && hasMore) {
			return {
				ok: false,
				status: 502,
				error: "live_activity_invalid_pagination",
				message:
					"Polymarket Data API v2 returned empty page with has_more=true",
			};
		}

		totalScanned += page.data.length;
		if (totalScanned > maxRows) {
			return {
				ok: false,
				status: 422,
				error: "live_activity_truncated",
				message: `Polymarket activity exceeded MAX_ROWS=${maxRows}`,
			};
		}
		collected.push(...page.data);

		if (!hasMore && nextCursor === null) {
			return { ok: true, rows: collected, pages: pageIdx + 1 };
		}
		if (
			nextCursor === null ||
			nextCursor.length > CALIBRATION_DATA_API_MAX_CURSOR_LEN
		) {
			return {
				ok: false,
				status: 502,
				error: "live_activity_invalid_payload",
				message: "Polymarket Data API v2 returned invalid pagination cursor",
			};
		}
		if (seenCursors.has(nextCursor)) {
			return {
				ok: false,
				status: 502,
				error: "live_activity_cursor_cycle",
				message: "Polymarket Data API v2 returned a cyclic pagination cursor",
			};
		}
		if (pageIdx + 1 >= maxPages) {
			return {
				ok: false,
				status: 422,
				error: "live_activity_truncated",
				message: `Polymarket activity hit MAX_PAGES=${maxPages} with has_more=true`,
			};
		}
		seenCursors.add(nextCursor);
		cursor = nextCursor;
	}

	return {
		ok: false,
		status: 422,
		error: "live_activity_truncated",
		message: `Polymarket activity hit MAX_PAGES=${maxPages} with has_more=true`,
	};
}

export async function computeBacktestCalibration(params: {
	readonly request: BacktestCalibrationComputeRequest;
	readonly capability: Pick<SandboxBacktestCapability, "getRunStatus">;
	readonly stalePolicy: boolean;
	readonly calibrationId?: string;
	readonly fetchImpl?: typeof fetch;
	readonly signal?: AbortSignal;
	readonly now?: () => Date;
	readonly nowMs?: () => number;
	readonly dataApiBounds?: {
		readonly maxPages?: number;
		readonly maxRows?: number;
		readonly pageLimit?: number;
		readonly perCallTimeoutMs?: number;
		readonly totalTimeoutMs?: number;
		readonly maxResponseBytes?: number;
	};
}): Promise<ComputeBacktestCalibrationResult> {
	const req = params.request;
	const now = params.now ?? (() => new Date());
	const walletLower = req.wallet.trim().toLowerCase();
	const startMs = Date.parse(req.windowStart);
	const endMs = Date.parse(req.windowEnd);
	const startSec = startMs / 1_000;
	const endSec = endMs / 1_000;

	const runStatus = await params.capability.getRunStatus(req.backtestRunId, {
		includeMarkets: true,
		includeFills: false,
	});
	if (!runStatus.ok) {
		return {
			ok: false,
			status: runStatus.status,
			error: runStatus.error,
			message: runStatus.message,
		};
	}

	const run = runStatus.data;
	if (run.status !== "done") {
		return {
			ok: false,
			status: 409,
			error: "run_not_done",
			message: `backtest ${req.backtestRunId} is ${run.status}, expected done`,
		};
	}
	const manifest = run.manifest;
	if (!manifest) {
		return {
			ok: false,
			status: 422,
			error: "run_manifest_unavailable",
			message: `backtest ${req.backtestRunId} manifest is unavailable`,
		};
	}
	const summary = run.summary;
	if (
		manifest.patchSha256 ||
		manifest.patchedFiles.length > 0 ||
		summary?.patchSha256 ||
		(summary?.patchedFiles?.length ?? 0) > 0
	) {
		return {
			ok: false,
			status: 422,
			error: "patched_run_not_calibratable",
			message: "candidatePatch backtest runs cannot be calibrated",
		};
	}
	if (
		(manifest.algorithmId !== undefined &&
			manifest.algorithmId !== req.algorithmId) ||
		(manifest.algorithmId === undefined &&
			req.algorithmId === "poly.rewards-maker")
	) {
		return {
			ok: false,
			status: 422,
			error: "algorithm_mismatch",
			message: `backtest algorithm does not match ${req.algorithmId}`,
		};
	}
	if (summary?.catalogDetailStatus !== "included") {
		return {
			ok: false,
			status: 422,
			error: "run_markets_unavailable",
			message: `backtest ${req.backtestRunId} catalog market details are unavailable`,
		};
	}
	const arms = summary?.catalogArms;
	if (!arms || req.armIndex < 0 || req.armIndex >= arms.length) {
		return {
			ok: false,
			status: 422,
			error: "run_markets_unavailable",
			message: `backtest arm[${req.armIndex}] is out of bounds`,
		};
	}
	const arm = arms[req.armIndex];
	if (!arm || !Array.isArray(arm.markets)) {
		return {
			ok: false,
			status: 422,
			error: "run_markets_unavailable",
			message: `backtest arm[${req.armIndex}] markets are unavailable`,
		};
	}

	const activityRes = await fetchLiveActivityUnfiltered({
		wallet: walletLower,
		startSec,
		endSec,
		...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
		...(params.signal ? { signal: params.signal } : {}),
		...(params.nowMs ? { nowMs: params.nowMs } : {}),
		...params.dataApiBounds,
	});
	if (!activityRes.ok) return activityRes;

	const liveActivities: LiveTradeActivityRow[] = [];
	const liveRewards: LiveRewardActivityRow[] = [];
	for (const row of activityRes.rows) {
		// Filter to exact UTC [startSec, endSec) BEFORE type checks so floor/ceil
		// edge widening on the upstream query never causes false 422 rejections.
		if (row.timestamp < startSec || row.timestamp >= endSec) continue;
		const typ = row.type.trim().toUpperCase();
		if (DISALLOWED_ACTIVITY_TYPES.has(typ)) {
			return {
				ok: false,
				status: 422,
				error: "unsupported_live_activity_type",
				message: `unsupported live activity type ${typ} in calibration window`,
			};
		}
		if (IGNORED_ACTIVITY_TYPES.has(typ)) {
			continue;
		}
		if (typ === "TRADE") {
			const conditionId = row.condition_id.trim();
			const tokenId = typeof row.token_id === "string" ? row.token_id : "";
			if (
				!conditionId ||
				(row.side !== "BUY" && row.side !== "SELL") ||
				!TOKEN_ID_RE.test(tokenId)
			) {
				return {
					ok: false,
					status: 502,
					error: "live_activity_invalid_payload",
					message: "Polymarket TRADE row missing required identity fields",
				};
			}
			liveActivities.push({
				type: typ,
				condition_id: conditionId,
				token_id: tokenId,
				side: row.side,
				size: row.size,
				usdc_size: row.usdc_size,
				timestamp: row.timestamp,
			});
			continue;
		}
		if (typ === "REWARD") {
			if (req.includeRewardsWindow) {
				liveRewards.push({
					type: typ,
					usdc_size: row.usdc_size,
					timestamp: row.timestamp,
				});
			}
			continue;
		}
		return {
			ok: false,
			status: 422,
			error: "unsupported_live_activity_type",
			message: `unsupported live activity type ${typ} in calibration window`,
		};
	}

	const metrics = computeBacktestAccuracyMetrics({
		algorithmId: req.algorithmId,
		windowStart: req.windowStart,
		windowEnd: req.windowEnd,
		backtestMarkets: arm.markets,
		liveActivities,
		liveRewards,
		modeledRewardsUsdc: arm.modeledRewardsUsdc ?? null,
		includeRewardsWindow: req.includeRewardsWindow,
	});

	const commitSha =
		normalizeCommitSha(run.commitSha) ??
		normalizeCommitSha(summary.commitSha) ??
		normalizeCommitSha(manifest.commitSha);
	const armSpec = normalizeOptionalString(arm.spec);
	const armHash = normalizeOptionalString(arm.hash);
	const policyHash = computeCalibrationPolicyHash({
		algorithmId: req.algorithmId,
		armHash,
		armSpec,
		commitSha,
	});
	// Per-run manifest digest (distinct from poly_algorithm_observations.planner_digest).
	const plannerDigest = `sha256:${manifest.manifestSha256}`;
	const calibrationId =
		params.calibrationId ??
		deriveDeterministicCalibrationId({
			algorithmId: req.algorithmId,
			armIndex: req.armIndex,
			backtestRunId: req.backtestRunId,
			includeRewardsWindow: req.includeRewardsWindow,
			wallet: walletLower,
			windowStart: req.windowStart,
			windowEnd: req.windowEnd,
		});
	const cohortId =
		req.cohortId ??
		deriveDefaultCohortId({
			algorithmId: req.algorithmId,
			windowStart: req.windowStart,
			windowEnd: req.windowEnd,
		});

	const candidateInput = {
		calibrationId,
		algorithmId: req.algorithmId,
		cohortId,
		cohortSha256: metrics.cohortSha256,
		backtestRunId: req.backtestRunId,
		armSpec,
		armHash,
		commitSha,
		policyHash,
		plannerDigest,
		configHash: armHash,
		evaluatedAt: now().toISOString(),
		windowStart: new Date(startMs).toISOString(),
		windowEnd: new Date(endMs).toISOString(),
		overlapMarkets: metrics.overlapMarkets,
		liveSettledMarkets: metrics.liveSettledMarkets,
		liveFills: metrics.liveFills,
		backtestFills: metrics.backtestFills,
		liveCostUsdc: metrics.liveCostUsdc,
		backtestCostUsdc: metrics.backtestCostUsdc,
		liveEdgePct: metrics.liveEdgePct,
		backtestEdgePct: metrics.backtestEdgePct,
		edgeBiasPct: metrics.edgeBiasPct,
		edgeWmaePct: metrics.edgeWmaePct,
		fillRatio: metrics.fillRatio,
		liveRewardsUsdc: metrics.liveRewardsUsdc,
		modeledRewardsUsdc: metrics.modeledRewardsUsdc,
		rewardsRatio: metrics.rewardsRatio,
		stalePolicy: params.stalePolicy,
	};

	const validated = BacktestCalibrationInputSchema.safeParse(candidateInput);
	if (!validated.success) {
		return {
			ok: false,
			status: 422,
			error: "calibration_metrics_invalid",
			message: "computed calibration failed schema validation",
		};
	}
	return { ok: true, input: validated.data, patched: false };
}
