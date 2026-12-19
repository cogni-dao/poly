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
import { pathToFileURL } from "node:url";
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
const LOKI_LINE_LIMIT = 1_000;

interface CliOptions {
	readonly env: "production" | "candidate-a";
	readonly nodeUrl: string;
	readonly operatorNodeSlug: string;
	readonly billingAccountId: string;
	readonly sinceMsAgo: number;
	readonly json: boolean;
}

export function parseDurationMs(raw: string): number {
	const m = raw.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i);
	if (!m) {
		throw new Error(
			`Invalid --since duration "${raw}" (use e.g. 2h, 90m, 24h)`,
		);
	}
	const value = Number(m[1]);
	const unit = (m[2] ?? "h").toLowerCase();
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

export function loadDotEnvCogniFallback(): Record<string, string> {
	const out: Record<string, string> = {};
	const envPath = path.resolve(process.cwd(), ".env.cogni");
	if (!fs.existsSync(envPath)) return out;
	const raw = fs.readFileSync(envPath, "utf8");
	for (const line of raw.split("\n")) {
		const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
		if (!m) continue;
		const key = m[1];
		const rawVal = m[2];
		if (!key || rawVal === undefined) continue;
		const val = rawVal.replace(/^["']|["']$/g, "");
		if (val) out[key] = val;
	}
	return out;
}

export function getEnvOrFallback(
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
		const nextVal = argv[i + 1];
		if (arg === "--env" && nextVal) {
			if (nextVal !== "production" && nextVal !== "candidate-a") {
				throw new Error(`Invalid --env "${nextVal}"`);
			}
			env = nextVal;
			i += 1;
			continue;
		}
		if (arg === "--account" && nextVal) {
			accountOverride = nextVal;
			i += 1;
			continue;
		}
		if (arg === "--since" && nextVal) {
			sinceRaw = nextVal;
			i += 1;
			continue;
		}
		if (arg === "--node-url" && nextVal) {
			nodeUrlOverride = nextVal;
			i += 1;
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

export async function fetchJsonWithTimeout<T>(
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

export function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

export function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

export function asNonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseTsMs(raw: unknown): number | null {
	if (typeof raw === "number" && Number.isFinite(raw)) {
		return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
	}
	if (typeof raw === "string" && raw.trim()) {
		const trimmed = raw.trim();
		if (/^\d{16,}$/.test(trimmed)) {
			// Loki nanosecond epoch strings -> ms
			return Math.floor(Number(trimmed.slice(0, 13)));
		}
		const asNum = Number(trimmed);
		if (Number.isFinite(asNum) && asNum > 0) {
			return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
		}
		const parsed = Date.parse(trimmed);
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

export async function readVersion(nodeUrl: string): Promise<{
	readonly buildSha: string | null;
	readonly raw: Record<string, unknown> | null;
}> {
	const res = await fetchJsonWithTimeout<Record<string, unknown>>(
		`${nodeUrl}/version`,
		{ timeoutMs: 10_000 },
	);
	const raw = res.ok ? asRecord(res.data) : null;
	const sha = asNonEmptyString(raw?.buildSha);
	return { buildSha: sha, raw };
}

export function parseMakerControlResponse(
	algoRes: {
		readonly ok: boolean;
		readonly status: number;
		readonly data: Record<string, unknown> | null;
		readonly error: string | null;
	},
	versionBuildSha: string | null,
	portfolioRes: Record<string, unknown> | null,
): MakerControlHealthInput {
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

	const obsReason = asNonEmptyString(obs?.availabilityReason);
	const obsFresh =
		obsReason !== "stale" &&
		obsReason !== "future_timestamp" &&
		observationStatus !== "STALE";
	const rawObsBuildSha = asNonEmptyString(obs?.buildSha);
	const freshObsBuildSha = obsFresh ? rawObsBuildSha : null;

	return {
		algorithmsEndpointStatus: "available",
		desiredEnabled,
		stopStatus,
		observationStatus,
		resolvedBuildSha: freshObsBuildSha ?? versionBuildSha,
		buildShaSource: freshObsBuildSha
			? "observation"
			: versionBuildSha
				? "version"
				: "none",
		makerOpenOrders: null,
		makerOpenOrdersStatus: "open_orders_unavailable",
		accountWideOpenOrders,
	};
}

export async function readMakerControl(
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
	return parseMakerControlResponse(algoRes, versionBuildSha, portfolioRes);
}

export interface ParsedRecentAttempt {
	readonly conditionId: string | null;
	readonly targetId: string | null;
	readonly algorithmId: string | null;
	readonly outcome: string;
	readonly decidedAtMs: number | null;
}

/** Parses one attempt row from `PolyAccountRecentAttemptsResponseSchema` (`poly.account.recent-attempts.v1`). */
export function parseRecentAttemptRow(
	raw: unknown,
): ParsedRecentAttempt | null {
	const rec = asRecord(raw);
	if (!rec) return null;

	const rawMarket =
		asNonEmptyString(rec.market_id) ??
		asNonEmptyString(rec.conditionId) ??
		asNonEmptyString(rec.marketId);
	const conditionId = rawMarket ? normalizeConditionKey(rawMarket) : null;

	const algObj = asRecord(rec.algorithm);
	const algorithmId =
		algObj?.availability === "observed"
			? asNonEmptyString(algObj.algorithm_id)
			: (asNonEmptyString(rec.algorithmId) ??
				asNonEmptyString(rec.algorithm_id));

	const decisionObj = asRecord(rec.decision);
	const outcome = (
		asNonEmptyString(decisionObj?.outcome) ??
		asNonEmptyString(rec.outcome) ??
		asNonEmptyString(rec.status) ??
		""
	).toLowerCase();

	return {
		conditionId,
		targetId: asNonEmptyString(rec.target_id) ?? asNonEmptyString(rec.targetId),
		algorithmId,
		outcome,
		decidedAtMs: parseTsMs(
			rec.decided_at ?? rec.decidedAt ?? rec.createdAt ?? rec.observedAt,
		),
	};
}

interface RecentAttemptsResult {
	readonly writerGuardStatus: WriterGuardStatus;
	readonly writerGuardReason: string | null;
	readonly makerConditions: ReadonlySet<string>;
	readonly contaminatedConditions: ReadonlySet<string>;
	readonly attemptCount: number;
}

export async function readRecentAttemptsGuard(
	nodeUrl: string,
	accountId: string,
	nodeHeaders: Record<string, string>,
	earliestWindowMs: number,
): Promise<RecentAttemptsResult> {
	const makerConditions = new Set<string>();
	const contaminatedConditions = new Set<string>();
	const targetIdToCondition = new Map<string, string>();
	const sinceIso = new Date(earliestWindowMs).toISOString();
	let cursor: string | null = null;
	let capturedAt: string | null = null;
	let attemptCount = 0;

	for (let page = 0; page < LEDGER_MAX_PAGES; page += 1) {
		const qs = new URLSearchParams({
			billing_account_id: accountId,
			mode: "live",
			outcome: "placed",
			since: sinceIso,
			limit: String(LEDGER_PAGE_LIMIT),
		});
		if (cursor) {
			qs.set("cursor", cursor);
			if (capturedAt) qs.set("captured_at", capturedAt);
		}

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

		capturedAt ??= asNonEmptyString(res.data.captured_at);
		const rows = asArray(res.data.attempts);

		for (const item of rows) {
			const parsed = parseRecentAttemptRow(item);
			if (!parsed) continue;
			attemptCount += 1;

			if (!parsed.conditionId) continue;
			if (
				parsed.decidedAtMs !== null &&
				parsed.decidedAtMs < earliestWindowMs
			) {
				continue;
			}

			let expectedMakerTarget = targetIdToCondition.get(parsed.conditionId);
			if (!expectedMakerTarget) {
				expectedMakerTarget = marketMakerTargetId(parsed.conditionId);
				targetIdToCondition.set(parsed.conditionId, expectedMakerTarget);
			}

			const isMaker =
				parsed.algorithmId === MAKER_ALGORITHM_ID ||
				parsed.targetId === expectedMakerTarget;

			if (isMaker) {
				if (parsed.outcome === "placed" || parsed.outcome === "") {
					makerConditions.add(parsed.conditionId);
				}
			} else if (
				parsed.outcome === "placed" ||
				parsed.outcome === "filled" ||
				parsed.outcome === "open" ||
				parsed.outcome === "partial"
			) {
				contaminatedConditions.add(parsed.conditionId);
			}
		}

		const nextCursor = asNonEmptyString(res.data.next_cursor);
		if (!nextCursor) {
			if (res.data.truncated === true) {
				return {
					writerGuardStatus: "unavailable",
					writerGuardReason: "recent_attempts_truncated",
					makerConditions,
					contaminatedConditions,
					attemptCount,
				};
			}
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
		writerGuardReason: "recent_attempts_page_cap",
		makerConditions,
		contaminatedConditions,
		attemptCount,
	};
}

export interface MetricsReadSummary {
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

export function extractMetricsFromItems(
	items: readonly Record<string, unknown>[],
	accountId: string,
	fetchError: string | null = null,
): MetricsReadSummary {
	let algoMatch: MetricsReadSummary["algoNetPnl"] = {
		status: "unavailable",
		reason: fetchError ?? "not_deployed",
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

export async function readMetricsSummary(
	nodeUrl: string,
	accountId: string,
	nodeHeaders: Record<string, string>,
): Promise<MetricsReadSummary> {
	const items: Array<Record<string, unknown>> = [];
	let cursor: string | null = null;
	let fetchError: string | null = null;

	for (let page = 0; page < 20; page += 1) {
		const qs = new URLSearchParams({ limit: "50" });
		if (cursor) qs.set("after", cursor);
		const res = await fetchJsonWithTimeout<Record<string, unknown>>(
			`${nodeUrl}/api/v1/metrics?${qs.toString()}`,
			{ headers: nodeHeaders, timeoutMs: 15_000 },
		);
		if (!res.ok || !res.data) {
			fetchError = res.error ?? `metrics_http_${res.status}`;
			break;
		}
		for (const row of asArray(res.data.items ?? res.data.metrics)) {
			const rec = asRecord(row);
			if (rec) items.push(rec);
		}
		const next = asNonEmptyString(res.data.nextCursor);
		if (!next) break;
		cursor = next;
	}

	return extractMetricsFromItems(items, accountId, fetchError);
}

/** Keeps the chronologically newest Loki event even when Loki returns lines newest-first. */
export function pickNewestLokiState(
	current: {
		readonly event: Record<string, unknown>;
		readonly tsMs: number;
	} | null,
	candidate: Record<string, unknown>,
	fallbackOuterTs: unknown = null,
): { readonly event: Record<string, unknown>; readonly tsMs: number } {
	const candidateTs =
		parseTsMs(candidate.time) ?? parseTsMs(fallbackOuterTs) ?? 0;
	if (!current || candidateTs > current.tsMs) {
		return { event: candidate, tsMs: candidateTs };
	}
	return current;
}

export async function readOperatorLokiHealth(
	operatorNodeSlug: string,
	env: "production" | "candidate-a",
	operatorKey: string | null,
	accountId: string,
	expectedBuildSha: string | null,
	nightStartMs: number,
	nowMs: number,
): Promise<{
	readonly cancel: CancelHealthInput & { readonly truncated?: boolean };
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
				truncated: false,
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
			limit: String(LOKI_LINE_LIMIT),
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
				truncated: false,
			},
			latestMakerControlEvent: null,
			latestQuoteSessionEvent: null,
		};
	}

	const rawCancelEntries = asArray(
		cancelRes.data.lines ?? cancelRes.data.entries ?? cancelRes.data.logs,
	);
	const rawStateEntries = asArray(
		stateRes.ok && stateRes.data
			? (stateRes.data.lines ?? stateRes.data.entries ?? stateRes.data.logs)
			: [],
	);

	const dedupedCancel = new Map<string, Record<string, unknown>>();
	let newestMakerControl: {
		readonly event: Record<string, unknown>;
		readonly tsMs: number;
	} | null = null;
	let newestQuoteSession: {
		readonly event: Record<string, unknown>;
		readonly tsMs: number;
	} | null = null;

	let oldestCancelLineMs: number | null = null;

	for (const rawEntry of [...rawCancelEntries, ...rawStateEntries]) {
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
			const ts = parseTsMs(rec.time ?? outer?.ts);
			if (
				ts !== null &&
				(oldestCancelLineMs === null || ts < oldestCancelLineMs)
			) {
				oldestCancelLineMs = ts;
			}
			// Dedup Loki duplicate delivery across log streams (bug.5250)
			const key = `${String(rec.order_id ?? "")}|${String(rec.time ?? "")}|${String(rec.path ?? "")}`;
			if (!dedupedCancel.has(key)) dedupedCancel.set(key, rec);
		} else if (
			ev === "poly.maker_control.state" &&
			(!rec.billing_account_id || rec.billing_account_id === accountId)
		) {
			newestMakerControl = pickNewestLokiState(
				newestMakerControl,
				rec,
				outer?.ts,
			);
		} else if (
			ev === "poly.quote_session.state" &&
			(!rec.billing_account_id || rec.billing_account_id === accountId)
		) {
			newestQuoteSession = pickNewestLokiState(
				newestQuoteSession,
				rec,
				outer?.ts,
			);
		}
	}

	const cancelTruncated =
		rawCancelEntries.length >= LOKI_LINE_LIMIT &&
		(oldestCancelLineMs === null || oldestCancelLineMs > nightStartMs);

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
				truncated: cancelTruncated,
			},
			latestMakerControlEvent: newestMakerControl?.event ?? null,
			latestQuoteSessionEvent: newestQuoteSession?.event ?? null,
		};
	}

	const selection = selectCancelLatencySamples(sortedCancel, {
		buildSha: expectedBuildSha,
		billingAccountId: accountId,
		includePaths: ["replace", "blocked", "eager"],
	});
	const summary = summarizeCancelLatency(
		selection.samples.map((row) => row.ms),
	);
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
			truncated: cancelTruncated,
		},
		latestMakerControlEvent: newestMakerControl?.event ?? null,
		latestQuoteSessionEvent: newestQuoteSession?.event ?? null,
	};
}

/** Parses one Polymarket Data API `/v2/activity` row (snake_case wire format). */
export function parseDataApiActivityRow(raw: unknown): MakerFillInput | null {
	const rec = asRecord(raw);
	if (!rec) return null;
	if (rec.type && rec.type !== "TRADE") return null;

	const ts = parseTsMs(rec.timestamp);
	if (ts === null) return null;

	const rawCond =
		asNonEmptyString(rec.condition_id) ?? asNonEmptyString(rec.conditionId);
	const conditionId = rawCond ? normalizeConditionKey(rawCond) : "";
	const tokenId =
		asNonEmptyString(rec.token_id) ?? asNonEmptyString(rec.asset) ?? "";
	const shares = Number(rec.size ?? 0);
	const price = Number(rec.price ?? Number.NaN);

	if (
		!conditionId ||
		!tokenId ||
		!Number.isFinite(shares) ||
		shares <= 0 ||
		!Number.isFinite(price)
	) {
		return null;
	}

	return {
		conditionId,
		tokenId,
		side: String(rec.side ?? "").toUpperCase(),
		shares,
		price,
		timestampMs: ts,
		title: typeof rec.title === "string" ? rec.title : null,
		slug:
			typeof rec.slug === "string"
				? rec.slug
				: typeof rec.market_slug === "string"
					? rec.market_slug
					: null,
		transactionHash:
			asNonEmptyString(rec.transaction_hash) ??
			asNonEmptyString(rec.transactionHash),
	};
}

export async function readDataApiActivityBounded(
	walletAddress: string,
	earliestMs: number,
): Promise<{
	readonly fills: readonly MakerFillInput[];
	readonly truncated: boolean;
	readonly error: string | null;
}> {
	const fills: MakerFillInput[] = [];
	const startSec = Math.floor(earliestMs / 1000);
	let cursor: string | null = null;
	let truncated = false;

	for (let page = 0; page < ACTIVITY_MAX_PAGES; page += 1) {
		const url = new URL("/v2/activity", DATA_API_BASE);
		url.searchParams.set("user", walletAddress);
		url.searchParams.set("type", "TRADE");
		url.searchParams.set("start", String(startSec));
		url.searchParams.set("limit", String(ACTIVITY_PAGE_LIMIT));
		if (cursor) url.searchParams.set("cursor", cursor);

		const res = await fetchJsonWithTimeout<Record<string, unknown>>(
			url.toString(),
			{ timeoutMs: 20_000 },
		);
		if (!res.ok || !res.data) {
			return {
				fills,
				truncated: true,
				error: res.error ?? `status_${res.status}`,
			};
		}

		const rows = asArray(res.data.data);
		let stopPaging = false;
		for (const item of rows) {
			const rec = asRecord(item);
			const ts = rec ? parseTsMs(rec.timestamp) : null;
			if (ts !== null && ts < earliestMs) {
				stopPaging = true;
				continue;
			}
			const parsed = parseDataApiActivityRow(item);
			if (parsed) fills.push(parsed);
		}

		const pagination = asRecord(res.data.pagination);
		const nextCursor = asNonEmptyString(pagination?.next_cursor);
		if (stopPaging || !pagination?.has_more || !nextCursor) {
			return { fills, truncated, error: null };
		}
		if (page === ACTIVITY_MAX_PAGES - 1) truncated = true;
		cursor = nextCursor;
	}
	return { fills, truncated: true, error: null };
}

const OWN_TRADES_WINDOW_MS = 7 * 86_400_000;
const OWN_TRADES_PAGE_LIMIT = 200;
const OWN_TRADES_MAX_PAGES = 100;

/** Parses one `poly.account.own-trades.v1` row; null when it cannot price a fill. */
export function parseOwnTradeRow(raw: unknown): MakerFillInput | null {
	const rec = asRecord(raw);
	if (!rec) return null;
	const ts = parseTsMs(rec.match_time);
	const rawCond = asNonEmptyString(rec.condition_id);
	const tokenId = asNonEmptyString(rec.token_id);
	const shares = Number(rec.shares ?? Number.NaN);
	const price = Number(rec.price ?? Number.NaN);
	if (
		ts === null ||
		!rawCond ||
		!tokenId ||
		!Number.isFinite(shares) ||
		shares <= 0 ||
		!Number.isFinite(price)
	)
		return null;
	return {
		conditionId: normalizeConditionKey(rawCond),
		tokenId,
		side: String(rec.side ?? "").toUpperCase(),
		shares,
		price,
		timestampMs: ts,
		title: null,
		slug: null,
		transactionHash: asNonEmptyString(rec.tx_hash),
	};
}

/**
 * Reads our own fills from `poly.account.own-trades.v1` (saved facts, zero Polymarket
 * account reads), in windows of at most 7 days, paging each by cursor.
 */
export async function readOwnTradesBounded(
	nodeUrl: string,
	billingAccountId: string,
	headers: Record<string, string>,
	earliestMs: number,
	nowMs: number,
): Promise<{
	readonly fills: readonly MakerFillInput[];
	readonly complete: boolean;
	readonly unrecordedOrderCount: number;
	readonly error: string | null;
}> {
	const fills: MakerFillInput[] = [];
	let complete = true;
	let unrecorded = 0;
	for (
		let windowStart = earliestMs;
		windowStart < nowMs;
		windowStart += OWN_TRADES_WINDOW_MS
	) {
		const windowEnd = Math.min(windowStart + OWN_TRADES_WINDOW_MS, nowMs);
		let cursor: string | null = null;
		for (let page = 0; page < OWN_TRADES_MAX_PAGES; page += 1) {
			const url = new URL("/api/v1/poly/account/own-trades", nodeUrl);
			url.searchParams.set("billing_account_id", billingAccountId);
			url.searchParams.set("since", new Date(windowStart).toISOString());
			url.searchParams.set("until", new Date(windowEnd).toISOString());
			url.searchParams.set("limit", String(OWN_TRADES_PAGE_LIMIT));
			if (cursor) url.searchParams.set("cursor", cursor);
			const res = await fetchJsonWithTimeout<Record<string, unknown>>(
				url.toString(),
				{ headers, timeoutMs: 20_000 },
			);
			if (!res.ok || !res.data) {
				return {
					fills,
					complete: false,
					unrecordedOrderCount: unrecorded,
					error: res.error ?? `status_${res.status}`,
				};
			}
			for (const item of asArray(res.data.trades)) {
				const parsed = parseOwnTradeRow(item);
				if (parsed) fills.push(parsed);
				// The server's `complete` covers only its own page's orders.
				if (asRecord(item)?.order_complete !== true) complete = false;
			}
			cursor = asNonEmptyString(res.data.next_cursor) ?? null;
			if (!cursor) {
				// Every non-final page reports complete=false (more pages remain);
				// the window's completeness is the last page's verdict.
				if (res.data.complete !== true) complete = false;
				unrecorded += Number(res.data.unrecorded_order_count ?? 0) || 0;
				break;
			}
			if (page === OWN_TRADES_MAX_PAGES - 1) complete = false;
		}
	}
	return { fills, complete, unrecordedOrderCount: unrecorded, error: null };
}

/** Parses one Polymarket Data API `/v2/trades` row, excluding our own `proxy_wallet` prints. */
export function parseDataApiTradeRow(
	raw: unknown,
	ownWalletLower: string | null,
): (MakerTradePrint & { readonly timestampMs: number }) | null {
	const rec = asRecord(raw);
	if (!rec) return null;
	if (ownWalletLower) {
		const trader = (asNonEmptyString(rec.proxy_wallet) ?? "").toLowerCase();
		if (trader && trader === ownWalletLower) return null;
	}
	const ts = parseTsMs(rec.timestamp);
	const price = Number(rec.price ?? Number.NaN);
	const tokenId =
		asNonEmptyString(rec.token_id) ?? asNonEmptyString(rec.asset) ?? "";
	const rawSize = Number(rec.size ?? Number.NaN);
	if (ts === null || !tokenId || !Number.isFinite(price)) return null;
	return {
		tokenId,
		price,
		timestampMs: ts,
		...(Number.isFinite(rawSize) && rawSize > 0 ? { size: rawSize } : {}),
	};
}

export async function readTradesByCondition(
	conditionIds: readonly string[],
	sinceMs: number,
	ownWalletAddress: string | null,
): Promise<{
	readonly tradesByCondition: Record<string, MakerTradePrint[]>;
	readonly truncated: Set<string>;
}> {
	const tradesByCondition: Record<string, MakerTradePrint[]> = {};
	const truncated = new Set<string>();
	const ownWalletLower = ownWalletAddress
		? ownWalletAddress.toLowerCase()
		: null;

	for (const cid of conditionIds) {
		const prints: MakerTradePrint[] = [];
		let exhausted = false;
		let cursor: string | null = null;

		for (let page = 0; page < TAPE_MAX_PAGES; page += 1) {
			const url = new URL("/v2/trades", DATA_API_BASE);
			url.searchParams.set("condition", cid);
			url.searchParams.set("taker_only", "false");
			url.searchParams.set("limit", String(TAPE_PAGE_LIMIT));
			if (cursor) url.searchParams.set("cursor", cursor);

			const res = await fetchJsonWithTimeout<Record<string, unknown>>(
				url.toString(),
				{ timeoutMs: 15_000 },
			);
			if (!res.ok || !res.data) {
				exhausted = false;
				break;
			}

			const rows = asArray(res.data.data);
			let reachedBeforeSince = false;
			for (const item of rows) {
				const rec = asRecord(item);
				const rawTs = rec ? parseTsMs(rec.timestamp) : null;
				if (rawTs !== null && rawTs < sinceMs) {
					reachedBeforeSince = true;
				}
				const parsed = parseDataApiTradeRow(item, ownWalletLower);
				if (parsed) prints.push(parsed);
			}

			const pagination = asRecord(res.data.pagination);
			const nextCursor = asNonEmptyString(pagination?.next_cursor);
			if (reachedBeforeSince || !pagination?.has_more || !nextCursor) {
				exhausted = true;
				break;
			}
			cursor = nextCursor;
		}

		if (!exhausted) {
			truncated.add(cid);
		}
		prints.sort((a, b) => a.timestampMs - b.timestampMs);
		tradesByCondition[cid] = prints;
	}

	return { tradesByCondition, truncated };
}

/** Builds a Gamma `/markets` URL using repeated `condition_ids=` params (comma-joined returns `[]`). */
export function buildGammaMarketsUrl(
	conditionIds: readonly string[],
	closed: boolean,
): string {
	const url = new URL("/markets", GAMMA_API_BASE);
	for (const cid of conditionIds) {
		url.searchParams.append("condition_ids", cid);
	}
	url.searchParams.set("closed", String(closed));
	url.searchParams.set("limit", "100");
	return url.toString();
}

export async function readGammaMarks(
	conditionIds: readonly string[],
): Promise<Record<string, MarketMark>> {
	const marks: Record<string, MarketMark> = {};
	for (let i = 0; i < conditionIds.length; i += GAMMA_BATCH_SIZE) {
		const batch = conditionIds.slice(i, i + GAMMA_BATCH_SIZE);
		for (const closedFlag of [false, true]) {
			const url = buildGammaMarketsUrl(batch, closedFlag);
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
					const tokenId = clobTokens[idx];
					if (!tokenId) continue;
					const price = Number(rawPrices[idx]);
					if (Number.isFinite(price)) {
						tokenPrices[tokenId] = price;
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
		asNonEmptyString(portfolioData?.address) ??
		asNonEmptyString(overview?.address);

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

	// Isolation: keep Data API fills for maker-attempted conditions; pass contaminatedConditions
	// into evaluateMakerQuantHealth so `excludedContaminatedConditions` reports accurately.
	const ownTrades = await readOwnTradesBounded(
		opts.nodeUrl,
		opts.billingAccountId,
		nodeHeaders,
		earliestMs,
		nowMs,
	);
	if (ownTrades.error) {
		throw new Error(`own-trades read failed (${ownTrades.error})`);
	}
	const rawActivity = ownTrades.fills;
	const makerFills = rawActivity.filter((fill) => {
		const cid = normalizeConditionKey(fill.conditionId);
		return recentAttempts.makerConditions.has(cid);
	});

	const uncontaminatedCohortConditions = [
		...new Set(
			makerFills
				.filter(
					(f) =>
						(f.timestampMs ?? 0) >= sinceMs &&
						!recentAttempts.contaminatedConditions.has(
							normalizeConditionKey(f.conditionId),
						),
				)
				.map((f) => normalizeConditionKey(f.conditionId)),
		),
	];
	const uncontaminatedAllConditions = [
		...new Set(
			makerFills
				.map((f) => normalizeConditionKey(f.conditionId))
				.filter((cid) => !recentAttempts.contaminatedConditions.has(cid)),
		),
	];

	const [{ tradesByCondition, truncated }, marks] =
		uncontaminatedAllConditions.length > 0
			? await Promise.all([
					readTradesByCondition(
						uncontaminatedCohortConditions,
						sinceMs,
						walletAddress,
					),
					readGammaMarks(uncontaminatedAllConditions),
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
					ownTradesCount: rawActivity.length,
					ownTradesComplete: ownTrades.complete,
					ownTradesUnrecordedOrderCount: ownTrades.unrecordedOrderCount,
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

const isEntrypoint =
	typeof process.argv[1] === "string" &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
	main().catch((err) => {
		console.error("[maker-quant-health-read] failed:", err);
		process.exit(1);
	});
}
