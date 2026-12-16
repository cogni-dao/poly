// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { MAKER_OBSERVATION_TTL_MS } from "@cogni/poly-node-contracts";
import { GrantRevokedError } from "@cogni/scheduler-core";
import type { Logger } from "pino";
import { describe, expect, it, vi } from "vitest";
import {
	ensureMakerQuantReviewScheduleWithDeps,
	handleMakerQuantReviewTick,
	MAKER_QUANT_REVIEW_CRON,
	MAKER_QUANT_REVIEW_ROUTE,
	readMakerQuantMetricsSummary,
	runMakerQuantReviewWithDeps,
} from "@/bootstrap/jobs/maker-quant-review.job";
import { evaluateMakerQuantHealth } from "@/features/algorithms/market-maker";
import { EVENT_NAMES } from "@/shared/observability";

const NODE_ID = "4b06359a-a859-4399-888e-a8c7a6696f7e";
const ACCOUNT_ID = "2aa53f4c-0000-4000-8000-000000000001";
const FUNDER = "0x2aa53f4c00000000000000000000000000000001";
const BUILD_SHA = "a861092b274acfde84ea33c267437fff0746ce8a";
const GRANT_ID = "11111111-1111-4111-8111-111111111111";

function createTestLogger() {
	const events: Array<{
		level: "info" | "warn";
		fields: Record<string, unknown>;
	}> = [];
	const log = {
		info: (fields: Record<string, unknown>) =>
			events.push({ level: "info", fields }),
		warn: (fields: Record<string, unknown>) =>
			events.push({ level: "warn", fields }),
		error: vi.fn(),
		debug: vi.fn(),
		child: () => log,
	} as unknown as Logger;
	return { log, events };
}

describe("ensureMakerQuantReviewScheduleWithDeps", () => {
	it("skips schedule creation on candidate-a and any non-production environment", async () => {
		for (const env of ["candidate-a", "preview", "local", undefined]) {
			const ensureGrant = vi.fn();
			const describeSchedule = vi.fn();
			const createSchedule = vi.fn();
			const updateSchedule = vi.fn();
			const res = await ensureMakerQuantReviewScheduleWithDeps({
				environment: env,
				nodeId: NODE_ID,
				executionGrantPort: { ensureGrant },
				scheduleControl: { describeSchedule, createSchedule, updateSchedule },
			});
			expect(res).toEqual({
				skipped: true,
				reason: "non_production_env",
				environment: env ?? null,
			});
			expect(ensureGrant).not.toHaveBeenCalled();
			expect(createSchedule).not.toHaveBeenCalled();
			expect(updateSchedule).not.toHaveBeenCalled();
		}
	});

	it("registers 0 */2 * * * NodeTaskWorkflow schedule on production only", async () => {
		const ensureGrant = vi.fn().mockResolvedValue({ id: GRANT_ID });
		const describeSchedule = vi
			.fn()
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({
				isPaused: false,
				nextRunAtIso: "2026-12-15T12:00:00.000Z",
			});
		const createSchedule = vi.fn().mockResolvedValue(undefined);
		const updateSchedule = vi.fn();

		const res = await ensureMakerQuantReviewScheduleWithDeps({
			environment: "production",
			nodeId: NODE_ID,
			executionGrantPort: { ensureGrant },
			scheduleControl: { describeSchedule, createSchedule, updateSchedule },
		});

		expect(res).toEqual({
			skipped: false,
			scheduleId: `quant:${NODE_ID}:maker-review`,
			paused: false,
			nextRunAt: "2026-12-15T12:00:00.000Z",
		});
		expect(createSchedule).toHaveBeenCalledWith(
			expect.objectContaining({
				cron: MAKER_QUANT_REVIEW_CRON,
				graphId: `task:${MAKER_QUANT_REVIEW_ROUTE}`,
				workflowType: "NodeTaskWorkflow",
				overlapPolicy: "skip",
				catchupWindowMs: 0,
			}),
		);
	});
});

