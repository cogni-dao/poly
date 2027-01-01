// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors`
 * Purpose: Pure barrel of Poly's market selector plugins (story.5052). A
 *   selector orders one complete market-universe snapshot; the algorithm's
 *   lane keeps held markets and refuses partial scans.
 * Scope: Pure. Never imports an algorithm family or a runtime.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-plugin-layout
 * @public
 */

export * from "./macro-parity-ranker";
export * from "./market-classifier";
export * from "./market-ranker";
export * from "./metar-weather-ranker";
export * from "./rewards-ranker";
export * from "./volatility-ranker";
export * from "./weather-parity-ranker";
