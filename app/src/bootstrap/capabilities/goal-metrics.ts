// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { createMetricTools } from "@cogni-dao/ai-tools";
import type {
	GoalsProgress,
	MetricCalculator,
	MetricService,
} from "@cogni-dao/metrics";
/**
 * Module: `@bootstrap/capabilities/goal-metrics`
 * Purpose: Node composition of goal metrics and their agent tools. Calculators, budgets, the source allow-list and tool contracts are published (@cogni-dao/metrics/knowledge, @cogni-dao/ai-tools); this node binds its own id and registers its own calculators (`poly.wallet-pnl@1`, `poly.wallet-rewards@1`, `poly.market-delta@2`, `poly.algorithm-net-pnl@1`, `poly.maker-markout@1`, `poly.maker-execution-health@1`, `poly.backtest-health@1`, `poly.db-runway@1`, `poly.db-runway@2` (Postgres samples, bug.5326), `poly.polymarket-http@1`, and `poly.db-storage@1` until its row is retired).
 * Scope: Composition only; no measurement logic lives here.
 * Invariants: Observations are scoped to this node's id and deploy environment; the HTTP route and core__goal_progress share one goal-progress reader.
 * Side-effects: none (factories only)
 * Links: https://node-template.cognidao.org/work/items/story.0021
 * @public
 */
import {
	createGoalProgressReader,
	createGoalSource,
	createGoalMetrics as createPublishedGoalMetrics,
} from "@cogni-dao/metrics/knowledge";
import type { Sql } from "postgres";
import type { MetricsQueryPort } from "@/ports";
import { getNodeId } from "@/shared/config";
import {
	type AlgorithmNetPnlReader,
	createAlgorithmNetPnlCalculator,
} from "./algorithm-net-pnl-calculator";
import {
	type BacktestAccuracyReader,
	createBacktestAccuracyCalculator,
} from "./backtest-accuracy-calculator";
import {
	type BacktestHealthReader,
	createBacktestHealthCalculator,
} from "./backtest-health-calculator";
import { createDbRunwayCalculator } from "./db-runway-calculator";
import {
	createDbRunwayV2Calculator,
	type DbRunwaySamplesReader,
} from "./db-runway-v2-calculator";
import { createDbStorageCalculator } from "./db-storage-calculator";
import { createGeoDomainAlignmentCalculator } from "./geo-domain-alignment-calculator";
import {
	createMakerExecutionHealthCalculator,
	type MakerExecutionHealthReader,
} from "./maker-execution-health-calculator";
import {
	createMakerMarkoutCalculator,
	type MakerMarkoutReader,
} from "./maker-markout-calculator";
import { createMarketDeltaV2Calculator } from "./market-delta-calculator";
import type { MarketDeltaAggregateReader } from "./market-delta-node-ai-reader";
import { createPolymarketHttpCalculator } from "./polymarket-http-calculator";
import { createWalletPnlCalculator } from "./wallet-pnl-calculator";
import { createWalletRewardsCalculator } from "./wallet-rewards-calculator";

export { createGoalProgressReader, createGoalSource };

