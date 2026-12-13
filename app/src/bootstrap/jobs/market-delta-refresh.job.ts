// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/market-delta-refresh.job`
 * Purpose: Process-local hourly scheduler for the market-delta writer (story.5031 S2). Wires the
 *   Drizzle store, the shared Data API client and a Gamma `/markets` port into
 *   `runMarketDeltaRefreshTick`.
 * Scope: Wiring and cadence only. The feature service owns the tick body; this file owns the
 *   timer, the tick wall-clock limit and the Gamma HTTP adapter.
 * Invariants:
 *   - LEADER_ONLY: started inside `startBackgroundJobs` only, so the one `poly:job-runner`
 *     advisory lock is the only lock. In a blue/green overlap the old leader runs old code
 *     without this job, so two writers never overlap.
 *   - SERVICE_POOL_ONLY: the writer uses the existing service-role db handed in by the
 *     container. It opens no pool and no connection, and holds none across an HTTP call.
 *   - TICK_IS_SELF_HEALING: an escaped error is logged with the registered event and the
 *     interval continues. A tick that is still running is never doubled.
 *   - TICK_WALL_CLOCK_LIMIT: every tick carries an abort signal that fires at `tickLimitMs`;
 *     the walk then ends as an incomplete run with reason `tick_deadline`.
 *   - SHARED_DATA_API_GATE: positions are read through the shared `PolymarketDataApiClient`
 *     (process-wide 429 cooldown and in-flight cap 2). Gamma is another host with its own
 *     limits; it is called in sequential batches of 40.
 * Side-effects: starts a timer, performs IO through injected deps.
 * Links: https://poly.cognidao.org/knowledge/market-delta-contract, work/items/task.1791071009
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import type { PolymarketDataApiClient } from "@cogni/poly-market-provider/adapters/polymarket";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
	type DataApiPositionsPort,
	DEFAULT_MARKET_DELTA_LIMITS,
	type GammaMarketPayload,
	type GammaMarketsPort,
	runMarketDeltaRefreshTick,
} from "@/features/wallet-analysis/server/market-delta-writer";
import { createDrizzleMarketDeltaStore } from "@/features/wallet-analysis/server/market-delta-writer-store";
import { EVENT_NAMES } from "@/shared/observability/events";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";

type Db =
	| NodePgDatabase<Record<string, unknown>>
	| PostgresJsDatabase<Record<string, unknown>>;

const HOUR_MS = 60 * 60 * 1000;
/** First tick waits so a freshly elected leader finishes booting its other jobs first. */
const FIRST_TICK_DELAY_MS = 60_000;
const GAMMA_TIMEOUT_MS = 15_000;
const DEFAULT_GAMMA_BASE_URL = "https://gamma-api.polymarket.com";

export type MarketDeltaRefreshJobStopFn = () => void;

export interface MarketDeltaRefreshJobDeps {
	db: Db;
	dataApiClient: Pick<PolymarketDataApiClient, "listUserPositionsV2Page">;
	logger: LoggerPort;
	gammaBaseUrl?: string;
	fetch?: typeof fetch;
	intervalMs?: number;
	firstTickDelayMs?: number;
	tickLimitMs?: number;
	/**
	 * bug.5137 — the (our wallet, target) pairs the registered `poly.market-delta@2` KPIs read.
	 * Refreshed beside the active copy pairs; every tick logs the tracked set (phase `pairs`).
	 */
	declaredPairs?: () => Promise<
		readonly { ourWallet: string; targetWallet: string }[]
	>;
}

/**
 * `GET <gamma>/markets?condition_ids=<id>&condition_ids=<id>...&closed=true&limit=<n>`.
 * Both `closed=true` and `limit` are required: without `closed=true` Gamma returns no row for
 * a closed market, without `limit` it returns 20 rows and half of every 40-id batch is lost.
 */
