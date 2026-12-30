// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/polymarket-research-lib`
 * Purpose: Backward-compatible re-export shim pointing callers to `scripts/quant/lib/`.
 * Scope: Re-exports only; add new reusable helpers directly under `scripts/quant/lib/`.
 * Links: https://poly.cognidao.org/knowledge/hosted-research-runner,
 *   https://poly.cognidao.org/work/items/task.1791071439
 * @internal
 */

export * from "./lib/polymarket-data";
export * from "./lib/stats";
