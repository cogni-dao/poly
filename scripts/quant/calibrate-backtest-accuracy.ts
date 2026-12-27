// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * CLI: `scripts/quant/calibrate-backtest-accuracy.ts`
 * Purpose: Compare one completed hosted backtest run (`?include=markets`) against
 *   public Polymarket Data API v2 activity (`TRADE` fills by `condition_id`,
 *   `REWARD` payouts by wallet x UTC window `[windowStart, windowEnd)`) and
 *   optionally publish the row via admin `POST /api/v1/poly/backtest/calibrations`.
 *   Note: `--publish` requires an **admin** bearer token in `COGNI_NODE_API_KEY`.
 * Usage:
 *   pnpm exec tsx scripts/quant/calibrate-backtest-accuracy.ts \
 *     --origin https://poly.cognidao.org --run-id <uuid> \
 *     --wallet 0x... --algorithm-id poly.market-maker.two-sided \
 *     --cohort-id calib-v1 --policy-hash sha256:... \
 *     --window-start 2026-12-21T00:00:00Z --window-end 2026-12-26T00:00:00Z \
 *     [--arm-index 0] [--include-rewards-window] [--publish]
 */

import {
	type BacktestMarketCalibrationRow,
	computeBacktestAccuracyMetrics,
	type LiveRewardActivityRow,
	type LiveTradeActivityRow,
} from "./backtest-accuracy-lib";

const DATA_API_V2_ACTIVITY_URL = "https://data-api.polymarket.com/v2/activity";
const PAGE_LIMIT = 500;
const MAX_PAGES = 10;
const FETCH_TIMEOUT_MS = 15_000;
const ISO_TS_RE =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

interface CliArgs {
	origin: string;
	runId: string;
	wallet: string;
	algorithmId: "poly.market-maker.two-sided" | "poly.rewards-maker";
	cohortId: string;
	calibrationId?: string;
	policyHash: string;
	plannerDigest?: string;
	configHash?: string;
	windowStart: string;
	windowEnd: string;
	armIndex: number;
	includeRewardsWindow: boolean;
	publish: boolean;
	stalePolicy: boolean;
}

function parseArgs(argv: string[]): CliArgs {
	const map = new Map<string, string>();
	const flags = new Set<string>();
	for (let i = 0; i < argv.length; i += 1) {
		const tok = argv[i] ?? "";
		if (!tok.startsWith("--")) continue;
		const next = argv[i + 1];
		if (!next || next.startsWith("--")) {
			flags.add(tok);
		} else {
			map.set(tok, next);
			i += 1;
		}
	}
	const req = (k: string): string => {
		const v = map.get(k);
		if (!v) throw new Error(`missing required flag ${k}`);
		return v;
	};
	const alg = req("--algorithm-id");
	if (alg !== "poly.market-maker.two-sided" && alg !== "poly.rewards-maker") {
		throw new Error(`invalid --algorithm-id: ${alg}`);
	}
	const armIndex = Number(map.get("--arm-index") ?? "0");
	if (!Number.isInteger(armIndex) || armIndex < 0) {
		throw new Error("invalid --arm-index");
	}
	return {
		origin: req("--origin").replace(/\/$/, ""),
		runId: req("--run-id"),
		wallet: req("--wallet").toLowerCase(),
		algorithmId: alg,
		cohortId: req("--cohort-id"),
		calibrationId: map.get("--calibration-id"),
		policyHash: req("--policy-hash"),
		plannerDigest: map.get("--planner-digest"),
		configHash: map.get("--config-hash"),
		windowStart: req("--window-start"),
		windowEnd: req("--window-end"),
		armIndex,
		includeRewardsWindow: flags.has("--include-rewards-window"),
		publish: flags.has("--publish"),
		stalePolicy: flags.has("--stale-policy"),
	};
}

function parseStrictNumber(v: unknown): number {
	if (typeof v === "number") return v;
	if (typeof v === "string" && v.trim() !== "") return Number(v);
	return Number.NaN;
}

interface ActivityPage {
	data: Array<Record<string, unknown>>;
	pagination: { has_more: boolean; next_cursor: string | null };
}