describe("handleMakerQuantReviewTick", () => {
	const validKey = `${NODE_ID}/quant:${NODE_ID}:maker-review/2026-12-15T10:00:00.000Z`;

	it("finalizes executionRequestPort cleanly on every early refusal (grant invalid, non-prod, authority_unavailable)", async () => {
		for (const scenario of [
			{
				name: "invalid_grant",
				env: "production",
				grantReject: true,
				runResult: { ok: true as const },
				expectedStatus: 403,
				expectedErrorCode: "execution_grant_unavailable",
			},
			{
				name: "non_prod",
				env: "candidate-a",
				grantReject: false,
				runResult: { ok: true as const },
				expectedStatus: 200,
				expectedErrorCode: "non_production_env",
			},
			{
				name: "authority_unavailable",
				env: "production",
				grantReject: false,
				runResult: {
					ok: false as const,
					reason: "no_accessible_maker_account",
				},
				expectedStatus: 200,
				expectedErrorCode: "no_accessible_maker_account",
			},
		]) {
			const { log, events } = createTestLogger();
			const createPendingRequest = vi.fn().mockResolvedValue(undefined);
			const finalizeRequest = vi.fn().mockResolvedValue(undefined);
			const validateGrantForScope = scenario.grantReject
				? vi.fn().mockRejectedValue(new GrantRevokedError(GRANT_ID, new Date()))
				: vi.fn().mockResolvedValue(undefined);

			const res = await handleMakerQuantReviewTick(
				{
					environment: scenario.env,
					nodeId: NODE_ID,
					schedulerToken: "secret-token",
					executionGrantWorkerPort: { validateGrantForScope },
					executionRequestPort: {
						checkIdempotency: vi.fn().mockResolvedValue({ status: "new" }),
						createPendingRequest,
						finalizeRequest,
					},
					runReview: vi.fn().mockResolvedValue(scenario.runResult),
				},
				{
					authorizationHeader: "Bearer secret-token",
					idempotencyKey: validKey,
					readBody: async () => ({ executionGrantId: GRANT_ID }),
					log,
					reqId: "req-1",
					routeId: "quant.maker_review.internal",
				},
			);

			expect(res.status, scenario.name).toBe(scenario.expectedStatus);
			expect(createPendingRequest, scenario.name).toHaveBeenCalledOnce();
			expect(finalizeRequest, scenario.name).toHaveBeenCalledWith(validKey, {
				ok: false,
				errorCode: scenario.expectedErrorCode,
			});
			expect(
				events.some(
					(e) =>
						e.level === "warn" &&
						e.fields.event === EVENT_NAMES.POLY_MAKER_QUANT_REPORT &&
						e.fields.status === "refused",
				),
				scenario.name,
			).toBe(true);
		}
	});

	it("rethrows transient non-grant errors from validateGrantForScope without returning 403 or poisoning executionRequestPort", async () => {
		const { log, events } = createTestLogger();
		const createPendingRequest = vi.fn();
		const finalizeRequest = vi.fn();
		const dbCapacityError = Object.assign(
			new Error('too many connections for role "service_poly"'),
			{ code: "53300" },
		);

		await expect(
			handleMakerQuantReviewTick(
				{
					environment: "production",
					nodeId: NODE_ID,
					schedulerToken: "secret-token",
					executionGrantWorkerPort: {
						validateGrantForScope: vi.fn().mockRejectedValue(dbCapacityError),
					},
					executionRequestPort: {
						checkIdempotency: vi.fn().mockResolvedValue({ status: "new" }),
						createPendingRequest,
						finalizeRequest,
					},
					runReview: vi.fn(),
				},
				{
					authorizationHeader: "Bearer secret-token",
					idempotencyKey: validKey,
					readBody: async () => ({ executionGrantId: GRANT_ID }),
					log,
					reqId: "req-53300",
					routeId: "quant.maker_review.internal",
				},
			),
		).rejects.toBe(dbCapacityError);

		expect(createPendingRequest).not.toHaveBeenCalled();
		expect(finalizeRequest).not.toHaveBeenCalled();
		expect(events).toHaveLength(0);
	});

	it("returns 401 without Bearer verification when scheduler token is invalid", async () => {
		const { log, events } = createTestLogger();
		const createPendingRequest = vi.fn();
		const finalizeRequest = vi.fn();

		const res = await handleMakerQuantReviewTick(
			{
				environment: "production",
				nodeId: NODE_ID,
				schedulerToken: "secret-token",
				executionGrantWorkerPort: { validateGrantForScope: vi.fn() },
				executionRequestPort: {
					checkIdempotency: vi.fn(),
					createPendingRequest,
					finalizeRequest,
				},
				runReview: vi.fn(),
			},
			{
				authorizationHeader: "Bearer wrong-token",
				idempotencyKey: validKey,
				readBody: async () => ({ executionGrantId: GRANT_ID }),
				log,
				reqId: "req-unauth",
				routeId: "quant.maker_review.internal",
			},
		);

		expect(res).toEqual({ status: 401, body: { error: "unauthorized" } });
		expect(createPendingRequest).not.toHaveBeenCalled();
		expect(finalizeRequest).not.toHaveBeenCalled();
		expect(events).toHaveLength(0);
	});

	it("finalizes executionRequestPort ok and emits POLY_MAKER_QUANT_REPORT (info) + POLY_MAKER_QUANT_BREACH (warn) on haltReasons", async () => {
		const { log, events } = createTestLogger();
		const createPendingRequest = vi.fn().mockResolvedValue(undefined);
		const finalizeRequest = vi.fn().mockResolvedValue(undefined);

		const nowMs = Date.parse("2026-12-15T15:00:00.000Z");
		const baseReport = evaluateMakerQuantHealth({
			nowMs,
			sinceMs: nowMs - 2 * 3_600_000,
			untilMs: nowMs,
			nightStartMs: Date.parse("2026-12-15T12:00:00.000Z"),
			fills: [],
			nightFills: [],
			marks: {},
			tradesByCondition: {},
			truncatedTradeConditions: new Set(),
			contaminatedConditions: new Set(),
			writerGuardStatus: "applied",
			writerGuardReason: null,
			control: {
				algorithmsEndpointStatus: "available",
				desiredEnabled: false,
				stopStatus: "confirmed",
				observationStatus: "STOPPED",
				resolvedBuildSha: BUILD_SHA,
				buildShaSource: "observation",
				makerOpenOrders: 2,
				makerOpenOrdersStatus: "available",
				accountWideOpenOrders: null,
			},
			cancel: {
				status: "available",
				reason: null,
				buildSha: BUILD_SHA,
				expectedBuildSha: BUILD_SHA,
				observedAtMs: nowMs,
				n: 0,
				censored: 0,
				p50Ms: null,
				p95Ms: null,
				source: "telemetry_table",
			},
		});

		const res = await handleMakerQuantReviewTick(
			{
				environment: "production",
				nodeId: NODE_ID,
				schedulerToken: "secret-token",
				executionGrantWorkerPort: {
					validateGrantForScope: vi.fn().mockResolvedValue(undefined),
				},
				executionRequestPort: {
					checkIdempotency: vi.fn().mockResolvedValue({ status: "new" }),
					createPendingRequest,
					finalizeRequest,
				},
				runReview: vi.fn().mockResolvedValue({
					ok: true,
					accountId: ACCOUNT_ID,
					markoutBreachPersisted: true,
					metrics: {
						algoNetPnl: {
							status: "available",
							reason: null,
							metricId: "maker-net-pnl",
							value: 12.5,
							measuredAt: new Date(nowMs).toISOString(),
						},
						makerWalletPnl7d: -14.39,
						dbRunwayDays: null,
						dbGrowth24h: null,
					},
					report: {
						...baseReport,
						haltReasons: ["adverse_markout_60s"],
					},
				}),
			},
			{
				authorizationHeader: "Bearer secret-token",
				idempotencyKey: validKey,
				readBody: async () => ({ executionGrantId: GRANT_ID }),
				log,
				reqId: "req-ok",
				routeId: "quant.maker_review.internal",
			},
		);

		expect(res.status).toBe(200);
		expect(createPendingRequest).toHaveBeenCalledOnce();
		expect(finalizeRequest).toHaveBeenCalledWith(validKey, {
			ok: true,
			errorCode: null,
		});
		expect(
			events.some(
				(e) =>
					e.level === "info" &&
					e.fields.event === EVENT_NAMES.POLY_MAKER_QUANT_REPORT &&
					e.fields.status === "ok",
			),
		).toBe(true);
		expect(
			events.some(
				(e) =>
					e.level === "warn" &&
					e.fields.event === EVENT_NAMES.POLY_MAKER_QUANT_BREACH,
			),
		).toBe(true);
	});
});

