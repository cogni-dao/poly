// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/maker-quant-review.job`
 * Purpose: Production-only 1-2h `NodeTaskWorkflow` schedule and review runner
 *   (`story.5043` Task B). Reads saved facts via `createNodeAiMakerQuantReader`,
 *   fetches Gamma marks, Data API `/v2/activity` + `/v2/trades`, and `MetricService`
 *   outside any Postgres transaction, evaluates `evaluateMakerQuantHealth`, writes
 *   `markout_breach_*` via `serviceDb` on `adverse_markout_60s`, and emits
 *   `EVENT_NAMES.POLY_MAKER_QUANT_REPORT` / `POLY_MAKER_QUANT_BREACH`.
 * Scope: Schedule reconcile, external read composition, pure evaluation, and telemetry sink.
 * Invariants:
 *   - PRODUCTION_ONLY_SCHEDULE: `DEPLOY_ENVIRONMENT !== "production"` skips schedule creation.
 *   - FINALIZE_ON_EARLY_REFUSAL: Every refusal path finalizes `executionRequestPort`.
 *   - READ_ONLY_CONTROLS: Never calls `poly.account:write`.
 * Links: story.5043, task.1791071099
 * @internal
 */

import { createHash, randomUUID } from "node:crypto";
import { toUserId } from "@cogni/ids";
import { SYSTEM_ACTOR } from "@cogni/ids/system";
import {
	COGNI_SYSTEM_BILLING_ACCOUNT_ID,
	COGNI_SYSTEM_PRINCIPAL_USER_ID,
	verifySchedulerBearer,
} from "@cogni/node-shared";
import { PolymarketDataApiClient } from "@cogni/poly-market-provider/adapters/polymarket";
import type {
	PolyAccountAlgorithmsResponse,
	PolyAccountMakerLedgerSnapshotResponse,
} from "@cogni/poly-node-contracts";
import {
	isGrantExpiredError,
	isGrantNodeMismatchError,
	isGrantNotFoundError,
	isGrantRevokedError,
	isGrantScopeMismatchError,
	type ScheduleControlPort,
} from "@cogni/scheduler-core";
import type { Logger } from "pino";
import { z } from "zod";
import { GammaLiveGameClient } from "@/adapters/server/market-data/gamma-live-game";
import {
	createNodeAiMakerQuantReader,
	type NodeAiMakerQuantReader,
} from "@/bootstrap/capabilities/maker-quant-node-ai-reader";
import { getContainer, resolveAppDb } from "@/bootstrap/container";
import {
	computeMakerNightStartMs,
	evaluateMakerQuantHealth,
	type MakerControlHealthInput,
	type MakerFillInput,
	type MakerQuantHealthReport,
	type MakerTradePrint,
	type MarketMark,
	normalizeConditionKey,
} from "@/features/algorithms/market-maker";
import {
	createMakerQuantTelemetryStore,
	type MakerQuantTelemetryStore,
} from "@/features/algorithms/market-maker/runtime";
import { getNodeId } from "@/shared/config";
import { serverEnv } from "@/shared/env/server-env";
import { EVENT_NAMES, logEvent } from "@/shared/observability";

export const MAKER_QUANT_REVIEW_ROUTE = "/api/internal/quant/maker-review";
export const MAKER_QUANT_REVIEW_CRON = "0 */2 * * *";
const MAKER_ALGORITHM_ID = "poly.market-maker.two-sided";
const TWO_HOURS_MS = 2 * 3_600_000;
const ACTIVITY_MAX_PAGES = 10;
const TRADES_MAX_PAGES = 10;
const METRICS_MAX_PAGES = 20;

const ReviewBodySchema = z.strictObject({
	executionGrantId: z.string().uuid(),
});

