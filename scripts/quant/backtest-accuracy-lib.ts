// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/backtest-accuracy-lib`
 * Purpose: Thin re-export of `@features/backtest/calibration-math` so CLI and
 *   quant tests share one zero-I/O implementation with the server route.
 * Links: app/src/features/backtest/calibration-math.ts, work/items/task.1791071375
 * @public
 */

export {
	type BacktestMarketCalibrationRow,
	type ComputedCalibrationMetrics,
	computeBacktestAccuracyMetrics,
	computeCohortSha256,
	type LiveRewardActivityRow,
	type LiveTradeActivityRow,
} from "../../app/src/features/backtest/calibration-math";