describe("readMakerQuantMetricsSummary", () => {
	it("paginates nextCursor and matches poly.algorithm-net-pnl@1", async () => {
		const list = vi
			.fn()
			.mockResolvedValueOnce({
				items: [
					{
						definition: {
							id: "maker-wallet-pnl-7d",
							spec: { calculatorId: "poly.wallet-pnl@1", params: {} },
						},
						lastGood: { value: -14.39, observedAt: "2026-12-15T09:00:00.000Z" },
						latestAttempt: null,
					},
				],
				nextCursor: "page-2",
			})
			.mockResolvedValueOnce({
				items: [
					{
						definition: {
							id: "maker-net-pnl",
							spec: {
								calculatorId: "poly.algorithm-net-pnl@1",
								params: {
									output: "net_pnl",
									algorithm_id: "poly.market-maker.two-sided",
									billing_account_id: ACCOUNT_ID,
								},
							},
						},
						lastGood: { value: 12.5, observedAt: "2026-12-15T09:05:00.000Z" },
						latestAttempt: null,
					},
				],
				nextCursor: null,
			});

		const summary = await readMakerQuantMetricsSummary({ list }, ACCOUNT_ID);
		expect(list).toHaveBeenCalledTimes(2);
		expect(list).toHaveBeenNthCalledWith(2, 50, "page-2");
		expect(summary.algoNetPnl).toEqual({
			status: "available",
			reason: null,
			metricId: "maker-net-pnl",
			value: 12.5,
			measuredAt: "2026-12-15T09:05:00.000Z",
		});
		expect(summary.makerWalletPnl7d).toBe(-14.39);
	});
});

