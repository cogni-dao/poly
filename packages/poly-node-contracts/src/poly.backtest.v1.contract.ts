// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.backtest.v1.contract`
 * Purpose: Node-scoped permission constant for hosted market-tape backtests (`task.1791071242`).
 * Scope: Pure constant only. Declared in `app/src/node-extensions.ts` through
 *   `routeOnlyCapabilities` (`DECLARE_NEVER_BUILD`, `NODE_OWNS_ITS_PREFIX`).
 * Side-effects: none
 * Links: app/src/node-extensions.ts, app/src/app/api/v1/poly/backtest/_auth.ts
 * @public
 */

/**
 * "Run market-tape backtests": node-kind, route-only scope allowing an approved
 * bearer agent (or any node admin) to start, list, read, and stop hosted sandbox backtests.
 */
export const POLY_BACKTEST_RUN_SCOPE = "poly.backtest:run" as const;
