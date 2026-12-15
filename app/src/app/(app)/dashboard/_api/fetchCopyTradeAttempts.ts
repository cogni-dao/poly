// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type {
	PolyAccountRecentAttemptsQuery,
	PolyAccountRecentAttemptsResponse,
} from "@cogni/poly-node-contracts";

/** Owner-session read of the canonical decision-backed attempt tape. */
export async function fetchCopyTradeAttempts(opts?: {
	limit?: number;
	algorithm_id?: PolyAccountRecentAttemptsQuery["algorithm_id"];
	outcome?: PolyAccountRecentAttemptsQuery["outcome"];
}): Promise<PolyAccountRecentAttemptsResponse> {
	const searchParams = new URLSearchParams();
	if (opts?.limit !== undefined) searchParams.set("limit", String(opts.limit));
	if (opts?.algorithm_id !== undefined) {
		searchParams.set("algorithm_id", opts.algorithm_id);
	}
	if (opts?.outcome !== undefined) {
		searchParams.set("outcome", opts.outcome);
	}
	const query = searchParams.size > 0 ? `?${searchParams.toString()}` : "";
	const response = await fetch(`/api/v1/poly/copy-trade/attempts${query}`, {
		credentials: "include",
	});
	if (!response.ok) {
		throw new Error(
			`Failed to fetch algorithm activity: ${response.status} ${response.statusText}`,
		);
	}
	return (await response.json()) as PolyAccountRecentAttemptsResponse;
}