describe("runMakerQuantReviewWithDeps", () => {
	it("persists markout_breach_* only when n>=30, mean<-0.01, t<=-2, untruncated, and writerGuard=applied", async () => {
		const nowMs = Date.parse("2026-12-15T15:00:00.000Z");
		const cid = `0x${"a".repeat(64)}`;
		const tokenA = "1001";
		const upsertMarkoutBreachTelemetry = vi.fn().mockResolvedValue(undefined);

		const activityRows = Array.from({ length: 32 }, (_, i) => ({
			proxyWallet: FUNDER,
			type: "TRADE",
			timestamp: Math.floor((nowMs - (70 - i) * 60_000) / 1000),
			conditionId: cid,
			asset: tokenA,
			side: "BUY" as const,
			size: 10,
			usdcSize: 5,
			price: 0.5,
			outcome: "Yes",
			title: "Game",
			slug: "game",
			eventSlug: "game",
			transactionHash: `0x${String(i).padStart(64, "0")}`,
		}));

		const marketTrades = activityRows.map((a, idx) => ({
			proxyWallet: "0x9999999999999999999999999999999999999999",
			side: "SELL" as const,
			asset: tokenA,
			conditionId: cid,
			size: 5,
			price: idx % 2 === 0 ? 0.45 : 0.46,
			timestamp: a.timestamp + 60,
			title: "Game",
			slug: "game",
			eventSlug: "game",
			icon: "",
			outcome: "Yes",
			outcomeIndex: 0,
			transactionHash: `0x${String(100 + idx).padStart(64, "1")}`,
		}));

		const res = await runMakerQuantReviewWithDeps({
			environment: "production",
			buildSha: BUILD_SHA,
			now: () => nowMs,
			reader: async () => ({
				status: "ok",
				accountId: ACCOUNT_ID,
				funderAddress: FUNDER,
				algorithmsStatus: "available",
				algorithmsReason: null,
				algorithms: {
					billing_account_id: ACCOUNT_ID,
					environment: "production",
					complete: true,
					algorithms: [
						{
							assignmentId: "market-maker:production",
							algorithmId: "poly.market-maker.two-sided",
							desiredEnabled: true,
							revision: 1,
							configStatus: "available",
							effectiveConfig: {},
							riskStartMs: nowMs - 3_600_000,
							stopStatus: null,
							stopObservedAt: null,
							observation: {
								observedRevision: 1,
								leaderEpoch: 1,
								buildSha: BUILD_SHA,
								status: "ENABLED",
								observedAt: new Date(nowMs).toISOString(),
								freshUntil: new Date(
									nowMs + MAKER_OBSERVATION_TTL_MS,
								).toISOString(),
								availabilityReason: null,
							},
						},
					],
				},
				snapshot: {
					billing_account_id: ACCOUNT_ID,
					environment: "production",
					algorithm_id: "poly.market-maker.two-sided",
					mode: "live",
					since: new Date(nowMs - 3 * 3_600_000).toISOString(),
					until: new Date(nowMs).toISOString(),
					fills_truncated: false,
					legs: [
						{
							condition_id: cid,
							token_id: tokenA,
							side: "BUY",
							fills_count: 32,
							shares: 320,
							notional_usd: 160,
							vwap: 0.5,
						},
					],
					outcomes: [
						{
							condition_id: cid,
							token_id: tokenA,
							outcome: "unknown",
							identity_ambiguous: false,
						},
					],
					maker_open_orders: 0,
					writer_guard: {
						status: "applied",
						reason: null,
						non_maker_fill_conditions: [],
						non_maker_decision_conditions: [],
					},
					telemetry: null,
					pr453_composition: "not_deployed",
				},
			}),
			dataApi: {
				listActivity: async () => ({ rows: activityRows, nextCursor: null }),
				listMarketTrades: async () => ({
					rows: marketTrades,
					nextCursor: null,
				}),
			},
			gamma: {
				readMarkets: async () => [
					{
						conditionId: cid,
						marketSlug: "game",
						sportsMarketType: "moneyline",
						acceptingOrders: true,
						closed: false,
						endDate: null,
						eventId: null,
						eventSlug: null,
						tokens: [{ tokenId: tokenA, outcome: "Yes" }],
						state: null,
						volumeUsd: 1000,
						tickSize: 0.01,
						sportTag: null,
						outcomePrices: [0.46, 0.54],
						bestBid: 0.45,
						bestAsk: 0.47,
						liquidityUsd: 100,
						negRisk: false,
						outcomeCount: 2,
					},
				],
			},
			telemetryStore: { upsertMarkoutBreachTelemetry },
		});

		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.report.haltReasons).toContain("adverse_markout_60s");
		expect(res.markoutBreachPersisted).toBe(true);
		expect(upsertMarkoutBreachTelemetry).toHaveBeenCalledWith(
			expect.objectContaining({
				billingAccountId: ACCOUNT_ID,
				environment: "production",
				buildSha: BUILD_SHA,
				nightStartMs: Date.parse("2026-12-15T12:00:00.000Z"),
			}),
		);
	});

	it("skips upsertMarkoutBreachTelemetry when market trades truncate (markoutPartial=true) or writer_guard is unavailable", async () => {
		const nowMs = Date.parse("2026-12-15T15:00:00.000Z");
		const cid = `0x${"a".repeat(64)}`;
		const tokenA = "1001";
		const activityRows = Array.from({ length: 32 }, (_, i) => ({
			proxyWallet: FUNDER,
			type: "TRADE",
			timestamp: Math.floor((nowMs - (70 - i) * 60_000) / 1000),
			conditionId: cid,
			asset: tokenA,
			side: "BUY" as const,
			size: 10,
			usdcSize: 5,
			price: 0.5,
			outcome: "Yes",
			title: "Game",
			slug: "game",
			eventSlug: "game",
			transactionHash: `0x${String(i).padStart(64, "0")}`,
		}));
		const marketTrades = activityRows.map((a, idx) => ({
			proxyWallet: "0x9999999999999999999999999999999999999999",
			side: "SELL" as const,
			asset: tokenA,
			conditionId: cid,
			size: 5,
			price: idx % 2 === 0 ? 0.45 : 0.46,
			timestamp: a.timestamp + 60,
			title: "Game",
			slug: "game",
			eventSlug: "game",
			icon: "",
			outcome: "Yes",
			outcomeIndex: 0,
			transactionHash: `0x${String(100 + idx).padStart(64, "1")}`,
		}));

		for (const scenario of [
			{
				name: "markout_partial_truncated_trades",
				writerGuardStatus: "applied" as const,
				nextCursor: "still-more-pages",
				expectedPartial: true,
			},
			{
				name: "writer_guard_unavailable",
				writerGuardStatus: "unavailable" as const,
				nextCursor: null,
				expectedPartial: false,
			},
		]) {
			const upsertMarkoutBreachTelemetry = vi.fn().mockResolvedValue(undefined);
			const res = await runMakerQuantReviewWithDeps({
				environment: "production",
				buildSha: BUILD_SHA,
				now: () => nowMs,
				reader: async () => ({
					status: "ok",
					accountId: ACCOUNT_ID,
					funderAddress: FUNDER,
					algorithmsStatus: "available",
					algorithmsReason: null,
					algorithms: {
						billing_account_id: ACCOUNT_ID,
						environment: "production",
						complete: true,
						algorithms: [
							{
								assignmentId: "market-maker:production",
								algorithmId: "poly.market-maker.two-sided",
								desiredEnabled: true,
								revision: 1,
								configStatus: "available",
								effectiveConfig: {},
								riskStartMs: nowMs - 3_600_000,
								stopStatus: null,
								stopObservedAt: null,
								observation: {
									observedRevision: 1,
									leaderEpoch: 1,
									buildSha: BUILD_SHA,
									status: "ENABLED",
									observedAt: new Date(nowMs).toISOString(),
									freshUntil: new Date(
										nowMs + MAKER_OBSERVATION_TTL_MS,
									).toISOString(),
									availabilityReason: null,
								},
							},
						],
					},
					snapshot: {
						billing_account_id: ACCOUNT_ID,
						environment: "production",
						algorithm_id: "poly.market-maker.two-sided",
						mode: "live",
						since: new Date(nowMs - 3 * 3_600_000).toISOString(),
						until: new Date(nowMs).toISOString(),
						fills_truncated: false,
						legs: [
							{
								condition_id: cid,
								token_id: tokenA,
								side: "BUY",
								fills_count: 32,
								shares: 320,
								notional_usd: 160,
								vwap: 0.5,
							},
						],
						outcomes: [
							{
								condition_id: cid,
								token_id: tokenA,
								outcome: "unknown",
								identity_ambiguous: false,
							},
						],
						maker_open_orders: 0,
						writer_guard: {
							status: scenario.writerGuardStatus,
							reason:
								scenario.writerGuardStatus === "unavailable"
									? "query_failed"
									: null,
							non_maker_fill_conditions: [],
							non_maker_decision_conditions: [],
						},
						telemetry: null,
						pr453_composition: "not_deployed",
					},
				}),
				dataApi: {
					listActivity: async () => ({ rows: activityRows, nextCursor: null }),
					listMarketTrades: async () => ({
						rows: marketTrades,
						nextCursor: scenario.nextCursor,
					}),
				},
				gamma: {
					readMarkets: async () => [
						{
							conditionId: cid,
							marketSlug: "game",
							sportsMarketType: "moneyline",
							acceptingOrders: true,
							closed: false,
							endDate: null,
							eventId: null,
							eventSlug: null,
							tokens: [{ tokenId: tokenA, outcome: "Yes" }],
							state: null,
							volumeUsd: 1000,
							tickSize: 0.01,
							sportTag: null,
							outcomePrices: [0.46, 0.54],
							bestBid: 0.45,
							bestAsk: 0.47,
							liquidityUsd: 100,
							negRisk: false,
							outcomeCount: 2,
						},
					],
				},
				telemetryStore: { upsertMarkoutBreachTelemetry },
			});

			expect(res.ok, scenario.name).toBe(true);
			if (!res.ok) continue;
			expect(res.report.cohort.markedMarkets, scenario.name).toBe(1);
			expect(res.report.cohort.unmarkedMarkets, scenario.name).toBe(0);
			expect(res.report.markoutPartial, scenario.name).toBe(
				scenario.expectedPartial,
			);
			expect(res.markoutBreachPersisted, scenario.name).toBe(false);
			expect(
				upsertMarkoutBreachTelemetry,
				scenario.name,
			).not.toHaveBeenCalled();
		}
	});

	it("preserves Gamma outcomePrices when snapshot outcomes report unknown, while identity_ambiguous=true still nulls the mark", async () => {
		const nowMs = Date.parse("2026-12-15T15:00:00.000Z");
		const cid = `0x${"b".repeat(64)}`;
		const tokenA = "2001";
		for (const scenario of [
			{
				name: "unknown_preserves_gamma_prices",
				identityAmbiguous: false,
				expectedMarked: 1,
				expectedUnmarked: 0,
			},
			{
				name: "identity_ambiguous_nulls_mark",
				identityAmbiguous: true,
				expectedMarked: 0,
				expectedUnmarked: 1,
			},
		]) {
			const res = await runMakerQuantReviewWithDeps({
				environment: "production",
				buildSha: BUILD_SHA,
				now: () => nowMs,
				reader: async () => ({
					status: "ok",
					accountId: ACCOUNT_ID,
					funderAddress: FUNDER,
					algorithmsStatus: "available",
					algorithmsReason: null,
					algorithms: {
						billing_account_id: ACCOUNT_ID,
						environment: "production",
						complete: true,
						algorithms: [
							{
								assignmentId: "market-maker:production",
								algorithmId: "poly.market-maker.two-sided",
								desiredEnabled: true,
								revision: 1,
								configStatus: "available",
								effectiveConfig: {},
								riskStartMs: nowMs - 3_600_000,
								stopStatus: null,
								stopObservedAt: null,
								observation: {
									observedRevision: 1,
									leaderEpoch: 1,
									buildSha: BUILD_SHA,
									status: "ENABLED",
									observedAt: new Date(nowMs).toISOString(),
									freshUntil: new Date(
										nowMs + MAKER_OBSERVATION_TTL_MS,
									).toISOString(),
									availabilityReason: null,
								},
							},
						],
					},
					snapshot: {
						billing_account_id: ACCOUNT_ID,
						environment: "production",
						algorithm_id: "poly.market-maker.two-sided",
						mode: "live",
						since: new Date(nowMs - 3 * 3_600_000).toISOString(),
						until: new Date(nowMs).toISOString(),
						fills_truncated: false,
						legs: [
							{
								condition_id: cid,
								token_id: tokenA,
								side: "BUY",
								fills_count: 2,
								shares: 20,
								notional_usd: 10,
								vwap: 0.5,
							},
						],
						outcomes: [
							{
								condition_id: cid,
								token_id: tokenA,
								outcome: "unknown",
								identity_ambiguous: scenario.identityAmbiguous,
							},
						],
						maker_open_orders: 0,
						writer_guard: {
							status: "applied",
							reason: null,
							non_maker_fill_conditions: [],
							non_maker_decision_conditions: [],
						},
						telemetry: null,
						pr453_composition: "not_deployed",
					},
				}),
				dataApi: {
					listActivity: async () => ({ rows: [], nextCursor: null }),
					listMarketTrades: async () => ({ rows: [], nextCursor: null }),
				},
				gamma: {
					readMarkets: async () => [
						{
							conditionId: cid,
							marketSlug: "game",
							sportsMarketType: "moneyline",
							acceptingOrders: true,
							closed: false,
							endDate: null,
							eventId: null,
							eventSlug: null,
							tokens: [{ tokenId: tokenA, outcome: "Yes" }],
							state: null,
							volumeUsd: 1000,
							tickSize: 0.01,
							sportTag: null,
							outcomePrices: [0.55, 0.45],
							bestBid: 0.54,
							bestAsk: 0.56,
							liquidityUsd: 100,
							negRisk: false,
							outcomeCount: 2,
						},
					],
				},
				telemetryStore: {
					upsertMarkoutBreachTelemetry: vi.fn().mockResolvedValue(undefined),
				},
			});

			expect(res.ok, scenario.name).toBe(true);
			if (!res.ok) continue;
			expect(res.report.cohort.markedMarkets, scenario.name).toBe(
				scenario.expectedMarked,
			);
			expect(res.report.cohort.unmarkedMarkets, scenario.name).toBe(
				scenario.expectedUnmarked,
			);
		}
	});
});