export interface MakerQuantMetricsSummary {
	readonly algoNetPnl: {
		readonly status: "available" | "unavailable";
		readonly reason: string | null;
		readonly metricId: string | null;
		readonly value: number | null;
		readonly measuredAt: string | null;
	};
	readonly makerWalletPnl7d: number | null;
	readonly dbRunwayDays: number | null;
	readonly dbGrowth24h: number | null;
}

export interface MakerQuantScheduleEnsureDeps {
	readonly environment: string | undefined;
	readonly nodeId: string;
	readonly executionGrantPort: {
		ensureGrant(input: {
			userId: ReturnType<typeof toUserId>;
			billingAccountId: string;
			scopes: string[];
		}): Promise<{ id: string }>;
	};
	readonly scheduleControl: {
		describeSchedule(
			scheduleId: string,
		): Promise<{ isPaused?: boolean; nextRunAtIso?: string | null } | null>;
		createSchedule(
			params: Parameters<ScheduleControlPort["createSchedule"]>[0],
		): Promise<unknown>;
		updateSchedule(
			scheduleId: string,
			params: Parameters<ScheduleControlPort["updateSchedule"]>[1],
		): Promise<unknown>;
	};
}

export async function ensureMakerQuantReviewScheduleWithDeps(
	deps: MakerQuantScheduleEnsureDeps,
) {
	if (deps.environment !== "production") {
		return {
			skipped: true as const,
			reason: "non_production_env" as const,
			environment: deps.environment ?? null,
		};
	}
	const scope = `task:dispatch:${deps.nodeId}:${MAKER_QUANT_REVIEW_ROUTE}`;
	const grant = await deps.executionGrantPort.ensureGrant({
		userId: toUserId(COGNI_SYSTEM_PRINCIPAL_USER_ID),
		billingAccountId: COGNI_SYSTEM_BILLING_ACCOUNT_ID,
		scopes: [scope],
	});
	const scheduleId = `quant:${deps.nodeId}:maker-review`;
	const params = {
		scheduleId,
		nodeId: deps.nodeId,
		ownerUserId: COGNI_SYSTEM_PRINCIPAL_USER_ID,
		cron: MAKER_QUANT_REVIEW_CRON,
		timezone: "UTC",
		graphId: `task:${MAKER_QUANT_REVIEW_ROUTE}`,
		executionGrantId: grant.id,
		input: { executionGrantId: grant.id },
		workflowType: "NodeTaskWorkflow" as const,
		overlapPolicy: "skip" as const,
		catchupWindowMs: 0,
	};
	const previous = await deps.scheduleControl.describeSchedule(scheduleId);
	if (previous) {
		await deps.scheduleControl.updateSchedule(scheduleId, params);
	} else {
		try {
			await deps.scheduleControl.createSchedule(params);
		} catch (error) {
			const current = await deps.scheduleControl.describeSchedule(scheduleId);
			if (!current) throw error;
			await deps.scheduleControl.updateSchedule(scheduleId, params);
		}
	}
	const current = await deps.scheduleControl.describeSchedule(scheduleId);
	return {
		skipped: false as const,
		scheduleId,
		paused: current?.isPaused ?? false,
		nextRunAt: current?.nextRunAtIso ?? null,
	};
}

export async function ensureMakerQuantReviewSchedule() {
	const container = getContainer();
	return ensureMakerQuantReviewScheduleWithDeps({
		environment: serverEnv().DEPLOY_ENVIRONMENT,
		nodeId: getNodeId(),
		executionGrantPort: container.executionGrantPort,
		scheduleControl: container.scheduleControl,
	});
}

function toMs(ts: number): number {
	return ts < 1_000_000_000_000 ? ts * 1_000 : ts;
}

