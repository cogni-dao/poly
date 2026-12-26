// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@shared/geo/venue-links`
 * Purpose: Pure, zero-IO jurisdiction type and outbound venue URL resolver
 *   enforcing strict `new URL()` origin validation so US-jurisdiction traffic
 *   never receives `polymarket.com` links and unverified `.com` slugs are never
 *   copied onto `polymarket.us`.
 * Scope: Safe for server, client, and isolated feature modules (zero Node,
 *   GeoIP, or cross-feature imports).
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/polymarket-two-geo-boundaries,
 *   work/items/task.1791071341
 * @public
 */

export const SITE_JURISDICTIONS = ["global", "us"] as const;
export type SiteJurisdiction = (typeof SITE_JURISDICTIONS)[number];

export const POLYMARKET_US_ROOT_URL = "https://polymarket.us";
export const KALSHI_ROOT_URL = "https://kalshi.com";

const POLYMARKET_COM_HOSTS = new Set(["polymarket.com", "www.polymarket.com"]);
const POLYMARKET_US_HOSTS = new Set(["polymarket.us", "www.polymarket.us"]);
const KALSHI_HOSTS = new Set(["kalshi.com", "www.kalshi.com"]);

function validateHttpsOriginUrl(
	raw: string | null | undefined,
	allowedHosts: ReadonlySet<string>,
): string | null {
	if (!raw) return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return null;
	}
	if (parsed.protocol !== "https:") return null;
	if (parsed.port !== "") return null;
	if (parsed.username !== "" || parsed.password !== "") return null;
	if (!allowedHosts.has(parsed.hostname.toLowerCase())) return null;
	return parsed.toString();
}

export function buildGlobalPolymarketUrl(
	eventSlug: string,
	marketSlug?: string | null,
): string {
	const trimmedMarket = marketSlug?.trim() ?? "";
	if (trimmedMarket.length > 0) {
		return `https://polymarket.com/event/${encodeURIComponent(eventSlug)}/${encodeURIComponent(trimmedMarket)}`;
	}
	return `https://polymarket.com/event/${encodeURIComponent(eventSlug)}`;
}

export interface JurisdictionVenueLinksInput {
	readonly jurisdiction: SiteJurisdiction;
	readonly eventSlug: string;
	readonly marketSlug?: string | null | undefined;
	readonly polymarketUrl?: string | null | undefined;
	readonly polymarketUsUrl?: string | null | undefined;
	readonly kalshiUrl?: string | null | undefined;
}

export interface JurisdictionVenueLinks {
	readonly polymarketLabel: "Polymarket" | "Polymarket US";
	readonly polymarketUrl: string;
	readonly polymarketIsExact: boolean;
	readonly kalshiUrl: string;
	readonly kalshiIsExact: boolean;
}

export function buildJurisdictionVenueLinks(
	input: JurisdictionVenueLinksInput,
): JurisdictionVenueLinks {
	const safeKalshi = validateHttpsOriginUrl(input.kalshiUrl, KALSHI_HOSTS);
	const kalshiUrl = safeKalshi ?? KALSHI_ROOT_URL;
	const kalshiIsExact = safeKalshi !== null;

	if (input.jurisdiction === "us") {
		const safePolyUs = validateHttpsOriginUrl(
			input.polymarketUsUrl,
			POLYMARKET_US_HOSTS,
		);
		return {
			polymarketLabel: "Polymarket US",
			polymarketUrl: safePolyUs ?? POLYMARKET_US_ROOT_URL,
			polymarketIsExact: safePolyUs !== null,
			kalshiUrl,
			kalshiIsExact,
		};
	}

	const globalFallback = buildGlobalPolymarketUrl(
		input.eventSlug,
		input.marketSlug,
	);
	const validGlobal = validateHttpsOriginUrl(
		input.polymarketUrl,
		POLYMARKET_COM_HOSTS,
	);
	return {
		polymarketLabel: "Polymarket",
		polymarketUrl: validGlobal ?? globalFallback,
		polymarketIsExact: true,
		kalshiUrl,
		kalshiIsExact,
	};
}
