// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/backtest/contract`
 * Purpose: Pure Zod v4 schemas, defaults, output scrubbing, and frame parsers for
 *   the hosted sandbox backtest API (`POST /api/v1/poly/backtest`, `GET /api/v1/poly/backtest/:runId`).
 * Scope: Zero I/O, zero env/DB/bootstrap/adapter imports.
 * Invariants:
 *   - REPLAY_CHOOSES_NEVER_JUDGES: outputs label planner replay as direction-only.
 *   - NO_SECRETS_IN_OUTPUT: scrubBacktestOutput redacts token/key shapes and caps length.
 *   - STRICT_INPUTS: every field entering the sandbox launcher is regex- and range-bounded.
 * Links: scripts/quant/run-sandbox-backtest.sh, app/src/bootstrap/capabilities/sandbox-backtest.ts
 * @public
 */

import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import {
	DevelopmentCountermetricsSchema,
	DevelopmentVerdictSchema,
	EvaluatorRefusalReasonSchema,
} from "./evaluator";

export const MAX_CANDIDATE_PATCH_BYTES = 65_536;
export const LIVE_ORDERS_MAX_B64_CHARS = 1_500_000;
export const LIVE_ORDERS_MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
export const LIVE_ORDERS_MAX_LINES = 30_000;
export const LIVE_ORDERS_MAX_PROFILES = 6;
export const LIVE_ORDERS_MIN_OFFSET_MS = -5_000;
export const LIVE_ORDERS_MAX_OFFSET_MS = 5_000;
const LIVE_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const STRICT_B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export const BacktestLiveLatencyProfileSchema = z
	.object({
		name: z
			.string()
			.regex(
				LIVE_PROFILE_NAME_RE,
				"latency profile name must match ^[a-z0-9][a-z0-9_-]{0,47}$",
			),
		place_offset_ms: z
			.number()
			.int()
			.min(LIVE_ORDERS_MIN_OFFSET_MS)
			.max(LIVE_ORDERS_MAX_OFFSET_MS),
		cancel_offset_ms: z
			.number()
			.int()
			.min(LIVE_ORDERS_MIN_OFFSET_MS)
			.max(LIVE_ORDERS_MAX_OFFSET_MS),
	})
	.strict();

export type BacktestLiveLatencyProfile = z.infer<
	typeof BacktestLiveLatencyProfileSchema
>;

export const DEFAULT_LIVE_LATENCY_PROFILES: readonly BacktestLiveLatencyProfile[] =
	[
		{ name: "raw_ledger", place_offset_ms: 0, cancel_offset_ms: 0 },
		{ name: "paper_zero_latency", place_offset_ms: 0, cancel_offset_ms: -70 },
		{ name: "live_clob_rtt", place_offset_ms: 410, cancel_offset_ms: -35 },
	];

export const BacktestLiveOrdersReplayInputSchema = z
	.object({
		liveOrdersGzipB64: z.string().min(1).max(LIVE_ORDERS_MAX_B64_CHARS),
		replayBalanceUsdc: z
			.number()
			.finite()
			.positive()
			.max(10_000_000)
			.default(100_000),
		dualBounds: z.boolean().default(true),
		latencyProfiles: z
			.array(BacktestLiveLatencyProfileSchema)
			.min(1)
			.max(LIVE_ORDERS_MAX_PROFILES)
			.default(() => DEFAULT_LIVE_LATENCY_PROFILES.map((p) => ({ ...p }))),
	})
	.strict()
	.refine(
		(v) =>
			new Set(v.latencyProfiles.map((p) => p.name)).size ===
			v.latencyProfiles.length,
		{
			message: "latencyProfiles names must be unique",
			path: ["latencyProfiles"],
		},
	);

export type BacktestLiveOrdersReplayInput = z.infer<
	typeof BacktestLiveOrdersReplayInputSchema
>;

export const BacktestLiveOrdersManifestMetaSchema = z.object({
	liveOrdersSha256: z.string().regex(/^[0-9a-f]{64}$/),
	liveOrdersBytes: z.number().int().positive(),
	liveOrdersLineCount: z.number().int().positive().max(LIVE_ORDERS_MAX_LINES),
	replayBalanceUsdc: z.number().finite().positive().max(10_000_000),
	dualBounds: z.boolean(),
	latencyProfiles: z
		.array(BacktestLiveLatencyProfileSchema)
		.min(1)
		.max(LIVE_ORDERS_MAX_PROFILES),
});

export type BacktestLiveOrdersManifestMeta = z.infer<
	typeof BacktestLiveOrdersManifestMetaSchema
>;

export const BacktestLiveReplayCellMetricsSchema = z
	.object({
		profile: z.string(),
		place_offset_ms: z.number().int(),
		cancel_offset_ms: z.number().int(),
		queue_position: z.boolean(),
		total_orders: z.number().int().nonnegative(),
		scored_orders: z.number().int().nonnegative(),
		coverage: z.number().finite(),
		exclusion_breakdown: z.record(z.string(), z.number().int().nonnegative()),
		clamped_cancels: z.number().int().nonnegative(),
		live_filled_orders: z.number().int().nonnegative(),
		live_filled_shares: z.number().finite(),
		replay_filled_orders: z.number().int().nonnegative(),
		replay_filled_shares: z.number().finite(),
		fill_capture_ratio_shares: z.number().finite().nullable(),
		fill_capture_ratio_orders: z.number().finite().nullable(),
		fill_error: z.number().finite().nullable(),
		tp_orders: z.number().int().nonnegative(),
		fn_orders: z.number().int().nonnegative(),
		fp_orders: z.number().int().nonnegative(),
		precision: z.number().finite().nullable(),
		recall: z.number().finite().nullable(),
		opening_leg_price_bias_cents: z.number().finite().nullable(),
		hedge_leg_price_bias_cents: z.number().finite().nullable(),
		overall_price_bias_cents: z.number().finite().nullable(),
		paired_conditions_both: z.number().int().nonnegative(),
		live_pair_cost_cents: z.number().finite().nullable(),
		replay_pair_cost_cents: z.number().finite().nullable(),
		pair_cost_bias_cents: z.number().finite().nullable(),
	})
	.passthrough();

export type BacktestLiveReplayCellMetrics = z.infer<
	typeof BacktestLiveReplayCellMetricsSchema
>;

export const BacktestLiveOrderReplaySummarySchema = z
	.object({
		mode: z.literal("live_orders"),
		live_orders_total: z.number().int().nonnegative(),
		dual_bounds: z.boolean(),
		queue_position: z.boolean(),
		matrix: z.array(BacktestLiveReplayCellMetricsSchema).max(24),
	})
	.passthrough();

export type BacktestLiveOrderReplaySummary = z.infer<
	typeof BacktestLiveOrderReplaySummarySchema
>;

export type LiveOrdersValidationResult =
	| {
			readonly ok: true;
			readonly sha256: string;
			readonly compressedBytes: number;
			readonly decompressedBytes: number;
			readonly lineCount: number;
	  }
	| {
			readonly ok: false;
			readonly error: "invalid_request";
			readonly message: string;
	  };