export function createGoalMetrics(deps: {
	knowledgeSql: Sql;
	observationsSql: Sql;
	environment: string;
	log(event: object): void;
	/** Read by `http.requests@1`, `poly.db-runway@1`, `poly.polymarket-http@1` and `poly.db-storage@1`; absent reads unknown (`prometheus:not_configured`). */
	metricsQuery?: MetricsQueryPort;
	/** Saved-rows reader behind `poly.market-delta@2`; absent leaves @2 unregistered. */
	marketDeltaReader?: MarketDeltaAggregateReader;
	/** Ledger reader behind `poly.algorithm-net-pnl@1`; absent leaves it unregistered. */
	algorithmNetPnlReader?: AlgorithmNetPnlReader;
	/** Fills-and-tape reader behind `poly.maker-markout@1` (task.1791071207); absent leaves it unregistered. */
	makerMarkoutReader?: MakerMarkoutReader;
	/** App-role ledger reader behind `poly.maker-execution-health@1` (task.1791071281); absent leaves it unregistered. */
	makerExecutionHealthReader?: MakerExecutionHealthReader;
	/** Service-pool reader behind `poly.backtest-health@1` (task.1791071317); absent leaves it unregistered. */
	backtestHealthReader?: BacktestHealthReader;
	/** Service-pool reader behind `poly.backtest-accuracy@1` (task.1791071327); absent leaves it unregistered. */
	backtestAccuracyReader?: BacktestAccuracyReader;
	/** Service-pool sample reader behind `poly.db-runway@2` (bug.5326); absent leaves @2 unregistered. */
	dbRunwaySamplesReader?: DbRunwaySamplesReader;
	/** task.1791071152: the hosted twin's calculators, built only where a twin is named. */
	twinCalculators?: readonly MetricCalculator[];
}) {
	const {
		metricsQuery,
		marketDeltaReader,
		algorithmNetPnlReader,
		makerMarkoutReader,
		makerExecutionHealthReader,
		backtestHealthReader,
		backtestAccuracyReader,
		dbRunwaySamplesReader,
		twinCalculators,
		...rest
	} = deps;
	return createPublishedGoalMetrics({
		...rest,
		node: getNodeId(),
		// The operator lane scrape labels every series with node and env; the package adds both matchers.
		...(metricsQuery ? { prometheus: { query: metricsQuery } } : {}),
		// Node-owned families only (never a reserved package family). Each reads a
		// source this node owns or public data; none reads private connection data.
		nodeCalculators: [
			createWalletPnlCalculator(),
			createWalletRewardsCalculator(),
			...(marketDeltaReader
				? [createMarketDeltaV2Calculator({ read: marketDeltaReader })]
				: []),
			// task.1791071044: net P&L after fees per (algorithm, account) from the order ledger.
			...(algorithmNetPnlReader
				? [createAlgorithmNetPnlCalculator({ read: algorithmNetPnlReader })]
				: []),
			// task.1791071207: the 60 s / 5 min tape markout of a maker account's own fills.
			...(makerMarkoutReader
				? [createMakerMarkoutCalculator({ read: makerMarkoutReader })]
				: []),
			// task.1791071281: cancel-pending-fill rate and sub-cent quote share from poly_copy_trade_fills (app role).
			...(makerExecutionHealthReader
				? [
						createMakerExecutionHealthCalculator({
							read: makerExecutionHealthReader,
						}),
					]
				: []),
			// task.1791071317: hosted backtest speed, throughput, and clean success rate from poly_backtest_runs (service pool).
			...(backtestHealthReader
				? [createBacktestHealthCalculator({ read: backtestHealthReader })]
				: []),
			// task.1791071327: live-vs-backtest accuracy calibration metrics from poly_backtest_calibrations (service pool).
			...(backtestAccuracyReader
				? [createBacktestAccuracyCalculator({ read: backtestAccuracyReader })]
				: []),
			...(twinCalculators ?? []),
			// This node's own `poly_db_*` gauges, read through the same port as
			// `http.requests@1`; absent series read unavailable (task.1791071027).
			// `poly.db-runway@1` (days to a full volume) replaces `poly.db-storage@1`;
			// the growth calculator stays until its row poly-db-growth-24h is retired.
			createDbRunwayCalculator({
				node: getNodeId(),
				environment: deps.environment,
				...(metricsQuery ? { prometheus: { query: metricsQuery } } : {}),
			}),
			// bug.5326: the same runway from this node's own `poly_db_storage_samples` table, so the metric no
			// longer depends on Mimir keeping the `poly_db_*` series. @1 stays until the row switches.
			...(dbRunwaySamplesReader
				? [createDbRunwayV2Calculator({ read: dbRunwaySamplesReader })]
				: []),
			// task.1791071155: Polymarket responses by API and status class, counted by the
			// process-level diagnostics_channel subscriber; a diagnostic, not a goal KPI.
			createPolymarketHttpCalculator({
				node: getNodeId(),
				environment: deps.environment,
				...(metricsQuery ? { prometheus: { query: metricsQuery } } : {}),
			}),
			// task.1791071341: incoming country-vs-domain alignment counts (1d + 30d_rolling, target <= 0 misaligned served).
			createGeoDomainAlignmentCalculator({
				node: getNodeId(),
				environment: deps.environment,
				...(metricsQuery ? { prometheus: { query: metricsQuery } } : {}),
			}),
			createDbStorageCalculator({
				node: getNodeId(),
				environment: deps.environment,
				...(metricsQuery ? { prometheus: { query: metricsQuery } } : {}),
			}),
		],
	});
}

/** Bind the published core__goal_progress and core__metric_* tools to this node's reader. */
export function createGoalMetricTools(deps: {
	metrics: () => MetricService | undefined;
	goalProgress: () => Promise<GoalsProgress>;
}) {
	return createMetricTools(deps.metrics, { goalProgress: deps.goalProgress });
}
