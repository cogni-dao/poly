#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Automated read-only `v0` (prod, 2aa53f4c) vs `v1` (candidate-a, cbc751e0)
 * live comparison & `cancelP95Ms` calibration CLI (`market-making-roadmap` P2-P3).
 *
 * Reuses exported bounded readers from `maker-quant-health-read.ts`:
 * - `/version`, `/api/v1/poly/account/algorithms` (`effectiveConfig.config.engineVersion`, `realizedLegCap`), `/portfolio-snapshot`
 * - Loki `poly.market_maker.rank` (`planner_digest`) & `poly.quote_session.cancel_timing` (`cancelP95Ms`)
 * - `/api/v1/poly/account/recent-attempts` + `maker-ledger-snapshot.writer_guard` (fails closed when unavailable)
 * - `/api/v1/poly/account/maker-ledger-snapshot` & `/algorithm-net-pnl` (window <= 30d)
 * - `/api/v1/metrics` (`poly.algorithm-net-pnl@1`) & `/api/v1/metrics/goals` (`goal-dao-profit` binding)
 * - Polymarket Data API `/v2/activity` (NEVER `/v2/trades` for fills), optional `/v2/trades` proxy
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	type MakerFillInput,
	type MakerTradePrint,
	type MarketMark,
	normalizeConditionKey,
} from "../../app/src/features/algorithms/market-maker/quant-health";
import {
	compareMarketMakerVersions,
	type LedgerLegSummary,
	type MakerLaneEvaluationInput,
	RN1_WALLET_ADDRESS,
} from "../../app/src/features/algorithms/market-maker/v0-v1-comparison";
import {
	asArray,
	asNonEmptyString,
	asRecord,
	fetchJsonWithTimeout,
	getEnvOrFallback,
	loadDotEnvCogniFallback,
	parseDurationMs,
	parseMakerControlResponse,
	pickNewestLokiState,
	readDataApiActivityBounded,
	readGammaMarks,
	readMetricsSummary,
	readOperatorLokiHealth,
	readRecentAttemptsGuard,
	readTradesByCondition,
	readVersion,
} from "./maker-quant-health-read";

const PROD_ACCOUNT_ID = "2aa53f4c-65bd-40af-8b53-b41722e39d4f";
const CANDIDATE_ACCOUNT_ID = "cbc751e0-e86f-48bb-9655-891e2be67ba5";
const MAKER_ALGORITHM_ID = "poly.market-maker.two-sided";
const MAX_ALGO_PNL_WINDOW_MS = 30 * 86_400_000;
const LOKI_RANK_LINE_LIMIT = 1_000;

interface LaneTarget {
	readonly label: "v0_prod" | "v1_candidate";
	readonly env: "production" | "candidate-a";
	readonly nodeUrl: string;
	readonly billingAccountId: string;
	readonly nodeKey: string | null;
}

interface CliArgs {
	readonly sinceMsAgo: number;
	readonly prodAccountId: string;
	readonly candidateAccountId: string;
	readonly includeTradeTapeProxy: boolean;
	readonly json: boolean;
}

function extractPlannerDigestFromLokiLines(
	lines: readonly unknown[],
	billingAccountId?: string,
): {
	readonly plannerDigest: string | null;
	readonly conflict: boolean;
} {
	let newest: {
		readonly event: Record<string, unknown>;
		readonly tsMs: number;
	} | null = null;
	const distinct = new Set<string>();
	for (const rawEntry of lines) {
		const outer = asRecord(rawEntry);
		let rec: Record<string, unknown> | null = outer;
		if (outer && typeof outer.line === "string") {
			try {
				rec = asRecord(JSON.parse(outer.line));
			} catch {
				rec = outer;
			}
		}
		if (!rec) continue;
		if (rec.event !== undefined && rec.event !== "poly.market_maker.rank") {
			continue;
		}
		if (rec.phase === "entry_scan" || rec.phase === "entry_scan_incomplete") {
			continue;
		}
		if (
			billingAccountId !== undefined &&
			rec.billing_account_id !== billingAccountId
		) {
			continue;
		}
		const digest = asNonEmptyString(rec.planner_digest);
		if (!digest) continue;
		distinct.add(digest);
		newest = pickNewestLokiState(newest, rec, outer?.ts);
	}
	return {
		plannerDigest: newest
			? asNonEmptyString(newest.event.planner_digest)
			: null,
		conflict: distinct.size > 1,
	};
}

