// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_api/fetchActiveMarketTrace`
 * Purpose: Client fetch helper and React Query options for the owner-session
 *   active-market trace endpoint (`/api/v1/poly/account/active-market-trace`).
 * Scope: Browser HTTP read only. Zero Polymarket calls.
 * @public
 */

import type { PolyAccountActiveMarketTraceResponse } from "@cogni/poly-node-contracts";

export function activeMarketTraceQueryKey(
	principalId: string,
	conditionId: string,
	mode?: "live" | "paper",
) {
	return [
		"account-active-market-trace",
		principalId,
		conditionId.toLowerCase(),
		mode ?? "default",
	] as const;
}

export class ActiveMarketTraceFetchError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.name = "ActiveMarketTraceFetchError";
		this.status = status;
	}
}

export async function fetchActiveMarketTrace(args: {
	conditionId: string;
	mode?: "live" | "paper";
	signal?: AbortSignal;
}): Promise<PolyAccountActiveMarketTraceResponse> {
	const params = new URLSearchParams({
		condition_id: args.conditionId,
		include_svg: "false",
	});
	if (args.mode) params.set("mode", args.mode);
	const response = await fetch(
		`/api/v1/poly/account/active-market-trace?${params.toString()}`,
		{
			credentials: "include",
			cache: "no-store",
			...(args.signal ? { signal: args.signal } : {}),
		},
	);
	if (!response.ok) {
		throw new ActiveMarketTraceFetchError(
			`Active market trace unavailable (${response.status})`,
			response.status,
		);
	}
	return (await response.json()) as PolyAccountActiveMarketTraceResponse;
}