export async function readMakerQuantMetricsSummary(
	goalMetrics:
		| {
				list(
					limit?: number,
					after?: string,
				): Promise<{
					items: Array<{
						definition: {
							id: string;
							spec: {
								calculatorId: string;
								params: Record<string, unknown>;
							};
						};
						latestAttempt: {
							value: number | null;
							observedAt: string | null;
						} | null;
						lastGood: {
							value: number | null;
							observedAt: string | null;
						} | null;
					}>;
					nextCursor?: string | null;
				}>;
		  }
		| undefined,
	accountId: string,
): Promise<MakerQuantMetricsSummary> {
	const unavailable: MakerQuantMetricsSummary = {
		algoNetPnl: {
			status: "unavailable",
			reason: goalMetrics ? "not_deployed" : "metrics_unavailable",
			metricId: null,
			value: null,
			measuredAt: null,
		},
		makerWalletPnl7d: null,
		dbRunwayDays: null,
		dbGrowth24h: null,
	};
	if (!goalMetrics) return unavailable;

	let algoNetPnl = unavailable.algoNetPnl;
	let makerWalletPnl7d: number | null = null;
	let dbRunwayDays: number | null = null;
	let dbGrowth24h: number | null = null;
	let cursor: string | undefined;

	for (let page = 0; page < METRICS_MAX_PAGES; page += 1) {
		const pageRes = await goalMetrics.list(50, cursor);
		for (const item of pageRes.items) {
			const { definition } = item;
			const latest = item.lastGood ?? item.latestAttempt;
			const numValue =
				typeof latest?.value === "number" && Number.isFinite(latest.value)
					? latest.value
					: null;
			const measuredAt = latest?.observedAt ?? null;
			const params = definition.spec.params;

			if (
				definition.spec.calculatorId === "poly.algorithm-net-pnl@1" &&
				params?.output === "net_pnl" &&
				params?.algorithm_id === MAKER_ALGORITHM_ID &&
				params?.billing_account_id === accountId
			) {
				algoNetPnl = {
					status: "available",
					reason: null,
					metricId: definition.id,
					value: numValue,
					measuredAt,
				};
			}
			if (definition.id === "maker-wallet-pnl-7d") {
				makerWalletPnl7d = numValue;
			} else if (definition.id === "poly-db-runway-days") {
				dbRunwayDays = numValue;
			} else if (definition.id === "poly-db-growth-24h") {
				dbGrowth24h = numValue;
			}
		}
		if (!pageRes.nextCursor) break;
		cursor = pageRes.nextCursor;
	}

	return {
		algoNetPnl,
		makerWalletPnl7d,
		dbRunwayDays,
		dbGrowth24h,
	};
}

function buildMarksFromGammaAndOutcomes(
	gammaMarkets: Awaited<ReturnType<GammaLiveGameClient["readMarkets"]>>,
	snapshotOutcomes: PolyAccountMakerLedgerSnapshotResponse["outcomes"],
): Record<string, MarketMark> {
	const marks: Record<string, MarketMark> = {};
	for (const market of gammaMarkets) {
		const cid = normalizeConditionKey(market.conditionId);
		const tokenPrices: Record<string, number> = {};
		if (market.tokens && market.outcomePrices) {
			for (let i = 0; i < market.tokens.length; i += 1) {
				const token = market.tokens[i];
				const price = market.outcomePrices[i];
				if (token && typeof price === "number" && Number.isFinite(price)) {
					tokenPrices[token.tokenId] = price;
				}
			}
		}
		marks[cid] = {
			closed: market.closed,
			tokenPrices,
			slug: market.marketSlug,
		};
	}

	for (const row of snapshotOutcomes) {
		const cid = normalizeConditionKey(row.condition_id);
		const existing = marks[cid];
		const tokenPrices = { ...(existing?.tokenPrices ?? {}) };
		if (!row.identity_ambiguous && row.outcome !== "unknown") {
			if (tokenPrices[row.token_id] === undefined) {
				tokenPrices[row.token_id] = row.outcome === "winner" ? 1 : 0;
			}
		}
		const hasFiniteTokenPrice = Object.values(tokenPrices).some(
			(price) => typeof price === "number" && Number.isFinite(price),
		);
		const nextOutcome = row.identity_ambiguous
			? "unknown"
			: row.outcome !== "unknown"
				? row.outcome
				: existing?.outcome && existing.outcome !== "unknown"
					? existing.outcome
					: hasFiniteTokenPrice
						? null
						: "unknown";
		marks[cid] = {
			closed:
				existing?.closed ??
				(row.outcome === "winner" || row.outcome === "loser" ? true : null),
			outcome: nextOutcome,
			identityAmbiguous:
				Boolean(existing?.identityAmbiguous) || row.identity_ambiguous,
			tokenPrices,
			slug: existing?.slug ?? null,
		};
	}
	return marks;
}

