// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/lib/stats`
 * Purpose: Pure re-export facade over `@features/backtest/quant-metrics` so hosted
 *   inline quant research probes (`sandbox-research-run.ts --file`), `evaluator.ts`,
 *   and `catalog-replay-lib.ts` share one zero-I/O calculator with zero duplicate formulas.
 * Scope: Relative re-exports only; safe under `sandbox_bundle_research.mjs`.
 * Links: https://poly.cognidao.org/knowledge/quant-proof-checklist,
 *   https://poly.cognidao.org/knowledge/hosted-research-runner,
 *   work/items/task.1791071450
 * @internal
 */

export {
	bonferroniTThreshold,
	brierScore,
	type ClusterEventStats,
	calmarRatio,
	clusterEventStats,
	computeCscvPbo,
	computeEventQuantMetrics,
	computeFiveTermMarkout,
	computeFiveTermMarkoutCentsSummary,
	type DeflatedSharpeResult,
	deflatedSharpeRatio,
	type FiveTermMarkout,
	type FiveTermMarkoutCentsSummary,
	type FiveTermMarkoutFillInput,
	logit,
	logLoss,
	maxDrawdownUsdc,
	mean,
	median,
	n95Required,
	normCdf,
	normInv,
	normPdf,
	type PboResult,
	profitFactor,
	type QuantEvaluationMetrics,
	type QuantEventOrder,
	type QuantEventSample,
	quantile,
	quarterKellyFraction,
	sharpePerEvent,
	sigmoid,
	sortinoPerEvent,
	stddev,
	studentTBonfThreshold,
	studentTCdf,
	tStat,
} from "../../../app/src/features/backtest/quant-metrics";