/**
 * Extract the refusal reason from a `poly.account.algorithm-net-pnl.v1` response when `settled.net_pnl_usdc` is null.
 */
export function extractAlgorithmNetPnlUnavailableReason(data: unknown): string {
	const root = asRecord(data);
	const settled = asRecord(root?.settled);
	const posInt = (v: unknown) => typeof v === "number" && v > 0;
	if (posInt(settled?.unknown_fee_fills)) return "unknown_fee_fills";
	if (posInt(settled?.fill_size_unknown)) return "fill_size_unknown";
	if (posInt(settled?.net_short_tokens)) return "net_short_tokens";
	if (posInt(settled?.outcome_conflicts)) return "outcome_conflicts";
	if (posInt(settled?.lookback_truncated)) return "lookback_truncated";
	if (settled?.lookback_complete === false) return "lookback_incomplete";
	if (Array.isArray(root?.modes) && root.modes.length > 1) {
		return "mixed_ledger_modes";
	}
	if (settled?.markets === 0) return "no_settled_markets_in_window";
	return "net_pnl_unavailable";
}

/**
 * Pure parser for `/api/v1/poly/account/algorithms` (`poly.capability-plane.v1.contract.ts`)
 * paired with authoritative `planner_digest` telemetry (`poly.market_maker.rank`).
 * Reads `effectiveConfig.config.engineVersion` (never classifying withdrawn `realizedLegCap === true`
 * as `"v1"`, per `market-maker-pricing-engine` Rule 7, and never inferring `"v0"` over non-v0/v1 versions).
 */
export function parseAlgorithmLaneMetadata(
	algoData: unknown,
	telemetry?: {
		readonly billingAccountId?: string;
		readonly plannerDigest?: string | null;
		readonly plannerDigestConflict?: boolean;
		readonly plannerDigestUnavailableReason?: string | null;
		readonly lokiRankLines?: readonly unknown[];
	},
): {
	readonly engineVersion: "v0" | "v1" | "unknown";
	readonly plannerDigest: string | null;
	readonly plannerDigestConflict: boolean;
	readonly plannerDigestUnavailableReason: string | null;
	readonly realizedLegCap: boolean | null;
} {
	const root = asRecord(algoData);
	const list = asArray(root?.algorithms ?? root?.items);
	const makerRow = list
		.map(asRecord)
		.find(
			(r) =>
				r !== null &&
				(r.algorithmId === MAKER_ALGORITHM_ID ||
					r.algorithm_id === MAKER_ALGORITHM_ID ||
					r.id === MAKER_ALGORITHM_ID),
		);
	const effective = asRecord(makerRow?.effectiveConfig);
	const cfg = asRecord(effective?.config ?? makerRow?.config);
	const explicitVersion = asNonEmptyString(cfg?.engineVersion);
	const realized =
		typeof cfg?.realizedLegCap === "boolean" ? cfg.realizedLegCap : null;
	const engineVersion: "v0" | "v1" | "unknown" =
		realized === true
			? "unknown"
			: explicitVersion === "v1"
				? "v1"
				: explicitVersion === "v0" ||
						(explicitVersion === null && realized === false)
					? "v0"
					: "unknown";

	const fromLines = extractPlannerDigestFromLokiLines(
		telemetry?.lokiRankLines ?? [],
		telemetry?.billingAccountId,
	);

	const plannerDigest =
		asNonEmptyString(telemetry?.plannerDigest) ??
		fromLines.plannerDigest ??
		null;
	return {
		engineVersion,
		plannerDigest,
		plannerDigestConflict:
			Boolean(telemetry?.plannerDigestConflict) || fromLines.conflict,
		plannerDigestUnavailableReason:
			asNonEmptyString(telemetry?.plannerDigestUnavailableReason) ?? null,
		realizedLegCap: realized,
	};
}