/** Pure validator for gzipped base64 live-order JSONL payloads before sandbox staging. */
export function validateLiveOrdersGzipB64(
	b64: string,
): LiveOrdersValidationResult {
	if (typeof b64 !== "string" || b64.length === 0) {
		return {
			ok: false,
			error: "invalid_request",
			message: "liveOrdersGzipB64 must not be empty",
		};
	}
	if (b64.length > LIVE_ORDERS_MAX_B64_CHARS) {
		return {
			ok: false,
			error: "invalid_request",
			message: `liveOrdersGzipB64 exceeds ${LIVE_ORDERS_MAX_B64_CHARS} chars`,
		};
	}
	if (b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) {
		return {
			ok: false,
			error: "invalid_request",
			message: "liveOrdersGzipB64 is not valid strict base64",
		};
	}
	const compressed = Buffer.from(b64, "base64");
	if (
		compressed.length < 2 ||
		compressed[0] !== 0x1f ||
		compressed[1] !== 0x8b
	) {
		return {
			ok: false,
			error: "invalid_request",
			message: "liveOrdersGzipB64 is not valid gzip data",
		};
	}
	let raw: Buffer;
	try {
		raw = gunzipSync(compressed, {
			maxOutputLength: LIVE_ORDERS_MAX_DECOMPRESSED_BYTES,
		});
	} catch {
		return {
			ok: false,
			error: "invalid_request",
			message: `liveOrdersGzipB64 failed gzip decompression or exceeded ${LIVE_ORDERS_MAX_DECOMPRESSED_BYTES} bytes`,
		};
	}
	const lines = raw.toString("utf8").split(/\r?\n/);
	let lineCount = 0;
	for (let i = 0; i < lines.length; i += 1) {
		const trimmed = (lines[i] ?? "").trim();
		if (trimmed.length === 0) continue;
		lineCount += 1;
		if (lineCount > LIVE_ORDERS_MAX_LINES) {
			return {
				ok: false,
				error: "invalid_request",
				message: `liveOrdersGzipB64 exceeds ${LIVE_ORDERS_MAX_LINES} lines`,
			};
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			return {
				ok: false,
				error: "invalid_request",
				message: `liveOrdersGzipB64 line ${i + 1} is invalid JSON`,
			};
		}
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed)
		) {
			return {
				ok: false,
				error: "invalid_request",
				message: `liveOrdersGzipB64 line ${i + 1} must be a JSON object`,
			};
		}
		const rec = parsed as Record<string, unknown>;
		if (typeof rec.order_id !== "string" || rec.order_id.trim().length === 0) {
			return {
				ok: false,
				error: "invalid_request",
				message: `liveOrdersGzipB64 line ${i + 1} missing non-empty order_id`,
			};
		}
		if (
			typeof rec.observed_at !== "string" ||
			!Number.isFinite(Date.parse(rec.observed_at))
		) {
			return {
				ok: false,
				error: "invalid_request",
				message: `liveOrdersGzipB64 line ${i + 1} missing valid ISO observed_at`,
			};
		}
	}
	if (lineCount === 0) {
		return {
			ok: false,
			error: "invalid_request",
			message: "liveOrdersGzipB64 contains zero live order records",
		};
	}
	return {
		ok: true,
		sha256: createHash("sha256").update(compressed).digest("hex"),
		compressedBytes: compressed.length,
		decompressedBytes: raw.length,
		lineCount,
	};
}
export const CANDIDATE_PATCH_PREFIX =
	"app/src/features/algorithms/market-maker/";
export const CANDIDATE_PATCH_PREFIXES = [
	"app/src/features/algorithms/market-maker/",
	"app/src/features/algorithms/rewards-maker/",
	"app/src/features/algorithms/metar-lock/",
	"app/src/features/algorithms/selectors/rewards-ranker/",
	"app/src/features/algorithms/selectors/metar-weather-ranker/",
] as const;
const CANDIDATE_PATCH_ALLOWED_DESC = CANDIDATE_PATCH_PREFIXES.join(", ");
const CANDIDATE_PATCH_PATH_RE =
	/^app\/src\/features\/algorithms\/(?:market-maker|rewards-maker|metar-lock|selectors\/rewards-ranker|selectors\/metar-weather-ranker)\/[A-Za-z0-9._/-]+$/;
const DIFF_GIT_RE = /^diff --git a\/(\S+) b\/(\S+)$/;
const HUNK_HEADER_RE =
	/^@@ -([0-9]+)(?:,([0-9]+))? \+([0-9]+)(?:,([0-9]+))? @@/;
const MODE_LINE_RE =
	/^(?:old mode|new mode|new file mode|deleted file mode)\s+([0-9]+)$/;
const INDEX_LINE_RE = /^index [0-9a-f]+\.\.[0-9a-f]+(?: (100644|100755))?$/;
const SIMILARITY_LINE_RE = /^(?:similarity|dissimilarity) index [0-9]+%$/;
const ALLOWED_MODES = new Set(["100644", "100755"]);

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export const DEFAULT_BACKTEST_CONFIG =
	"R,pairSum=0.98,inventoryCapShares=5,maxUnhedgedCostUsd=20,minHalfSpreadCents=1,maxHedgePairSum=0.96";

export const DEFAULT_BACKTEST_VERSUS = [
	`${DEFAULT_BACKTEST_CONFIG},maxFairPrice=0.40`,
	`${DEFAULT_BACKTEST_CONFIG},requoteTicks=4`,
	`${DEFAULT_BACKTEST_CONFIG},velocityPauseCents=20`,
	`${DEFAULT_BACKTEST_CONFIG},hedgeCapBasis=unmatched`,
].join(";");

