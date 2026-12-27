// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * CLI: `scripts/quant/calibrate-backtest-accuracy.ts`
 * Purpose: Compare one completed hosted backtest run (`?include=markets`) against
 *   public Polymarket Data API v2 activity (`TRADE` fills by `condition_id`,
 *   `REWARD` payouts by wallet x UTC window `[windowStart, windowEnd)`) and
 *   optionally publish the row via admin `POST /api/v1/poly/backtest/calibrations`.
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
		armIndex: Number(map.get("--arm-index") ?? "0"),
		includeRewardsWindow: flags.has("--include-rewards-window"),
		publish: flags.has("--publish"),
		stalePolicy: flags.has("--stale-policy"),
	};
}

interface ActivityPage {
	data: Array<Record<string, unknown>>;
	pagination: { has_more: boolean; next_cursor: string | null };
}

async function fetchActivityCursorAll(
	wallet: string,
	type: "TRADE" | "REWARD",
	windowStart: string,
	windowEnd: string,
): Promise<Array<Record<string, unknown>>> {
	const startSec = Math.max(0, Math.floor(Date.parse(windowStart) / 1_000));
	const endSec = Math.max(startSec, Math.ceil(Date.parse(windowEnd) / 1_000));
	const out: Array<Record<string, unknown>> = [];
	const seenCursors = new Set<string>();
	const seenRows = new Set<string>();
	let cursor: string | null = null;

	for (let page = 0; page < MAX_PAGES; page += 1) {
		const url = new URL(DATA_API_V2_ACTIVITY_URL);
		url.searchParams.set("user", wallet);
		url.searchParams.set("type", type);
		url.searchParams.set("start", String(startSec));
		url.searchParams.set("end", String(endSec));
		url.searchParams.set("limit", String(PAGE_LIMIT));
		if (cursor !== null) url.searchParams.set("cursor", cursor);

		const res = await fetch(url.toString(), {
			headers: { accept: "application/json" },
		});
		if (!res.ok) {
			throw new Error(`data-api v2 ${type} HTTP ${res.status}`);
		}
		const body = (await res.json()) as ActivityPage;
		if (!Array.isArray(body.data) || !body.pagination) {
			throw new Error(`invalid data-api v2 ${type} payload`);
		}
		const batchKeys: string[] = [];
		for (const row of body.data) {
			const serialized = JSON.stringify(row);
			if (seenRows.has(serialized)) {
				throw new Error(`data-api v2 ${type} overlapping pages`);
			}
			batchKeys.push(serialized);
			out.push(row);
		}
		for (const k of batchKeys) seenRows.add(k);

		const { has_more: hasMore, next_cursor: nextCursor } = body.pagination;
		if (!hasMore && nextCursor === null) return out;
		if (nextCursor === null || seenCursors.has(nextCursor)) {
			throw new Error(`data-api v2 ${type} invalid or cyclic cursor`);
		}
		seenCursors.add(nextCursor);
		cursor = nextCursor;
	}
	throw new Error(
		`data-api v2 ${type} hit MAX_PAGES=${MAX_PAGES} with has_more=true`,
	);
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	const apiKey = process.env.COGNI_NODE_API_KEY;
	if (!apiKey) throw new Error("COGNI_NODE_API_KEY is required");

	const runRes = await fetch(
		`${args.origin}/api/v1/poly/backtest/${encodeURIComponent(args.runId)}?include=markets`,
		{ headers: { Authorization: `Bearer ${apiKey}` } },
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

	const rawTrades = await fetchActivityCursorAll(
		args.wallet,
		"TRADE",
		args.windowStart,
		args.windowEnd,
	);
	const rawRewards = args.includeRewardsWindow
		? await fetchActivityCursorAll(
				args.wallet,
				"REWARD",
				args.windowStart,
				args.windowEnd,
			)
		: [];

	const liveActivities: LiveTradeActivityRow[] = rawTrades.map((r) => ({
		type: String(r.type ?? ""),
		condition_id: String(r.condition_id ?? ""),
		token_id: String(r.token_id ?? ""),
		side: String(r.side ?? ""),
		size: Number(r.size ?? Number.NaN),
		usdc_size: Number(r.usdc_size ?? Number.NaN),
		timestamp: Number(r.timestamp ?? Number.NaN),
	}));
	const liveRewards: LiveRewardActivityRow[] = rawRewards.map((r) => ({
		type: String(r.type ?? ""),
		usdc_size: Number(r.usdc_size ?? Number.NaN),
		timestamp: Number(r.timestamp ?? Number.NaN),
	}));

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
	const calibrationId =
		args.calibrationId ??
		`${args.cohortId}:${args.runId.slice(0, 8)}:${nowIso.replace(/[^0-9]/g, "").slice(0, 14)}`;

	const payload = {
		calibrationId,
		algorithmId: args.algorithmId,
		cohortId: args.cohortId,
		cohortSha256: metrics.cohortSha256,
		backtestRunId: args.runId,
		armSpec: arm.spec ?? null,
		armHash: arm.hash ?? null,
		commitSha: runJson.summary?.commitSha ?? null,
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
