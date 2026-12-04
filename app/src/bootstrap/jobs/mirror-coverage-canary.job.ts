// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/mirror-coverage-canary.job`
 * Purpose: Leader-pod scheduler for the hourly mirror coverage canary (task.1791071017): once an hour has been closed for 15 minutes, compare the target's Data API TRADE hashes with each tenant's decisions and log `poly.mirror.coverage_canary` plus the `poly_mirror_chain_coverage_ratio` gauge.
 * Scope: Wiring + cadence only. `features/copy-trade/coverage-canary.ts` owns the comparison; `coverage-canary-reads.ts` owns the SQL. This file connects the shared Data API client, the target source, the service DB and an optional receipt reader.
 * Invariants:
 *   - CLOSES_EACH_HOUR_ONCE — a one-minute check closes the latest hour whose end + 15 minutes has passed, once per process. Wallets whose walk failed are retried on later checks, up to `MAX_ATTEMPTS_PER_HOUR`, then the hour is given up with `hour_incomplete`.
 *   - IDEMPOTENT_TICK — a new leader may repeat the last hour: both SQL reads end at hour end + 15 minutes, so the result is a pure function of the hour, the Data API rows and the decision rows, and every line carries `hour_start`.
 *   - NO_BACKFILL — only the latest closable hour is judged at boot, so a restart never replays history.
 *   - SINGLE_FLIGHT_AND_PACED — one tick at a time, targets in sequence, one page every `PAGE_DELAY_MS`, all through the process-wide Data API cooldown and in-flight cap (bug.5284/5286). The limiter has no priority lanes: the canary is simply paced and single-flight, and a 429 cooldown fails the walk fast and waits for the next check instead of retrying in a loop.
 *   - TICK_TIMEOUT_IS_ABORT_SIGNAL — the timeout aborts the AbortSignal threaded through the pass. The Data API walk honours it and the pass checks it between steps. The SQL reads and receipt calls do not take the signal: each finishes on its own, bounded by its `statement_timeout` or RPC timeout, and the aborted pass then stops.
 *   - STOP_ABORTS_AND_SILENCES — `stop()` aborts the in-flight pass's signal (an in-flight SQL read or receipt call still finishes, see above), drops every later log and metric write, and removes every series this process published, including the last-hour gauge, so a demoted pod never serves a stale gauge.
 *   - GAUGES_TRACK_THE_HOUR — series published for an earlier hour are removed when a new hour starts (a tenant or target that left must not keep its value); `poly_mirror_chain_last_hour_start_seconds` advances only when an hour finished, so a dead job shows as a growing age.
 *   - NOT_THE_OBSERVATION_WRITER — read-only (one DB SELECT per tenant per hour, at most 10 Data API pages per target, at most 20 receipts per target); not gated on `POLY_TRADER_OBSERVATION_WRITER_ENABLED`.
 *   - EXCHANGE_LIST_IS_THE_REGISTRY — `knownExchanges` is a dependency; the container passes `POLYMARKET_ORDER_FILLED_EMITTERS` from the protocol registry (task.1791071013), so `unknown_exchange` means not in the registry.
 * Side-effects: starts a timer; Data API and RPC reads; DB SELECTs; logs; sets Prometheus gauges through the injected sink.
 * Links: https://poly.cognidao.org/work/items/task.1791071017, https://poly.cognidao.org/knowledge/poly-job-runtime
 * @internal
 */

import type { PolymarketDataApiClient } from "@cogni/poly-market-provider/adapters/polymarket";

import {
	COVERAGE_ACTIVITY_PAGE_LIMIT,
	type CoverageAssignment,
	type CoverageHourOutcome,
	type CoverageLogger,
	type CoverageMetricsSink,
	type CoveragePorts,
	closableHourStartMs,
	runCoverageHour,
	walkTradePages,
} from "@/features/copy-trade/coverage-canary";
import { createCoverageDbReads } from "@/features/copy-trade/coverage-canary-reads";
import type { CopyTradeTargetSource } from "@/features/copy-trade/target-source";
import { EVENT_NAMES } from "@/shared/observability/events";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";

/** How often the job asks whether an hour has closed. */
export const COVERAGE_CHECK_MS = 60_000;
/** A whole hour's pass: at most 10 pages + 20 receipts per target, paced. */
const TICK_TIMEOUT_MS = 8 * 60_000;
const PAGE_DELAY_MS = 250;
/** Initial attempt plus two retries of wallets whose walk failed. */
export const MAX_ATTEMPTS_PER_HOUR = 3;

export type MirrorCoverageCanaryStopFn = () => void;