export const BACKTEST_LAUNCH_SENTINEL = "__POLY_BACKTEST_LAUNCH__";
export const BACKTEST_STATUS_SENTINEL = "__POLY_BACKTEST_STATUS__";
export const BACKTEST_DETAIL_SENTINEL = "__POLY_BACKTEST_DETAIL__";
export const BACKTEST_LIST_SENTINEL = "__POLY_BACKTEST_LIST__";
export const BACKTEST_STOP_SENTINEL = "__POLY_BACKTEST_STOP__";
export const MAX_OUTPUT_TAIL_CHARS = 4096;
const SHA256_RE = /^[0-9a-f]{64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

const ENV_PREFIX_RE = /^[A-Za-z0-9._-]+\/$/;
const BOOT_ID_RE = /^[A-Za-z0-9._-]*$/;
const DATASET_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CONFIG_SPEC_RE = /^[A-Za-z0-9.,=_;-]*$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const BacktestRunIdSchema = z
	.string()
	.trim()
	.toLowerCase()
	.regex(UUID_RE, "runId must be a UUID");

export const BacktestLossTermSchema = z.enum([
	"half_spread",
	"incentives",
	"adverse_markout",
	"unmatched_variance",
	"execution_fidelity",
]);

export const BacktestChangedComponentSchema = z.enum([
	"algorithm",
	"selector",
	"guard",
	"config_only",
]);

export const BacktestTrialInputSchema = z
	.object({
		idempotencyKey: z
			.string()
			.regex(IDEMPOTENCY_KEY_RE, "idempotencyKey has invalid characters")
			.optional(),
		parentTrialId: BacktestRunIdSchema.optional(),
		hypothesis: z.string().trim().min(1).max(512).optional(),
		lossTerm: BacktestLossTermSchema.optional(),
		changedComponent: BacktestChangedComponentSchema.optional(),
	})
	.strict();

export type BacktestTrialInput = z.infer<typeof BacktestTrialInputSchema>;

export const BacktestAlgorithmIdSchema = z.enum([
	"poly.market-maker.two-sided",
	"poly.rewards-maker",
	"poly.metar-lock",
]);

export type BacktestAlgorithmId = z.infer<typeof BacktestAlgorithmIdSchema>;

export const DEFAULT_REWARDS_MAKER_BACKTEST_CONFIG = "DEFAULT";
export const DEFAULT_METAR_LOCK_BACKTEST_CONFIG = "DEFAULT";

export const BacktestReplayEngineSchema = z.enum(["legacy", "catalog"]);

export type BacktestReplayEngine = z.infer<typeof BacktestReplayEngineSchema>;

export const BacktestBootContinuityModeSchema = z.enum(["reset", "stitched"]);

export type BacktestBootContinuityMode = z.infer<
	typeof BacktestBootContinuityModeSchema
>;

export const BacktestDatasetSplitSchema = z.enum([
	"dev",
	"val",
	"lockbox",
	"all",
]);

export type BacktestDatasetSplit = z.infer<typeof BacktestDatasetSplitSchema>;

export const BacktestCatalogHealthSchema = z.object({
	bootChanges: z.number().int().nonnegative(),
	tapeGaps: z.number().int().nonnegative(),
	feedGapUnknownEvents: z.number().int().nonnegative(),
	readErrors: z.number().int().nonnegative(),
	instrumentUpdates: z.number().int().nonnegative(),
	bookResets: z.number().int().nonnegative(),
	stateLostEvents: z.number().int().nonnegative(),
	accountFaults: z.number().int().nonnegative(),
	placeRefused: z.number().int().nonnegative(),
	freeBalanceRejects: z
		.number()
		.int()
		.nonnegative()
		.max(Number.MAX_SAFE_INTEGER)
		.optional(),
	bootHandoffsSeamless: z
		.number()
		.int()
		.nonnegative()
		.max(Number.MAX_SAFE_INTEGER)
		.optional(),
	bootHandoffsGapped: z
		.number()
		.int()
		.nonnegative()
		.max(Number.MAX_SAFE_INTEGER)
		.optional(),
	bootGapCanceledOrders: z
		.number()
		.int()
		.nonnegative()
		.max(Number.MAX_SAFE_INTEGER)
		.optional(),
	placeRefusedByReason: z
		.record(z.string(), z.number().int().nonnegative())
		.optional(),
	gammaRefreshOk: z.boolean().nullable().optional(),
	gammaRefreshErrors: z
		.number()
		.int()
		.nonnegative()
		.max(Number.MAX_SAFE_INTEGER)
		.optional(),
});

export type BacktestCatalogHealth = z.infer<typeof BacktestCatalogHealthSchema>;

export const BacktestStartInputSchema = z
	.object({
		envPrefix: z
			.string()
			.regex(ENV_PREFIX_RE, "envPrefix must look like preview/")
			.refine(
				(v) => v !== "./" && !v.includes(".."),
				"envPrefix must not be './' or contain '..'",
			)
			.default("preview/"),
		bootId: z
			.string()
			.regex(BOOT_ID_RE, "bootId contains invalid characters")
			.refine(
				(v) => v !== "." && !v.includes(".."),
				"bootId must not be '.' or contain '..'",
			)
			.default(""),
		sinceHours: z.number().int().min(0).max(720).default(24),
		maxRoots: z.number().int().min(1).max(200).default(200),
		config: z
			.string()
			.min(1)
			.max(512)
			.regex(CONFIG_SPEC_RE, "config contains disallowed characters")
			.optional(),
		versus: z
			.string()
			.max(2048)
			.regex(CONFIG_SPEC_RE, "versus contains disallowed characters")
			.optional(),
		algorithmId: BacktestAlgorithmIdSchema.optional(),
		heapMb: z.number().int().min(512).max(2560).default(2048),
		waveMb: z.number().int().min(64).max(1024).default(768),
		cycleMs: z.number().int().min(1000).max(60000).default(5000),
		startingBalanceUsdc: z.number().int().min(100).max(10_000_000).optional(),
		replayEngine: BacktestReplayEngineSchema.default("catalog"),
		bootContinuityMode: BacktestBootContinuityModeSchema.optional(),
		skipParity: z.boolean().default(false),
		forceParity: z.boolean().default(false),
		candidatePatch: z.string().min(1).max(MAX_CANDIDATE_PATCH_BYTES).optional(),
		commitSha: z
			.string()
			.regex(COMMIT_SHA_RE, "commitSha must be a 40-char lowercase hex SHA")
			.optional(),
		datasetId: z
			.string()
			.regex(DATASET_ID_RE, "datasetId must match ^[a-z0-9][a-z0-9-]{0,63}$")
			.optional(),
		split: BacktestDatasetSplitSchema.optional(),
		confirmLockbox: z.boolean().optional(),
		liveOrdersReplay: BacktestLiveOrdersReplayInputSchema.optional(),
		trial: BacktestTrialInputSchema.optional(),
	})
	.strict()
	.refine(
		(v) =>
			v.liveOrdersReplay === undefined ||
			(v.candidatePatch === undefined && v.datasetId === undefined),
		{
			message:
				"liveOrdersReplay cannot be combined with candidatePatch or datasetId",
			path: ["liveOrdersReplay"],
		},
	)
	.refine((v) => !(v.skipParity && v.forceParity), {
		message: "skipParity and forceParity cannot both be true",
		path: ["forceParity"],
	})
	.refine(
		(v) =>
			v.datasetId !== undefined ||
			(v.split === undefined && v.confirmLockbox === undefined),
		{
			message: "split and confirmLockbox require datasetId",
			path: ["datasetId"],
		},
	)
	.refine((v) => v.replayEngine === "catalog", {
		message: "hosted legacy replayEngine is retired; use 'catalog'",
		path: ["replayEngine"],
	})
	.refine(
		(v) => {
			if (v.datasetId === undefined) return true;
			const effSplit = v.split ?? "dev";
			if (effSplit === "lockbox" || effSplit === "all") {
				return v.confirmLockbox === true;
			}
			return true;
		},
		{
			message: "confirmLockbox=true is required for split='lockbox' or 'all'",
			path: ["confirmLockbox"],
		},
	)
	.transform((v) => {
		const isRewards = v.algorithmId === "poly.rewards-maker";
		const isMetarLock = v.algorithmId === "poly.metar-lock";
		return {
			...v,
			config:
				v.config ??
				(isRewards
					? DEFAULT_REWARDS_MAKER_BACKTEST_CONFIG
					: isMetarLock
						? DEFAULT_METAR_LOCK_BACKTEST_CONFIG
						: DEFAULT_BACKTEST_CONFIG),
			versus:
				v.versus ?? (isRewards || isMetarLock ? "" : DEFAULT_BACKTEST_VERSUS),
		};
	});

export type BacktestStartInput = z.infer<typeof BacktestStartInputSchema>;

export const BacktestErrorCodeSchema = z.enum([
	"sandbox_unavailable",
	"tape_credentials_missing",
	"backtest_already_running",
	"idempotency_conflict",
	"sandbox_request_failed",
	"not_found",
	"process_lost",
	"bootstrap_failed",
	"invalid_request",
	"tape_list_failed",
	"tape_sync_failed",
	"no_tape_roots",
	"tape_budget_exceeded",
	"disk_headroom_low",
	"convert_failed",
	"wave_stalled",
	"replay_failed",
	"patch_outside_allowlist",
	"patch_apply_failed",
	"unsupported_candidate",
	"unexpected_exit",
]);

export type BacktestErrorCode = z.infer<typeof BacktestErrorCodeSchema>;

export const BacktestRunStateSchema = z.enum([
	"running",
	"done",
	"failed",
	"stopped",
]);

export type BacktestRunState = z.infer<typeof BacktestRunStateSchema>;

export const BacktestManifestBodySchema = z.object({
	schemaVersion: z.literal(1),
	requestDigest: z.string().regex(SHA256_RE),
	runId: BacktestRunIdSchema,
	createdAt: z.string(),
	commitSha: z.string().nullable(),
	patchSha256: z.string().nullable(),
	patchedFiles: z.array(z.string()),
	config: z.string(),
	versus: z.string(),
	envPrefix: z.string(),
	bootId: z.string(),
	sinceHours: z.number().int(),
	maxRoots: z.number().int(),
	heapMb: z.number().int(),
	waveMb: z.number().int(),
	cycleMs: z.number().int().default(5000),
	startingBalanceUsdc: z.number().int().min(100).max(10_000_000).optional(),
	algorithmId: BacktestAlgorithmIdSchema.optional(),
	replayEngine: BacktestReplayEngineSchema.default("legacy"),
	bootContinuityMode: BacktestBootContinuityModeSchema.optional(),
	skipParity: z.boolean(),
	forceParity: z.boolean(),
	datasetId: z.string().regex(DATASET_ID_RE).nullable().optional(),
	datasetSplit: BacktestDatasetSplitSchema.nullable().optional(),
	datasetManifestSha256: z.string().regex(SHA256_RE).nullable().optional(),
	liveOrdersReplay: BacktestLiveOrdersManifestMetaSchema.optional(),
	trial: BacktestTrialInputSchema.nullable(),
});

export const BacktestManifestSchema = BacktestManifestBodySchema.extend({
	manifestSha256: z.string().regex(SHA256_RE),
});

export type BacktestManifest = z.infer<typeof BacktestManifestSchema>;

export const BacktestStartResponseSchema = z.object({
	runId: BacktestRunIdSchema,
	status: BacktestRunStateSchema,
	phase: z.string(),
	startedAt: z.string(),
	envPrefix: z.string(),
	sinceHours: z.number().int(),
	commitSha: z.string().nullable(),
	patchSha256: z.string().nullable().optional(),
	manifestSha256: z.string().nullable().optional(),
	deduplicated: z.boolean().optional(),
});

export type BacktestStartResponse = z.infer<typeof BacktestStartResponseSchema>;

export const BacktestRootSummarySchema = z.object({
	root: z.string(),
	objects: z.number().int().nonnegative(),
	bytes: z.number().int().nonnegative(),
	newest: z.string(),
});

const FORBIDDEN_REASON_KEYS = new Set([
	"__proto__",
	"constructor",
	"prototype",
]);

export const BacktestCatalogHeldLegSchema = z.object({
	tokenId: z.string().max(256),
	outcome: z.string().max(256),
	shares: z.number().finite(),
	costUsdc: z.number().finite(),
});

export type BacktestCatalogHeldLeg = z.infer<
	typeof BacktestCatalogHeldLegSchema
>;

export const BacktestCatalogMarketRowSchema = z.object({
	conditionId: z.string().max(256),
	eventSlug: z.string().max(256),
	slug: z.string().max(256),
	sport: z.string().max(256).nullable(),
	marketType: z.string().max(256).nullable(),
	negRisk: z.boolean(),
	volumeUsd: z.number().finite().nullable(),
	liquidityUsd: z.number().finite().nullable(),
	settled: z.boolean(),
	winnerTokenId: z.string().max(256).nullable(),
	fills: z.number().int().nonnegative(),
	costUsdc: z.number().finite(),
	valueUsdc: z.number().finite().nullable(),
	netUsdc: z.number().finite().nullable(),
	feesUsdc: z.number().finite(),
	makerRebateUsdc: z.number().finite(),
	held: z.array(BacktestCatalogHeldLegSchema).max(2),
	markout60sMeanCents: z.number().finite().nullable(),
	markout300sMeanCents: z.number().finite().nullable(),
});

export type BacktestCatalogMarketRow = z.infer<
	typeof BacktestCatalogMarketRowSchema
>;

export const BacktestCatalogEventNetSchema = z.object({
	eventSlug: z.string().max(256),
	net: z.number().finite().nullable(),
	settledMarkets: z.number().int().nonnegative(),
	markets: z.number().int().nonnegative(),
	fills: z.number().int().nonnegative(),
});

export type BacktestCatalogEventNet = z.infer<
	typeof BacktestCatalogEventNetSchema
>;

export const BacktestCatalogFillRowSchema = z.object({
	t: z.number().int().nonnegative(),
	conditionId: z.string().max(256),
	tokenId: z.string().max(256),
	price: z.number().finite(),
	shares: z.number().finite(),
	markout60sCents: z.number().finite().nullable(),
	markout300sCents: z.number().finite().nullable(),
});

export type BacktestCatalogFillRow = z.infer<
	typeof BacktestCatalogFillRowSchema
>;

export const BacktestCatalogDetailPayloadSchema = z.object({
	schemaVersion: z.literal(1),
	arms: z
		.array(
			z.object({
				spec: z.string().max(2048),
				hash: z.string().max(128),
				eventNets: z.array(BacktestCatalogEventNetSchema).max(2000),
				markets: z.array(BacktestCatalogMarketRowSchema).max(2000),
			}),
		)
		.max(20),
});

export const BacktestCatalogFillsPayloadSchema = z.object({
	schemaVersion: z.literal(1),
	arms: z
		.array(
			z.object({
				spec: z.string().max(2048),
				hash: z.string().max(128),
				fills: z.array(BacktestCatalogFillRowSchema).max(10_000),
			}),
		)
		.max(20),
});

export const BacktestCatalogArtifactStatusSchema = z.enum([
	"included",
	"omitted",
	"unavailable",
]);

export type BacktestCatalogArtifactStatus = z.infer<
	typeof BacktestCatalogArtifactStatusSchema
>;

export const BacktestDeflatedSharpeSchema = z.object({
	dsr: z.number().finite().min(0).max(1).nullable(),
	sr: z.number().finite().nullable(),
	sr0: z.number().finite().nullable(),
	skew: z.number().finite().nullable(),
	kurt: z.number().finite().nullable(),
});

export type BacktestDeflatedSharpe = z.infer<
	typeof BacktestDeflatedSharpeSchema
>;

export const BacktestCscvPboSchema = z.object({
	pbo: z.number().finite().min(0).max(1).nullable(),
	nBlocks: z
		.number()
		.int()
		.min(4)
		.max(16)
		.refine((n) => n % 2 === 0, { message: "nBlocks must be even" }),
	nCombos: z.number().int().nonnegative(),
	nStrategies: z.number().int().nonnegative(),
	medianOosLogit: z.number().finite().nullable(),
});

export type BacktestCscvPbo = z.infer<typeof BacktestCscvPboSchema>;

export const BacktestFiveTermMarkoutCentsSchema = z.object({
	n: z.number().int().positive(),
	t1HalfSpreadCents: z.number().finite(),
	t2IncentivesCents: z.number().finite(),
	t3InstantToxicityCents: z.number().finite(),
	t4MacroDriftCents: z.number().finite(),
	t5FeesSlipCents: z.number().finite(),
	m60Cents: z.number().finite(),
	netPerShareCents: z.number().finite(),
	maxIdentityErrorCents: z.number().finite().nonnegative(),
});

export type BacktestFiveTermMarkoutCents = z.infer<
	typeof BacktestFiveTermMarkoutCentsSchema
>;

export const BacktestQuantMetricsSchema = z.object({
	eventCount: z.number().int().nonnegative(),
	orderUsed: z.enum(["settled_at_ms", "event_key"]),
	sharpePerEvent: z.number().finite().nullable(),
	deflatedSharpe: BacktestDeflatedSharpeSchema,
	sortinoPerEvent: z.number().finite().nullable(),
	maxDrawdownUsdc: z.number().finite().nonnegative().nullable(),
	calmarRatio: z.number().finite().nullable(),
	profitFactor: z.number().finite().nonnegative().nullable(),
	quarterKellyFraction: z.number().finite().min(0).max(0.25).nullable(),
	fiveTermMarkoutCents: BacktestFiveTermMarkoutCentsSchema.nullable(),
});

export type BacktestQuantMetrics = z.infer<typeof BacktestQuantMetricsSchema>;

export const BacktestCatalogArmSummarySchema = z.object({
	spec: z.string(),
	hash: z.string(),
	fillsCount: z.number().int().nonnegative(),
	marketsWithFills: z.number().int().nonnegative(),
	settledMarkets: z.number().int().nonnegative(),
	totalMarkets: z.number().int().nonnegative(),
	settledNetUsdc: z.number().finite().nullable(),
	unsettledMarkets: z.number().int().nonnegative(),
	markout60sMeanCents: z.number().finite().nullable(),
	markout300sMeanCents: z.number().finite().nullable(),
	feesUsdc: z.number().finite().nullable(),
	makerRebateUsdc: z.number().finite().nullable(),
	cycles: z.number().int().nonnegative().optional(),
	postOnlyRejects: z.number().int().nonnegative().optional(),
	hedgeCapBound: z.number().int().nonnegative().optional(),
	frameCancelsSent: z.number().int().nonnegative().optional(),
	frameCancelsRaced: z.number().int().nonnegative().optional(),
	modeledRewardsUsdc: z.number().finite().nullable().optional(),
	modeledGrossRewardsUsdc: z.number().finite().nullable().optional(),
	scoringMinutes: z.number().int().nonnegative().optional(),
	quotedMinutes: z.number().int().nonnegative().optional(),
	quantMetrics: BacktestQuantMetricsSchema.nullable().optional(),
	refusedByReason: z
		.unknown()
		.refine(
			(val) =>
				val === undefined ||
				(typeof val === "object" &&
					val !== null &&
					!Array.isArray(val) &&
					Object.keys(val).every((k) => !FORBIDDEN_REASON_KEYS.has(k))),
			{ message: "refusedByReason contains a forbidden key" },
		)
		.pipe(
			z
				.record(
					z.string().min(1).max(64),
					z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
				)
				.refine((rec) => Object.keys(rec).length <= 64, {
					message: "refusedByReason must have at most 64 entries",
				})
				.optional(),
		)
		.optional(),
	/** Hydrated on API reads from `catalog-detail.json.gz`; never written into `summary.json`. */
	eventNets: z.array(BacktestCatalogEventNetSchema).max(2000).optional(),
	/** Hydrated on API reads from `catalog-detail.json.gz`; never written into `summary.json`. */
	markets: z.array(BacktestCatalogMarketRowSchema).max(2000).optional(),
	/** Hydrated on API reads from `catalog-fills.json.gz` when `?include=fills`; never written into `summary.json`. */
	fills: z.array(BacktestCatalogFillRowSchema).max(10_000).optional(),
});

export type BacktestCatalogArmSummary = z.infer<
	typeof BacktestCatalogArmSummarySchema
>;

export const BacktestDevelopmentReadingResultSchema = z.object({
	reading: z.literal("development"),
	verdict: DevelopmentVerdictSchema,
	refusalReasons: z.array(EvaluatorRefusalReasonSchema),
	relativeDelta: z.number().finite().nullable(),
	absoluteReferenceNet: z.number().finite().nullable(),
	absoluteChallengerNet: z.number().finite().nullable(),
	challengerStillNegative: z.boolean().nullable(),
	bindingCount: z.number().int().nonnegative(),
	coverage: z.number().min(0).max(1).finite(),
	countermetrics: DevelopmentCountermetricsSchema.nullable(),
	note: z.string(),
});

export const BacktestDevelopmentReadingEntrySchema = z.object({
	spec: z.string(),
	hash: z.string(),
	reading: BacktestDevelopmentReadingResultSchema,
});

export type BacktestDevelopmentReadingEntry = z.infer<
	typeof BacktestDevelopmentReadingEntrySchema
>;

export const BacktestSummarySchema = z.object({
	runId: BacktestRunIdSchema,
	status: z.literal("done"),
	commitSha: z.string().nullable(),
	envPrefix: z.string(),
	bootId: z.string(),
	sinceHours: z.number().int(),
	config: z.string(),
	versus: z.string(),
	heapMb: z.number().int(),
	waveMb: z.number().int(),
	replayEngine: BacktestReplayEngineSchema.optional(),
	executionModel: z
		.object({
			placeLatencyMs: z.number().int().min(0).max(5_000),
			cancelLatencyMs: z.number().int().min(0).max(5_000),
			frameCheckMs: z.number().int().min(0).max(60_000),
		})
		.optional(),
	catalogHealth: BacktestCatalogHealthSchema.nullable().optional(),
	sidecarPeakKb: z.number().int().nonnegative().nullable().optional(),
	catalogArms: z
		.array(BacktestCatalogArmSummarySchema)
		.max(20)
		.nullable()
		.optional(),
	catalogDetailStatus: BacktestCatalogArtifactStatusSchema.optional(),
	catalogFillsStatus: BacktestCatalogArtifactStatusSchema.optional(),
	cscvPbo: BacktestCscvPboSchema.nullable().optional(),
	rewardsParamSourceCounts: z
		.object({
			marker: z.number().int().nonnegative(),
			gamma_fallback_non_pit: z.number().int().nonnegative(),
			unavailable: z.number().int().nonnegative(),
		})
		.optional(),
	externalSignalCounts: z
		.unknown()
		.refine(
			(val) =>
				val === undefined ||
				(typeof val === "object" &&
					val !== null &&
					!Array.isArray(val) &&
					Object.keys(val).every((k) => !FORBIDDEN_REASON_KEYS.has(k))),
			{ message: "externalSignalCounts contains a forbidden key" },
		)
		.pipe(
			z
				.record(
					z.string().min(1).max(128),
					z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
				)
				.refine((rec) => Object.keys(rec).length <= 64, {
					message: "externalSignalCounts must have at most 64 entries",
				})
				.optional(),
		)
		.optional(),
	waves: z.number().int().nonnegative(),
	maxWaveBytes: z.number().int().nonnegative(),
	convertPeakKb: z.number().int().nonnegative().nullable(),
	replayPeakKb: z.number().int().nonnegative().nullable(),
	parityPeakKb: z.number().int().nonnegative().nullable(),
	parityExit: z.number().int(),
	parityStatus: z
		.enum([
			"skipped",
			"skipped_requested",
			"skipped_cached",
			"ran_forced",
			"ran_miss",
			"ran_partial",
		])
		.optional(),
	liveOrderReplay: BacktestLiveOrderReplaySummarySchema.optional(),
	parityCacheHits: z.number().int().nonnegative().optional(),
	parityBootsChecked: z.number().int().nonnegative().optional(),
	tapeReusedObjects: z.number().int().nonnegative().optional(),
	tapeDownloadedObjects: z.number().int().nonnegative().optional(),
	tapeEvictedRoots: z.number().int().nonnegative().optional(),
	tapeCacheBytes: z.number().int().nonnegative().optional(),
	captureCacheHits: z.number().int().nonnegative().optional(),
	captureCacheMisses: z.number().int().nonnegative().optional(),
	captureCacheBytes: z.number().int().nonnegative().optional(),
	patchSha256: z.string().nullable().optional(),
	patchedFiles: z.array(z.string()).optional(),
	parity: z
		.object({
			orders: z.number().nullable(),
			agree: z.number().nullable(),
			filledLive: z.number().nullable(),
			filledLiveAgree: z.number().nullable(),
			replayOnlyFills: z.number().nullable(),
			refusedLive: z.number().nullable(),
			refusedAgree: z.number().nullable(),
			tapeGapCount: z.number().nullable(),
			readErrorCount: z.number().nullable(),
			faults: z.array(z.unknown()),
		})
		.nullable(),
	tapeBytes: z.number().int().nonnegative(),
	tapeObjects: z.number().int().nonnegative(),
	roots: z.array(BacktestRootSummarySchema),
	plannerSummary: z.array(z.string()),
	durationSeconds: z.number().int().nonnegative(),
	setupSeconds: z.number().int().nonnegative().nullable().optional(),
	replaySeconds: z.number().int().nonnegative().nullable().optional(),
	startedAt: z.string(),
	finishedAt: z.string(),
});

export type BacktestSummary = z.infer<typeof BacktestSummarySchema>;

export const BacktestPersistedArmSummarySchema = z.object({
	spec: z.string(),
	fillsCount: z.number().int().nonnegative(),
	settledMarkets: z.number().int().nonnegative().nullable(),
	marketsWithFills: z.number().int().nonnegative().nullable(),
	settledMarketsWithFills: z.number().int().nonnegative().nullable(),
	settledCostUsdc: z.number().finite().nullable(),
	settledNetUsdc: z.number().finite().nullable(),
	edgePct: z.number().finite().nullable(),
	m60: z.number().finite().nullable(),
	m300: z.number().finite().nullable(),
	feesUsdc: z.number().finite().nullable(),
	makerRebateUsdc: z.number().finite().nullable(),
});

export type BacktestPersistedArmSummary = z.infer<
	typeof BacktestPersistedArmSummarySchema
>;

export const BacktestStatusResponseSchema = z.object({
	runId: BacktestRunIdSchema,
	status: BacktestRunStateSchema,
	phase: z.string(),
	commitSha: z.string().nullable(),
	envPrefix: z.string().nullable(),
	bootId: z.string().nullable(),
	sinceHours: z.number().int().nullable(),
	startedAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	errorCode: z.string().nullable(),
	message: z.string().nullable(),
	summary: BacktestSummarySchema.nullable(),
	manifest: BacktestManifestSchema.nullable().optional(),
	developmentReadings: z
		.array(BacktestDevelopmentReadingEntrySchema)
		.optional(),
	liveReplayRecordsStatus: BacktestCatalogArtifactStatusSchema.optional(),
	liveReplayRecords: z
		.array(z.record(z.string(), z.unknown()))
		.max(LIVE_ORDERS_MAX_LINES)
		.optional(),
	logTail: z.string().nullable(),
	note: z.string(),
	persistedOnly: z.boolean().optional(),
	hypothesis: z.string().nullable().optional(),
	bestSettledNetUsdc: z.number().finite().nullable().optional(),
	bestM60Cents: z.number().finite().nullable().optional(),
	armsSummary: z
		.array(BacktestPersistedArmSummarySchema)
		.max(16)
		.nullable()
		.optional(),
});

export type BacktestStatusResponse = z.infer<
	typeof BacktestStatusResponseSchema
>;

export const BacktestHistoryItemSchema = z.object({
	runId: BacktestRunIdSchema,
	status: BacktestRunStateSchema,
	phase: z.string(),
	startedAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	commitSha: z.string().nullable(),
	patchSha256: z.string().nullable(),
	manifestSha256: z.string().nullable(),
	parentTrialId: z.string().nullable(),
	hypothesis: z.string().nullable(),
	lossTerm: BacktestLossTermSchema.nullable(),
	changedComponent: BacktestChangedComponentSchema.nullable(),
	bootId: z.string().nullable().optional(),
	envPrefix: z.string().nullable().optional(),
	bestSettledNetUsdc: z.number().finite().nullable().optional(),
	bestM60Cents: z.number().finite().nullable().optional(),
	armsSummary: z
		.array(BacktestPersistedArmSummarySchema)
		.max(16)
		.nullable()
		.optional(),
	persistedOnly: z.boolean().optional(),
});

export type BacktestHistoryItem = z.infer<typeof BacktestHistoryItemSchema>;

export const BacktestHistoryResponseSchema = z.object({
	runs: z.array(BacktestHistoryItemSchema),
});

export type BacktestHistoryResponse = z.infer<
	typeof BacktestHistoryResponseSchema
>;

export const BacktestStopResponseSchema = z.object({
	runId: BacktestRunIdSchema,
	status: z.enum(["done", "failed", "stopped"]),
	stopped: z.boolean(),
});

export type BacktestStopResponse = z.infer<typeof BacktestStopResponseSchema>;

function canonicalizeValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => canonicalizeValue(item));
	}
	if (value !== null && typeof value === "object") {
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			const v = (value as Record<string, unknown>)[key];
			if (v !== undefined) sorted[key] = canonicalizeValue(v);
		}
		return sorted;
	}
	return value;
}

