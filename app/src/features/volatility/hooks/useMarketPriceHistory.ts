// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/hooks/useMarketPriceHistory`
 * Purpose: Fetch full event-lifecycle price history directly from Polymarket's
 *   public Data-API v2 (`GET https://data-api.polymarket.com/v2/prices-history?tokenId=...&interval=...`,
 *   CORS `*`) replacing retired CLOB `/prices-history` (`HTTP 410`).
 * Scope: Client hook backed by TanStack Query. Never routes history fan-out
 *   through Poly's server. Returns empty points on failure so callers fall back
 *   cleanly to server ring-buffer + live WS points.
 * Side-effects: browser HTTP GET to data-api.polymarket.com.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/story.5066, work/items/task.1791071330
 * @public
 */

"use client";

import { useQueries, useQuery } from "@tanstack/react-query";

export type ChartTimeframe = "ALL" | "GAME" | "LIVE";

export interface HistoryPricePoint {
	readonly tsMs: number;
	readonly mid: number;
}

const DATA_API_HISTORY_BASE =
	"https://data-api.polymarket.com/v2/prices-history";

interface RawHistoryReply {
	readonly data?: readonly {
		readonly timestamp?: unknown;
		readonly price?: unknown;
	}[];
}

function parsePoints(raw: unknown): HistoryPricePoint[] {
	if (typeof raw !== "object" || raw === null) return [];
	const data = (raw as RawHistoryReply).data;
	if (!Array.isArray(data)) return [];
	const out: HistoryPricePoint[] = [];
	for (const entry of data) {
		if (typeof entry !== "object" || entry === null) continue;
		const tsSec = Number(entry.timestamp);
		const price = Number(entry.price);
		if (
			Number.isFinite(tsSec) &&
			tsSec > 0 &&
			Number.isFinite(price) &&
			price >= 0 &&
			price <= 1
		) {
			out.push({ tsMs: tsSec * 1_000, mid: price });
		}
	}
	out.sort((a, b) => a.tsMs - b.tsMs);
	return out;
}

async function fetchIntervalPoints(
	tokenId: string,
	interval: "max" | "1w" | "6h" | "1h",
	signal?: AbortSignal,
): Promise<HistoryPricePoint[]> {
	const url = `${DATA_API_HISTORY_BASE}?tokenId=${encodeURIComponent(tokenId)}&interval=${interval}`;
	const res = await fetch(url, {
		...(signal ? { signal } : {}),
		headers: { accept: "application/json" },
	});
	if (!res.ok) return [];
	const json: unknown = await res.json();
	return parsePoints(json);
}

export async function fetchMarketPriceHistory(
	tokenId: string,
	timeframe: ChartTimeframe,
	startedAtIso: string | null,
	signal?: AbortSignal,
): Promise<HistoryPricePoint[]> {
	if (!tokenId) return [];
	try {
		if (timeframe === "ALL") {
			const week = await fetchIntervalPoints(tokenId, "1w", signal);
			if (week.length >= 2) return week;
			return await fetchIntervalPoints(tokenId, "max", signal);
		}
		if (timeframe === "GAME") {
			const sixHours = await fetchIntervalPoints(tokenId, "6h", signal);
			if (!startedAtIso) return sixHours;
			const startedMs = Date.parse(startedAtIso);
			if (!Number.isFinite(startedMs)) return sixHours;
			const gameWindowStart = startedMs - 15 * 60_000;
			const sliced = sixHours.filter((p) => p.tsMs >= gameWindowStart);
			return sliced.length >= 2 ? sliced : sixHours;
		}
		return await fetchIntervalPoints(tokenId, "1h", signal);
	} catch (err) {
		if (
			signal?.aborted ||
			(err instanceof Error && err.name === "AbortError")
		) {
			throw err;
		}
		return [];
	}
}

export function useMarketPriceHistory({
	tokenId,
	timeframe,
	startedAtIso,
}: {
	readonly tokenId: string;
	readonly timeframe: ChartTimeframe;
	readonly startedAtIso: string | null;
}) {
	const query = useQuery({
		queryKey: [
			"polymarket",
			"data-api-v2",
			"prices-history",
			tokenId,
			timeframe,
			timeframe === "GAME" ? startedAtIso : null,
		] as const,
		queryFn: ({ signal }) =>
			fetchMarketPriceHistory(tokenId, timeframe, startedAtIso, signal),
		enabled: tokenId.length > 0,
		staleTime: 60_000,
		gcTime: 5 * 60_000,
		retry: 1,
		refetchOnWindowFocus: false,
		// Keep previous points only when switching timeframes on the same tokenId (ONE_SNAPSHOT).
		placeholderData: (prev, prevQuery) =>
			prevQuery?.queryKey[3] === tokenId ? prev : undefined,
	});

	return {
		points: query.data ?? [],
		isLoading: query.isLoading,
		isFetching: query.isFetching,
	};
}

export interface MultiHistoryTarget {
	readonly id: string;
	readonly tokenId: string;
}

const MAX_MULTI_HISTORY_TARGETS = 6;

export function useMultiMarketPriceHistory({
	targets,
	timeframe,
	startedAtIso,
}: {
	readonly targets: readonly MultiHistoryTarget[];
	readonly timeframe: ChartTimeframe;
	readonly startedAtIso: string | null;
}) {
	const deduped: MultiHistoryTarget[] = [];
	const seen = new Set<string>();
	for (const t of targets) {
		if (!t.tokenId || t.tokenId.startsWith("unknown-") || seen.has(t.tokenId)) {
			continue;
		}
		seen.add(t.tokenId);
		deduped.push(t);
		if (deduped.length >= MAX_MULTI_HISTORY_TARGETS) break;
	}

	const queries = useQueries({
		queries: deduped.map((t) => ({
			queryKey: [
				"polymarket",
				"data-api-v2",
				"prices-history",
				t.tokenId,
				timeframe,
				timeframe === "GAME" ? startedAtIso : null,
			] as const,
			queryFn: ({ signal }: { signal?: AbortSignal }) =>
				fetchMarketPriceHistory(t.tokenId, timeframe, startedAtIso, signal),
			enabled: t.tokenId.length > 0,
			staleTime: 60_000,
			gcTime: 5 * 60_000,
			retry: 1,
			refetchOnWindowFocus: false,
		})),
	});

	const pointsById: Record<string, readonly HistoryPricePoint[]> = {};
	deduped.forEach((t, idx) => {
		const data = queries[idx]?.data;
		if (data) pointsById[t.id] = data;
	});

	return {
		pointsById,
		isLoading: queries.some((q) => q.isLoading),
	};
}
