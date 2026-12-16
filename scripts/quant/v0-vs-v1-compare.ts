#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Automated read-only `v0` (prod, 2aa53f4c) vs `v1` (candidate-a, cbc751e0)
 * live comparison & `cancelP95Ms` calibration CLI (`market-making-roadmap` P2–P4).
 *
 * Reads:
 * - `/version`, `/api/v1/poly/account/algorithms`, `/portfolio-snapshot`
 * - `/api/v1/poly/account/recent-attempts` (writer guard isolating maker conditions)
 * - `/api/v1/poly/account/maker-ledger-snapshot` & `/algorithm-net-pnl` (ledger truth)
 * - `/api/v1/metrics` (`poly.algorithm-net-pnl@1` KPI) & `goal-dao-profit` bindings
 * - Operator Loki `poly.quote_session.cancel_timing` (build-pinned `cancelP95Ms`)
 * - Polymarket Data API `/v2/activity` (maker + RN1 control; NEVER `/v2/trades` for fills)
 * - Optional `/v2/trades?taker_only=false` trade-tape proxy (strictly labeled `"trade_tape_proxy"`)
 *
 * Usage:
 *   set -a && source .env.cogni && set +a
 *   pnpm exec tsx scripts/quant/v0-vs-v1-compare.ts [--since 4h] [--json]
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	type CancelHealthInput,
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
	selectCancelLatencySamples,
	summarizeCancelLatency,
} from "../../app/src/features/trading/cancel-latency";
import {
	parseDataApiActivityRow,
	parseDataApiTradeRow,
	parseRecentAttemptRow,
} from "./maker-quant-health-read";

const PROD_ACCOUNT_ID = "2aa53f4c-65bd-40af-8b53-b41722e39d4f";
const CANDIDATE_ACCOUNT_ID = "cbc751e0-e86f-48bb-9655-891e2be67ba5";
const MAKER_ALGORITHM_ID = "poly.market-maker.two-sided";
const DATA_API_BASE = "https://data-api.polymarket.com";
const GAMMA_API_BASE = "https://gamma-api.polymarket.com";
const OPERATOR_LOKI_BASE = "https://cognidao.org/api/v1/nodes/poly";
const LOKI_LIMIT = 1_000;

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

function loadEnvFallback(): Record<string, string> {
	const out: Record<string, string> = {};
	const envPath = path.resolve(process.cwd(), ".env.cogni");
	if (!fs.existsSync(envPath)) return out;
	for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
		const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
		if (m?.[1] && m[2]) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
	}
	return out;
}

function envVal(
	fallback: Record<string, string>,
	...names: string[]
): string | null {
	for (const n of names) {
		const v = process.env[n] ?? fallback[n];
		if (v?.trim()) return v.trim();
	}
	return null;
}

function parseDurationMs(raw: string): number {
	const m = raw.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i);
	if (!m) throw new Error(`Invalid --since duration: ${raw}`);
	const mult =
		m[2]?.toLowerCase() === "ms"
			? 1
			: m[2]?.toLowerCase() === "s"
				? 1_000
				: m[2]?.toLowerCase() === "m"
					? 60_000
					: m[2]?.toLowerCase() === "h"
						? 3_600_000
						: 86_400_000;
	return Math.round(Number(m[1]) * mult);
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