function buildControlHealthInput(
	algorithms: PolyAccountAlgorithmsResponse | null,
	algorithmsStatus: "available" | "unavailable",
	algorithmsReason: string | null,
	snapshot: PolyAccountMakerLedgerSnapshotResponse,
	fallbackBuildSha: string | null,
): MakerControlHealthInput {
	const entry = algorithms?.algorithms.find(
		(a) => a.algorithmId === MAKER_ALGORITHM_ID,
	);
	const obsSha = entry?.observation?.buildSha ?? null;
	return {
		algorithmsEndpointStatus: algorithmsStatus,
		algorithmsEndpointReason: algorithmsReason,
		desiredEnabled: entry?.desiredEnabled ?? null,
		stopStatus: entry?.stopStatus ?? null,
		observationStatus: entry?.observation?.status ?? null,
		resolvedBuildSha: obsSha ?? fallbackBuildSha,
		buildShaSource: obsSha
			? "observation"
			: fallbackBuildSha
				? "version"
				: "none",
		makerOpenOrders: snapshot.maker_open_orders,
		makerOpenOrdersStatus: "available",
		accountWideOpenOrders: null,
	};
}

export interface MakerQuantReviewRunDeps {
	readonly environment: string | undefined;
	readonly buildSha: string | null;
	readonly now?: () => number;
	readonly reader: NodeAiMakerQuantReader;
	readonly dataApi: Pick<
		PolymarketDataApiClient,
		"listActivity" | "listMarketTrades"
	>;
	readonly gamma: Pick<GammaLiveGameClient, "readMarkets">;
	readonly telemetryStore: Pick<
		MakerQuantTelemetryStore,
		"upsertMarkoutBreachTelemetry"
	>;
	readonly goalMetrics?: Parameters<typeof readMakerQuantMetricsSummary>[0];
}

export type MakerQuantReviewExecutionResult =
	| {
			readonly ok: true;
			readonly accountId: string;
			readonly report: MakerQuantHealthReport;
			readonly metrics: MakerQuantMetricsSummary;
			readonly markoutBreachPersisted: boolean;
	  }
	| {
			readonly ok: false;
			readonly reason: string;
	  };