export function createGammaMarketsPort(deps: {
	baseUrl?: string;
	fetch?: typeof fetch;
	timeoutMs?: number;
}): GammaMarketsPort {
	const baseUrl = deps.baseUrl ?? DEFAULT_GAMMA_BASE_URL;
	const fetchImpl = deps.fetch ?? fetch;
	const timeoutMs = deps.timeoutMs ?? GAMMA_TIMEOUT_MS;
	return {
		async listClosedMarkets(conditionIds, signal) {
			const url = new URL("/markets", baseUrl);
			for (const id of conditionIds)
				url.searchParams.append("condition_ids", id);
			url.searchParams.set("closed", "true");
			url.searchParams.set("limit", String(conditionIds.length));
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			const onAbort = () => controller.abort();
			signal?.addEventListener("abort", onAbort, { once: true });
			try {
				const response = await fetchImpl(url.toString(), {
					signal: controller.signal,
				});
				if (!response.ok) {
					throw new Error(`Polymarket Gamma API error: ${response.status}`);
				}
				const json: unknown = await response.json();
				if (!Array.isArray(json)) {
					throw new Error("Polymarket Gamma API returned a non-array body");
				}
				return json as GammaMarketPayload[];
			} finally {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			}
		},
	};
}

export function startMarketDeltaRefreshJob(
	deps: MarketDeltaRefreshJobDeps,
): MarketDeltaRefreshJobStopFn {
	const intervalMs = deps.intervalMs ?? HOUR_MS;
	const tickLimitMs =
		deps.tickLimitMs ?? DEFAULT_MARKET_DELTA_LIMITS.tickLimitMs;
	const log = deps.logger.child({ component: "market-delta-refresh-job" });
	const store = createDrizzleMarketDeltaStore({ db: deps.db });
	const dataApi: DataApiPositionsPort = {
		listPage: (wallet, params) =>
			deps.dataApiClient.listUserPositionsV2Page(wallet, params),
	};
	const gamma = createGammaMarketsPort({
		...(deps.gammaBaseUrl !== undefined ? { baseUrl: deps.gammaBaseUrl } : {}),
		...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
	});
	let running = false;
	let stopped = false;
	let activeAbort: AbortController | null = null;

	log.info(
		{
			event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
			phase: "job_start",
			interval_ms: intervalMs,
			pair_sources: deps.declaredPairs
				? ["copy_target", "kpi_spec"]
				: ["copy_target"],
		},
		"market-delta refresh job starting",
	);

	async function tick(): Promise<void> {
		if (running || stopped) return;
		running = true;
		const controller = new AbortController();
		activeAbort = controller;
		const limit = setTimeout(() => controller.abort(), tickLimitMs);
		try {
			const result = await runMarketDeltaRefreshTick({
				store,
				dataApi,
				gamma,
				logger: deps.logger,
				signal: controller.signal,
				limits: { tickLimitMs },
				...(deps.declaredPairs ? { declaredPairs: deps.declaredPairs } : {}),
			});
			if (result.skipped) {
				log.info(
					{
						event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
						phase: "tick_skipped",
						reason: result.skipped,
					},
					"market-delta tick skipped",
				);
			}
		} catch (err: unknown) {
			log.error(
				{
					event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH,
					phase: "tick_error",
					...safeErrorDimensions(err),
				},
				"market-delta tick escaped",
			);
		} finally {
			clearTimeout(limit);
			activeAbort = null;
			running = false;
		}
	}

	const first = setTimeout(() => {
		void tick();
	}, deps.firstTickDelayMs ?? FIRST_TICK_DELAY_MS);
	first.unref?.();
	const handle = setInterval(() => {
		void tick();
	}, intervalMs);
	handle.unref?.();

	return function stop() {
		stopped = true;
		clearTimeout(first);
		clearInterval(handle);
		activeAbort?.abort();
		log.info(
			{ event: EVENT_NAMES.POLY_MARKET_DELTA_REFRESH, phase: "job_stop" },
			"market-delta refresh job stopped",
		);
	};
}