async function fetchJson<T>(
	url: string,
	headers: Record<string, string> = {},
	timeoutMs = 20_000,
): Promise<{
	ok: boolean;
	status: number;
	data: T | null;
	error: string | null;
}> {
	try {
		const res = await fetch(url, {
			headers,
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) {
			return {
				ok: false,
				status: res.status,
				data: null,
				error: `http_${res.status}`,
			};
		}
		return {
			ok: true,
			status: res.status,
			data: (await res.json()) as T,
			error: null,
		};
	} catch (err) {
		return {
			ok: false,
			status: 0,
			data: null,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

async function readDataApiActivity(
	walletAddress: string,
	sinceMs: number,
): Promise<MakerFillInput[]> {
	const fills: MakerFillInput[] = [];
	const startSec = Math.floor(sinceMs / 1000);
	let cursor: string | null = null;
	for (let p = 0; p < 20; p++) {
		const url = new URL("/v2/activity", DATA_API_BASE);
		url.searchParams.set("user", walletAddress);
		url.searchParams.set("type", "TRADE");
		url.searchParams.set("start", String(startSec));
		url.searchParams.set("limit", "500");
		if (cursor) url.searchParams.set("cursor", cursor);
		const res = await fetchJson<{
			data?: unknown[];
			pagination?: { has_more?: boolean; next_cursor?: string };
		}>(url.toString());
		if (!res.ok || !res.data?.data) break;
		for (const item of res.data.data) {
			const parsed = parseDataApiActivityRow(item);
			if (parsed) fills.push(parsed);
		}
		if (!res.data.pagination?.has_more || !res.data.pagination.next_cursor)
			break;
		cursor = res.data.pagination.next_cursor;
	}
	return fills;
}

async function readTradeTapeProxy(
	conditionIds: readonly string[],
	sinceMs: number,
	ownWalletsLower: ReadonlySet<string>,
): Promise<{
	tradesByCondition: Record<string, MakerTradePrint[]>;
	truncated: Set<string>;
}> {
	const tradesByCondition: Record<string, MakerTradePrint[]> = {};
	const truncated = new Set<string>();
	for (const cid of conditionIds) {
		const prints: MakerTradePrint[] = [];
		let cursor: string | null = null;
		let exhausted = false;
		for (let p = 0; p < 40; p++) {
			const url = new URL("/v2/trades", DATA_API_BASE);
			url.searchParams.set("condition", cid);
			url.searchParams.set("taker_only", "false");
			url.searchParams.set("limit", "500");
			if (cursor) url.searchParams.set("cursor", cursor);
			const res = await fetchJson<{
				data?: Array<Record<string, unknown>>;
				pagination?: { has_more?: boolean; next_cursor?: string };
			}>(url.toString(), {}, 15_000);
			if (!res.ok || !res.data?.data) break;
			let beforeWindow = false;
			for (const row of res.data.data) {
				const tsRaw = Number(row.timestamp);
				if (
					Number.isFinite(tsRaw) &&
					(tsRaw < 1e12 ? tsRaw * 1000 : tsRaw) < sinceMs
				) {
					beforeWindow = true;
				}
				const trader = String(row.proxy_wallet ?? "").toLowerCase();
				if (trader && ownWalletsLower.has(trader)) continue;
				const parsed = parseDataApiTradeRow(row, null);
				if (parsed) prints.push(parsed);
			}
			if (
				beforeWindow ||
				!res.data.pagination?.has_more ||
				!res.data.pagination.next_cursor
			) {
				exhausted = true;
				break;
			}
			cursor = res.data.pagination.next_cursor;
		}
		if (!exhausted) truncated.add(cid);
		tradesByCondition[cid] = prints;
	}
	return { tradesByCondition, truncated };
}

async function readGammaMarks(
	conditionIds: readonly string[],
): Promise<Record<string, MarketMark>> {
	const marks: Record<string, MarketMark> = {};
	for (let i = 0; i < conditionIds.length; i += 40) {
		const batch = conditionIds.slice(i, i + 40);
		for (const closed of [false, true]) {
			const url = new URL("/markets", GAMMA_API_BASE);
			for (const cid of batch) url.searchParams.append("condition_ids", cid);
			url.searchParams.set("closed", String(closed));
			url.searchParams.set("limit", "100");
			const res = await fetchJson<Array<Record<string, unknown>>>(
				url.toString(),
				{},
				15_000,
			);
			if (!res.ok || !Array.isArray(res.data)) continue;
			for (const row of res.data) {
				if (typeof row.conditionId !== "string") continue;
				const cid = normalizeConditionKey(row.conditionId);
				const tokens = JSON.parse(String(row.clobTokenIds ?? "[]")) as string[];
				const prices = JSON.parse(
					String(row.outcomePrices ?? "[]"),
				) as string[];
				const tokenPrices: Record<string, number> = {};
				for (let k = 0; k < tokens.length; k++) {
					const tid = tokens[k];
					const px = Number(prices[k]);
					if (tid && Number.isFinite(px)) tokenPrices[tid] = px;
				}
				marks[cid] = {
					closed: typeof row.closed === "boolean" ? row.closed : null,
					tokenPrices,
					title: typeof row.question === "string" ? row.question : null,
					slug: typeof row.slug === "string" ? row.slug : null,
				};
			}
		}
	}
	return marks;
}

async function readCancelHealthFromLoki(
	env: "production" | "candidate-a",
	billingAccountId: string,
	buildSha: string | null,
	operatorKey: string | null,
	sinceMs: number,
	untilMs: number,
): Promise<CancelHealthInput> {
	if (!operatorKey) {
		return {
			status: "unavailable",
			reason: "missing_operator_key",
			buildSha,
			n: 0,
			censored: 0,
			p50Ms: null,
			p95Ms: null,
			source: "loki",
		};
	}
	if (!buildSha) {
		return {
			status: "unavailable",
			reason: "missing_build_sha",
			buildSha: null,
			n: 0,
			censored: 0,
			p50Ms: null,
			p95Ms: null,
			source: "loki",
		};
	}
	const url = new URL(`${OPERATOR_LOKI_BASE}/observability/logs`);
	url.searchParams.set("env", env);
	url.searchParams.set("service", "app");
	url.searchParams.set("start", new Date(sinceMs).toISOString());
	url.searchParams.set("end", new Date(untilMs).toISOString());
	url.searchParams.set("limit", String(LOKI_LIMIT));
	url.searchParams.set(
		"query",
		`{service="app"} |= "poly.quote_session.cancel_timing"`,
	);
	const res = await fetchJson<{ lines?: Array<{ line?: string }> }>(
		url.toString(),
		{ Authorization: `Bearer ${operatorKey}` },
	);
	if (!res.ok || !res.data?.lines) {
		return {
			status: "unavailable",
			reason: res.error ?? "loki_unavailable",
			buildSha,
			n: 0,
			censored: 0,
			p50Ms: null,
			p95Ms: null,
			source: "loki",
		};
	}
	const parsed: Array<Record<string, unknown> & { time: string }> = [];
	const seen = new Set<string>();
	for (const row of res.data.lines) {
		if (typeof row.line !== "string") continue;
		try {
			const rec = JSON.parse(row.line) as Record<string, unknown>;
			if (typeof rec.time !== "string") continue;
			const k = `${String(rec.order_id)}|${rec.time}|${String(rec.path)}`;
			if (seen.has(k)) continue;
			seen.add(k);
			parsed.push(rec as Record<string, unknown> & { time: string });
		} catch {
			// skip malformed line
		}
	}
	parsed.sort((a, b) => a.time.localeCompare(b.time));
	const selection = selectCancelLatencySamples(parsed, {
		buildSha,
		billingAccountId,
		includePaths: ["replace", "blocked", "eager"],
	});
	const summary = summarizeCancelLatency(selection.samples.map((s) => s.ms));
	const lastTime = selection.samples.at(-1)?.record.time;
	return {
		status: "available",
		buildSha,
		expectedBuildSha: buildSha,
		observedAtMs: lastTime ? Date.parse(lastTime) : null,
		n: summary.n,
		censored: summary.censored,
		p50Ms: summary.p50Ms,
		p95Ms: summary.p95Ms,
		allRecords: parsed.length,
		droppedOtherBuild: selection.droppedOtherBuild,
		droppedOtherAccount: selection.droppedOtherAccount,
		source: "loki",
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
	const headers = target.nodeKey
		? { Authorization: `Bearer ${target.nodeKey}` }
		: {};
	const sinceIso = new Date(sinceMs).toISOString();
	const untilIso = new Date(untilMs).toISOString();

	const [verRes, algoRes, portRes, snapRes, pnlRes, attRes, metRes] =
		await Promise.all([
			fetchJson<{ buildSha?: string }>(`${target.nodeUrl}/version`),
			target.nodeKey
				? fetchJson<{ algorithms?: Array<Record<string, unknown>> }>(
						`${target.nodeUrl}/api/v1/poly/account/algorithms?billing_account_id=${encodeURIComponent(target.billingAccountId)}`,
						headers,
					)
				: Promise.resolve({
						ok: false,
						status: 401,
						data: null,
						error: "missing_node_key",
					}),
			target.nodeKey
				? fetchJson<Record<string, unknown>>(
						`${target.nodeUrl}/api/v1/poly/account/portfolio-snapshot?billing_account_id=${encodeURIComponent(target.billingAccountId)}`,
						headers,
					)
				: Promise.resolve({
						ok: false,
						status: 401,
						data: null,
						error: "missing_node_key",
					}),
			target.nodeKey
				? fetchJson<{ legs?: Array<Record<string, unknown>> }>(
						`${target.nodeUrl}/api/v1/poly/account/maker-ledger-snapshot?billing_account_id=${encodeURIComponent(target.billingAccountId)}&since=${encodeURIComponent(sinceIso)}&until=${encodeURIComponent(untilIso)}`,
						headers,
					)
				: Promise.resolve({
						ok: false,
						status: 401,
						data: null,
						error: "missing_node_key",
					}),
			target.nodeKey
				? fetchJson<{ settled?: { net_pnl_usdc?: number | null } }>(
						`${target.nodeUrl}/api/v1/poly/account/algorithm-net-pnl?billing_account_id=${encodeURIComponent(target.billingAccountId)}&algorithm_id=${MAKER_ALGORITHM_ID}&window_start=${encodeURIComponent(sinceIso)}&window_end=${encodeURIComponent(untilIso)}`,
						headers,
					)
				: Promise.resolve({
						ok: false,
						status: 401,
						data: null,
						error: "missing_node_key",
					}),
			target.nodeKey
				? fetchJson<{ attempts?: unknown[] }>(
						`${target.nodeUrl}/api/v1/poly/account/recent-attempts?billing_account_id=${encodeURIComponent(target.billingAccountId)}&mode=live&since=${encodeURIComponent(sinceIso)}&limit=200`,
						headers,
					)
				: Promise.resolve({
						ok: false,
						status: 401,
						data: null,
						error: "missing_node_key",
					}),
			target.nodeKey
				? fetchJson<{ items?: Array<Record<string, unknown>> }>(
						`${target.nodeUrl}/api/v1/metrics`,
						headers,
					)
				: Promise.resolve({
						ok: false,
						status: 401,
						data: null,
						error: "missing_node_key",
					}),
		]);

	const makerRow = algoRes.data?.algorithms?.find(
		(a) => a.algorithmId === MAKER_ALGORITHM_ID || a.id === MAKER_ALGORITHM_ID,
	);
	const obs = (makerRow?.observation ?? null) as Record<string, unknown> | null;
	const cfg = (makerRow?.config ?? null) as Record<string, unknown> | null;
	const buildSha =
		(typeof obs?.buildSha === "string" ? obs.buildSha : null) ??
		verRes.data?.buildSha ??
		null;
	const plannerDigest =
		typeof obs?.plannerDigest === "string" ? obs.plannerDigest : null;
	const engineVersion: "v0" | "v1" | "unknown" =
		cfg?.realizedLegCap === false
			? "v0"
			: cfg?.realizedLegCap === true
				? "v1"
				: target.label === "v0_prod"
					? "v0"
					: "v1";

	const overview = (portRes.data?.overview ?? null) as Record<
		string,
		unknown
	> | null;
	const walletAddress =
		(typeof portRes.data?.address === "string" ? portRes.data.address : null) ??
		(typeof overview?.address === "string" ? overview.address : null);

	const makerConds = new Set<string>();
	const contaminatedConds = new Set<string>();
	for (const item of attRes.data?.attempts ?? []) {
		const row = parseRecentAttemptRow(item);
		if (!row?.conditionId) continue;
		if (row.algorithmId === MAKER_ALGORITHM_ID) makerConds.add(row.conditionId);
		else contaminatedConds.add(row.conditionId);
	}

	const rawActivity = walletAddress
		? await readDataApiActivity(walletAddress, sinceMs)
		: [];
	const makerFills =
		makerConds.size > 0
			? rawActivity.filter((f) =>
					makerConds.has(normalizeConditionKey(f.conditionId)),
				)
			: rawActivity;

	const ledgerLegs: LedgerLegSummary[] | null =
		snapRes.ok && snapRes.data?.legs
			? snapRes.data.legs.map((l) => ({
					conditionId: String(l.condition_id ?? ""),
					tokenId: String(l.token_id ?? ""),
					side: String(l.side ?? ""),
					fillsCount: Number(l.fills_count ?? 0),
					shares: Number(l.shares ?? 0),
					notionalUsd: Number(l.notional_usd ?? 0),
					vwap: Number(l.vwap ?? 0),
				}))
			: null;

	const cancel = await readCancelHealthFromLoki(
		target.env,
		target.billingAccountId,
		buildSha,
		operatorKey,
		sinceMs,
		untilMs,
	);

	const kpiItem = metRes.data?.items?.find((it) => {
		const def = it.definition as Record<string, unknown> | undefined;
		const spec = def?.spec as Record<string, unknown> | undefined;
		const params = spec?.params as Record<string, unknown> | undefined;
		return (
			spec?.calculatorId === "poly.algorithm-net-pnl@1" &&
			params?.billing_account_id === target.billingAccountId
		);
	});
	const latestKpi = kpiItem?.latestAttempt as
		| Record<string, unknown>
		| undefined;
	const ledgerPnl = pnlRes.ok
		? (pnlRes.data?.settled?.net_pnl_usdc ?? null)
		: null;
	const kpiPnl =
		latestKpi?.status === "ok" && typeof latestKpi.value === "number"
			? latestKpi.value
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
			buildSha,
			plannerDigest,
			engineVersion,
			sinceMs,
			untilMs,
			fills: makerFills,
			ledgerLegs,
			ledgerUnavailableReason: snapRes.ok ? null : snapRes.error,
			marks: {},
			contaminatedConditions: contaminatedConds,
			cancel,
			algoNetPnlStatus:
				kpiPnl !== null || ledgerPnl !== null ? "available" : "unavailable",
			algoNetPnlUsdc: kpiPnl ?? ledgerPnl,
			algoNetPnlReason:
				kpiPnl !== null
					? null
					: typeof latestKpi?.reason === "string"
						? latestKpi.reason
						: pnlRes.ok
							? "no_settled_markets_in_window"
							: (pnlRes.error ?? "metric_not_bound"),
		},
	};
}

async function main(): Promise<void> {
	const fallback = loadEnvFallback();
	const args = parseCliArgs(process.argv.slice(2));
	const untilMs = Date.now();
	const sinceMs = untilMs - args.sinceMsAgo;

	const prodKey = envVal(fallback, "COGNI_NODE_API_KEY");
	const candKey = envVal(
		fallback,
		"COGNI_NODE_API_KEY_CANDIDATE",
		"COGNI_NODE_API_KEY",
	);
	const opKey = envVal(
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
	const ownWallets = new Set(
		[prodRaw.lane.walletAddress, candRaw.lane.walletAddress]
			.filter((w): w is string => Boolean(w))
			.map((w) => w.toLowerCase()),
	);
	const [rn1Fills, marks, tradeTape] = await Promise.all([
		allConditions.length > 0
			? readDataApiActivity(RN1_WALLET_ADDRESS, sinceMs)
			: Promise.resolve([]),
		allConditions.length > 0
			? readGammaMarks(allConditions)
			: Promise.resolve({}),
		args.includeTradeTapeProxy && allConditions.length > 0
			? readTradeTapeProxy(allConditions, sinceMs, ownWallets)
			: Promise.resolve({
					tradesByCondition: {},
					truncated: new Set<string>(),
				}),
	]);

	const report = compareMarketMakerVersions({
		generatedAtIso: new Date(untilMs).toISOString(),
		window: { sinceMs, untilMs },
		v0: {
			...prodRaw.lane,
			rn1Fills,
			marks,
			tradesByCondition: tradeTape.tradesByCondition,
			truncatedTradeConditions: tradeTape.truncated,
		},
		v1: {
			...candRaw.lane,
			rn1Fills,
			marks,
			tradesByCondition: tradeTape.tradesByCondition,
			truncatedTradeConditions: tradeTape.truncated,
		},
	});

	if (args.json) {
		console.log(JSON.stringify(report, null, 2));
		return;
	}

	const fmt = (s: typeof report.v0) =>
		[
			`[${s.label}] env=${s.env} acct=${s.billingAccountId.slice(0, 8)} sha=${s.buildSha?.slice(0, 8) ?? "none"} engine=${s.engineVersion}`,
			`  cancelP95Ms=${String(s.cancel.p95Ms)} (p50=${String(s.cancel.p50Ms)}, n=${s.cancel.n}, censored=${s.cancel.censored}, gate=${String(s.cancel.gatePassed)})`,
			`  cohort: markets=${s.inventory.cohortMarkets} twoSided=${s.inventory.twoSidedMarkets} weightedPairCost=${s.inventory.weightedPairCost?.toFixed(4) ?? "null"} matchedShares=${s.inventory.totalMatchedShares.toFixed(2)} unmatchedShares=${s.inventory.totalUnmatchedShares.toFixed(2)} matchRatio=${s.inventory.matchedShareRatio?.toFixed(3) ?? "null"} rn1DeltaCents=${s.inventory.deltaVsRn1Cents?.toFixed(2) ?? "null"}`,
			`  markout30s(${s.markout30s.source}): n=${s.markout30s.n} missing=${s.markout30s.missingCount} mean=${s.markout30s.mean?.toFixed(4) ?? "null"} t=${s.markout30s.tStat?.toFixed(2) ?? "null"}`,
			`  markout60s(${s.markout60s.source}): n=${s.markout60s.n} missing=${s.markout60s.missingCount} mean=${s.markout60s.mean?.toFixed(4) ?? "null"} t=${s.markout60s.tStat?.toFixed(2) ?? "null"}`,
			`  reconcile(/v2/activity vs ledger): status=${s.reconciliation.status} actFills=${s.reconciliation.activityFillCount} ledgerFills=${String(s.reconciliation.ledgerFillCount)} algoNetPnl=${s.algoNetPnl.status}(${String(s.algoNetPnl.valueUsdc ?? s.algoNetPnl.reason)})`,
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
