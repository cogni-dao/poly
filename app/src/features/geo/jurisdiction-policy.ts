// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/geo/jurisdiction-policy`
 * Purpose: Pure, zero-IO Polymarket-aligned user-boundary jurisdiction policy:
 *   ISO-3166-1 alpha-2 country tiers, closed host allow-list, route class
 *   precedence, and country/domain alignment decision matrix.
 * Scope: Safe for both server and client bundles. Zero Node or GeoIP imports.
 * Invariants:
 *   - EXACT_SETS: 37 unique restricted codes (4 OFAC + 33 close-only), 5
 *     frontend-only codes, 0 overlap (matches operator story.5055).
 *   - CLOSED_REDIRECT_HOSTS: resolveRedirectHost never echoes untrusted Host
 *     or X-Forwarded-Host values into Location headers.
 *   - UNWIND_SAFE: DELETE /wallet/auto-wrap/consent and POST /account/algorithms
 *     with action="disable" remain permitted for US/close-only unwind.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/polymarket-two-geo-boundaries,
 *   work/items/task.1791071341, https://cognidao.org/work/items/story.5055
 * @public
 */

import {
	SITE_JURISDICTIONS,
	type SiteJurisdiction,
} from "@/shared/geo/venue-links";

export { SITE_JURISDICTIONS, type SiteJurisdiction };

export const OFAC_FULL_BLOCK_COUNTRIES: ReadonlySet<string> = new Set([
	"CU",
	"IR",
	"KP",
	"SY",
]);

export const CLOSE_ONLY_COUNTRIES: ReadonlySet<string> = new Set([
	"US",
	"GB",
	"FR",
	"DE",
	"IT",
	"PL",
	"SK",
	"BE",
	"BY",
	"RU",
	"AU",
	"NZ",
	"SG",
	"TW",
	"TH",
	"IQ",
	"LB",
	"MM",
	"YE",
	"BR",
	"NI",
	"VE",
	"CA",
	"UM",
	"BI",
	"CF",
	"CD",
	"ET",
	"LY",
	"SO",
	"SS",
	"SD",
	"ZW",
]);

export const RESTRICTED_COUNTRIES: ReadonlySet<string> = new Set([
	...OFAC_FULL_BLOCK_COUNTRIES,
	...CLOSE_ONLY_COUNTRIES,
]);

export const FRONTEND_ONLY_COUNTRIES: ReadonlySet<string> = new Set([
	"IE",
	"JP",
	"NL",
	"KR",
	"MT",
]);

export const GEO_ALIGNMENTS = [
	"aligned",
	"misaligned_blocked",
	"misaligned_served",
	"internal_or_unknown",
] as const;
export type GeoAlignment = (typeof GEO_ALIGNMENTS)[number];

export const GEO_ACTIONS = [
	"pass",
	"redirect_us",
	"redirect_global",
	"block_451",
	"header_us_fallback",
	"header_global_fallback",
] as const;
export type GeoAction = (typeof GEO_ACTIONS)[number];

export type CountryClass =
	| "us"
	| "restricted_full"
	| "restricted_close_only"
	| "frontend_only"
	| "allowed"
	| "internal"
	| "lookup_unavailable";

export type GeoRouteClass =
	| "infra"
	| "trading_open_write"
	| "trading_exit_write"
	| "algorithm_apply_route"
	| "public_api"
	| "agent_api"
	| "session_api"
	| "page_read";

export const GEO_HEADERS = {
	siteJurisdiction: "x-poly-site-jurisdiction",
	effectiveJurisdiction: "x-poly-effective-jurisdiction",
	visitorCountry: "x-poly-visitor-country",
	countryClass: "x-poly-country-class",
	alignment: "x-poly-geo-alignment",
} as const;

