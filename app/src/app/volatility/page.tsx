// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/volatility/page`
 * Purpose: Public Maximum Volatility Radar page (`/volatility`).
 * Scope: Server component performing a bounded 2.5s SSR warm snapshot read
 *   with Redis-backed cold-start fallback so pods serve cached markets before
 *   the first live scan finishes (returning `status: "warming"` only when both
 *   the live scan and Redis cache are empty within the 2.5s budget).
 * Side-effects: invokes singleton `getVolatilityService().peekOrWarmSnapshot`.
 * @public
 */

import type { PredictionVenueId } from "@cogni/poly-node-contracts";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { getVolatilityService } from "@/bootstrap/volatility";
import {
	GEO_HEADERS,
	getAllowedGeoHosts,
	getRuntimePolyAliasHostPairs,
	resolveRequestHostname,
	resolveSiteJurisdiction,
	type SiteJurisdiction,
} from "@/features/geo";
import { VolatilityRadarView } from "@/features/volatility";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
	title: "Maximum Volatility — Cogni Poly",
	description:
		"Live Polymarket impending-volatility radar ranking contested sports, esports, and short-horizon crypto markets near resolution.",
};

export default async function VolatilityPage({
	searchParams,
}: {
	readonly searchParams?: Promise<{
		readonly venue?: string | string[] | undefined;
	}>;
} = {}) {
	const [initialSnapshot, reqHeaders, resolvedSearchParams] = await Promise.all(
		[
			getVolatilityService().peekOrWarmSnapshot(2_500),
			headers(),
			searchParams ?? Promise.resolve(undefined),
		],
	);
	const rawVenue = Array.isArray(resolvedSearchParams?.venue)
		? resolvedSearchParams.venue[0]
		: resolvedSearchParams?.venue;
	const initialVenue: PredictionVenueId =
		rawVenue === "kalshi" ? "kalshi" : "polymarket";
	const siteHeader = reqHeaders.get(GEO_HEADERS.siteJurisdiction);
	const effectiveHeader = reqHeaders.get(GEO_HEADERS.effectiveJurisdiction);
	const aliasHostPairs = getRuntimePolyAliasHostPairs();
	const fallbackHost = resolveRequestHostname(
		reqHeaders.get("host"),
		reqHeaders.get("x-forwarded-host"),
		{ allowedHosts: getAllowedGeoHosts(aliasHostPairs) },
	);
	const siteJurisdiction: SiteJurisdiction =
		siteHeader === "us" || siteHeader === "global"
			? siteHeader
			: resolveSiteJurisdiction(fallbackHost, aliasHostPairs);
	const effectiveJurisdiction: SiteJurisdiction =
		effectiveHeader === "us" || effectiveHeader === "global"
			? effectiveHeader
			: siteJurisdiction;
	return (
		<VolatilityRadarView
			initialSnapshot={initialSnapshot}
			siteJurisdiction={siteJurisdiction}
			effectiveJurisdiction={effectiveJurisdiction}
			initialVenue={initialVenue}
		/>
	);
}