async function fetchAllActivityUnfiltered(
	wallet: string,
	windowStart: string,
	windowEnd: string,
): Promise<Array<Record<string, unknown>>> {
	if (!ISO_TS_RE.test(windowStart) || !ISO_TS_RE.test(windowEnd)) {
		throw new Error(
			"windowStart and windowEnd must be ISO-8601 timestamps with timezone",
		);
	}
	const startMs = Date.parse(windowStart);
	const endMs = Date.parse(windowEnd);
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
		throw new Error("invalid calibration window bounds");
	}
	const startSec = Math.max(0, Math.floor(startMs / 1_000));
	const endSec = Math.max(startSec, Math.ceil(endMs / 1_000));
	const out: Array<Record<string, unknown>> = [];
	const seenCursors = new Set<string>();
	const seenRows = new Set<string>();
	let cursor: string | null = null;

	// Fetch unfiltered /v2/activity (omit `type`) so SPLIT/MERGE/CONVERSION rows
	// reach computeBacktestAccuracyMetrics and fail closed rather than being hidden
	// by server-side filtering.
	for (let page = 0; page < MAX_PAGES; page += 1) {
		const url = new URL(DATA_API_V2_ACTIVITY_URL);
		url.searchParams.set("user", wallet);
		url.searchParams.set("start", String(startSec));
		url.searchParams.set("end", String(endSec));
		url.searchParams.set("limit", String(PAGE_LIMIT));
		if (cursor !== null) url.searchParams.set("cursor", cursor);

		const res = await fetch(url.toString(), {
			headers: { accept: "application/json" },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!res.ok) {
			throw new Error(`data-api v2 activity HTTP ${res.status}`);
		}
		const body = (await res.json()) as Partial<ActivityPage>;
		if (
			!Array.isArray(body.data) ||
			!body.pagination ||
			typeof body.pagination.has_more !== "boolean"
		) {
			throw new Error("invalid data-api v2 activity payload");
		}
		const { has_more: hasMore, next_cursor: nextCursor } = body.pagination;
		if (
			nextCursor !== null &&
			(typeof nextCursor !== "string" || nextCursor.length === 0)
		) {
			throw new Error("data-api v2 activity invalid next_cursor");
		}
		if (hasMore !== (nextCursor !== null)) {
			throw new Error("data-api v2 activity inconsistent pagination state");
		}

		const batchKeys: string[] = [];
		for (const row of body.data) {
			const rowWallet = String(row.proxy_wallet ?? "").toLowerCase();
			if (rowWallet !== wallet) {
				throw new Error("data-api v2 activity proxy_wallet mismatch");
			}
			const serialized = JSON.stringify(row);
			if (seenRows.has(serialized)) {
				throw new Error("data-api v2 activity overlapping pages");
			}
			batchKeys.push(serialized);
			out.push(row);
		}
		for (const k of batchKeys) seenRows.add(k);

		if (!hasMore && nextCursor === null) return out;
		if (nextCursor === null || seenCursors.has(nextCursor)) {
			throw new Error("data-api v2 activity invalid or cyclic cursor");
		}
		seenCursors.add(nextCursor);
		cursor = nextCursor;
	}
	throw new Error(
		`data-api v2 activity hit MAX_PAGES=${MAX_PAGES} with has_more=true`,
	);
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	const apiKey = process.env.COGNI_NODE_API_KEY;
	if (!apiKey) throw new Error("COGNI_NODE_API_KEY is required");

	const runRes = await fetch(
		`${args.origin}/api/v1/poly/backtest/${encodeURIComponent(args.runId)}?include=markets`,
		{
			headers: { Authorization: `Bearer ${apiKey}` },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		},
	);
	if (!runRes.ok) {
		throw new Error(`backtest status HTTP ${runRes.status}`);
	}
	const runJson = (await runRes.json()) as {
		status?: string;
		summary?: {
			commitSha?: string | null;
			catalogArms?: Array<{
				spec?: string;
				hash?: string;
				modeledRewardsUsdc?: number | null;
				markets?: BacktestMarketCalibrationRow[];
			}>;
		};
	};
	if (runJson.status !== "done") {
		throw new Error(
			`backtest ${args.runId} is ${runJson.status}, expected done`,
		);
	}
	const arm = runJson.summary?.catalogArms?.[args.armIndex];
	if (!arm || !Array.isArray(arm.markets)) {
		throw new Error(`backtest arm[${args.armIndex}] markets unavailable`);
	}

	const rawAll = await fetchAllActivityUnfiltered(
		args.wallet,
		args.windowStart,
		args.windowEnd,
	);

	const liveActivities: LiveTradeActivityRow[] = rawAll.map((r) => ({
		type: String(r.type ?? ""),
		condition_id: String(r.condition_id ?? ""),
		token_id: String(r.token_id ?? ""),
		side: String(r.side ?? ""),
		size: parseStrictNumber(r.size),
		usdc_size: parseStrictNumber(r.usdc_size),
		timestamp: parseStrictNumber(r.timestamp),
	}));
	const liveRewards: LiveRewardActivityRow[] = args.includeRewardsWindow
		? rawAll
				.filter(
					(r) =>
						String(r.type ?? "")
							.trim()
							.toUpperCase() === "REWARD",
				)
				.map((r) => ({
					type: String(r.type ?? ""),
					usdc_size: parseStrictNumber(r.usdc_size),
					timestamp: parseStrictNumber(r.timestamp),
				}))
		: [];

	const metrics = computeBacktestAccuracyMetrics({
		algorithmId: args.algorithmId,
		windowStart: args.windowStart,
		windowEnd: args.windowEnd,
		backtestMarkets: arm.markets,
		liveActivities,
		liveRewards,
		modeledRewardsUsdc: arm.modeledRewardsUsdc ?? null,
		includeRewardsWindow: args.includeRewardsWindow,
	});

	const nowIso = new Date().toISOString();
	const safeCohort =
		args.cohortId.replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 104) || "calib";
	const calibrationId =
		args.calibrationId ??
		`${safeCohort}:${args.runId.slice(0, 8)}:${nowIso.replace(/[^0-9]/g, "").slice(0, 14)}`;

	const payload = {
		calibrationId,
		algorithmId: args.algorithmId,
		cohortId: args.cohortId,
		cohortSha256: metrics.cohortSha256,
		backtestRunId: args.runId,
		armSpec: arm.spec ?? null,
		armHash: arm.hash ?? null,
		commitSha: runJson.summary?.commitSha || null,
		policyHash: args.policyHash,
		plannerDigest: args.plannerDigest ?? null,
		configHash: args.configHash ?? null,
		evaluatedAt: nowIso,
		windowStart: args.windowStart,
		windowEnd: args.windowEnd,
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
		stalePolicy: args.stalePolicy,
	};

	console.log(JSON.stringify(payload, null, 2));

	if (args.publish) {
		const pubRes = await fetch(
			`${args.origin}/api/v1/poly/backtest/calibrations`,
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${apiKey}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			},
		);
		const text = await pubRes.text();
		if (!pubRes.ok) {
			throw new Error(`publish failed HTTP ${pubRes.status}: ${text}`);
		}
		console.log(`PUBLISHED HTTP ${pubRes.status}`);
	}
}

main().catch((err: unknown) => {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
});