export interface MirrorCoverageCanaryJobDeps {
	/** Cross-tenant service-role Drizzle client. */
	db: unknown;
	targetSource: Pick<CopyTradeTargetSource, "listAllActive">;
	/** The Data API client; every read passes through its process-wide limiter. */
	dataApiClient: Pick<PolymarketDataApiClient, "listActivity">;
	/** Registry exchange addresses (see EXCHANGE_LIST_IS_INJECTED). */
	knownExchanges: readonly string[];
	/** Node Polygon HTTP RPC. Absent = no receipt reads (`receipts_enabled:false`). */
	polygonRpcUrl?: string | undefined;
	logger: CoverageLogger & {
		error(obj: Record<string, unknown>, msg: string): void;
	};
	metrics?: CoverageMetricsSink | undefined;
	checkMs?: number;
	now?: () => number;
	/** Test seam: replaces the viem receipt reader. */
	readOrderFilledEmitters?: CoveragePorts["readOrderFilledEmitters"];
}

/** viem http client reading `OrderFilled` emitters from a tx receipt. Built on first use. */
function createViemEmitterReader(
	rpcUrl: string,
): NonNullable<CoveragePorts["readOrderFilledEmitters"]> {
	const build = async () => {
		const { createPublicClient, http } = await import("viem");
		const { polygon } = await import("viem/chains");
		const { POLY_ORDERFILLED_TOPIC0 } = await import(
			"@cogni/poly-market-provider/adapters/polymarket"
		);
		const client = createPublicClient({
			chain: polygon,
			transport: http(rpcUrl, { retryCount: 1, timeout: 5_000 }),
		});
		return { client, topic0: POLY_ORDERFILLED_TOPIC0.toLowerCase() };
	};
	let ready: ReturnType<typeof build> | null = null;
	return async (txHash, signal) => {
		signal.throwIfAborted();
		ready ??= build();
		let built: Awaited<ReturnType<typeof build>>;
		try {
			built = await ready;
		} catch {
			// A rejected build must not be cached: the next read builds again.
			ready = null;
			return null;
		}
		const { client, topic0 } = built;
		try {
			const receipt = await client.getTransactionReceipt({
				hash: txHash as `0x${string}`,
			});
			return receipt.logs
				.filter((l) => l.topics[0]?.toLowerCase() === topic0)
				.map((l) => l.address.toLowerCase());
		} catch {
			return null;
		}
	};
}

export function buildCoveragePorts(
	deps: MirrorCoverageCanaryJobDeps,
): CoveragePorts {
	const reads = createCoverageDbReads({ db: deps.db });
	const readEmitters =
		deps.readOrderFilledEmitters ??
		(deps.polygonRpcUrl
			? createViemEmitterReader(deps.polygonRpcUrl)
			: undefined);
	return {
		async listAssignments() {
			const targets = await deps.targetSource.listAllActive();
			return targets.map(
				(t): CoverageAssignment => ({
					billingAccountId: t.billingAccountId,
					targetWallet: t.targetWallet.toLowerCase(),
					policy:
						t.sizingPolicyKind === "position_gap"
							? "position_gap"
							: "fill_driven",
					activatedAtMs: t.mirrorActivatedAt.getTime(),
				}),
			);
		},
		walkTargetTrades: ({ wallet, startSec, endSec, signal }) =>
			walkTradePages({
				signal,
				pageDelayMs: PAGE_DELAY_MS,
				listPage: (cursor) =>
					deps.dataApiClient.listActivity(wallet, {
						type: "TRADE",
						start: startSec,
						end: endSec,
						limit: COVERAGE_ACTIVITY_PAGE_LIMIT,
						...(cursor ? { cursor } : {}),
						signal,
					}),
			}),
		readDecisionTxs: (args) => reads.readDecisionTxs(args),
		readLatestReconcileAsOfMs: (args) => reads.readLatestReconcileAsOfMs(args),
		...(readEmitters ? { readOrderFilledEmitters: readEmitters } : {}),
		knownExchanges: deps.knownExchanges,
		logger: deps.logger,
		metrics: deps.metrics,
	};
}