/** Deterministic key-sorted JSON serialization for request/manifest digests. */
export function canonicalJson(value: unknown): string {
	return JSON.stringify(canonicalizeValue(value));
}

export function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

/** SHA-256 hash of an idempotency key (never uses raw caller key in filesystem paths). */
export function computeIdempotencyKeyHash(idempotencyKey: string): string {
	return sha256Hex(idempotencyKey);
}

/** Deterministic SHA-256 over canonicalized start inputs (excluding ephemeral `runId` and `idempotencyKey`). */
export function computeRequestDigest(
	input: BacktestStartInput,
	patchSha256: string | null,
	liveOrdersMeta: BacktestLiveOrdersManifestMeta | null = null,
): string {
	const trialNorm = input.trial
		? {
				parentTrialId: input.trial.parentTrialId ?? null,
				hypothesis: input.trial.hypothesis ?? null,
				lossTerm: input.trial.lossTerm ?? null,
				changedComponent: input.trial.changedComponent ?? null,
			}
		: null;
	return sha256Hex(
		canonicalJson({
			envPrefix: input.envPrefix,
			bootId: input.bootId,
			sinceHours: input.sinceHours,
			maxRoots: input.maxRoots,
			config: input.config,
			versus: input.versus,
			heapMb: input.heapMb,
			waveMb: input.waveMb,
			...(input.cycleMs !== 5000 ? { cycleMs: input.cycleMs } : {}),
			...(input.startingBalanceUsdc !== undefined
				? { startingBalanceUsdc: input.startingBalanceUsdc }
				: {}),
			...(input.algorithmId !== undefined
				? { algorithmId: input.algorithmId }
				: {}),
			replayEngine: input.replayEngine,
			...(input.bootContinuityMode === "stitched"
				? { bootContinuityMode: input.bootContinuityMode }
				: {}),
			skipParity: input.skipParity,
			forceParity: input.forceParity,
			commitSha: input.commitSha ?? null,
			patchSha256,
			trial: trialNorm,
			...(input.datasetId !== undefined
				? {
						datasetId: input.datasetId,
						split: input.split ?? "dev",
						confirmLockbox: input.confirmLockbox === true,
					}
				: {}),
			...(liveOrdersMeta !== null
				? {
						liveOrdersReplay: {
							liveOrdersSha256: liveOrdersMeta.liveOrdersSha256,
							liveOrdersBytes: liveOrdersMeta.liveOrdersBytes,
							liveOrdersLineCount: liveOrdersMeta.liveOrdersLineCount,
							replayBalanceUsdc: liveOrdersMeta.replayBalanceUsdc,
							dualBounds: liveOrdersMeta.dualBounds,
							latencyProfiles: liveOrdersMeta.latencyProfiles,
						},
					}
				: {}),
		}),
	);
}