/** Valid `(site_jurisdiction, alignment, action)` label tuples pre-zeroed at boot. */
export const PREZEROED_GEO_LABEL_TUPLES: readonly {
	readonly site_jurisdiction: SiteJurisdiction;
	readonly alignment: GeoAlignment;
	readonly action: GeoAction;
}[] = [
	{ site_jurisdiction: "global", alignment: "aligned", action: "pass" },
	{
		site_jurisdiction: "global",
		alignment: "internal_or_unknown",
		action: "pass",
	},
	{
		site_jurisdiction: "global",
		alignment: "misaligned_blocked",
		action: "block_451",
	},
	{
		site_jurisdiction: "global",
		alignment: "misaligned_blocked",
		action: "redirect_us",
	},
	{
		site_jurisdiction: "global",
		alignment: "misaligned_served",
		action: "header_us_fallback",
	},
	{ site_jurisdiction: "us", alignment: "aligned", action: "pass" },
	{
		site_jurisdiction: "us",
		alignment: "internal_or_unknown",
		action: "pass",
	},
	{
		site_jurisdiction: "us",
		alignment: "misaligned_blocked",
		action: "block_451",
	},
	{
		site_jurisdiction: "us",
		alignment: "misaligned_blocked",
		action: "redirect_global",
	},
	{
		site_jurisdiction: "us",
		alignment: "misaligned_served",
		action: "header_global_fallback",
	},
];

const CLOSED_GLOBAL_TO_US: Readonly<Record<string, string>> = {
	"poly.cognidao.org": "poly-us.cognidao.org",
	"poly-test.cognidao.org": "poly-us-test.cognidao.org",
	"poly-preview.cognidao.org": "poly-us-preview.cognidao.org",
	"poly-dev.cognidao.org": "poly-us-dev.cognidao.org",
};

const CLOSED_US_TO_GLOBAL: Readonly<Record<string, string>> = {
	"poly-us.cognidao.org": "poly.cognidao.org",
	"poly-us-test.cognidao.org": "poly-test.cognidao.org",
	"poly-us-preview.cognidao.org": "poly-preview.cognidao.org",
	"poly-us-dev.cognidao.org": "poly-dev.cognidao.org",
};

const DEFAULT_GLOBAL_HOST = "poly.cognidao.org";
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const INTERNAL_BIND_HOSTS = new Set([
	"localhost",
	"127.0.0.1",
	"0.0.0.0",
	"::1",
]);

const INFRA_PATHS = new Set(["/livez", "/readyz", "/version", "/api/metrics"]);

const TRADING_OPEN_WRITE_EXACT = new Set([
	"/api/v1/poly/wallet/connect",
	"/api/v1/poly/wallet/enable-trading",
	"/api/v1/poly/wallet/grants",
]);

const TRADING_EXIT_WRITE_EXACT = new Set([
	"/api/v1/poly/wallet/positions/close",
	"/api/v1/poly/wallet/positions/redeem",
	"/api/v1/poly/wallet/withdraw",
	"/api/v1/poly/wallet/refresh",
	"/api/v1/poly/wallet/reset-connection",
]);

const PUBLIC_API_EXACT = new Set([
	"/api/v1/agent/register",
	"/api/v1/deploy/qualification",
	"/api/v1/identity/bindings/import/start",
]);

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function sanitizeHostname(
	raw: string | null | undefined,
): string | null {
	if (!raw) return null;
	const first = raw.split(",")[0]?.trim().toLowerCase() ?? "";
	if (!first) return null;
	// Strip IPv6 brackets or port suffix without mangling IPv6 literals.
	let stripped = first;
	if (stripped.startsWith("[")) {
		const closeIdx = stripped.indexOf("]");
		if (closeIdx === -1) return null;
		stripped = stripped.slice(1, closeIdx);
	} else {
		const colonIdx = stripped.indexOf(":");
		if (colonIdx !== -1) {
			stripped = stripped.slice(0, colonIdx);
		}
	}
	if (!stripped) return null;
	if (INTERNAL_BIND_HOSTS.has(stripped)) return stripped;
	return HOSTNAME_RE.test(stripped) ? stripped : null;
}

export function parseUsHostsEnv(csv: string | undefined): ReadonlySet<string> {
	const set = new Set<string>(Object.keys(CLOSED_US_TO_GLOBAL));
	if (!csv) return set;
	for (const part of csv.split(",")) {
		const host = sanitizeHostname(part);
		if (host && !INTERNAL_BIND_HOSTS.has(host)) {
			set.add(host);
		}
	}
	return set;
}