export async function runMakerQuantReviewWithDeps(
	deps: MakerQuantReviewRunDeps,
): Promise<MakerQuantReviewExecutionResult> {
	const nowMs = (deps.now ?? Date.now)();
	const sinceMs = nowMs - TWO_HOURS_MS;
	const nightStartMs = computeMakerNightStartMs(nowMs);
	const earliestMs = Math.min(sinceMs, nightStartMs);

	const readResult = await deps.reader({
		environment: deps.environment ?? "production",
		since: new Date(earliestMs).toISOString(),
		until: new Date(nowMs).toISOString(),
		...(deps.buildSha ? { buildSha: deps.buildSha } : {}),
	});
	if (readResult.status !== "ok") {
		return { ok: false, reason: readResult.reason };
	}

	const { accountId, funderAddress, snapshot } = readResult;
	const control = buildControlHealthInput(
		readResult.algorithms,
		readResult.algorithmsStatus,
		readResult.algorithmsReason,
		snapshot,
		deps.buildSha,
	);

	const makerConditions = new Set<string>();
	const contaminatedConditions = new Set<string>([
		...snapshot.writer_guard.non_maker_fill_conditions.map(
			normalizeConditionKey,
		),
		...snapshot.writer_guard.non_maker_decision_conditions.map(
			normalizeConditionKey,
		),
	]);
	for (const leg of snapshot.legs) {
		const cid = normalizeConditionKey(leg.condition_id);
		makerConditions.add(cid);
		if (leg.side.toUpperCase() !== "BUY") {
			contaminatedConditions.add(cid);
		}
	}

	const activityFills: MakerFillInput[] = [];
	const startSec = Math.floor(earliestMs / 1_000);
	let activityCursor: string | undefined;
	for (let page = 0; page < ACTIVITY_MAX_PAGES; page += 1) {
		const pageRes = await deps.dataApi.listActivity(funderAddress, {
			type: "TRADE",
			start: startSec,
			limit: 500,
			...(activityCursor ? { cursor: activityCursor } : {}),
		});
		let stopPaging = false;
		for (const row of pageRes.rows) {
			if (row.type !== "TRADE") continue;
			const tsMs = toMs(row.timestamp);
			if (tsMs < earliestMs) {
				stopPaging = true;
				continue;
			}
			const cid = normalizeConditionKey(row.conditionId);
			if (!makerConditions.has(cid)) continue;
			if (!row.asset || row.price === null || row.size <= 0) continue;
			activityFills.push({
				conditionId: cid,
				tokenId: row.asset,
				side: row.side ?? "BUY",
				shares: row.size,
				price: row.price,
				timestampMs: tsMs,
				title: row.title,
				slug: row.slug,
				transactionHash: row.transactionHash,
			});
		}
		if (stopPaging || !pageRes.nextCursor) break;
		activityCursor = pageRes.nextCursor;
	}

	const activityConditions = new Set(activityFills.map((f) => f.conditionId));
	const sqlFallbackFills: MakerFillInput[] = snapshot.legs
		.filter(
			(leg) => !activityConditions.has(normalizeConditionKey(leg.condition_id)),
		)
		.map((leg) => ({
			conditionId: normalizeConditionKey(leg.condition_id),
			tokenId: leg.token_id,
			side: leg.side,
			shares: leg.shares,
			notionalUsd: leg.notional_usd,
			price: leg.vwap,
			fillCount: leg.fills_count,
		}));
	const combinedFills = [...activityFills, ...sqlFallbackFills];

	const uncontaminatedConditions = [...makerConditions].filter(
		(cid) => !contaminatedConditions.has(cid),
	);
	const tradesByCondition: Record<string, MakerTradePrint[]> = {};
	const truncatedTradeConditions = new Set<string>();
	const ownWalletLower = funderAddress.toLowerCase();

	for (const cid of uncontaminatedConditions) {
		const prints: MakerTradePrint[] = [];
		let exhausted = false;
		let tradeCursor: string | undefined;
		for (let page = 0; page < TRADES_MAX_PAGES; page += 1) {
			const pageRes = await deps.dataApi.listMarketTrades(cid, {
				takerOnly: false,
				limit: 500,
				...(tradeCursor ? { cursor: tradeCursor } : {}),
			});
			let reachedBeforeSince = false;
			for (const row of pageRes.rows) {
				const tsMs = toMs(row.timestamp);
				if (tsMs < sinceMs) reachedBeforeSince = true;
				if (row.proxyWallet.toLowerCase() === ownWalletLower) continue;
				prints.push({
					tokenId: row.asset,
					price: row.price,
					timestampMs: tsMs,
					...(row.size > 0 ? { size: row.size } : {}),
				});
			}
			if (reachedBeforeSince || !pageRes.nextCursor) {
				exhausted = true;
				break;
			}
			tradeCursor = pageRes.nextCursor;
		}
		if (!exhausted) truncatedTradeConditions.add(cid);
		prints.sort((a, b) => a.timestampMs - b.timestampMs);
		tradesByCondition[cid] = prints;
	}

	const gammaMarkets =
		uncontaminatedConditions.length > 0
			? await deps.gamma.readMarkets(uncontaminatedConditions)
			: [];
	const marks = buildMarksFromGammaAndOutcomes(gammaMarkets, snapshot.outcomes);
	const metrics = await readMakerQuantMetricsSummary(
		deps.goalMetrics,
		accountId,
	);

	const t = snapshot.telemetry;
	const cancelObservedAtMs = t?.cancel_observed_at
		? Date.parse(t.cancel_observed_at)
		: null;
	const report = evaluateMakerQuantHealth({
		nowMs,
		sinceMs,
		untilMs: nowMs,
		nightStartMs,
		fills: combinedFills,
		nightFills: combinedFills,
		marks,
		tradesByCondition,
		truncatedTradeConditions,
		contaminatedConditions,
		writerGuardStatus: snapshot.writer_guard.status,
		writerGuardReason: snapshot.writer_guard.reason,
		control,
		cancel: {
			status: t?.cancel_build_sha ? "available" : "unavailable",
			reason: t?.cancel_build_sha ? null : "telemetry_missing",
			buildSha: t?.cancel_build_sha ?? null,
			expectedBuildSha: control.resolvedBuildSha,
			observedAtMs:
				cancelObservedAtMs !== null && Number.isFinite(cancelObservedAtMs)
					? cancelObservedAtMs
					: null,
			n: t?.cancel_sample_count ?? 0,
			censored: t?.cancel_censored_count ?? 0,
			p50Ms: t?.cancel_p50_ms ?? null,
			p95Ms: t?.cancel_p95_ms ?? null,
			source: "telemetry_table",
		},
	});

	let markoutBreachPersisted = false;
	if (
		report.haltReasons.includes("adverse_markout_60s") &&
		control.resolvedBuildSha
	) {
		await deps.telemetryStore.upsertMarkoutBreachTelemetry({
			billingAccountId: accountId,
			environment: deps.environment ?? "production",
			nightStartMs,
			buildSha: control.resolvedBuildSha,
			reason: `adverse_markout_60s:mean=${String(report.markout60s.mean)}:t=${String(report.markout60s.tStat)}:n=${report.markout60s.n}`,
			observedAt: new Date(nowMs),
		});
		markoutBreachPersisted = true;
	}

	return {
		ok: true,
		accountId,
		report,
		metrics,
		markoutBreachPersisted,
	};
}