/** Build an immutable trial manifest with `manifestSha256` sealing all body fields. */
export function buildBacktestManifest(params: {
	readonly runId: string;
	readonly createdAt: string;
	readonly input: BacktestStartInput;
	readonly patchSha256: string | null;
	readonly patchedFiles: readonly string[];
	readonly requestDigest: string;
	readonly liveOrdersMeta?: BacktestLiveOrdersManifestMeta | null;
}): BacktestManifest {
	const body = {
		schemaVersion: 1 as const,
		requestDigest: params.requestDigest,
		runId: params.runId,
		createdAt: params.createdAt,
		commitSha: params.input.commitSha ?? null,
		patchSha256: params.patchSha256,
		patchedFiles: [...params.patchedFiles].sort(),
		config: params.input.config,
		versus: params.input.versus,
		envPrefix: params.input.envPrefix,
		bootId: params.input.bootId,
		sinceHours: params.input.sinceHours,
		maxRoots: params.input.maxRoots,
		heapMb: params.input.heapMb,
		waveMb: params.input.waveMb,
		cycleMs: params.input.cycleMs,
		...(params.input.startingBalanceUsdc !== undefined
			? { startingBalanceUsdc: params.input.startingBalanceUsdc }
			: {}),
		...(params.input.algorithmId !== undefined
			? { algorithmId: params.input.algorithmId }
			: {}),
		replayEngine: params.input.replayEngine,
		...(params.input.bootContinuityMode === "stitched"
			? { bootContinuityMode: params.input.bootContinuityMode }
			: {}),
		skipParity: params.input.skipParity,
		forceParity: params.input.forceParity,
		...(params.input.datasetId !== undefined
			? {
					datasetId: params.input.datasetId,
					datasetSplit: params.input.split ?? "dev",
					datasetManifestSha256: null,
				}
			: {}),
		...(params.liveOrdersMeta
			? { liveOrdersReplay: params.liveOrdersMeta }
			: {}),
		trial: params.input.trial ?? null,
	};
	return {
		...body,
		manifestSha256: sha256Hex(canonicalJson(body)),
	};
}

