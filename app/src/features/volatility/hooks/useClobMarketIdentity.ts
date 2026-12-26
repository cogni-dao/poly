// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/volatility/hooks/useClobMarketIdentity`
 * Purpose: Browser-only TanStack Query hook hydrating public market identity
 *   (`question`, `marketSlug`, `tokenIds`, `outcomes`, `initialMid`) directly
 *   from Polymarket's CORS-open CLOB endpoint (`GET https://clob.polymarket.com/markets/:cid`).
 * Scope: Client hook only. Zero server fan-out. Bounded to at most 6 condition IDs.
 * Side-effects: browser HTTP GET to clob.polymarket.com.
 * Links: work/items/task.1791071342,
 *   https://poly.cognidao.org/knowledge/maximum-volatility-radar
 * @public
 */

"use client";

import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

const CLOB_MARKETS_BASE = "https://clob.polymarket.com/markets";
const HEX_CONDITION_RE = /^0x[0-9a-fA-F]{64}$/;
const MAX_BATCH_CONDITIONS = 6;

export interface ClobMarketIdentity {
	readonly conditionId: string;
	readonly question: string | null;
	readonly marketSlug: string | null;
	readonly tokenIds: readonly [string, string] | null;
	readonly outcomes: readonly [string, string] | null;
	readonly initialMid: number | null;
}

interface RawClobMarketToken {
	readonly token_id?: unknown;
	readonly outcome?: unknown;
	readonly price?: unknown;
}

interface RawClobMarketResponse {
	readonly question?: unknown;
	readonly market_slug?: unknown;
	readonly tokens?: unknown;
}

function normalizeConditionId(raw: string | null | undefined): string | null {
	if (typeof raw !== "string") return null;
	const clean = raw.trim().toLowerCase();
	return HEX_CONDITION_RE.test(clean) ? clean : null;
}

function parseFiniteProb(raw: unknown): number | null {
	let value: number;
	if (typeof raw === "number") {
		value = raw;
	} else if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (trimmed.length === 0) return null;
		value = Number(trimmed);
	} else {
		return null;
	}
	return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function parseClobMarketIdentity(
	conditionId: string,
	raw: unknown,
): ClobMarketIdentity | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as RawClobMarketResponse;
	const question =
		typeof rec.question === "string" && rec.question.trim().length > 0
			? rec.question.trim()
			: null;
	const marketSlug =
		typeof rec.market_slug === "string" && rec.market_slug.trim().length > 0
			? rec.market_slug.trim()
			: null;
	const rawTokens = Array.isArray(rec.tokens)
		? (rec.tokens as RawClobMarketToken[])
		: [];
	const first = rawTokens[0];
	const second = rawTokens[1];
	const tokA =
		typeof first?.token_id === "string" && first.token_id.trim().length > 0
			? first.token_id.trim()
			: null;
	const tokB =
		typeof second?.token_id === "string" && second.token_id.trim().length > 0
			? second.token_id.trim()
			: null;
	const outA =
		typeof first?.outcome === "string" && first.outcome.trim().length > 0
			? first.outcome.trim()
			: null;
	const outB =
		typeof second?.outcome === "string" && second.outcome.trim().length > 0
			? second.outcome.trim()
			: null;
	const initialMid = parseFiniteProb(first?.price);
	return {
		conditionId,
		question,
		marketSlug,
		tokenIds: tokA && tokB ? [tokA, tokB] : null,
		outcomes: outA && outB ? [outA, outB] : null,
		initialMid,
	};
}

async function fetchClobMarketIdentity(
	conditionId: string,
	signal?: AbortSignal,
): Promise<ClobMarketIdentity | null> {
	if (typeof window === "undefined") return null;
	try {
		const res = await fetch(
			`${CLOB_MARKETS_BASE}/${encodeURIComponent(conditionId)}`,
			{
				...(signal ? { signal } : {}),
				headers: { accept: "application/json" },
			},
		);
		if (!res.ok) return null;
		const json: unknown = await res.json();
		return parseClobMarketIdentity(conditionId, json);
	} catch (err) {
		if (
			signal?.aborted ||
			(err instanceof Error && err.name === "AbortError")
		) {
			throw err;
		}
		return null;
	}
}

export function useClobMarketIdentity(conditionId: string | null | undefined) {
	const normalized = normalizeConditionId(conditionId);
	const query = useQuery({
		queryKey: ["polymarket", "clob-market-identity", normalized] as const,
		queryFn: ({ signal }) =>
			fetchClobMarketIdentity(normalized as string, signal),
		enabled: typeof window !== "undefined" && normalized !== null,
		staleTime: 300_000,
		gcTime: 10 * 60_000,
		retry: 1,
		refetchOnWindowFocus: false,
	});
	return {
		identity: query.data ?? null,
		isLoading: query.isLoading,
	};
}

export function useClobMarketIdentities(
	conditionIds: readonly string[],
): Readonly<Record<string, ClobMarketIdentity>> {
	const normalizedIds = useMemo(() => {
		const seen = new Set<string>();
		const out: string[] = [];
		for (const raw of conditionIds) {
			const clean = normalizeConditionId(raw);
			if (!clean || seen.has(clean)) continue;
			seen.add(clean);
			out.push(clean);
			if (out.length >= MAX_BATCH_CONDITIONS) break;
		}
		return out;
	}, [conditionIds]);

	const results = useQueries({
		queries: normalizedIds.map((cid) => ({
			queryKey: ["polymarket", "clob-market-identity", cid] as const,
			queryFn: ({ signal }: { signal: AbortSignal }) =>
				fetchClobMarketIdentity(cid, signal),
			enabled: typeof window !== "undefined",
			staleTime: 300_000,
			gcTime: 10 * 60_000,
			retry: 1,
			refetchOnWindowFocus: false,
		})),
	});

	return useMemo(() => {
		const map: Record<string, ClobMarketIdentity> = {};
		results.forEach((res, idx) => {
			const cid = normalizedIds[idx];
			if (cid && res.data) {
				map[cid] = res.data;
			}
		});
		return map;
	}, [normalizedIds, results]);
}
