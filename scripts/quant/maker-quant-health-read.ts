// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Read-only production/candidate market-maker quant & health CLI (`story.5043`, Task A).
 * Evaluates pair cost, closed-market residual losses, 60s markout, cancel latency,
 * algorithms control/open-order invariants, writer guard, and metric endpoints.
 * Never mutates account state (`poly.account:write` is never called).
 */

import fs from "node:fs";
import path from "node:path";
import {
	type CancelHealthInput,
	computeMakerNightStartMs,
	evaluateMakerQuantHealth,
	type MakerControlHealthInput,
	type MakerFillInput,
	type MakerQuantHealthReport,
	type MakerTradePrint,
	type MarketMark,
	normalizeConditionKey,
	type WriterGuardStatus,
} from "../../app/src/features/algorithms/market-maker/quant-health";
import {
	selectCancelLatencySamples,
	summarizeCancelLatency,
} from "../../app/src/features/trading/cancel-latency";
import { marketMakerTargetId } from "../../app/src/shared/util/poly-target-id";

const MAKER_ALGORITHM_ID = "poly.market-maker.two-sided";
const PROD_BILLING_ACCOUNT_ID = "2aa53f4c-65bd-40af-8b53-b41722e39d4f";
const DATA_API_BASE = "https://data-api.polymarket.com";
const GAMMA_API_BASE = "https://gamma-api.polymarket.com";
const OPERATOR_LOKI_BASE = "https://cognidao.org/api/v1/nodes";
const LEDGER_PAGE_LIMIT = 200;
const LEDGER_MAX_PAGES = 20;
const ACTIVITY_PAGE_LIMIT = 500;
const ACTIVITY_MAX_PAGES = 40;
const TAPE_PAGE_LIMIT = 500;
const TAPE_MAX_PAGES = 100;
const GAMMA_BATCH_SIZE = 50;

interface CliOptions {
	readonly env: "production" | "candidate-a";
	readonly nodeUrl: string;
	readonly operatorNodeSlug: string;
	readonly billingAccountId: string;
	readonly sinceMsAgo: number;
	readonly json: boolean;
}

function parseDurationMs(raw: string): number {
	const m = raw.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i);
	if (!m) {
		throw new Error(
			`Invalid --since duration "${raw}" (use e.g. 2h, 90m, 24h)`,
		);
	}
	const value = Number(m[1]);
	const unit = m[2].toLowerCase();
	const mult =
		unit === "ms"
			? 1
			: unit === "s"
				? 1_000
				: unit === "m"
					? 60_000
					: unit === "h"
						? 3_600_000
						: 86_400_000;
	return Math.round(value * mult);
}

function loadDotEnvCogniFallback(): Record<string, string> {
	const out: Record<string, string> = {};
	const envPath = path.resolve(process.cwd(), ".env.cogni");
	if (!fs.existsSync(envPath)) return out;
	const raw = fs.readFileSync(envPath, "utf8");
	for (const line of raw.split("\n")) {
		const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
		if (!m) continue;
		const key = m[1];
		const val = m[2].replace(/^["']|["']$/g, "");
		if (val) out[key] = val;
	}
	return out;
}

function getEnvOrFallback(
	fallback: Record<string, string>,
	...names: string[]
): string | null {
	for (const name of names) {
		const v = process.env[name] ?? fallback[name];
		if (v?.trim()) return v.trim();
	}
	return null;
}

function parseCliArgs(
	argv: readonly string[],
	fallbackEnv: Record<string, string>,
): CliOptions {
	let env: "production" | "candidate-a" = "production";
	let nodeUrlOverride: string | null = null;
	let accountOverride: string | null = null;
	let sinceRaw = "2h";
	let json = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			console.log(
				"Usage: tsx scripts/quant/maker-quant-health-read.ts [--env production|candidate-a] [--account <uuid>] [--since 2h] [--node-url <url>] [--json]",
			);
			process.exit(0);
		}
		if (arg === "--json") {
			json = true;
			continue;
		}
		if (arg === "--env" && argv[i + 1]) {
			const val = argv[++i];
			if (val !== "production" && val !== "candidate-a") {
				throw new Error(`Invalid --env "${val}"`);
			}
			env = val;
			continue;
		}
		if (arg === "--account" && argv[i + 1]) {
			accountOverride = argv[++i];
			continue;
		}
		if (arg === "--since" && argv[i + 1]) {
			sinceRaw = argv[++i];
			continue;
		}
		if (arg === "--node-url" && argv[i + 1]) {
			nodeUrlOverride = argv[++i];
			continue;
		}
		throw new Error(`Unknown or incomplete argument: ${arg}`);
	}

	const nodeUrl =
		nodeUrlOverride ??
		(env === "production"
			? "https://poly.cognidao.org"
			: "https://poly-test.cognidao.org");
	const billingAccountId =
		accountOverride ??
		(env === "production"
			? (getEnvOrFallback(fallbackEnv, "COGNI_PROD_BILLING_ACCOUNT_ID") ??
				PROD_BILLING_ACCOUNT_ID)
			: getEnvOrFallback(fallbackEnv, "COGNI_CANDIDATE_BILLING_ACCOUNT_ID"));

	if (!billingAccountId) {
		throw new Error(
			`Missing --account UUID for --env ${env} (or set COGNI_CANDIDATE_BILLING_ACCOUNT_ID)`,
		);
	}

	return {
		env,
		nodeUrl: nodeUrl.replace(/\/+$/, ""),
		operatorNodeSlug: "poly",
		billingAccountId,
		sinceMsAgo: parseDurationMs(sinceRaw),
		json,
	};
}