export const BACKTEST_NOTE =
	"DIRECTION ONLY: planner replay chooses an experiment and never judges a preset (REPLAY_CHOOSES_NEVER_JUDGES).";

export const LIVE_ORDERS_REPLAY_NOTE =
	"CALIBRATION ONLY: liveOrdersReplay scores historical live orders in NautilusTrader 1.231.0 (NO_POLY_FILL_CODE) and never judges a strategy or updates poly.backtest-health@1.";

const SECRET_PATTERNS: readonly RegExp[] = [
	/\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{30,})\b/g,
	/\bcogni_ag_sk_v[12]_[A-Za-z0-9_-]{12,}\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/["']?(?:POLY_TAPE_S3_(?:READ|WRITE)_(?:KEY_ID|SECRET)|SANDBOX_EXECD_TOKEN|EXECD_ACCESS_TOKEN|NODE_AI_OPERATOR_KEY|GH_TOKEN|GITHUB_TOKEN|COGNI_NODE_API_KEY|DATABASE_URL|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|AWS_SESSION_TOKEN|X-EXECD-ACCESS-TOKEN)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi,
	/Bearer\s+[A-Za-z0-9._-]{16,}/gi,
];

/** Redact credential shapes and keep only the bounded tail. */
export function scrubBacktestOutput(
	raw: string,
	maxChars: number = MAX_OUTPUT_TAIL_CHARS,
): string {
	let text = raw;
	for (const pattern of SECRET_PATTERNS) {
		text = text.replace(pattern, "[REDACTED]");
	}
	if (text.length <= maxChars) return text;
	return text.slice(-maxChars);
}