export interface HandleMakerQuantReviewTickDeps {
	readonly environment: string | undefined;
	readonly nodeId: string;
	readonly schedulerToken: string | undefined;
	readonly executionGrantWorkerPort: {
		validateGrantForScope(
			actor: typeof SYSTEM_ACTOR,
			nodeId: string,
			grantId: string,
			scope: string,
		): Promise<unknown>;
	};
	readonly executionRequestPort: {
		checkIdempotency(
			key: string,
			requestHash: string,
		): Promise<
			| { status: "new" }
			| { status: "cached"; request?: { ok?: boolean | null } | null }
			| { status: "pending" | "stale" | "mismatch" }
		>;
		createPendingRequest(
			key: string,
			requestHash: string,
			runId: string,
			graphId: string | null,
		): Promise<unknown>;
		finalizeRequest(
			key: string,
			result: { ok: boolean; errorCode: string | null },
		): Promise<unknown>;
	};
	readonly runReview: () => Promise<MakerQuantReviewExecutionResult>;
}

function isGrantValidationError(error: unknown): boolean {
	return (
		isGrantNotFoundError(error) ||
		isGrantExpiredError(error) ||
		isGrantRevokedError(error) ||
		isGrantScopeMismatchError(error) ||
		isGrantNodeMismatchError(error)
	);
}

async function claimPendingExecutionRequest(
	port: HandleMakerQuantReviewTickDeps["executionRequestPort"],
	key: string,
	requestHash: string,
): Promise<boolean> {
	try {
		await port.createPendingRequest(key, requestHash, randomUUID(), null);
		return true;
	} catch (error) {
		const raced = await port.checkIdempotency(key, requestHash);
		if (raced.status !== "new") {
			return false;
		}
		throw error;
	}
}

