// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/market-delta-lanes`
 * Purpose: Which deploy lanes run the hourly market-delta writer (story.5031).
 * Scope: One const and one predicate. No imports, so the container and tests load it cheaply.
 * Invariants: LANE_IN_CODE: the switch is plain config, not a secret and not an env var.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-delta-contract
 * @internal
 */

/**
 * Lanes whose leader runs the writer (story.5031): production, and candidate-a as the pre-prod
 * proof lane. Plain config, not a secret: preview and any other lane (undefined, "local") skip.
 */
export const MARKET_DELTA_WRITER_LANES: ReadonlySet<string> = new Set([
	"production",
	"candidate-a",
]);

/** True when this lane runs the market-delta writer; `undefined` (unset lane) is never a lane. */
export function isMarketDeltaWriterLane(
	deployEnvironment: string | undefined,
): boolean {
	return (
		deployEnvironment !== undefined &&
		MARKET_DELTA_WRITER_LANES.has(deployEnvironment)
	);
}
