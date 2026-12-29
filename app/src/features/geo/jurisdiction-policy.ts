// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/geo/jurisdiction-policy`
 * Purpose: Pure, zero-IO Polymarket-aligned user-boundary jurisdiction policy
 *   on `@cogni/geo-perimeter@0.2.0`: Poly-owned ISO-3166-1 alpha-2 country lists
 *   and route taxonomy (open/exit writes, unwind exemptions), package-delegated
 *   `APP_BASE_URL` / `APP_ALIAS_HOSTS` closed redirect pairing and page/read
 *   host alignment.
 * Scope: Safe for both server and client bundles. Zero Node or GeoIP imports.
 * Invariants:
 *   - EXACT_SETS: 37 unique restricted codes (4 OFAC + 33 close-only), 5
 *     frontend-only codes, 0 overlap (matches operator story.5055).
 *   - CLOSED_REDIRECT_HOSTS: dynamic pairing derives strictly from operator
 *     `APP_BASE_URL` and `APP_ALIAS_HOSTS`; never echoes untrusted Host or
 *     X-Forwarded-Host values into Location headers.
 *   - UNWIND_SAFE: DELETE /wallet/auto-wrap/consent and POST /account/algorithms
 *     with action="disable" remain permitted for US/close-only unwind.
 *   - CLASS_IDENTITY: `GeoDomainDecision.countryClass` is always the input Poly
 *     class verbatim; the package tier passed for host alignment never flows back
 *     into `x-poly-country-class` or the 451 body.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/polymarket-two-geo-boundaries,
 *   https://poly.cognidao.org/knowledge/poly-geo-perimeter-adoption,
 *   work/items/task.1791071341, work/items/task.1791071421,
 *   work/items/task.1791071427,
 *   https://cognidao.org/work/items/story.5055
 * @public
 */

import {
	type AliasHostPairs,
	buildSanitizedGeoHeaders,
	createAliasHostPairs,
	createGeoHeaderNames,
	type GeoCountryTier,
	type GeoPolicyConfig,
	type GeoRouteKind,
	type GeoAction as PackageGeoAction,
	type GeoDecision as PackageGeoDecision,
	parseAppAliasHosts,
	classifyCountryCode as pkgClassifyCountryCode,
	evaluateGeoAccess as pkgEvaluateGeoAccess,
	resolveRequestHostname,
	sanitizeHostname,
	stripGeoHeaders,
} from "@cogni/geo-perimeter";
import {
	SITE_JURISDICTIONS,
	type SiteJurisdiction,
} from "@/shared/geo/venue-links";

export {
	type AliasHostPairs,
	parseAppAliasHosts,
	resolveRequestHostname,
	SITE_JURISDICTIONS,
	type SiteJurisdiction,
	sanitizeHostname,
	stripGeoHeaders,
};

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

export const POLY_GEO_HEADER_PREFIX = "x-poly-";
/**
 * `0.2.0` renamed the header key `countryClass` to `countryTier`; the override
 * keeps Poly's wire name `x-poly-country-class` that route handlers read.
 */
export const POLY_GEO_HEADER_OVERRIDES = {
	alignment: "x-poly-geo-alignment",
	countryTier: "x-poly-country-class",
} as const;

const PACKAGE_GEO_HEADERS = createGeoHeaderNames(
	POLY_GEO_HEADER_PREFIX,
	POLY_GEO_HEADER_OVERRIDES,
);

export const GEO_HEADERS = {
	siteJurisdiction: PACKAGE_GEO_HEADERS.siteJurisdiction,
	effectiveJurisdiction: PACKAGE_GEO_HEADERS.effectiveJurisdiction,
	visitorCountry: PACKAGE_GEO_HEADERS.visitorCountry,
	countryClass: PACKAGE_GEO_HEADERS.countryTier,
	alignment: PACKAGE_GEO_HEADERS.alignment,
} as const;

const POLY_REDIRECT_COUNTRY = "US";