/** Recursively redact secret shapes in JSON string leaves without breaking JSON structure. */
export function scrubJsonSecrets(value: unknown, depth = 0): unknown {
	if (depth > 32) {
		return "[TRUNCATED_DEPTH]";
	}
	if (typeof value === "string") {
		let text = value;
		for (const pattern of SECRET_PATTERNS) {
			text = text.replace(pattern, "[REDACTED]");
		}
		return text;
	}
	if (Array.isArray(value)) {
		return value.map((item) => scrubJsonSecrets(item, depth + 1));
	}
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, val] of Object.entries(value)) {
			if (key === "__proto__" || key === "constructor" || key === "prototype") {
				continue;
			}
			out[key] = scrubJsonSecrets(val, depth + 1);
		}
		return out;
	}
	return value;
}

/** Extract the JSON payload emitted after a fixed sentinel marker line. */
export function extractSentinelJson(output: string, sentinel: string): unknown {
	const lines = output.split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]?.trim() ?? "";
		if (!line.startsWith(sentinel)) continue;
		const jsonPart = line.slice(sentinel.length).trim();
		if (!jsonPart) return null;
		try {
			return JSON.parse(jsonPart);
		} catch {
			return null;
		}
	}
	return null;
}

export const LaunchFrameSchema = z.discriminatedUnion("outcome", [
	z.object({
		outcome: z.literal("started"),
		runId: BacktestRunIdSchema,
		pid: z.number().int().positive(),
		startedAt: z.string(),
	}),
	z.object({
		outcome: z.literal("deduplicated"),
		runId: BacktestRunIdSchema,
		status: BacktestRunStateSchema,
		phase: z.string(),
		startedAt: z.string(),
		envPrefix: z.string(),
		sinceHours: z.number().int(),
		commitSha: z.string().nullable(),
		patchSha256: z.string().nullable(),
		manifestSha256: z.string().nullable(),
	}),
	z.object({
		outcome: z.literal("idempotency_conflict"),
		existingRunId: z.string().nullable(),
	}),
	z.object({
		outcome: z.literal("tape_credentials_missing"),
		missing: z.array(z.string()),
	}),
	z.object({
		outcome: z.literal("already_running"),
		activeRunId: z.string().nullable(),
	}),
	z.object({
		outcome: z.literal("launch_failed"),
		message: z.string(),
	}),
	z.object({
		outcome: z.literal("live_orders_sha256_mismatch"),
		message: z.string().optional(),
	}),
]);

export type LaunchFrame = z.infer<typeof LaunchFrameSchema>;

export const StatusFrameSchema = z.discriminatedUnion("outcome", [
	z.object({
		outcome: z.literal("not_found"),
	}),
	z.object({
		outcome: z.literal("found"),
		alive: z.boolean(),
		status: z.record(z.string(), z.unknown()).nullable(),
		summary: z.unknown().nullable(),
		manifest: z.unknown().nullable().optional(),
		detailBytes: z.number().int().nonnegative().nullable().optional(),
		fillsBytes: z.number().int().nonnegative().nullable().optional(),
		liveReplayBytes: z.number().int().nonnegative().nullable().optional(),
		logTail: z.string(),
	}),
]);

export const DetailChunkFrameSchema = z.discriminatedUnion("outcome", [
	z.object({
		outcome: z.literal("ok"),
		totalBytes: z.number().int().nonnegative(),
		offset: z.number().int().nonnegative(),
		b64: z.string(),
	}),
	z.object({
		outcome: z.literal("not_found"),
	}),
	z.object({
		outcome: z.literal("error"),
		message: z.string().optional(),
	}),
]);

export type DetailChunkFrame = z.infer<typeof DetailChunkFrameSchema>;

export type BacktestIncludeParseResult =
	| {
			readonly ok: true;
			readonly includeMarkets: boolean;
			readonly includeFills: boolean;
			readonly includeLiveReplay: boolean;
	  }
	| {
			readonly ok: false;
			readonly message: string;
	  };

/**
 * Pure parser for `GET /api/v1/poly/backtest/:runId?include=...`.
 * Default (absent/empty single value) includes `markets` + `eventNets` and omits `fills` and `liveReplay`.
 */
export function parseBacktestIncludeParam(
	raw: string | readonly string[] | null,
): BacktestIncludeParseResult {
	let value: string | null;
	if (raw === null) {
		value = null;
	} else if (typeof raw === "string") {
		value = raw;
	} else if (raw.length === 0) {
		value = null;
	} else if (raw.length === 1) {
		value = raw[0] ?? null;
	} else {
		return {
			ok: false,
			message: "repeated include query parameter is not allowed",
		};
	}

	if (value === null || value.trim() === "") {
		return {
			ok: true,
			includeMarkets: true,
			includeFills: false,
			includeLiveReplay: false,
		};
	}

	const parts = value.split(",").map((s) => s.trim().toLowerCase());
	if (parts.some((p) => p === "")) {
		return {
			ok: false,
			message: "include parameter must not contain empty tokens",
		};
	}
	const tokens = new Set(parts);
	for (const tok of tokens) {
		if (
			tok !== "summary" &&
			tok !== "markets" &&
			tok !== "fills" &&
			tok !== "livereplay"
		) {
			return {
				ok: false,
				message: `unsupported include token "${tok}" (expected summary, markets, fills, or liveReplay)`,
			};
		}
	}
	if (tokens.has("summary") && tokens.size > 1) {
		return {
			ok: false,
			message:
				"include=summary cannot be combined with markets, fills, or liveReplay",
		};
	}
	if (tokens.has("summary")) {
		return {
			ok: true,
			includeMarkets: false,
			includeFills: false,
			includeLiveReplay: false,
		};
	}
	return {
		ok: true,
		includeMarkets: tokens.has("markets"),
		includeFills: tokens.has("fills"),
		includeLiveReplay: tokens.has("livereplay"),
	};
}

export const ListFrameSchema = z.object({
	outcome: z.literal("ok"),
	runs: z.array(z.record(z.string(), z.unknown())),
});

export type ListFrame = z.infer<typeof ListFrameSchema>;

export const StopFrameSchema = z.discriminatedUnion("outcome", [
	z.object({
		outcome: z.literal("not_found"),
	}),
	z.object({
		outcome: z.literal("terminal"),
		runId: BacktestRunIdSchema,
		status: z.enum(["done", "failed", "stopped"]),
	}),
	z.object({
		outcome: z.literal("stopped"),
		runId: BacktestRunIdSchema,
		status: z.literal("stopped"),
	}),
]);

export type StopFrame = z.infer<typeof StopFrameSchema>;

export type CandidatePatchValidationResult =
	| {
			readonly ok: true;
			readonly files: string[];
			readonly sha256: string;
	  }
	| {
			readonly ok: false;
			readonly error: "patch_outside_allowlist" | "invalid_request";
			readonly message: string;
	  };

function isAllowedCandidatePath(filePath: string): boolean {
	if (
		!filePath ||
		filePath.startsWith("/") ||
		filePath.includes("~") ||
		filePath.includes("\\") ||
		filePath.includes("..") ||
		filePath.includes("//") ||
		hasControlChar(filePath)
	) {
		return false;
	}
	const segments = filePath.split("/");
	if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
		return false;
	}
	return CANDIDATE_PATCH_PATH_RE.test(filePath);
}

/**
 * Pure allowlist validator for candidate unified diffs (`poly-rsi-mvp` M2a).
 * Mirrors `scripts/quant/sandbox_patch_guard.py` identically.
 */