async function fetchJsonWithTimeout<T>(
	url: string,
	options: {
		readonly headers?: Record<string, string>;
		readonly timeoutMs?: number;
	} = {},
): Promise<{
	readonly ok: boolean;
	readonly status: number;
	readonly data: T | null;
	readonly error: string | null;
}> {
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(),
		options.timeoutMs ?? 20_000,
	);
	try {
		const res = await fetch(url, {
			method: "GET",
			headers: options.headers,
			signal: controller.signal,
		});
		const text = await res.text();
		if (!res.ok) {
			return {
				ok: false,
				status: res.status,
				data: null,
				error: `HTTP ${res.status}: ${text.slice(0, 240)}`,
			};
		}
		return {
			ok: true,
			status: res.status,
			data: JSON.parse(text) as T,
			error: null,
		};
	} catch (err) {
		return {
			ok: false,
			status: 0,
			data: null,
			error: err instanceof Error ? err.message : String(err),
		};
	} finally {
		clearTimeout(timer);
	}
}

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function parseTsMs(raw: unknown): number | null {
	if (typeof raw === "number" && Number.isFinite(raw)) {
		return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
	}
	if (typeof raw === "string" && raw.trim()) {
		const asNum = Number(raw);
		if (Number.isFinite(asNum) && asNum > 0) {
			return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
		}
		const parsed = Date.parse(raw);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

function parseJsonStringArray(raw: unknown): string[] {
	if (Array.isArray(raw)) return raw.map(String);
	if (typeof raw === "string" && raw.trim().startsWith("[")) {
		try {
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) return parsed.map(String);
		} catch {
			return [];
		}
	}
	return [];
}

async function readVersion(nodeUrl: string): Promise<{
	readonly buildSha: string | null;
	readonly raw: Record<string, unknown> | null;
}> {
	const res = await fetchJsonWithTimeout<Record<string, unknown>>(
		`${nodeUrl}/version`,
		{ timeoutMs: 10_000 },
	);
	const raw = res.ok ? asRecord(res.data) : null;
	const sha =
		raw && typeof raw.buildSha === "string" && raw.buildSha.trim()
			? raw.buildSha.trim()
			: null;
	return { buildSha: sha, raw };
}

async function readMakerControl(
	nodeUrl: string,
	accountId: string,
	nodeHeaders: Record<string, string>,
	versionBuildSha: string | null,
	portfolioRes: Record<string, unknown> | null,
): Promise<MakerControlHealthInput> {
	const algoRes = await fetchJsonWithTimeout<Record<string, unknown>>(
		`${nodeUrl}/api/v1/poly/account/algorithms?billing_account_id=${encodeURIComponent(accountId)}`,
		{ headers: nodeHeaders, timeoutMs: 15_000 },
	);

	const overview = portfolioRes ? asRecord(portfolioRes.overview) : null;
	const rawOpenOrders =
		overview?.open_orders ?? portfolioRes?.open_orders ?? null;
	const accountWideOpenOrders =
		typeof rawOpenOrders === "number" && Number.isFinite(rawOpenOrders)
			? rawOpenOrders
			: null;

	if (!algoRes.ok || !algoRes.data) {
		return {
			algorithmsEndpointStatus: "unavailable",
			algorithmsEndpointReason: algoRes.error ?? `status_${algoRes.status}`,
			desiredEnabled: null,
			stopStatus: null,
			observationStatus: null,
			resolvedBuildSha: versionBuildSha,
			buildShaSource: versionBuildSha ? "version" : "none",
			makerOpenOrders: null,
			makerOpenOrdersStatus: "open_orders_unavailable",
			accountWideOpenOrders,
		};
	}

	const list = asArray(algoRes.data.algorithms ?? algoRes.data.items);
	let makerRow: Record<string, unknown> | null = null;
	for (const entry of list) {
		const rec = asRecord(entry);
		const id = rec?.algorithmId ?? rec?.algorithm_id ?? rec?.id;
		if (id === MAKER_ALGORITHM_ID) {
			makerRow = rec;
			break;
		}
	}

	const control = asRecord(makerRow?.control) ?? makerRow;
	const obs = asRecord(makerRow?.observation);

	const desiredEnabled =
		typeof control?.desiredEnabled === "boolean"
			? control.desiredEnabled
			: typeof control?.enabled === "boolean"
				? control.enabled
				: null;
	const stopStatus =
		typeof control?.stopStatus === "string"
			? control.stopStatus
			: typeof obs?.stopStatus === "string"
				? obs.stopStatus
				: null;
	const observationStatus = typeof obs?.status === "string" ? obs.status : null;
	const obsBuildSha =
		typeof obs?.buildSha === "string" && obs.buildSha.trim()
			? obs.buildSha.trim()
			: null;

	return {
		algorithmsEndpointStatus: "available",
		desiredEnabled,
		stopStatus,
		observationStatus,
		resolvedBuildSha: obsBuildSha ?? versionBuildSha,
		buildShaSource: obsBuildSha
			? "observation"
			: versionBuildSha
				? "version"
				: "none",
		makerOpenOrders: null,
		makerOpenOrdersStatus: "open_orders_unavailable",
		accountWideOpenOrders,
	};
}

interface RecentAttemptsResult {
	readonly writerGuardStatus: WriterGuardStatus;
	readonly writerGuardReason: string | null;
	readonly makerConditions: ReadonlySet<string>;
	readonly contaminatedConditions: ReadonlySet<string>;
	readonly attemptCount: number;
}

async function readRecentAttemptsGuard(
	nodeUrl: string,
	accountId: string,
	nodeHeaders: Record<string, string>,
	earliestWindowMs: number,
): Promise<RecentAttemptsResult> {
	const makerConditions = new Set<string>();
	const contaminatedConditions = new Set<string>();
	const targetIdToCondition = new Map<string, string>();
	let cursor: string | null = null;
	let attemptCount = 0;

	for (let page = 0; page < LEDGER_MAX_PAGES; page += 1) {
		const qs = new URLSearchParams({
			billing_account_id: accountId,
			limit: String(LEDGER_PAGE_LIMIT),
		});
		if (cursor) qs.set("cursor", cursor);

		const res = await fetchJsonWithTimeout<Record<string, unknown>>(
			`${nodeUrl}/api/v1/poly/account/recent-attempts?${qs.toString()}`,
			{ headers: nodeHeaders, timeoutMs: 20_000 },
		);
		if (!res.ok || !res.data) {
			return {
				writerGuardStatus: "unavailable",
				writerGuardReason: res.error ?? `http_${res.status}`,
				makerConditions,
				contaminatedConditions,
				attemptCount,
			};
		}

		const rows = asArray(res.data.attempts ?? res.data.items);
		let reachedBeforeWindow = false;

		for (const item of rows) {
			const rec = asRecord(item);
			if (!rec) continue;
			attemptCount += 1;

			const ts = parseTsMs(
				rec.decidedAt ?? rec.decided_at ?? rec.createdAt ?? rec.observedAt,
			);
			if (ts !== null && ts < earliestWindowMs) {
				reachedBeforeWindow = true;
			}

			const rawMarket =
				(rec.conditionId as string | undefined) ??
				(rec.marketId as string | undefined) ??
				(rec.market_id as string | undefined);
			if (!rawMarket) continue;
			const cond = normalizeConditionKey(rawMarket);
			if (!cond) continue;

			let expectedMakerTarget = targetIdToCondition.get(cond);
			if (!expectedMakerTarget) {
				expectedMakerTarget = marketMakerTargetId(cond);
				targetIdToCondition.set(cond, expectedMakerTarget);
			}

			const algId =
				(rec.algorithmId as string | undefined) ??
				(rec.algorithm_id as string | undefined);
			const targetId =
				(rec.targetId as string | undefined) ??
				(rec.target_id as string | undefined);
			const outcome = String(rec.outcome ?? rec.status ?? "").toLowerCase();

			const isMaker =
				algId === MAKER_ALGORITHM_ID || targetId === expectedMakerTarget;

			if (isMaker) {
				if (ts === null || ts >= earliestWindowMs) {
					makerConditions.add(cond);
				}
			} else if (
				outcome === "placed" ||
				outcome === "filled" ||
				outcome === "open" ||
				outcome === "partial"
			) {
				if (ts === null || ts >= earliestWindowMs) {
					contaminatedConditions.add(cond);
				}
			}
		}

		const nextCursor =
			typeof res.data.nextCursor === "string" && res.data.nextCursor
				? res.data.nextCursor
				: null;

		if (!nextCursor || reachedBeforeWindow || rows.length < LEDGER_PAGE_LIMIT) {
			return {
				writerGuardStatus: "applied",
				writerGuardReason: null,
				makerConditions,
				contaminatedConditions,
				attemptCount,
			};
		}
		cursor = nextCursor;
	}

	return {
		writerGuardStatus: "unavailable",
		writerGuardReason: "recent_attempts_truncated",
		makerConditions,
		contaminatedConditions,
		attemptCount,
	};
}

interface MetricsReadSummary {
	readonly algoNetPnl: {
		readonly status: "available" | "unavailable";
		readonly reason: string | null;
		readonly metricId: string | null;
		readonly value: number | null;
		readonly measuredAt: string | null;
	};
	readonly walletsPnl7d: ReadonlyArray<{
		readonly metricId: string;
		readonly wallet: string | null;
		readonly value: number | null;
		readonly measuredAt: string | null;
	}>;
	readonly dbHealth: Readonly<Record<string, number | null>>;
}

async function readMetricsSummary(
	nodeUrl: string,
	accountId: string,
	nodeHeaders: Record<string, string>,
): Promise<MetricsReadSummary> {
	const items: Array<Record<string, unknown>> = [];
	let cursor: string | null = null;

	for (let page = 0; page < 20; page += 1) {
		const qs = new URLSearchParams({ limit: "50" });
		if (cursor) qs.set("cursor", cursor);
		const res = await fetchJsonWithTimeout<Record<string, unknown>>(
			`${nodeUrl}/api/v1/metrics?${qs.toString()}`,
			{ headers: nodeHeaders, timeoutMs: 15_000 },
		);
		if (!res.ok || !res.data) break;
		for (const row of asArray(res.data.items ?? res.data.metrics)) {
			const rec = asRecord(row);
			if (rec) items.push(rec);
		}
		const next =
			typeof res.data.nextCursor === "string" && res.data.nextCursor
				? res.data.nextCursor
				: null;
		if (!next) break;
		cursor = next;
	}

	let algoMatch: MetricsReadSummary["algoNetPnl"] = {
		status: "unavailable",
		reason: "not_deployed",
		metricId: null,
		value: null,
		measuredAt: null,
	};
	const walletsPnl7d: Array<{
		readonly metricId: string;
		readonly wallet: string | null;
		readonly value: number | null;
		readonly measuredAt: string | null;
	}> = [];
	const dbHealth: Record<string, number | null> = {};

	for (const item of items) {
		const def = asRecord(item.definition) ?? item;
		const spec = asRecord(def.spec);
		const params = asRecord(spec?.params ?? def.params ?? item.params);
		const latest =
			asRecord(item.lastGood) ??
			asRecord(item.latestAttempt) ??
			asRecord(item.latestValue) ??
			asRecord(item.latest) ??
			asRecord(item.value);
		const metricId = String(def.id ?? item.id ?? "");
		const numValue =
			typeof latest?.value === "number"
				? latest.value
				: typeof item.currentValue === "number"
					? item.currentValue
					: null;
		const measuredAt =
			typeof latest?.observedAt === "string"
				? latest.observedAt
				: typeof latest?.measuredAt === "string"
					? latest.measuredAt
					: typeof item.updatedAt === "string"
						? item.updatedAt
						: null;

		if (
			spec?.calculatorId === "poly.algorithm-net-pnl@1" &&
			params?.output === "net_pnl" &&
			params?.algorithm_id === MAKER_ALGORITHM_ID &&
			params?.billing_account_id === accountId
		) {
			algoMatch = {
				status: "available",
				reason: null,
				metricId: metricId || null,
				value: numValue,
				measuredAt,
			};
		}

		if (metricId === "maker-wallet-pnl-7d" || metricId === "flagship-pnl-7d") {
			walletsPnl7d.push({
				metricId,
				wallet: typeof params?.wallet === "string" ? params.wallet : null,
				value: numValue,
				measuredAt,
			});
		}

		if (
			metricId === "poly-db-runway-days" ||
			metricId === "poly-db-growth-24h"
		) {
			dbHealth[metricId] = numValue;
		}
	}

	return { algoNetPnl: algoMatch, walletsPnl7d, dbHealth };
}

async function readOperatorLokiHealth(
	operatorNodeSlug: string,
	env: "production" | "candidate-a",
	operatorKey: string | null,
	accountId: string,
	expectedBuildSha: string | null,
	nightStartMs: number,
	nowMs: number,
): Promise<{
	readonly cancel: CancelHealthInput;
	readonly latestMakerControlEvent: Record<string, unknown> | null;
	readonly latestQuoteSessionEvent: Record<string, unknown> | null;
}> {
	if (!operatorKey) {
		return {
			cancel: {
				status: "unavailable",
				reason: "missing_operator_key",
				buildSha: null,
				expectedBuildSha,
				observedAtMs: null,
				n: 0,
				censored: 0,
				p50Ms: null,
				p95Ms: null,
				source: "none",
			},
			latestMakerControlEvent: null,
			latestQuoteSessionEvent: null,
		};
	}

	const startIso = new Date(nightStartMs).toISOString();
	const endIso = new Date(nowMs).toISOString();
	const fetchLokiStage = (queryStage: string) => {
		const qs = new URLSearchParams({
			env,
			limit: "1000",
			start: startIso,
			end: endIso,
			query: queryStage,
		});
		return fetchJsonWithTimeout<Record<string, unknown>>(
			`${OPERATOR_LOKI_BASE}/${operatorNodeSlug}/observability/logs?${qs.toString()}`,
			{
				headers: { Authorization: `Bearer ${operatorKey}` },
				timeoutMs: 15_000,
			},
		);
	};

	const [cancelRes, stateRes] = await Promise.all([
		fetchLokiStage('|= "poly.quote_session.cancel_timing"'),
		fetchLokiStage('|~ "poly\\\\.(maker_control|quote_session)\\\\.state"'),
	]);

	if (!cancelRes.ok || !cancelRes.data) {
		return {
			cancel: {
				status: "unavailable",
				reason: cancelRes.error ?? `loki_http_${cancelRes.status}`,
				buildSha: null,
				expectedBuildSha,
				observedAtMs: null,
				n: 0,
				censored: 0,
				p50Ms: null,
				p95Ms: null,
				source: "none",
			},
			latestMakerControlEvent: null,
			latestQuoteSessionEvent: null,
		};
	}

	const entries = [
		...asArray(
			cancelRes.data.lines ?? cancelRes.data.entries ?? cancelRes.data.logs,
		),
		...asArray(
			stateRes.ok && stateRes.data
				? (stateRes.data.lines ?? stateRes.data.entries ?? stateRes.data.logs)
				: [],
		),
	];
	const dedupedCancel = new Map<string, Record<string, unknown>>();
	let latestMakerControlEvent: Record<string, unknown> | null = null;
	let latestQuoteSessionEvent: Record<string, unknown> | null = null;

	for (const rawEntry of entries) {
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

		const ev = rec.event;
		if (ev === "poly.quote_session.cancel_timing") {
			// Dedup Loki duplicate delivery across log streams (bug.5250)
			const key = `${String(rec.order_id ?? "")}|${String(rec.time ?? "")}|${String(rec.path ?? "")}`;
			if (!dedupedCancel.has(key)) dedupedCancel.set(key, rec);
		} else if (
			ev === "poly.maker_control.state" &&
			(!rec.billing_account_id || rec.billing_account_id === accountId)
		) {
			latestMakerControlEvent = rec;
		} else if (
			ev === "poly.quote_session.state" &&
			(!rec.billing_account_id || rec.billing_account_id === accountId)
		) {
			latestQuoteSessionEvent = rec;
		}
	}

	const sortedCancel = [...dedupedCancel.values()].sort((a, b) => {
		const ta = parseTsMs(a.time) ?? 0;
		const tb = parseTsMs(b.time) ?? 0;
		return ta - tb;
	});

	if (!expectedBuildSha || expectedBuildSha.length < 7) {
		return {
			cancel: {
				status: "unavailable",
				reason: "missing_build_sha",
				buildSha: null,
				expectedBuildSha,
				observedAtMs: null,
				n: 0,
				censored: 0,
				p50Ms: null,
				p95Ms: null,
				allRecords: sortedCancel.length,
				source: "loki",
			},
			latestMakerControlEvent,
			latestQuoteSessionEvent,
		};
	}

	const selection = selectCancelLatencySamples(sortedCancel, {
		buildSha: expectedBuildSha,
		billingAccountId: accountId,
		includePaths: ["replace", "blocked", "eager"],
	});
	const summary = summarizeCancelLatency(selection.samples);
	const lastSample = selection.samples[selection.samples.length - 1];
	const lastTs = lastSample ? parseTsMs(lastSample.record.time) : null;

	return {
		cancel: {
			status: "available",
			buildSha: expectedBuildSha,
			expectedBuildSha,
			observedAtMs: lastTs,
			n: summary.n,
			censored: summary.censored,
			p50Ms: summary.p50Ms,
			p95Ms: summary.p95Ms,
			allRecords: sortedCancel.length,
			droppedOtherBuild: selection.droppedOtherBuild,
			droppedOtherAccount: selection.droppedOtherAccount,
			source: "loki",
		},
		latestMakerControlEvent,
		latestQuoteSessionEvent,
	};
}

async function readDataApiActivity(
	walletAddress: string,
	earliestMs: number,
): Promise<readonly MakerFillInput[]> {
	const fills: MakerFillInput[] = [];
	for (let page = 0; page < ACTIVITY_MAX_PAGES; page += 1) {
		const offset = page * ACTIVITY_PAGE_LIMIT;
		const url = `${DATA_API_BASE}/v2/activity?user=${encodeURIComponent(walletAddress)}&type=TRADE&limit=${ACTIVITY_PAGE_LIMIT}&offset=${offset}`;
		const res = await fetchJsonWithTimeout<unknown[]>(url, {
			timeoutMs: 20_000,
		});
		if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) break;

		let stopPaging = false;
		for (const item of res.data) {
			const rec = asRecord(item);
			if (!rec) continue;
			const ts = parseTsMs(rec.timestamp);
			if (ts === null) continue;
			if (ts < earliestMs) {
				stopPaging = true;
				continue;
			}
			const conditionId =
				typeof rec.conditionId === "string"
					? normalizeConditionKey(rec.conditionId)
					: "";
			const tokenId = typeof rec.asset === "string" ? rec.asset : "";
			const shares = Number(rec.size ?? 0);
			const price = Number(rec.price ?? Number.NaN);
			if (
				!conditionId ||
				!tokenId ||
				!Number.isFinite(shares) ||
				shares <= 0 ||
				!Number.isFinite(price)
			) {
				continue;
			}
			fills.push({
				conditionId,
				tokenId,
				side: String(rec.side ?? "").toUpperCase(),
				shares,
				price,
				timestampMs: ts,
				title: typeof rec.title === "string" ? rec.title : null,
				slug: typeof rec.slug === "string" ? rec.slug : null,
				transactionHash:
					typeof rec.transactionHash === "string" ? rec.transactionHash : null,
			});
		}

		if (stopPaging || res.data.length < ACTIVITY_PAGE_LIMIT) break;
	}
	return fills;
}