/**
 * Package tiers: `blocked` = OFAC, `redirect` = US (default alias `-us`),
 * `restricted` = close-only. Frontend-only stays a Poly-local refinement of
 * `allowed`. Jurisdiction labels must stay `global` / `us` (package defaults
 * are `primary` / `alias`).
 */
export const POLY_GEO_POLICY_CONFIG: GeoPolicyConfig = {
	blockedCountries: OFAC_FULL_BLOCK_COUNTRIES,
	redirectCountries: [POLY_REDIRECT_COUNTRY],
	restrictedCountries: CLOSE_ONLY_COUNTRIES,
	aliasLabel: "us",
	primaryJurisdiction: "global",
	aliasJurisdiction: "us",
	headerPrefix: POLY_GEO_HEADER_PREFIX,
	headerOverrides: POLY_GEO_HEADER_OVERRIDES,
	trustCloudflareHeaders: true,
	blockMisalignedWrites: true,
};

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

/**
 * Derive closed `primary <-> us alias` redirect pairs strictly from operator
 * `APP_BASE_URL` and `APP_ALIAS_HOSTS` (no hardcoded host maps).
 */
export function createPolyAliasHostPairs(input?: {
	readonly baseUrl?: string | undefined;
	readonly aliasHosts?: readonly string[] | string | undefined;
}): AliasHostPairs {
	return createAliasHostPairs({
		baseUrl: input?.baseUrl,
		aliasHosts: input?.aliasHosts,
		aliasLabel: "us",
	});
}

export function getAllowedGeoHosts(pairs: AliasHostPairs): ReadonlySet<string> {
	const allowed = new Set<string>();
	if (pairs.primaryHost) {
		allowed.add(pairs.primaryHost);
	}
	for (const host of pairs.aliasHosts) {
		allowed.add(host);
	}
	return allowed;
}

let cachedRuntimeAliasPairs: {
	readonly baseUrl: string | undefined;
	readonly aliasHosts: string | undefined;
	readonly pairs: AliasHostPairs;
} | null = null;

/**
 * Resolve runtime `primary <-> us alias` host pairs from `process.env.APP_BASE_URL`
 * and `process.env.APP_ALIAS_HOSTS` directly (never `serverEnv()`). Caches only
 * the latest `(baseUrl, aliasHosts)` tuple so tests mutating env take effect immediately.
 */
export function getRuntimePolyAliasHostPairs(): AliasHostPairs {
	const baseUrl = process.env.APP_BASE_URL;
	const aliasHosts = process.env.APP_ALIAS_HOSTS;
	if (
		cachedRuntimeAliasPairs &&
		cachedRuntimeAliasPairs.baseUrl === baseUrl &&
		cachedRuntimeAliasPairs.aliasHosts === aliasHosts
	) {
		return cachedRuntimeAliasPairs.pairs;
	}
	const pairs = createPolyAliasHostPairs({ baseUrl, aliasHosts });
	cachedRuntimeAliasPairs = { baseUrl, aliasHosts, pairs };
	return pairs;
}

export function resolveSiteJurisdiction(
	host: string | null,
	aliasHostPairs?: AliasHostPairs | undefined,
): SiteJurisdiction {
	const clean = sanitizeHostname(host);
	if (!clean || !aliasHostPairs) return "global";
	return Object.hasOwn(aliasHostPairs.aliasToPrimary, clean) ? "us" : "global";
}

/**
 * Closed allow-list redirect target lookup derived from `aliasHostPairs`.
 * Returns null if `siteHost` is not paired (never echoes untrusted Host).
 */
export function resolveRedirectHost(input: {
	readonly siteHost: string | null;
	readonly targetJurisdiction: SiteJurisdiction;
	readonly aliasHostPairs?: AliasHostPairs | undefined;
}): string | null {
	const clean = sanitizeHostname(input.siteHost);
	if (!clean || !input.aliasHostPairs) return null;
	const hostMap =
		input.targetJurisdiction === "us"
			? input.aliasHostPairs.primaryToAlias
			: input.aliasHostPairs.aliasToPrimary;
	if (!Object.hasOwn(hostMap, clean)) return null;
	return hostMap[clean] ?? null;
}

