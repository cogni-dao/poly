// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * App-local binding for `poly.paper-experiment.arm-metrics.v1` (task.1791071148). One handler
 * serves the owner route and the `node-ai` calculator reader. The descriptor is outside the
 * account-read catalog, so its terminal event is registered here, not in
 * `ACCOUNT_READ_TERMINAL_EVENTS`.
 */

import type {
	PolyPaperArmMetricsQuery,
	PolyPaperArmMetricsResponse,
} from "@cogni/poly-node-contracts";

import { getPaperArmMetricsForAccount } from "@/features/wallet-analysis/server/paper-arm-metrics-read";
import { EVENT_NAMES } from "@/shared/observability";

import type {
	AccountReadHandler,
	AccountReadStatus,
} from "./execute-account-read";

export const PAPER_ARM_METRICS_TERMINAL_EVENT =
	EVENT_NAMES.POLY_PAPER_ARM_METRICS_COMPLETE;

/** Filters by the account the executor authorized (ACCOUNT_IS_EXPLICIT), never the wire value. */
export const paperArmMetricsAccountReadHandler: AccountReadHandler<
	PolyPaperArmMetricsQuery,
	PolyPaperArmMetricsResponse
> = (tx, input, accountId) =>
	getPaperArmMetricsForAccount(tx, accountId, input);

/** Terminal-event counts. Counts and flags only; no account data. */
export function paperArmMetricsExtra(context: {
	status: AccountReadStatus;
	data: PolyPaperArmMetricsResponse | null;
}): Record<string, unknown> {
	const data = context.data;
	if (context.status !== "ok" || !data) return {};
	return {
		algorithmId: data.net.algorithm_id,
		settledMarkets: data.net.settled.markets,
		settledFills: data.net.settled.fills,
		netPnlKnown: data.net.settled.net_pnl_usdc !== null,
		configHashCount: data.version.config_hash_count,
		plannerDigestCount: data.version.planner_digest_count,
		placedDecisions: data.version.placed_decisions,
		skippedDecisions: data.skipped_decisions,
		placedConditions: data.placed_conditions.count,
	};
}