async function readTradesByCondition(
	conditionIds: readonly string[],
	sinceMs: number,
): Promise<{
	readonly tradesByCondition: Record<string, MakerTradePrint[]>;
	readonly truncated: Set<string>;
}> {
	const tradesByCondition: Record<string, MakerTradePrint[]> = {};
	const truncated = new Set<string>();

	for (const cid of conditionIds) {
		const prints: MakerTradePrint[] = [];
		let exhausted = false;

		for (let page = 0; page < TAPE_MAX_PAGES; page += 1) {
			const offset = page * TAPE_PAGE_LIMIT;
			const url = `${DATA_API_BASE}/v2/trades?market=${encodeURIComponent(cid)}&limit=${TAPE_PAGE_LIMIT}&offset=${offset}`;
			const res = await fetchJsonWithTimeout<unknown[]>(url, {
				timeoutMs: 15_000,
			});
			if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) {
				exhausted = res.ok;
				break;
			}

			let reachedBeforeSince = false;
			for (const item of res.data) {
				const rec = asRecord(item);
				if (!rec) continue;
				const ts = parseTsMs(rec.timestamp);
				const price = Number(rec.price ?? Number.NaN);
				const tokenId = typeof rec.asset === "string" ? rec.asset : "";
				if (ts === null || !tokenId || !Number.isFinite(price)) continue;
				if (ts < sinceMs) {
					reachedBeforeSince = true;
				}
				prints.push({ tokenId, price, timestampMs: ts });
			}

			if (reachedBeforeSince || res.data.length < TAPE_PAGE_LIMIT) {
				exhausted = true;
				break;
			}
		}

		if (!exhausted) {
			truncated.add(cid);
		}
		tradesByCondition[cid] = prints;
	}

	return { tradesByCondition, truncated };
}