/**
 * Map a package tier (plus the classified country) to Poly's `CountryClass`.
 * `frontend_only` is Poly-local: the package classifies those codes `allowed`.
 */
export function toPolyCountryClass(
	tier: GeoCountryTier,
	country: string | null | undefined,
): CountryClass {
	switch (tier) {
		case "blocked":
			return "restricted_full";
		case "redirect":
			return "us";
		case "restricted":
			return "restricted_close_only";
		case "allowed": {
			const code = country?.trim().toUpperCase() ?? "";
			return FRONTEND_ONLY_COUNTRIES.has(code) ? "frontend_only" : "allowed";
		}
		default:
			return tier;
	}
}

/**
 * Tier passed to the package for host alignment ONLY (page_read/public_api).
 * Every non-US class is `allowed` so the package never 451s a read page;
 * write enforcement lives in Poly's local route taxonomy. Never mapped back.
 */
function toAlignmentTier(countryClass: CountryClass): GeoCountryTier {
	switch (countryClass) {
		case "us":
			return "redirect";
		case "internal":
		case "lookup_unavailable":
			return countryClass;
		default:
			return "allowed";
	}
}

/** Wire tier for `buildSanitizedGeoHeaders`; Poly overwrites the header with its own class. */
function toPackageCountryTier(countryClass: CountryClass): GeoCountryTier {
	switch (countryClass) {
		case "us":
			return "redirect";
		case "restricted_full":
			return "blocked";
		case "restricted_close_only":
			return "restricted";
		case "frontend_only":
			return "allowed";
		default:
			return countryClass;
	}
}

function toPackageRouteKind(routeClass: GeoRouteClass): GeoRouteKind {
	switch (routeClass) {
		case "infra":
			return "infra";
		case "page_read":
			return "page";
		case "public_api":
			return "read";
		case "agent_api":
			return "api";
		default:
			return "write";
	}
}

function fromPackageGeoAction(action: PackageGeoAction): GeoAction {
	switch (action) {
		case "redirect_alias":
			return "redirect_us";
		case "redirect_primary":
			return "redirect_global";
		case "header_alias_fallback":
			return "header_us_fallback";
		case "header_primary_fallback":
			return "header_global_fallback";
		default:
			return action;
	}
}

function toPackageGeoAction(action: GeoAction): PackageGeoAction {
	switch (action) {
		case "redirect_us":
			return "redirect_alias";
		case "redirect_global":
			return "redirect_primary";
		case "header_us_fallback":
			return "header_alias_fallback";
		case "header_global_fallback":
			return "header_primary_fallback";
		default:
			return action;
	}
}

