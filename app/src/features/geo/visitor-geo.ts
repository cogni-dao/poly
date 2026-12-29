// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/geo/visitor-geo`
 * Purpose: Thin server-only adapter delegating IP normalization, official
 *   Cloudflare IPv4/IPv6 CIDR verification, `extractClientIpWithTrust`,
 *   `defaultGeoCountryLookup`, `runGeoIpSelfTest`, and visitor country
 *   resolution to `@cogni/geo-perimeter/server` with default-on Cloudflare trust.
 * Scope: Server-only (Node.js runtime). Never imports into client bundles.
 * Invariants:
 *   - NO_RAW_IP_LOGS: callers never log raw IPs returned by extractPublicClientIp.
 *   - NO_FS_WATCHER: delegated package never invokes startWatchingDataUpdate().
 *   - TRUST_GATE: CF-Connecting-IP and CF-IPCountry are trusted by default ONLY
 *     when every present public peer header (`x-real-ip` and rightmost public
 *     `x-forwarded-for`) matches Cloudflare's official published CIDRs.
 *   - NO_CF_EDGE_FALLBACK: verified CF peers with missing/non-public
 *     `cf-connecting-ip` never geolocate Cloudflare's edge IP and never return
 *     `countryClass: "internal"`.
 * Side-effects: lazy binary DB load by `geoip-country` (once per process).
 * Links: https://poly.cognidao.org/knowledge/polymarket-two-geo-boundaries,
 *   https://poly.cognidao.org/knowledge/poly-geo-perimeter-adoption,
 *   work/items/task.1791071341, work/items/task.1791071421
 * @public
 */

import {
	_resetGeoIpSelfTestCacheForTest,
	CLOUDFLARE_CIDRS_VERIFIED_AT,
	CLOUDFLARE_IPV4_CIDRS,
	CLOUDFLARE_IPV6_CIDRS,
	createVisitorGeoResolver,
	defaultGeoCountryLookup,
	extractClientIpWithTrust,
	extractPublicClientIp,
	type GeoCountryLookupFn,
	type GeoIpSelfTestResult,
	isCloudflarePeerIp,
	isPublicIp,
	normalizeIp,
	parseCfCountryHeader,
	runGeoIpSelfTest,
} from "@cogni/geo-perimeter/server";
import {
	type CountryClass,
	POLY_GEO_POLICY_CONFIG,
	toPolyCountryClass,
} from "./jurisdiction-policy";

export {
	_resetGeoIpSelfTestCacheForTest,
	CLOUDFLARE_CIDRS_VERIFIED_AT,
	CLOUDFLARE_IPV4_CIDRS,
	CLOUDFLARE_IPV6_CIDRS,
	defaultGeoCountryLookup,
	extractClientIpWithTrust,
	extractPublicClientIp,
	type GeoCountryLookupFn,
	type GeoIpSelfTestResult,
	isCloudflarePeerIp,
	isPublicIp,
	normalizeIp,
	parseCfCountryHeader,
	runGeoIpSelfTest,
};

export interface VisitorGeoResolution {
	readonly country: string | null;
	readonly countryClass: CountryClass;
	readonly source:
		| "geoip"
		| "cf_header"
		| "geoip_cf_conflict"
		| "none"
		| "error";
	readonly mismatch: boolean;
	readonly geoipCountry: string | null;
	readonly cfCountry: string | null;
}

const defaultVisitorGeoResolver = createVisitorGeoResolver({
	policy: POLY_GEO_POLICY_CONFIG,
	trustCloudflareHeaders: true,
});

export function resolveVisitorCountry(
	headers: Pick<Headers, "get">,
	options?: {
		readonly trustCloudflareHeaders?: boolean | undefined;
		readonly lookupFn?: GeoCountryLookupFn | undefined;
	},
): VisitorGeoResolution {
	const result = options?.lookupFn
		? createVisitorGeoResolver({
				policy: POLY_GEO_POLICY_CONFIG,
				trustCloudflareHeaders: options.trustCloudflareHeaders ?? true,
				lookupCountry: options.lookupFn,
			}).resolve(headers)
		: defaultVisitorGeoResolver.resolve(headers, {
				trustCloudflareHeaders: options?.trustCloudflareHeaders,
			});
	return {
		...result,
		countryClass: toPolyCountryClass(result.countryClass),
	};
}
