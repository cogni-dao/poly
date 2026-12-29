// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Pure client-safe exports for `@features/geo`.
 * Server-only `visitor-geo.ts` must be imported explicitly so `geoip-country`
 * never enters client bundles.
 */

export {
	buildGlobalPolymarketUrl,
	buildJurisdictionVenueLinks,
	type JurisdictionVenueLinks,
	type JurisdictionVenueLinksInput,
	KALSHI_ROOT_URL,
	POLYMARKET_US_ROOT_URL,
} from "@/shared/geo/venue-links";
export {
	type AlgorithmApplyGeoDecision,
	CLOSE_ONLY_COUNTRIES,
	type CountryClass,
	classifyCountryCode,
	classifyGeoRoute,
	evaluateAlgorithmApplyGeo,
	evaluateGeoDomainAccess,
	FRONTEND_ONLY_COUNTRIES,
	GEO_ACTIONS,
	GEO_ALIGNMENTS,
	GEO_HEADERS,
	type GeoAction,
	type GeoAlignment,
	type GeoDomainDecision,
	type GeoRouteClass,
	isGeoRedirectEligiblePage,
	isIso2CountryClass,
	NON_PROD_EXEMPT_ENVS,
	OFAC_FULL_BLOCK_COUNTRIES,
	PREZEROED_GEO_LABEL_TUPLES,
	parseUsHostsEnv,
	pickStrictestCountry,
	RESTRICTED_COUNTRIES,
	resolveRedirectHost,
	resolveRequestHostname,
	resolveSiteJurisdiction,
	SITE_JURISDICTIONS,
	type SiteJurisdiction,
	sanitizeHostname,
} from "./jurisdiction-policy";