async function readLokiPlannerDigest(
	operatorKey: string | null,
	env: "production" | "candidate-a",
	accountId: string,
	sinceMs: number,
	untilMs: number,
): Promise<{
	readonly plannerDigest: string | null;
	readonly conflict: boolean;
	readonly reason: string | null;
}> {
	if (!operatorKey) {
		return {
			plannerDigest: null,
			conflict: false,
			reason: "missing_operator_key",
		};
	}
	const safeAccountFilter = accountId.replace(/"/g, "");
	const qs = new URLSearchParams({
		env,
		limit: String(LOKI_RANK_LINE_LIMIT),
		start: new Date(sinceMs).toISOString(),
		end: new Date(untilMs).toISOString(),
		query: `|= "poly.market_maker.rank" |= "planner_digest" |= "${safeAccountFilter}"`,
	});
	const res = await fetchJsonWithTimeout<Record<string, unknown>>(
		`https://cognidao.org/api/v1/nodes/poly/observability/logs?${qs.toString()}`,
		{ headers: { Authorization: `Bearer ${operatorKey}` }, timeoutMs: 12_000 },
	);
	if (!res.ok || !res.data) {
		return {
			plannerDigest: null,
			conflict: false,
			reason: res.error ?? `loki_http_${res.status}`,
		};
	}
	const lines = asArray(res.data.lines ?? res.data.entries ?? res.data.logs);
	const extracted = extractPlannerDigestFromLokiLines(lines, accountId);
	if (lines.length >= LOKI_RANK_LINE_LIMIT) {
		return {
			plannerDigest: extracted.plannerDigest,
			conflict: extracted.conflict,
			reason: "loki_truncated",
		};
	}
	return {
		plannerDigest: extracted.plannerDigest,
		conflict: extracted.conflict,
		reason: extracted.plannerDigest === null ? "loki_rank_missing" : null,
	};
}

/** Pure parser for `/api/v1/metrics/goals` (`GoalsProgressSchema`) checking whether a KPI metricId is bound to `goal-dao-profit`. */
export function isGoalDaoProfitMetricBound(
	goalsData: unknown,
	metricId: string | null,
): boolean | null {
	const root = asRecord(goalsData);
	const goals = asArray(root?.goals);
	if (goals.length === 0) return null;
	const goal = goals
		.map(asRecord)
		.find((g) => g !== null && g.id === "goal-dao-profit");
	if (!goal) return false;
	if (!metricId) return false;
	const kpis = asArray(goal.kpis);
	return kpis.map(asRecord).some((k) => {
		if (!k) return false;
		const binding = asRecord(k.binding);
		const metric = asRecord(k.metric);
		return (
			binding?.metricId === metricId ||
			metric?.id === metricId ||
			k.metricId === metricId
		);
	});
}

function parseCliArgs(argv: readonly string[]): CliArgs {
	let sinceRaw = "4h";
	let prodAccountId = PROD_ACCOUNT_ID;
	let candidateAccountId = CANDIDATE_ACCOUNT_ID;
	let includeTradeTapeProxy = true;
	let json = false;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--json") json = true;
		else if (a === "--no-trade-tape-proxy") includeTradeTapeProxy = false;
		else if (a === "--since" && argv[i + 1]) sinceRaw = argv[++i] as string;
		else if (a === "--prod-account" && argv[i + 1])
			prodAccountId = argv[++i] as string;
		else if (a === "--candidate-account" && argv[i + 1])
			candidateAccountId = argv[++i] as string;
		else if (a === "--help" || a === "-h") {
			console.log(
				"Usage: tsx scripts/quant/v0-vs-v1-compare.ts [--since 4h] [--prod-account <uuid>] [--candidate-account <uuid>] [--no-trade-tape-proxy] [--json]",
			);
			process.exit(0);
		} else {
			throw new Error(`Unknown or incomplete flag: ${a}`);
		}
	}
	return {
		sinceMsAgo: parseDurationMs(sinceRaw),
		prodAccountId,
		candidateAccountId,
		includeTradeTapeProxy,
		json,
	};
}

