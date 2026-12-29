// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/geo/visitor-geo`
 * Purpose: Thin server-only adapter delegating IP normalization, official
 *   Cloudflare IPv4/IPv6 CIDR verification, `extractClientIpWithTrust`, and
 *   visitor country resolution to `@cogni/geo-perimeter/server@0.2.0`, with the
 *   offline `geoip-country` dual check wired explicitly via
 *   `createGeoIpCountryLookup()` (0.2.0 defaults to Cloudflare-only).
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
 *   - GEOIP_DUAL_CHECK: the default resolver always carries the real
 *     `geoip-country` lookup; a missing peer degrades to verified
 *     `cf-ipcountry` and surfaces as self-test `ok=false`
 *     (`GEOIP_MODULE_UNAVAILABLE`), never as a request failure.
 * Side-effects: lazy binary DB load by `geoip-country` (once per process).
 * Links: https://poly.cognidao.org/knowledge/polymarket-two-geo-boundaries,
 *   https://poly.cognidao.org/knowledge/poly-geo-perimeter-adoption,
 *   work/items/task.1791071341, work/items/task.1791071421,
 *   work/items/task.1791071427
 * @public
 */

import {
	CLOUDFLARE_CIDRS_VERIFIED_AT,
	CLOUDFLARE_IPV4_CIDRS,
	CLOUDFLARE_IPV6_CIDRS,
	createGeoIpCountryLookup,
	createVisitorGeoResolver,
	extractClientIpWithTrust,
	extractPublicClientIp,
	type GeoCountryLookupFn,
	type GeoIpSelfTestResult,
	isCloudflarePeerIp,
	isPublicIp,
	normalizeIp,
	parseCfCountryHeader,
	runGeoIpSelfTest as pkgRunGeoIpSelfTest,
} from "@cogni/geo-perimeter/server";
import {
	type CountryClass,
	POLY_GEO_POLICY_CONFIG,
	toPolyCountryClass,
} from "./jurisdiction-policy";

export {
	CLOUDFLARE_CIDRS_VERIFIED_AT,
	CLOUDFLARE_IPV4_CIDRS,
	CLOUDFLARE_IPV6_CIDRS,
	extractClientIpWithTrust,
	extractPublicClientIp,
	type GeoCountryLookupFn,
	type GeoIpSelfTestResult,
	isCloudflarePeerIp,
	isPublicIp,
	normalizeIp,
	parseCfCountryHeader,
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

function createPolyGeoCountryLookup(): {
	readonly lookup: GeoCountryLookupFn | undefined;
	readonly unavailableError: string | null;
} {
	try {
		return { lookup: createGeoIpCountryLookup(), unavailableError: null };
	} catch (error) {
		const code =
			error && typeof error === "object" && "code" in error
				? String((error as { code: unknown }).code)
				: "GEOIP_LOOKUP_INIT_FAILED";
		return { lookup: undefined, unavailableError: code };
	}
}

const polyGeoCountryLookup = createPolyGeoCountryLookup();

/** The real offline `geoip-country` lookup Poly wires (undefined only when the peer is missing). */
export const defaultGeoCountryLookup: GeoCountryLookupFn | undefined =
	polyGeoCountryLookup.lookup;

const defaultVisitorGeoResolver = createVisitorGeoResolver({
	policy: POLY_GEO_POLICY_CONFIG,
	trustCloudflareHeaders: true,
	lookupCountry: defaultGeoCountryLookup,
});

/**
 * Verify the wired lookup resolves `8.8.8.8 -> "US"` (cached per lookup by the
 * package). Never throws; reports `GEOIP_MODULE_UNAVAILABLE` when the peer is missing.
 */
export function runGeoIpSelfTest(
	lookupCountry: GeoCountryLookupFn | undefined = defaultGeoCountryLookup,
): GeoIpSelfTestResult {
	if (!lookupCountry) {
		return {
			ok: false,
			sampleCountry: null,
			error: polyGeoCountryLookup.unavailableError ?? "GEOIP_LOOKUP_MISSING",
		};
	}
	return pkgRunGeoIpSelfTest(lookupCountry);
}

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
		country: result.country,
		countryClass: toPolyCountryClass(result.countryTier, result.country),
		source: result.source,
		mismatch: result.mismatch,
		geoipCountry: result.geoipCountry,
		cfCountry: result.cfCountry,
	};
}