export async function handleMakerQuantReviewTick(
	deps: HandleMakerQuantReviewTickDeps,
	input: {
		readonly authorizationHeader: string | null;
		readonly idempotencyKey: string | null;
		readonly readBody: () => Promise<unknown>;
		readonly log: Logger;
		readonly reqId: string;
		readonly routeId: string;
	},
): Promise<{ status: number; body: Record<string, unknown> }> {
	if (
		!deps.schedulerToken ||
		!verifySchedulerBearer(input.authorizationHeader, deps.schedulerToken)
	) {
		return { status: 401, body: { error: "unauthorized" } };
	}

	const keyPrefix = `${deps.nodeId}/quant:${deps.nodeId}:maker-review/`;
	const key = input.idempotencyKey;
	if (
		!key?.startsWith(keyPrefix) ||
		!z.iso.datetime({ offset: true }).safeParse(key.slice(keyPrefix.length))
			.success
	) {
		return { status: 400, body: { error: "invalid_dispatch_key" } };
	}

	let rawBody: unknown;
	try {
		rawBody = await input.readBody();
	} catch {
		return { status: 400, body: { error: "invalid_json" } };
	}
	const parsed = ReviewBodySchema.safeParse(rawBody);
	if (!parsed.success) {
		return { status: 400, body: { error: "grant_required" } };
	}

	const requestHash = createHash("sha256")
		.update(JSON.stringify(parsed.data))
		.digest("hex");
	const previous = await deps.executionRequestPort.checkIdempotency(
		key,
		requestHash,
	);
	if (previous.status === "cached") {
		return {
			status: 200,
			body: { ok: previous.request?.ok === true, replay: true },
		};
	}
	if (previous.status === "pending" || previous.status === "stale") {
		return { status: 409, body: { error: "dispatch_pending" } };
	}
	if (previous.status === "mismatch") {
		return { status: 422, body: { error: "dispatch_payload_mismatch" } };
	}

	// Validate the grant before claiming idempotency so transient DB/pool errors
	// (e.g. Postgres 53300) propagate as 500s without poisoning execution_requests.
	try {
		await deps.executionGrantWorkerPort.validateGrantForScope(
			SYSTEM_ACTOR,
			deps.nodeId,
			parsed.data.executionGrantId,
			`task:dispatch:${deps.nodeId}:${MAKER_QUANT_REVIEW_ROUTE}`,
		);
	} catch (error) {
		if (!isGrantValidationError(error)) {
			throw error;
		}
		const claimed = await claimPendingExecutionRequest(
			deps.executionRequestPort,
			key,
			requestHash,
		);
		if (!claimed) {
			return { status: 409, body: { error: "dispatch_pending" } };
		}
		await deps.executionRequestPort.finalizeRequest(key, {
			ok: false,
			errorCode: "execution_grant_unavailable",
		});
		input.log.warn(
			{
				event: EVENT_NAMES.POLY_MAKER_QUANT_REPORT,
				reqId: input.reqId,
				routeId: input.routeId,
				status: "refused",
				reason: "execution_grant_unavailable",
				grantError: error instanceof Error ? error.name : String(error),
				environment: deps.environment ?? null,
			},
			"maker quant review refused: execution_grant_unavailable",
		);
		return { status: 403, body: { error: "execution_grant_unavailable" } };
	}

	const claimed = await claimPendingExecutionRequest(
		deps.executionRequestPort,
		key,
		requestHash,
	);
	if (!claimed) {
		return { status: 409, body: { error: "dispatch_pending" } };
	}

	let finalized = false;
	const finalize = async (ok: boolean, errorCode: string | null) => {
		if (finalized) return;
		finalized = true;
		await deps.executionRequestPort.finalizeRequest(key, { ok, errorCode });
	};

	try {
		if (deps.environment !== "production") {
			await finalize(false, "non_production_env");
			input.log.warn(
				{
					event: EVENT_NAMES.POLY_MAKER_QUANT_REPORT,
					reqId: input.reqId,
					routeId: input.routeId,
					status: "refused",
					reason: "non_production_env",
					environment: deps.environment ?? null,
				},
				"maker quant review refused: non_production_env",
			);
			return {
				status: 200,
				body: { ok: false, refused: true, reason: "non_production_env" },
			};
		}

		const result = await deps.runReview();
		if (!result.ok) {
			await finalize(false, result.reason);
			input.log.warn(
				{
					event: EVENT_NAMES.POLY_MAKER_QUANT_REPORT,
					reqId: input.reqId,
					routeId: input.routeId,
					status: "refused",
					reason: result.reason,
					environment: deps.environment,
				},
				`maker quant review refused: ${result.reason}`,
			);
			return {
				status: 200,
				body: { ok: false, refused: true, reason: result.reason },
			};
		}

		await finalize(true, null);
		logEvent(
			input.log,
			EVENT_NAMES.POLY_MAKER_QUANT_REPORT,
			{
				reqId: input.reqId,
				routeId: input.routeId,
				status: "ok",
				environment: deps.environment,
				pairVerdict: result.report.pairVerdict,
				markoutVerdict: result.report.markoutVerdict,
				milestone: result.report.milestone,
				cohortMarkets: result.report.cohort.cohortMarkets,
				meanPairCost: result.report.cohort.meanPairCost,
				markout60sMean: result.report.markout60s.mean,
				markout60sTStat: result.report.markout60s.tStat,
				markout60sN: result.report.markout60s.n,
				markoutPartial: result.report.markoutPartial,
				cancelP95Ms: result.report.cancel.p95Ms,
				cancelGateEligible: result.report.cancel.gateEligible,
				makerOpenOrders: result.report.control.makerOpenOrders,
				unexpectedMakerOpenOrders: result.report.unexpectedMakerOpenOrders,
				haltReasons: result.report.haltReasons,
				alerts: result.report.alerts,
				algoNetPnlStatus: result.metrics.algoNetPnl.status,
				algoNetPnlValue: result.metrics.algoNetPnl.value,
			},
			"maker quant review report",
		);

		if (
			result.report.haltReasons.length > 0 ||
			result.report.unexpectedMakerOpenOrders
		) {
			input.log.warn(
				{
					event: EVENT_NAMES.POLY_MAKER_QUANT_BREACH,
					reqId: input.reqId,
					routeId: input.routeId,
					environment: deps.environment,
					haltReasons: result.report.haltReasons,
					alerts: result.report.alerts,
					markoutBreachPersisted: result.markoutBreachPersisted,
					resolvedBuildSha: result.report.control.resolvedBuildSha,
				},
				"maker quant review breach",
			);
		}

		return {
			status: 200,
			body: {
				ok: true,
				report: result.report,
				metrics: result.metrics,
				markoutBreachPersisted: result.markoutBreachPersisted,
			},
		};
	} catch (error) {
		await finalize(false, "internal").catch(() => {});
		throw error;
	}
}

export async function runScheduledMakerQuantReview(): Promise<MakerQuantReviewExecutionResult> {
	const container = getContainer();
	const env = serverEnv();
	const reader = createNodeAiMakerQuantReader({
		db: resolveAppDb,
		log: container.log,
	});
	return runMakerQuantReviewWithDeps({
		environment: env.DEPLOY_ENVIRONMENT,
		buildSha: env.APP_BUILD_SHA ?? env.COGNI_REPO_SHA ?? null,
		reader,
		dataApi: new PolymarketDataApiClient(),
		gamma: new GammaLiveGameClient(),
		telemetryStore: createMakerQuantTelemetryStore(container.serviceDb),
		goalMetrics: container.goalMetrics,
	});
}