async function gatherLaneInput(
	target: LaneTarget,
	operatorKey: string | null,
	sinceMs: number,
	untilMs: number,
): Promise<{
	readonly lane: MakerLaneEvaluationInput;
	readonly rawConditions: string[];
}> {
	const headers: Record<string, string> = target.nodeKey
		? { Authorization: `Bearer ${target.nodeKey}` }
		: {};
	const sinceIso = new Date(sinceMs).toISOString();
	const untilIso = new Date(untilMs).toISOString();
	const canCallWindowPnl = untilMs - sinceMs <= MAX_ALGO_PNL_WINDOW_MS;

	const unavailable = (error: string) =>
		Promise.resolve({ ok: false as const, status: 401, data: null, error });

	const [
		version,
		algoRes,
		portRes,
		recentAttempts,
		snapRes,
		pnlRes,
		metricsSummary,
		goalsRes,
	] = await Promise.all([
		readVersion(target.nodeUrl),
		target.nodeKey
			? fetchJsonWithTimeout<Record<string, unknown>>(
					`${target.nodeUrl}/api/v1/poly/account/algorithms?billing_account_id=${encodeURIComponent(target.billingAccountId)}`,
					{ headers, timeoutMs: 15_000 },
				)
			: unavailable("missing_node_key"),
		target.nodeKey
			? fetchJsonWithTimeout<Record<string, unknown>>(
					`${target.nodeUrl}/api/v1/poly/account/portfolio-snapshot?billing_account_id=${encodeURIComponent(target.billingAccountId)}`,
					{ headers, timeoutMs: 20_000 },
				)
			: unavailable("missing_node_key"),
		target.nodeKey
			? readRecentAttemptsGuard(
					target.nodeUrl,
					target.billingAccountId,
					headers,
					sinceMs,
				)
			: Promise.resolve({
					writerGuardStatus: "unavailable" as const,
					writerGuardReason: "missing_node_key",
					makerConditions: new Set<string>(),
					contaminatedConditions: new Set<string>(),
					attemptCount: 0,
				}),
		target.nodeKey
			? fetchJsonWithTimeout<Record<string, unknown>>(
					`${target.nodeUrl}/api/v1/poly/account/maker-ledger-snapshot?billing_account_id=${encodeURIComponent(target.billingAccountId)}&since=${encodeURIComponent(sinceIso)}&until=${encodeURIComponent(untilIso)}`,
					{ headers, timeoutMs: 20_000 },
				)
			: unavailable("missing_node_key"),
		!target.nodeKey
			? unavailable("missing_node_key")
			: !canCallWindowPnl
				? unavailable("window_exceeds_30d")
				: fetchJsonWithTimeout<Record<string, unknown>>(
						`${target.nodeUrl}/api/v1/poly/account/algorithm-net-pnl?billing_account_id=${encodeURIComponent(target.billingAccountId)}&algorithm_id=${MAKER_ALGORITHM_ID}&window_start=${encodeURIComponent(sinceIso)}&window_end=${encodeURIComponent(untilIso)}`,
						{ headers, timeoutMs: 20_000 },
					),
		target.nodeKey
			? readMetricsSummary(target.nodeUrl, target.billingAccountId, headers)
			: Promise.resolve({
					algoNetPnl: {
						status: "unavailable" as const,
						reason: "missing_node_key",
						metricId: null,
						value: null,
						measuredAt: null,
					},
					walletsPnl7d: [],
					dbHealth: {},
				}),
		target.nodeKey
			? fetchJsonWithTimeout<Record<string, unknown>>(
					`${target.nodeUrl}/api/v1/metrics/goals?history=none`,
					{ headers, timeoutMs: 15_000 },
				)
			: unavailable("missing_node_key"),
	]);

	const portfolioData = portRes.ok ? asRecord(portRes.data) : null;
	const overview = portfolioData ? asRecord(portfolioData.overview) : null;
	const walletAddress =
		asNonEmptyString(portfolioData?.address) ??
		asNonEmptyString(overview?.address);

	const control = target.nodeKey
		? parseMakerControlResponse(algoRes, version.buildSha, portfolioData)
		: {
				algorithmsEndpointStatus: "unavailable" as const,
				desiredEnabled: null,
				stopStatus: null,
				observationStatus: null,
				resolvedBuildSha: version.buildSha,
				buildShaSource: version.buildSha
					? ("version" as const)
					: ("none" as const),
				makerOpenOrders: null,
				makerOpenOrdersStatus: "open_orders_unavailable" as const,
				accountWideOpenOrders: null,
			};

	// Combine recent-attempts and snapshot writer_guard; never fall back to unfiltered activity.
	const snapData = snapRes.ok ? asRecord(snapRes.data) : null;
	const snapGuard = asRecord(snapData?.writer_guard);
	const contaminated = new Set(recentAttempts.contaminatedConditions);
	for (const c of [
		...asArray(snapGuard?.non_maker_fill_conditions),
		...asArray(snapGuard?.non_maker_decision_conditions),
	]) {
		if (typeof c === "string" && c.trim()) {
			contaminated.add(normalizeConditionKey(c));
		}
	}
	const snapGuardStatus = asNonEmptyString(snapGuard?.status);
	const writerGuardStatus: "applied" | "unavailable" =
		recentAttempts.writerGuardStatus === "applied" &&
		(!snapGuard || snapGuardStatus === "applied")
			? "applied"
			: "unavailable";
	const writerGuardReason =
		recentAttempts.writerGuardStatus !== "applied"
			? (recentAttempts.writerGuardReason ?? "recent_attempts_unavailable")
			: snapGuard && snapGuardStatus !== "applied"
				? (asNonEmptyString(snapGuard.reason) ??
					"snapshot_writer_guard_unavailable")
				: null;

	const activityRes = walletAddress
		? await readDataApiActivityBounded(walletAddress, sinceMs)
		: {
				fills: [] as readonly MakerFillInput[],
				truncated: false,
				error: "missing_wallet_address",
			};
	const makerFills =
		writerGuardStatus === "applied"
			? activityRes.fills.filter((f) => {
					const cid = normalizeConditionKey(f.conditionId);
					return (
						!contaminated.has(cid) && recentAttempts.makerConditions.has(cid)
					);
				})
			: [];

	const ledgerLegs: LedgerLegSummary[] | null =
		snapData && Array.isArray(snapData.legs)
			? snapData.legs
					.map(asRecord)
					.filter((r): r is Record<string, unknown> => r !== null)
					.map((l) => ({
						conditionId: String(l.condition_id ?? ""),
						tokenId: String(l.token_id ?? ""),
						side: String(l.side ?? ""),
						fillsCount: Number(l.fills_count ?? 0),
						shares: Number(l.shares ?? 0),
						notionalUsd: Number(l.notional_usd ?? 0),
						vwap: Number(l.vwap ?? 0),
					}))
			: null;

	const [loki, lokiRankDigest] = await Promise.all([
		readOperatorLokiHealth(
			"poly",
			target.env,
			operatorKey,
			target.billingAccountId,
			control.resolvedBuildSha,
			sinceMs,
			untilMs,
		),
		readLokiPlannerDigest(
			operatorKey,
			target.env,
			target.billingAccountId,
			sinceMs,
			untilMs,
		),
	]);

	const {
		engineVersion,
		plannerDigest,
		plannerDigestConflict,
		plannerDigestUnavailableReason,
		realizedLegCap,
	} = algoRes.ok
		? parseAlgorithmLaneMetadata(algoRes.data, {
				billingAccountId: target.billingAccountId,
				plannerDigest: lokiRankDigest.plannerDigest,
				plannerDigestConflict: lokiRankDigest.conflict,
				plannerDigestUnavailableReason: lokiRankDigest.reason,
			})
		: {
				engineVersion: "unknown" as const,
				plannerDigest: lokiRankDigest.plannerDigest,
				plannerDigestConflict: lokiRankDigest.conflict,
				plannerDigestUnavailableReason: lokiRankDigest.reason,
				realizedLegCap: null,
			};

	const pnlSettled = pnlRes.ok ? asRecord(pnlRes.data?.settled) : null;
	const pnlFallbackReason = pnlRes.ok
		? extractAlgorithmNetPnlUnavailableReason(pnlRes.data)
		: (pnlRes.error ?? "algorithm_net_pnl_unavailable");
	const windowNetPnl =
		pnlRes.ok && typeof pnlSettled?.net_pnl_usdc === "number"
			? {
					status: "available" as const,
					valueUsdc: pnlSettled.net_pnl_usdc,
					reason: null,
				}
			: {
					status: "unavailable" as const,
					valueUsdc: null,
					reason: pnlFallbackReason,
				};

	const goalBound = goalsRes.ok
		? isGoalDaoProfitMetricBound(
				goalsRes.data,
				metricsSummary.algoNetPnl.metricId,
			)
		: null;

	const rawConditions = [
		...new Set(makerFills.map((f) => normalizeConditionKey(f.conditionId))),
	];

	return {
		rawConditions,
		lane: {
			label: target.label,
			env: target.env,
			billingAccountId: target.billingAccountId,
			walletAddress,
			buildSha: control.resolvedBuildSha,
			plannerDigest,
			plannerDigestConflict,
			plannerDigestUnavailableReason,
			engineVersion,
			realizedLegCap,
			sinceMs,
			untilMs,
			fills: makerFills,
			activityTruncated: activityRes.truncated,
			activityError:
				writerGuardStatus === "unavailable"
					? (writerGuardReason ?? "writer_guard_unavailable")
					: activityRes.error,
			ledgerLegs,
			ledgerFillsTruncated: snapData?.fills_truncated === true,
			ledgerUnavailableReason: snapRes.ok ? null : snapRes.error,
			writerGuardStatus,
			writerGuardReason,
			marks: {},
			contaminatedConditions: contaminated,
			cancel: loki.cancel,
			windowNetPnl,
			kpiNetPnl7d: {
				status:
					metricsSummary.algoNetPnl.status === "available" &&
					metricsSummary.algoNetPnl.value !== null
						? "available"
						: "unavailable",
				valueUsdc: metricsSummary.algoNetPnl.value,
				reason: metricsSummary.algoNetPnl.reason,
				metricId: metricsSummary.algoNetPnl.metricId,
				goalBound,
			},
		},
	};
}