async function readGammaMarks(
	conditionIds: readonly string[],
): Promise<Record<string, MarketMark>> {
	const marks: Record<string, MarketMark> = {};
	for (let i = 0; i < conditionIds.length; i += GAMMA_BATCH_SIZE) {
		const batch = conditionIds.slice(i, i + GAMMA_BATCH_SIZE);
		const joined = batch.join(",");
		for (const closedFlag of ["false", "true"]) {
			const url = `${GAMMA_API_BASE}/markets?condition_ids=${encodeURIComponent(joined)}&closed=${closedFlag}&limit=${GAMMA_BATCH_SIZE}`;
			const res = await fetchJsonWithTimeout<unknown[]>(url, {
				timeoutMs: 15_000,
			});
			if (!res.ok || !Array.isArray(res.data)) continue;

			for (const row of res.data) {
				const rec = asRecord(row);
				if (!rec || typeof rec.conditionId !== "string") continue;
				const cid = normalizeConditionKey(rec.conditionId);
				const clobTokens = parseJsonStringArray(rec.clobTokenIds);
				const rawPrices = parseJsonStringArray(rec.outcomePrices);
				const tokenPrices: Record<string, number> = {};
				for (let idx = 0; idx < clobTokens.length; idx += 1) {
					const price = Number(rawPrices[idx]);
					if (Number.isFinite(price)) {
						tokenPrices[clobTokens[idx]] = price;
					}
				}
				marks[cid] = {
					closed: typeof rec.closed === "boolean" ? rec.closed : null,
					tokenPrices,
					title: typeof rec.question === "string" ? rec.question : null,
					slug: typeof rec.slug === "string" ? rec.slug : null,
				};
			}
		}
	}
	return marks;
}