export function startMirrorCoverageCanaryJob(
	deps: MirrorCoverageCanaryJobDeps,
): MirrorCoverageCanaryStopFn {
	const checkMs = deps.checkMs ?? COVERAGE_CHECK_MS;
	const now = deps.now ?? Date.now;
	let running = false;
	let stopped = false;
	/** Aborted by `stop()` and by the tick timeout. */
	let controller: AbortController | null = null;

	// STOP_ABORTS_AND_SILENCES: nothing is logged or published after stop().
	const log = {
		info: (obj: Record<string, unknown>, msg: string) => {
			if (!stopped) deps.logger.info(obj, msg);
		},
		warn: (obj: Record<string, unknown>, msg: string) => {
			if (!stopped) deps.logger.warn(obj, msg);
		},
		error: (obj: Record<string, unknown>, msg: string) => {
			if (!stopped) deps.logger.error(obj, msg);
		},
	};
	type RatioLabels = Parameters<CoverageMetricsSink["setCoverageRatio"]>[0];
	const publishedRatio = new Map<string, RatioLabels>();
	const publishedUnknown = new Map<string, { target: string }>();
	const sink = deps.metrics;
	const clearPublished = (): void => {
		if (!sink) return;
		for (const labels of publishedRatio.values())
			sink.clearCoverageRatio(labels);
		for (const labels of publishedUnknown.values()) {
			sink.clearUnknownExchange(labels);
		}
		publishedRatio.clear();
		publishedUnknown.clear();
	};
	const metrics: CoverageMetricsSink | undefined = sink && {
		setCoverageRatio: (labels, ratio) => {
			if (stopped) return;
			publishedRatio.set(JSON.stringify(labels), labels);
			sink.setCoverageRatio(labels, ratio);
		},
		clearCoverageRatio: (labels) => {
			publishedRatio.delete(JSON.stringify(labels));
			sink.clearCoverageRatio(labels);
		},
		setUnknownExchange: (labels, count) => {
			if (stopped) return;
			publishedUnknown.set(labels.target, labels);
			sink.setUnknownExchange(labels, count);
		},
		clearUnknownExchange: (labels) => {
			publishedUnknown.delete(labels.target);
			sink.clearUnknownExchange(labels);
		},
		setLastHourStartSeconds: (seconds) => {
			if (!stopped) sink.setLastHourStartSeconds(seconds);
		},
		clearLastHourStartSeconds: () => sink.clearLastHourStartSeconds(),
	};
	const ports = buildCoveragePorts({ ...deps, logger: log, metrics });
	/** Latest hour that finished (all wallets read) or was given up. */
	let settledHourMs: number | null = null;
	let attemptHourMs: number | null = null;
	let attempts = 0;
	const completed = new Set<string>();

	log.info(
		{
			event: EVENT_NAMES.POLY_MIRROR_COVERAGE_CANARY,
			phase: "job_start",
			check_ms: checkMs,
			receipts_enabled: ports.readOrderFilledEmitters !== undefined,
		},
		"mirror coverage canary job starting",
	);

	async function check(): Promise<void> {
		if (running || stopped) return;
		const hourStartMs = closableHourStartMs(now());
		if (hourStartMs === settledHourMs) return;
		if (attemptHourMs !== hourStartMs) {
			attemptHourMs = hourStartMs;
			attempts = 0;
			completed.clear();
			clearPublished();
		}
		running = true;
		const startedAt = Date.now();
		const tickController = new AbortController();
		controller = tickController;
		const timer = setTimeout(
			() =>
				tickController.abort(
					new Error(`coverage canary tick exceeded ${TICK_TIMEOUT_MS}ms`),
				),
			TICK_TIMEOUT_MS,
		);
		timer.unref?.();
		try {
			attempts += 1;
			const outcome: CoverageHourOutcome = await runCoverageHour(
				ports,
				hourStartMs,
				{
					signal: tickController.signal,
					only: (wallet) => !completed.has(wallet),
				},
			);
			if (stopped) return;
			for (const wallet of outcome.completedWallets) completed.add(wallet);
			const hourStart = new Date(hourStartMs).toISOString();
			if (outcome.failedWallets.length === 0) {
				settledHourMs = hourStartMs;
				metrics?.setLastHourStartSeconds(hourStartMs / 1000);
				log.info(
					{
						event: EVENT_NAMES.POLY_MIRROR_COVERAGE_CANARY,
						phase: "tick_complete",
						hour_start: hourStart,
						attempts,
						tenants_ok: outcome.tenantsOk,
						tenants_unavailable: outcome.tenantsUnavailable,
						tick_ms: Date.now() - startedAt,
					},
					"mirror coverage canary tick complete",
				);
			} else if (attempts >= MAX_ATTEMPTS_PER_HOUR) {
				settledHourMs = hourStartMs;
				log.warn(
					{
						event: EVENT_NAMES.POLY_MIRROR_COVERAGE_CANARY,
						phase: "hour_incomplete",
						hour_start: hourStart,
						attempts,
						failed_wallets: outcome.failedWallets,
						tick_ms: Date.now() - startedAt,
					},
					"mirror coverage canary gave up on unreadable targets for this hour",
				);
			}
		} catch (err: unknown) {
			if (stopped) return;
			const timedOut = tickController.signal.aborted;
			log.error(
				{
					event: EVENT_NAMES.POLY_MIRROR_COVERAGE_CANARY,
					phase: "tick_failed",
					hour_start: new Date(hourStartMs).toISOString(),
					errorCode: timedOut
						? "coverage_canary_timeout"
						: "coverage_canary_failed",
					attempts,
					tick_ms: Date.now() - startedAt,
					...safeErrorDimensions(err),
				},
				"mirror coverage canary tick failed; retrying on the next check",
			);
			if (attempts >= MAX_ATTEMPTS_PER_HOUR) settledHourMs = hourStartMs;
		} finally {
			clearTimeout(timer);
			if (controller === tickController) controller = null;
			running = false;
		}
	}

	void check();
	const interval = setInterval(() => void check(), checkMs);
	interval.unref?.();
	return () => {
		stopped = true;
		clearInterval(interval);
		controller?.abort(new Error("coverage canary stopped"));
		clearPublished();
		sink?.clearLastHourStartSeconds();
	};
}