async function main(): Promise<void> {
	const fallback = loadDotEnvCogniFallback();
	const args = parseCliArgs(process.argv.slice(2));
	const untilMs = Date.now();
	const sinceMs = untilMs - args.sinceMsAgo;

	const prodKey = getEnvOrFallback(fallback, "COGNI_NODE_API_KEY");
	const candKey = getEnvOrFallback(
		fallback,
		"COGNI_NODE_API_KEY_CANDIDATE",
		"COGNI_NODE_API_KEY",
	);
	const opKey = getEnvOrFallback(
		fallback,
		"COGNI_OPERATOR_NODE_API_KEY",
		"COGNI_OPERATOR_API_KEY",
	);

	const [prodRaw, candRaw] = await Promise.all([
		gatherLaneInput(
			{
				label: "v0_prod",
				env: "production",
				nodeUrl: "https://poly.cognidao.org",
				billingAccountId: args.prodAccountId,
				nodeKey: prodKey,
			},
			opKey,
			sinceMs,
			untilMs,
		),
		gatherLaneInput(
			{
				label: "v1_candidate",
				env: "candidate-a",
				nodeUrl: "https://poly-test.cognidao.org",
				billingAccountId: args.candidateAccountId,
				nodeKey: candKey,
			},
			opKey,
			sinceMs,
			untilMs,
		),
	]);

	const allConditions = [
		...new Set([...prodRaw.rawConditions, ...candRaw.rawConditions]),
	];
	const [rn1Res, marks, prodTape, candTape] = await Promise.all([
		allConditions.length > 0
			? readDataApiActivityBounded(RN1_WALLET_ADDRESS, sinceMs)
			: Promise.resolve({
					fills: [] as readonly MakerFillInput[],
					truncated: false,
					error: null,
				}),
		allConditions.length > 0
			? readGammaMarks(allConditions)
			: Promise.resolve({} as Record<string, MarketMark>),
		args.includeTradeTapeProxy && prodRaw.rawConditions.length > 0
			? readTradesByCondition(
					prodRaw.rawConditions,
					sinceMs,
					prodRaw.lane.walletAddress,
				)
			: Promise.resolve({
					tradesByCondition: {} as Record<string, MakerTradePrint[]>,
					truncated: new Set<string>(),
				}),
		args.includeTradeTapeProxy && candRaw.rawConditions.length > 0
			? readTradesByCondition(
					candRaw.rawConditions,
					sinceMs,
					candRaw.lane.walletAddress,
				)
			: Promise.resolve({
					tradesByCondition: {} as Record<string, MakerTradePrint[]>,
					truncated: new Set<string>(),
				}),
	]);

	const report = compareMarketMakerVersions({
		generatedAtIso: new Date(untilMs).toISOString(),
		window: { sinceMs, untilMs },
		v0: {
			...prodRaw.lane,
			rn1Fills: rn1Res.fills,
			marks,
			tradesByCondition: prodTape.tradesByCondition,
			truncatedTradeConditions: prodTape.truncated,
		},
		v1: {
			...candRaw.lane,
			rn1Fills: rn1Res.fills,
			marks,
			tradesByCondition: candTape.tradesByCondition,
			truncatedTradeConditions: candTape.truncated,
		},
	});

	if (args.json) {
		console.log(JSON.stringify(report, null, 2));
		return;
	}
	if (rn1Res.error || rn1Res.truncated) {
		console.warn(
			`[rn1_benchmark] incomplete: error=${String(rn1Res.error)} truncated=${String(rn1Res.truncated)}`,
		);
	}

	const fmt = (s: typeof report.v0) =>
		[
			`[${s.label}] env=${s.env} acct=${s.billingAccountId.slice(0, 8)} sha=${s.buildSha?.slice(0, 8) ?? "none"} digest=${s.plannerDigest?.slice(0, 8) ?? "none"} engine=${s.engineVersion} realizedLegCap=${String(s.realizedLegCap)} writerGuard=${s.writerGuard.status}`,
			`  cancelP95Ms=${String(s.cancel.p95Ms)} (p50=${String(s.cancel.p50Ms)}, n=${s.cancel.n}, censored=${s.cancel.censored}, gate=${String(s.cancel.gatePassed)})`,
			`  cohort: markets=${s.inventory.cohortMarkets} settled=${s.inventory.settledMarkets} twoSided=${s.inventory.twoSidedMarkets} weightedPairCost=${s.inventory.weightedPairCost?.toFixed(4) ?? "null"} matchedShares=${s.inventory.totalMatchedShares.toFixed(2)} unmatchedShares=${s.inventory.totalUnmatchedShares.toFixed(2)} matchRatio=${s.inventory.matchedShareRatio?.toFixed(3) ?? "null"} rn1DeltaCents=${s.inventory.deltaVsRn1Cents?.toFixed(2) ?? "null"}`,
			`  markout30s(${s.markout30s.source}): n=${s.markout30s.n} missing=${s.markout30s.missingCount} mean=${s.markout30s.mean?.toFixed(4) ?? "null"} t=${s.markout30s.tStat?.toFixed(2) ?? "null"} partial=${String(s.markout30s.partial)}`,
			`  markout60s(${s.markout60s.source}): n=${s.markout60s.n} missing=${s.markout60s.missingCount} mean=${s.markout60s.mean?.toFixed(4) ?? "null"} t=${s.markout60s.tStat?.toFixed(2) ?? "null"} partial=${String(s.markout60s.partial)}`,
			`  reconcile(/v2/activity vs ledger): status=${s.reconciliation.status}(${s.reconciliation.reason ?? "ok"}) actShares=${s.reconciliation.activityShares.toFixed(2)} ledgerShares=${String(s.reconciliation.ledgerShares?.toFixed(2) ?? null)} | windowNetPnl=${s.windowNetPnl.status}(${String(s.windowNetPnl.valueUsdc ?? s.windowNetPnl.reason)}) kpiNetPnl7d=${s.kpiNetPnl7d.status}(bound=${String(s.kpiNetPnl7d.goalBound)},${String(s.kpiNetPnl7d.valueUsdc ?? s.kpiNetPnl7d.reason)})`,
		].join("\n");

	console.log(
		`Window: ${new Date(sinceMs).toISOString()} -> ${report.generatedAtIso}`,
	);
	console.log(fmt(report.v0));
	console.log(fmt(report.v1));
	console.log(
		`[delta v1-v0] cancelP95Ms=${String(report.deltas.cancelP95Ms)} pairCostCents=${report.deltas.weightedPairCostCents?.toFixed(2) ?? "null"} matchRatio=${report.deltas.matchedShareRatio?.toFixed(3) ?? "null"} unmatchedUsd=${report.deltas.unmatchedExposureUsd.toFixed(2)} markout30sCents=${report.deltas.markout30sCents?.toFixed(2) ?? "null"} markout60sCents=${report.deltas.markout60sCents?.toFixed(2) ?? "null"}`,
	);
	console.log(
		`[v2Gate] ready=${String(report.v2PromotionGate.ready)} unmet=${JSON.stringify(report.v2PromotionGate.unmetPrerequisites)}`,
	);
}

const isMain =
	typeof process.argv[1] === "string" &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
	main().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	});
}