export function resolveRequestHostname(
	hostHeader: string | null,
	forwardedHostHeader: string | null,
): string | null {
	const primary = sanitizeHostname(hostHeader);
	if (primary && !INTERNAL_BIND_HOSTS.has(primary)) return primary;
	const forwarded = sanitizeHostname(forwardedHostHeader);
	if (forwarded && !INTERNAL_BIND_HOSTS.has(forwarded)) return forwarded;
	return primary;
}

export function resolveSiteJurisdiction(
	host: string | null,
	extraUsHostsCsv?: string,
): SiteJurisdiction {
	const clean = sanitizeHostname(host);
	if (!clean) return "global";
	return parseUsHostsEnv(extraUsHostsCsv).has(clean) ? "us" : "global";
}

/**
 * Closed allow-list redirect target lookup.
 * Returns null if `siteHost` is not paired in the allow-list (never echoes untrusted Host).
 */
export function resolveRedirectHost(input: {
	readonly siteHost: string | null;
	readonly targetJurisdiction: SiteJurisdiction;
	readonly extraUsHostsCsv?: string | undefined;
	readonly globalHostOverride?: string | undefined;
}): string | null {
	const clean = sanitizeHostname(input.siteHost);
	if (!clean || INTERNAL_BIND_HOSTS.has(clean)) return null;

	const usHosts = parseUsHostsEnv(input.extraUsHostsCsv);
	const customGlobal = sanitizeHostname(input.globalHostOverride);
	const safeGlobal =
		customGlobal && !INTERNAL_BIND_HOSTS.has(customGlobal)
			? customGlobal
			: DEFAULT_GLOBAL_HOST;

	if (input.targetJurisdiction === "us") {
		if (Object.hasOwn(CLOSED_GLOBAL_TO_US, clean)) {
			return CLOSED_GLOBAL_TO_US[clean] ?? null;
		}
		if (clean === safeGlobal) {
			for (const candidate of usHosts) {
				if (!Object.hasOwn(CLOSED_US_TO_GLOBAL, candidate)) {
					return candidate;
				}
			}
		}
		return null;
	}

	if (Object.hasOwn(CLOSED_US_TO_GLOBAL, clean)) {
		return CLOSED_US_TO_GLOBAL[clean] ?? null;
	}
	if (usHosts.has(clean)) {
		return safeGlobal;
	}
	return null;
}

export function classifyCountryCode(
	country: string | null,
	availability: "internal" | "lookup_unavailable" = "internal",
): CountryClass {
	if (!country) return availability;
	const code = country.toUpperCase();
	if (OFAC_FULL_BLOCK_COUNTRIES.has(code)) return "restricted_full";
	if (code === "US") return "us";
	if (CLOSE_ONLY_COUNTRIES.has(code)) return "restricted_close_only";
	if (FRONTEND_ONLY_COUNTRIES.has(code)) return "frontend_only";
	return "allowed";
}

export function countryTierSeverity(countryClass: CountryClass): number {
	switch (countryClass) {
		case "restricted_full":
			return 4;
		case "us":
		case "restricted_close_only":
			return 3;
		case "lookup_unavailable":
			return 2;
		case "frontend_only":
			return 1;
		case "allowed":
			return 0;
		case "internal":
			return -1;
	}
}

export function pickStrictestCountry(
	primary: string,
	secondary: string,
): string {
	const pSev = countryTierSeverity(classifyCountryCode(primary));
	const sSev = countryTierSeverity(classifyCountryCode(secondary));
	return sSev > pSev ? secondary : primary;
}

export function isIso2CountryClass(
	value: string | null,
): value is CountryClass {
	return (
		value === "us" ||
		value === "restricted_full" ||
		value === "restricted_close_only" ||
		value === "frontend_only" ||
		value === "allowed" ||
		value === "internal" ||
		value === "lookup_unavailable"
	);
}

