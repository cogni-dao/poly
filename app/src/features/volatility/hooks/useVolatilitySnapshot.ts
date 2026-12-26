// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/hooks/useVolatilitySnapshot`
 * Purpose: TanStack Query hook polling `GET /api/v1/public/poly/volatility`
 *   every 15s (4 req/min/IP, under `wrapPublicRoute`'s 10 req/min/IP limit).
 * Scope: Client hook only. Pauses in background tabs, retains previous data
 *   (`PAINT_SAVED_FIRST`), and respects `Retry-After` on HTTP 429.
 * Side-effects: periodic HTTP GET while tab is visible.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   https://poly.cognidao.org/knowledge/poly-frontend-expert
 * @public
 */

"use client";

import {
	type PolyVolatilitySnapshotResponse,
	PolyVolatilitySnapshotResponseSchema,
} from "@cogni/poly-node-contracts";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

const POLL_INTERVAL_MS = 15_000;
const VOLATILITY_QUERY_KEY = ["poly", "public", "volatility"] as const;

class RateLimitError extends Error {
	constructor(readonly retryAfterMs: number) {
		super("rate_limited");
		this.name = "RateLimitError";
	}
}

async function fetchVolatilitySnapshot(): Promise<PolyVolatilitySnapshotResponse> {
	const response = await fetch("/api/v1/public/poly/volatility", {
		headers: { accept: "application/json" },
	});
	if (response.status === 429) {
		const rawRetry = Number(response.headers.get("retry-after") ?? "60");
		const retryAfterMs =
			Number.isFinite(rawRetry) && rawRetry > 0 ? rawRetry * 1_000 : 60_000;
		throw new RateLimitError(retryAfterMs);
	}
	if (!response.ok) {
		throw new Error(`volatility_http_${response.status}`);
	}
	const json: unknown = await response.json();
	return PolyVolatilitySnapshotResponseSchema.parse(json);
}

export function useVolatilitySnapshot(
	initialSnapshot: PolyVolatilitySnapshotResponse,
) {
	const [nowMs, setNowMs] = useState<number>(initialSnapshot.asOfMs);

	useEffect(() => {
		setNowMs(Date.now());
		const timer = setInterval(() => setNowMs(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, []);

	const query = useQuery({
		queryKey: VOLATILITY_QUERY_KEY,
		queryFn: fetchVolatilitySnapshot,
		initialData: initialSnapshot,
		placeholderData: keepPreviousData,
		refetchInterval: (q) => {
			if (q.state.error instanceof RateLimitError) {
				return q.state.error.retryAfterMs;
			}
			return POLL_INTERVAL_MS;
		},
		refetchIntervalInBackground: false,
		retry: (failureCount, error) => {
			if (error instanceof RateLimitError) return false;
			return failureCount < 2;
		},
		staleTime: 10_000,
	});

	const snapshot = query.data ?? initialSnapshot;
	const ageSec = Math.max(0, Math.floor((nowMs - snapshot.asOfMs) / 1_000));

	return {
		snapshot,
		nowMs,
		ageSec,
		isFetching: query.isFetching,
		isError: query.isError,
		errorMessage: query.error instanceof Error ? query.error.message : null,
		refetch: query.refetch,
	};
}