export function validateCandidatePatch(
	patch: string,
): CandidatePatchValidationResult {
	const byteLength = Buffer.byteLength(patch, "utf8");
	if (byteLength === 0 || patch.trim().length === 0) {
		return {
			ok: false,
			error: "invalid_request",
			message: "candidatePatch must not be empty",
		};
	}
	if (byteLength > MAX_CANDIDATE_PATCH_BYTES) {
		return {
			ok: false,
			error: "patch_outside_allowlist",
			message: `candidatePatch exceeds ${MAX_CANDIDATE_PATCH_BYTES} bytes`,
		};
	}
	if (patch.includes("\0")) {
		return {
			ok: false,
			error: "patch_outside_allowlist",
			message: "candidatePatch must not contain NUL bytes",
		};
	}

	const normalized = patch.replace(/\r\n/g, "\n");
	if (normalized.includes("\r")) {
		return {
			ok: false,
			error: "patch_outside_allowlist",
			message: "candidatePatch must not contain bare carriage returns",
		};
	}
	const lines = normalized.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") {
		lines.pop();
	}

	const touched = new Set<string>();
	let blockCount = 0;
	let inBlock = false;
	let blockA = "";
	let blockB = "";
	let blockHasChange = false;
	let blockOldPath: string | null = null;
	let blockNewPath: string | null = null;
	let oldRem = 0;
	let newRem = 0;

	const finalizeBlock = (): CandidatePatchValidationResult | null => {
		if (!inBlock) return null;
		if (oldRem !== 0 || newRem !== 0) {
			return {
				ok: false,
				error: "invalid_request",
				message: "candidatePatch has an incomplete hunk",
			};
		}
		if (blockOldPath === "/dev/null" && blockNewPath === "/dev/null") {
			return {
				ok: false,
				error: "patch_outside_allowlist",
				message: "candidatePatch header maps /dev/null to /dev/null",
			};
		}
		if (!blockHasChange) {
			return {
				ok: false,
				error: "invalid_request",
				message: "candidatePatch block contains no hunks or file operations",
			};
		}
		return null;
	};

	const parseHeaderPath = (
		raw: string,
		prefix: "a/" | "b/",
		label: string,
	): { ok: true; path: string } | { ok: false; message: string } => {
		if (raw === "/dev/null") return { ok: true, path: "/dev/null" };
		if (!raw.startsWith(prefix)) {
			return {
				ok: false,
				message: `${label} path must start with ${prefix} or be /dev/null`,
			};
		}
		const rel = raw.slice(prefix.length);
		if (!isAllowedCandidatePath(rel)) {
			return {
				ok: false,
				message: `${label} path is outside allowed prefixes (${CANDIDATE_PATCH_ALLOWED_DESC}): ${rel}`,
			};
		}
		return { ok: true, path: rel };
	};

	for (const line of lines) {
		if (oldRem > 0 || newRem > 0) {
			if (line.startsWith(" ")) {
				oldRem--;
				newRem--;
			} else if (line.startsWith("-")) {
				oldRem--;
			} else if (line.startsWith("+")) {
				newRem--;
			} else if (line === "\\ No newline at end of file") {
				// "\ No newline at end of file" does not consume hunk counts.
			} else {
				return {
					ok: false,
					error: "invalid_request",
					message: "candidatePatch has malformed hunk body line",
				};
			}
			if (oldRem < 0 || newRem < 0) {
				return {
					ok: false,
					error: "invalid_request",
					message: "candidatePatch hunk exceeds declared line count",
				};
			}
			continue;
		}

		if (
			line.startsWith("GIT binary patch") ||
			line.startsWith("Binary files ")
		) {
			return {
				ok: false,
				error: "patch_outside_allowlist",
				message: "binary patches are not allowed",
			};
		}

		if (line.startsWith("diff ")) {
			const endErr = finalizeBlock();
			if (endErr) return endErr;
			const match = DIFF_GIT_RE.exec(line);
			if (!match) {
				return {
					ok: false,
					error: "patch_outside_allowlist",
					message: "unsupported or quoted diff header",
				};
			}
			const aPath = match[1] ?? "";
			const bPath = match[2] ?? "";
			if (!isAllowedCandidatePath(aPath) || !isAllowedCandidatePath(bPath)) {
				return {
					ok: false,
					error: "patch_outside_allowlist",
					message: `path outside allowed prefixes (${CANDIDATE_PATCH_ALLOWED_DESC})`,
				};
			}
			blockCount++;
			inBlock = true;
			blockA = aPath;
			blockB = bPath;
			blockHasChange = false;
			blockOldPath = null;
			blockNewPath = null;
			touched.add(aPath);
			touched.add(bPath);
			continue;
		}

		if (!inBlock) {
			return {
				ok: false,
				error: "patch_outside_allowlist",
				message: "candidatePatch must start with a valid diff --git header",
			};
		}

		const modeMatch = MODE_LINE_RE.exec(line);
		if (modeMatch) {
			const mode = modeMatch[1] ?? "";
			if (!ALLOWED_MODES.has(mode)) {
				return {
					ok: false,
					error: "patch_outside_allowlist",
					message: `disallowed file mode ${mode}`,
				};
			}
			blockHasChange = true;
			continue;
		}

		if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
			const rel = line.slice(line.indexOf("from ") + 5);
			if (!isAllowedCandidatePath(rel) || rel !== blockA) {
				return {
					ok: false,
					error: "patch_outside_allowlist",
					message: "rename/copy source path outside allowlist or mismatched",
				};
			}
			touched.add(rel);
			blockHasChange = true;
			continue;
		}

		if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
			const rel = line.slice(line.indexOf("to ") + 3);
			if (!isAllowedCandidatePath(rel) || rel !== blockB) {
				return {
					ok: false,
					error: "patch_outside_allowlist",
					message:
						"rename/copy destination path outside allowlist or mismatched",
				};
			}
			touched.add(rel);
			blockHasChange = true;
			continue;
		}

		if (line.startsWith("--- ")) {
			const parsed = parseHeaderPath(line.slice(4), "a/", "---");
			if (!parsed.ok) {
				return {
					ok: false,
					error: "patch_outside_allowlist",
					message: parsed.message,
				};
			}
			if (parsed.path !== "/dev/null" && parsed.path !== blockA) {
				return {
					ok: false,
					error: "patch_outside_allowlist",
					message: "--- path does not match diff --git header",
				};
			}
			blockOldPath = parsed.path;
			continue;
		}

		if (line.startsWith("+++ ")) {
			const parsed = parseHeaderPath(line.slice(4), "b/", "+++");
			if (!parsed.ok) {
				return {
					ok: false,
					error: "patch_outside_allowlist",
					message: parsed.message,
				};
			}
			if (parsed.path !== "/dev/null" && parsed.path !== blockB) {
				return {
					ok: false,
					error: "patch_outside_allowlist",
					message: "+++ path does not match diff --git header",
				};
			}
			blockNewPath = parsed.path;
			continue;
		}

		if (line.startsWith("@@ ")) {
			const hunk = HUNK_HEADER_RE.exec(line);
			if (!hunk) {
				return {
					ok: false,
					error: "invalid_request",
					message: "malformed unified diff hunk header",
				};
			}
			if (blockOldPath === null || blockNewPath === null) {
				return {
					ok: false,
					error: "invalid_request",
					message: "hunk header appeared before ---/+++ headers",
				};
			}
			oldRem = hunk[2] !== undefined ? Number(hunk[2]) : 1;
			newRem = hunk[4] !== undefined ? Number(hunk[4]) : 1;
			blockHasChange = true;
			continue;
		}

		if (line.startsWith("index ")) {
			if (!INDEX_LINE_RE.test(line)) {
				return {
					ok: false,
					error: "patch_outside_allowlist",
					message: "invalid or disallowed index header line",
				};
			}
			continue;
		}

		if (
			SIMILARITY_LINE_RE.test(line) ||
			line === "\\ No newline at end of file"
		) {
			continue;
		}

		return {
			ok: false,
			error: "patch_outside_allowlist",
			message: "unexpected line outside unified diff hunk",
		};
	}

	if (blockCount === 0) {
		return {
			ok: false,
			error: "invalid_request",
			message: "candidatePatch contains no diff --git file blocks",
		};
	}
	const endErr = finalizeBlock();
	if (endErr) return endErr;

	return {
		ok: true,
		files: [...touched].sort(),
		sha256: createHash("sha256").update(patch, "utf8").digest("hex"),
	};
}

export type StatusFrame = z.infer<typeof StatusFrameSchema>;