/**
 * Deterministic route classification order (first match wins):
 * infra -> trading_open_write -> trading_exit_write -> algorithm_apply_route ->
 * public_api -> agent_api -> session_api -> page_read.
 */
export function classifyGeoRoute(input: {
	readonly pathname: string;
	readonly method: string;
	readonly hasAgentBearerSyntax: boolean;
}): GeoRouteClass {
	const { pathname, hasAgentBearerSyntax } = input;
	const method = input.method.toUpperCase();

	if (INFRA_PATHS.has(pathname)) {
		return "infra";
	}

	if (MUTATING_METHODS.has(method)) {
		if (TRADING_OPEN_WRITE_EXACT.has(pathname)) {
			return "trading_open_write";
		}
		if (pathname === "/api/v1/poly/wallet/auto-wrap/consent") {
			return method === "DELETE" ? "trading_exit_write" : "trading_open_write";
		}
		if (TRADING_EXIT_WRITE_EXACT.has(pathname)) {
			return "trading_exit_write";
		}
		if (
			pathname === "/api/v1/poly/account/algorithms" ||
			pathname === "/api/v1/poly/account/settlement"
		) {
			return "algorithm_apply_route";
		}
	}

	if (
		pathname.startsWith("/api/v1/public/") ||
		PUBLIC_API_EXACT.has(pathname)
	) {
		return "public_api";
	}

	if (pathname.startsWith("/api/v1/")) {
		return hasAgentBearerSyntax ? "agent_api" : "session_api";
	}

	return "page_read";
}

/**
 * Public read-only page paths eligible for automatic 307 host redirects.
 * Auth-bearing routes ("/" sign-in and APP_ROUTES) stay on header fallback
 * until multi-host auth supports alias hosts (task.1791071418).
 */
export function isGeoRedirectEligiblePage(pathname: string): boolean {
	return pathname === "/volatility" || pathname.startsWith("/volatility/");
}

export interface GeoDomainDecision {
	readonly routeClass: GeoRouteClass;
	readonly siteJurisdiction: SiteJurisdiction;
	readonly effectiveJurisdiction: SiteJurisdiction;
	readonly countryClass: CountryClass;
	readonly alignment: GeoAlignment;
	readonly action: GeoAction;
	readonly status: 200 | 307 | 451;
	readonly redirectHost: string | null;
	readonly countMetric: boolean;
}