function formatHumanSummary(
	opts: CliOptions,
	walletAddress: string | null,
	report: MakerQuantHealthReport,
	metrics: MetricsReadSummary,
): string {
	const lines = [
		`[maker-quant-health] env=${opts.env} account=${opts.billingAccountId} wallet=${walletAddress ?? "unknown"}`,
		`[window] since=${new Date(report.window.sinceMs).toISOString()} until=${new Date(report.window.untilMs).toISOString()} nightStart=${new Date(report.window.nightStartMs).toISOString()}`,
		`[control] algos=${report.control.algorithmsEndpointStatus} desiredEnabled=${String(report.control.desiredEnabled)} stopStatus=${String(report.control.stopStatus)} obsStatus=${String(report.control.observationStatus)} buildSha=${report.control.resolvedBuildSha ?? "none"}(${report.control.buildShaSource})`,
		`[orders] makerOpenOrders=${String(report.control.makerOpenOrders)}(${report.control.makerOpenOrdersStatus}) accountWideOpenOrders=${String(report.control.accountWideOpenOrders)} unexpectedMakerOpenOrders=${String(report.unexpectedMakerOpenOrders)}`,
		`[cohort] milestone=${report.milestone} tuningAllowed=${String(report.tuningAllowed)} writerGuard=${report.writerGuardStatus} markets=${report.cohort.cohortMarkets} twoSided=${report.cohort.twoSidedMarkets} meanPairCost=${report.cohort.meanPairCost ?? "null"} matchedPnlUsd=${report.cohort.matchedPnlUsd ?? "null"} residualPnlUsd=${report.cohort.residualPnlUsd ?? "null"}`,
		`[night] closedMarkets=${report.night.closedMarkets} openMarkets=${report.night.openMarkets} unmarkedOpen=${report.night.unmarkedOpenMarkets} realizedMatchedGainUsd=${report.night.realizedMatchedGainUsd.toFixed(4)} conservativeResidualLossUsd=${report.night.conservativeResidualLossUsd.toFixed(4)}`,
		`[cancel] status=${report.cancel.status} n=${report.cancel.n} censored=${report.cancel.censored} p50Ms=${String(report.cancel.p50Ms)} p95Ms=${String(report.cancel.p95Ms)} gateEligible=${String(report.cancel.gateEligible)}`,
		`[markout60s] n=${report.markout60s.n} mean=${report.markout60s.mean ?? "null"} tStat=${report.markout60s.tStat ?? "null"} partial=${String(report.markoutPartial)}`,
		`[metrics] algoNetPnl=${metrics.algoNetPnl.status}(${metrics.algoNetPnl.reason ?? String(metrics.algoNetPnl.value)}) wallets=${JSON.stringify(metrics.walletsPnl7d)}`,
		`[verdict] pair=${report.pairVerdict} markout=${report.markoutVerdict} halts=${JSON.stringify(report.haltReasons)} alerts=${JSON.stringify(report.alerts)}`,
	];
	return lines.join("\n");
}