export function classifyCountryCode(
	country: string | null,
	availability: "internal" | "lookup_unavailable" = "internal",
): CountryClass {
	return toPolyCountryClass(
		pkgClassifyCountryCode(country, POLY_GEO_POLICY_CONFIG, availability),
		country,
	);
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
 * Keeps POST /api/v1/deploy/qualification as `public_api` (not `infra`).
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

/**
 * Evaluate geo-domain access with the exact Poly matrix (hub
 * `poly-geo-perimeter-adoption`). Write/session classes are Poly-local
 * Polymarket taxonomy; `page_read` / `public_api` host alignment delegates to
 * `@cogni/geo-perimeter` with `siteHost` + `aliasHostPairs` as the single
 * source of truth. `countryClass` is returned verbatim (CLASS_IDENTITY).
 */
export function evaluateGeoDomainAccess(input: {
	readonly siteHost: string | null;
	readonly aliasHostPairs?: AliasHostPairs | undefined;
	readonly countryClass: CountryClass;
	readonly routeClass: GeoRouteClass;
	readonly redirectEnabled: boolean;
	readonly method?: string | undefined;
}): GeoDomainDecision {
	const { routeClass, countryClass } = input;
	const siteJurisdiction = resolveSiteJurisdiction(
		input.siteHost,
		input.aliasHostPairs,
	);
	const decide = (
		overrides: Partial<GeoDomainDecision> = {},
	): GeoDomainDecision => ({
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
	const block = (): GeoDomainDecision =>
		decide({
			alignment: "misaligned_blocked",
			action: "block_451",
			status: 451,
		});
	const isInternalOrUnknown =
		countryClass === "internal" || countryClass === "lookup_unavailable";

	switch (routeClass) {
		case "infra":
			return decide({ alignment: "internal_or_unknown", countMetric: false });
		case "trading_open_write":
			if (countryClass === "internal") {
				return decide({ alignment: "internal_or_unknown" });
			}
			if (
				countryClass === "restricted_full" ||
				countryClass === "restricted_close_only" ||
				countryClass === "us" ||
				countryClass === "lookup_unavailable"
			) {
				return block();
			}
			return decide();
		case "trading_exit_write":
			if (countryClass === "restricted_full") return block();
			if (isInternalOrUnknown) {
				return decide({ alignment: "internal_or_unknown" });
			}
			return decide();
		case "algorithm_apply_route":
		case "agent_api":
		case "session_api":
			return decide({
				alignment: "internal_or_unknown",
				effectiveJurisdiction:
					countryClass === "us"
						? "us"
						: isInternalOrUnknown
							? siteJurisdiction
							: "global",
			});
		case "page_read":
		case "public_api":
			break;
	}

	const pairs = input.aliasHostPairs;
	const cleanHost = sanitizeHostname(input.siteHost);
	// 0.2.0 treats an unpaired host as primary and would redirect from it; Poly
	// redirects only from APP_BASE_URL or a paired alias (CLOSED_REDIRECT_HOSTS).
	const isPairedHost =
		cleanHost !== null &&
		pairs !== undefined &&
		(cleanHost === pairs.primaryHost ||
			Object.hasOwn(pairs.aliasToPrimary, cleanHost));
	const decision = pkgEvaluateGeoAccess({
		siteHost: input.siteHost,
		aliasHostPairs: pairs,
		// 0.2.0 picks the redirect target from the country's rule, so the `us`
		// class carries Poly's single redirect country; other tiers need no code.
		country: countryClass === "us" ? POLY_REDIRECT_COUNTRY : null,
		countryTier: toAlignmentTier(countryClass),
		policy: POLY_GEO_POLICY_CONFIG,
		routeKind: toPackageRouteKind(routeClass),
		method: input.method ?? "GET",
		redirectEnabled: input.redirectEnabled && isPairedHost,
	});
	return decide({
		effectiveJurisdiction:
			decision.effectiveJurisdiction === "us" ? "us" : "global",
		alignment: decision.alignment,
		action: fromPackageGeoAction(decision.action),
		status: decision.status,
		redirectHost: decision.redirectHost,
		countMetric: decision.countMetric,
	});
}

/**
 * Strip inbound `x-poly-*` headers and write sanitized geo headers using
 * `@cogni/geo-perimeter`, preserving `x-poly-geo-alignment` and `x-poly-country-class: "us"`.
 */
export function buildPolySanitizedGeoHeaders(
	incoming: Headers,
	decision: GeoDomainDecision,
	country: string | null,
): Headers {
	const pkgDecision: PackageGeoDecision = {
		routeKind: toPackageRouteKind(decision.routeClass),
		siteRole: decision.siteJurisdiction === "us" ? "alias" : "primary",
		siteJurisdiction: decision.siteJurisdiction,
		effectiveJurisdiction: decision.effectiveJurisdiction,
		countryTier: toPackageCountryTier(decision.countryClass),
		alignment: decision.alignment,
		action: toPackageGeoAction(decision.action),
		status: decision.status,
		redirectHost: decision.redirectHost,
		countMetric: decision.countMetric,
	};
	const sanitized = buildSanitizedGeoHeaders(incoming, pkgDecision, country, {
		headerPrefix: POLY_GEO_HEADER_PREFIX,
		headerOverrides: POLY_GEO_HEADER_OVERRIDES,
	});
	// CLASS_IDENTITY: Poly's class token (`us`, `restricted_close_only`, ...) is the wire value, never the package tier.
	sanitized.set(GEO_HEADERS.countryClass, decision.countryClass);
	return sanitized;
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
