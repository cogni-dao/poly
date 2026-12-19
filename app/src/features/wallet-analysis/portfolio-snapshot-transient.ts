// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/portfolio-snapshot-transient`
 * Purpose: The one list of portfolio-snapshot warning codes that mark a
 *   transient read failure. Neither the server snapshot cache nor the owner
 *   dashboard's saved copy keeps a snapshot carrying one of them.
 * Scope: Pure constant + predicate, safe for server and client.
 * Links: ./server/portfolio-snapshot-cache.ts, app/src/app/(app)/dashboard/_hooks/DashboardCacheBoundary.tsx
 * @public
 */

export const PORTFOLIO_SNAPSHOT_TRANSIENT_FAILURE_CODES: ReadonlySet<string> =
	new Set([
		"positions_unavailable",
		"history_unavailable",
		"market_exposure_unavailable",
		"orders_unavailable",
	]);

/** True when the snapshot carries no transient-failure warning. */
export function isRetainableSnapshot(value: unknown): boolean {
	if (!value || typeof value !== "object") return true;
	const warnings = (value as { warnings?: Array<{ code?: string }> }).warnings;
	if (!Array.isArray(warnings)) return true;
	return !warnings.some(
		(item) =>
			typeof item?.code === "string" &&
			PORTFOLIO_SNAPSHOT_TRANSIENT_FAILURE_CODES.has(item.code),
	);
}