export function evaluateGeoDomainAccess(input: {
	readonly siteJurisdiction: SiteJurisdiction;
	readonly siteHost: string | null;
	readonly countryClass: CountryClass;
	readonly routeClass: GeoRouteClass;
	readonly redirectEnabled: boolean;
	readonly extraUsHostsCsv?: string | undefined;
	readonly globalHostOverride?: string | undefined;
}): GeoDomainDecision {
	const {
		siteJurisdiction,
		siteHost,
		countryClass,
		routeClass,
		redirectEnabled,
	} = input;

	const base = (overrides: Partial<GeoDomainDecision>): GeoDomainDecision => ({
		routeClass,
		siteJurisdiction,
		effectiveJurisdiction: siteJurisdiction,
		countryClass,
		alignment: "aligned",
		action: "pass",
		status: 200,
		redirectHost: null,
		countMetric: true,
		...overrides,
	});

	if (routeClass === "infra") {
		return base({ alignment: "internal_or_unknown", countMetric: false });
	}

	// Rule 2: trading_open_write (451 beats 307).
	if (routeClass === "trading_open_write") {
		if (
			countryClass === "us" ||
			countryClass === "restricted_full" ||
			countryClass === "restricted_close_only" ||
			countryClass === "lookup_unavailable"
		) {
			return base({
				alignment: "misaligned_blocked",
				action: "block_451",
				status: 451,
			});
		}
		if (countryClass === "internal") {
			return base({ alignment: "internal_or_unknown" });
		}
		return base({ alignment: "aligned" });
	}

	// Rule 3: trading_exit_write (OFAC blocked; close-only/US unwind allowed).
	if (routeClass === "trading_exit_write") {
		if (countryClass === "restricted_full") {
			return base({
				alignment: "misaligned_blocked",
				action: "block_451",
				status: 451,
			});
		}
		if (countryClass === "internal" || countryClass === "lookup_unavailable") {
			return base({ alignment: "internal_or_unknown" });
		}
		return base({ alignment: "aligned" });
	}

	// Rules 4, 6, 7: non-redirected API pass-throughs (algorithm route enforces 451 in-route).
	if (
		routeClass === "algorithm_apply_route" ||
		routeClass === "agent_api" ||
		routeClass === "session_api"
	) {
		const effectiveJurisdiction: SiteJurisdiction =
			countryClass === "us"
				? "us"
				: countryClass === "internal" || countryClass === "lookup_unavailable"
					? siteJurisdiction
					: "global";
		return base({
			effectiveJurisdiction,
			alignment: "internal_or_unknown",
		});
	}

	// Unknown / internal country on public_api or page_read.
	if (countryClass === "internal" || countryClass === "lookup_unavailable") {
		return base({ alignment: "internal_or_unknown" });
	}

	const isUsVisitor = countryClass === "us";
	const isMisalignedGlobalUs = siteJurisdiction === "global" && isUsVisitor;
	const isMisalignedUsNonUs = siteJurisdiction === "us" && !isUsVisitor;

	if (!isMisalignedGlobalUs && !isMisalignedUsNonUs) {
		return base({ alignment: "aligned" });
	}

	const targetJurisdiction: SiteJurisdiction = isMisalignedGlobalUs
		? "us"
		: "global";

	if (routeClass === "page_read" && redirectEnabled) {
		const redirectHost = resolveRedirectHost({
			siteHost,
			targetJurisdiction,
			extraUsHostsCsv: input.extraUsHostsCsv,
			globalHostOverride: input.globalHostOverride,
		});
		if (redirectHost) {
			return base({
				effectiveJurisdiction: targetJurisdiction,
				alignment: "misaligned_blocked",
				action: targetJurisdiction === "us" ? "redirect_us" : "redirect_global",
				status: 307,
				redirectHost,
			});
		}
	}

	return base({
		effectiveJurisdiction: targetJurisdiction,
		alignment: "misaligned_served",
		action:
			targetJurisdiction === "us"
				? "header_us_fallback"
				: "header_global_fallback",
	});
}

/**
 * Exact case-sensitive allowlist of non-production environments where strictly
 * paper-only algorithm applies may bypass non-OFAC geo blocking (`bug.5353`).
 * Every other value (missing, empty, prod typos, staging) fails closed.
 */
export const NON_PROD_EXEMPT_ENVS: ReadonlySet<string> = new Set([
	"candidate-a",
	"preview",
	"local",
]);

export type AlgorithmApplyGeoDecision =
	| { readonly allow: true }
	| { readonly allow: "paper_only"; readonly reason: string }
	| { readonly allow: false; readonly reason: string };

/**
 * Determine whether an in-route `POST /api/v1/poly/account/algorithms` request
 * must be refused with HTTP 451 or restricted to strictly paper-only accounts.
 * Fails closed on missing/unrecognized countryClass or environment.
 */
export function evaluateAlgorithmApplyGeo(input: {
	readonly countryClassHeader: string | null;
	readonly action: string | null;
	readonly environment?: string | null | undefined;
}): AlgorithmApplyGeoDecision {
	const raw = input.countryClassHeader;
	const countryClass: CountryClass = isIso2CountryClass(raw)
		? raw
		: "lookup_unavailable";

	if (countryClass === "restricted_full") {
		return { allow: false, reason: "restricted_full" };
	}
	if (
		countryClass === "us" ||
		countryClass === "restricted_close_only" ||
		countryClass === "lookup_unavailable"
	) {
		if (input.action === "disable") {
			return { allow: true };
		}
		if (
			typeof input.environment === "string" &&
			NON_PROD_EXEMPT_ENVS.has(input.environment)
		) {
			return { allow: "paper_only", reason: countryClass };
		}
		return { allow: false, reason: countryClass };
	}
	return { allow: true };
}