async function main(): Promise<void> {
	const fallbackEnv = loadDotEnvCogniFallback();
	const opts = parseCliArgs(process.argv.slice(2), fallbackEnv);

	const nodeKey =
		opts.env === "production"
			? getEnvOrFallback(fallbackEnv, "COGNI_NODE_API_KEY")
			: getEnvOrFallback(
					fallbackEnv,
					"COGNI_NODE_API_KEY_CANDIDATE",
					"COGNI_NODE_API_KEY",
				);
	if (!nodeKey) {
		throw new Error(
			`Missing node API key for --env ${opts.env} (checked env + .env.cogni)`,
		);
	}
	const operatorKey = getEnvOrFallback(
		fallbackEnv,
		"COGNI_OPERATOR_NODE_API_KEY",
		"COGNI_OPERATOR_API_KEY",
	);

	const nodeHeaders = { Authorization: `Bearer ${nodeKey}` };
	const nowMs = Date.now();
	const sinceMs = nowMs - opts.sinceMsAgo;
	const nightStartMs = computeMakerNightStartMs(nowMs);
	const earliestMs = Math.min(sinceMs, nightStartMs);

	const [version, portfolioRes, recentAttempts, metricsSummary] =
		await Promise.all([
			readVersion(opts.nodeUrl),
			fetchJsonWithTimeout<Record<string, unknown>>(
				`${opts.nodeUrl}/api/v1/poly/account/portfolio-snapshot?billing_account_id=${encodeURIComponent(opts.billingAccountId)}`,
				{ headers: nodeHeaders, timeoutMs: 20_000 },
			),
			readRecentAttemptsGuard(
				opts.nodeUrl,
				opts.billingAccountId,
				nodeHeaders,
				earliestMs,
			),
			readMetricsSummary(opts.nodeUrl, opts.billingAccountId, nodeHeaders),
		]);

	const portfolioData = portfolioRes.ok ? asRecord(portfolioRes.data) : null;
	const overview = portfolioData ? asRecord(portfolioData.overview) : null;
	const walletAddress =
		(typeof portfolioData?.address === "string" && portfolioData.address) ||
		(typeof overview?.address === "string" && overview.address) ||
		null;

	const control = await readMakerControl(
		opts.nodeUrl,
		opts.billingAccountId,
		nodeHeaders,
		version.buildSha,
		portfolioData,
	);

	const loki = await readOperatorLokiHealth(
		opts.operatorNodeSlug,
		opts.env,
		operatorKey,
		opts.billingAccountId,
		control.resolvedBuildSha,
		nightStartMs,
		nowMs,
	);

	// Isolation: keep Data API fills belonging to maker-attempted uncontaminated markets.
	const rawActivity = walletAddress
		? await readDataApiActivity(walletAddress, earliestMs)
		: [];
	const makerFills = rawActivity.filter((fill) => {
		const cid = normalizeConditionKey(fill.conditionId);
		if (recentAttempts.contaminatedConditions.has(cid)) return false;
		return recentAttempts.makerConditions.has(cid);
	});

	const cohortConditions = [
		...new Set(
			makerFills
				.filter((f) => (f.timestampMs ?? 0) >= sinceMs)
				.map((f) => normalizeConditionKey(f.conditionId)),
		),
	];
	const allConditions = [
		...new Set(makerFills.map((f) => normalizeConditionKey(f.conditionId))),
	];

	const [{ tradesByCondition, truncated }, marks] =
		allConditions.length > 0
			? await Promise.all([
					readTradesByCondition(cohortConditions, sinceMs),
					readGammaMarks(allConditions),
				])
			: [{ tradesByCondition: {}, truncated: new Set<string>() }, {}];

	const report = evaluateMakerQuantHealth({
		nowMs,
		sinceMs,
		untilMs: nowMs,
		nightStartMs,
		fills: makerFills,
		nightFills: makerFills,
		marks,
		tradesByCondition,
		truncatedTradeConditions: truncated,
		contaminatedConditions: recentAttempts.contaminatedConditions,
		writerGuardStatus: recentAttempts.writerGuardStatus,
		writerGuardReason: recentAttempts.writerGuardReason,
		control,
		cancel: loki.cancel,
	});

	if (opts.json) {
		console.log(
			JSON.stringify(
				{
					environment: opts.env,
					billingAccountId: opts.billingAccountId,
					walletAddress,
					version: version.raw,
					recentAttemptsCount: recentAttempts.attemptCount,
					metrics: metricsSummary,
					lokiLatest: {
						makerControlState: loki.latestMakerControlEvent,
						quoteSessionState: loki.latestQuoteSessionEvent,
					},
					report,
				},
				null,
				2,
			),
		);
		return;
	}

	console.log(formatHumanSummary(opts, walletAddress, report, metricsSummary));
}

main().catch((err) => {
	console.error("[maker-quant-health-read] failed:", err);
	process.exit(1);
});
