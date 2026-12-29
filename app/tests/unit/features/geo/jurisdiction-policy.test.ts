// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	buildJurisdictionVenueLinks,
	buildPolySanitizedGeoHeaders,
	CLOSE_ONLY_COUNTRIES,
	classifyCountryCode,
	classifyGeoRoute,
	createPolyAliasHostPairs,
	evaluateAlgorithmApplyGeo,
	evaluateGeoDomainAccess,
	FRONTEND_ONLY_COUNTRIES,
	GEO_HEADERS,
	getAllowedGeoHosts,
	isGeoRedirectEligiblePage,
	OFAC_FULL_BLOCK_COUNTRIES,
	pickStrictestCountry,
	RESTRICTED_COUNTRIES,
	resolveRedirectHost,
	resolveRequestHostname,
	resolveSiteJurisdiction,
} from "@/features/geo";
import {
	defaultGeoCountryLookup,
	extractPublicClientIp,
	isCloudflarePeerIp,
	isPublicIp,
	normalizeIp,
	parseCfCountryHeader,
	resolveVisitorCountry,
	runGeoIpSelfTest,
} from "@/features/geo/visitor-geo";

describe("country tier sets (story.5055 parity)", () => {
	it("defines 4 OFAC, 33 close-only, 37 unique restricted, 5 frontend-only, 0 overlap", () => {
		expect(OFAC_FULL_BLOCK_COUNTRIES.size).toBe(4);
		expect(CLOSE_ONLY_COUNTRIES.size).toBe(33);
		expect(RESTRICTED_COUNTRIES.size).toBe(37);
		expect(FRONTEND_ONLY_COUNTRIES.size).toBe(5);
		for (const c of OFAC_FULL_BLOCK_COUNTRIES) {
			expect(CLOSE_ONLY_COUNTRIES.has(c)).toBe(false);
		}
		for (const c of FRONTEND_ONLY_COUNTRIES) {
			expect(RESTRICTED_COUNTRIES.has(c)).toBe(false);
		}
		expect(classifyCountryCode("US")).toBe("us");
		expect(classifyCountryCode("IR")).toBe("restricted_full");
		expect(classifyCountryCode("GB")).toBe("restricted_close_only");
		expect(classifyCountryCode("JP")).toBe("frontend_only");
		expect(classifyCountryCode("FI")).toBe("allowed");
		expect(classifyCountryCode(null, "lookup_unavailable")).toBe(
			"lookup_unavailable",
		);
	});
});

const PROD_PAIRS = createPolyAliasHostPairs({
	baseUrl: "https://poly.cognidao.org",
	aliasHosts: "poly-us.cognidao.org",
});
const TEST_PAIRS = createPolyAliasHostPairs({
	baseUrl: "https://poly-test.cognidao.org",
	aliasHosts: "poly-us-test.cognidao.org",
});
const PREVIEW_PAIRS = createPolyAliasHostPairs({
	baseUrl: "https://poly-preview.cognidao.org",
	aliasHosts: "poly-us-preview.cognidao.org",
});
const CUSTOM_PAIRS = createPolyAliasHostPairs({
	baseUrl: "https://app.custom.example",
	aliasHosts: "us.custom.example",
});
const EMPTY_PAIRS = createPolyAliasHostPairs();

describe("host jurisdiction & dynamic APP_ALIAS_HOSTS pairing", () => {
	it("resolves US vs global hostnames from operator APP_BASE_URL/APP_ALIAS_HOSTS and refuses open redirects", () => {
		expect(resolveSiteJurisdiction("poly-us.cognidao.org", PROD_PAIRS)).toBe(
			"us",
		);
		expect(
			resolveSiteJurisdiction("poly-us-test.cognidao.org:443", TEST_PAIRS),
		).toBe("us");
		expect(
			resolveSiteJurisdiction("poly-us-preview.cognidao.org", PREVIEW_PAIRS),
		).toBe("us");
		expect(resolveSiteJurisdiction("poly.cognidao.org", PROD_PAIRS)).toBe(
			"global",
		);
		expect(resolveSiteJurisdiction("poly-us.cognidao.org", EMPTY_PAIRS)).toBe(
			"global",
		);
		expect(resolveSiteJurisdiction("us.custom.example", CUSTOM_PAIRS)).toBe(
			"us",
		);
		expect(
			resolveRequestHostname("0.0.0.0:3200", "poly-us-test.cognidao.org", {
				allowedHosts: getAllowedGeoHosts(TEST_PAIRS),
			}),
		).toBe("poly-us-test.cognidao.org");
		expect(
			resolveRequestHostname("0.0.0.0:3200", "evil.example", {
				allowedHosts: getAllowedGeoHosts(TEST_PAIRS),
			}),
		).toBe("0.0.0.0");
		expect(
			resolveRequestHostname("0.0.0.0:3200", "poly-us-test.cognidao.org", {
				allowedHosts: getAllowedGeoHosts(EMPTY_PAIRS),
			}),
		).toBe("0.0.0.0");
		expect(
			resolveRequestHostname("poly.cognidao.org", "poly-us-test.cognidao.org", {
				allowedHosts: getAllowedGeoHosts(PROD_PAIRS),
			}),
		).toBe("poly.cognidao.org");
		expect(
			resolveRequestHostname("poly-test.cognidao.org", "evil.example", {
				allowedHosts: getAllowedGeoHosts(TEST_PAIRS),
			}),
		).toBe("poly-test.cognidao.org");

		expect(
			resolveRedirectHost({
				siteHost: "poly.cognidao.org",
				targetJurisdiction: "us",
				aliasHostPairs: PROD_PAIRS,
			}),
		).toBe("poly-us.cognidao.org");
		expect(
			resolveRedirectHost({
				siteHost: "poly-us-test.cognidao.org",
				targetJurisdiction: "global",
				aliasHostPairs: TEST_PAIRS,
			}),
		).toBe("poly-test.cognidao.org");
		expect(
			resolveRedirectHost({
				siteHost: "poly.cognidao.org",
				targetJurisdiction: "us",
				aliasHostPairs: EMPTY_PAIRS,
			}),
		).toBeNull();
		for (const unmapped of [
			"localhost",
			"127.0.0.1",
			"poly-teabcdef.cognidao.org",
			"teabcdef.cognidao.org",
			"evil.example",
			"evil.example.com",
		]) {
			expect(
				resolveRedirectHost({
					siteHost: unmapped,
					targetJurisdiction: "us",
					aliasHostPairs: PROD_PAIRS,
				}),
			).toBeNull();
		}
	});

	it("preserves exact x-poly-* header names (including x-poly-geo-alignment) and restores countryClass 'us'", () => {
		expect(GEO_HEADERS).toEqual({
			siteJurisdiction: "x-poly-site-jurisdiction",
			effectiveJurisdiction: "x-poly-effective-jurisdiction",
			visitorCountry: "x-poly-visitor-country",
			countryClass: "x-poly-country-class",
			alignment: "x-poly-geo-alignment",
		});
		const decision = evaluateGeoDomainAccess({
			siteHost: "poly.cognidao.org",
			aliasHostPairs: PROD_PAIRS,
			countryClass: "us",
			routeClass: "page_read",
			redirectEnabled: false,
		});
		const sanitized = buildPolySanitizedGeoHeaders(
			new Headers({
				"x-poly-country-class": "allowed",
				"x-poly-geo-alignment": "aligned",
				"x-poly-spoofed": "drop-me",
				"x-keep": "ok",
			}),
			decision,
			"US",
		);
		expect(sanitized.get("x-poly-spoofed")).toBeNull();
		expect(sanitized.get("x-keep")).toBe("ok");
		expect(sanitized.get("x-poly-site-jurisdiction")).toBe("global");
		expect(sanitized.get("x-poly-effective-jurisdiction")).toBe("us");
		expect(sanitized.get("x-poly-country-class")).toBe("us");
		expect(sanitized.get("x-poly-geo-alignment")).toBe("misaligned_served");
		expect(sanitized.get("x-poly-visitor-country")).toBe("US");
	});

	it("limits default-on geo redirects to /volatility and /volatility/*", () => {
		for (const eligible of [
			"/volatility",
			"/volatility/live",
			"/volatility/abc/def",
		]) {
			expect(isGeoRedirectEligiblePage(eligible)).toBe(true);
		}
		for (const ineligible of [
			"/",
			"/chat",
			"/dashboard",
			"/volatility-other",
			"/api/v1/public/poly/volatility",
		]) {
			expect(isGeoRedirectEligiblePage(ineligible)).toBe(false);
		}
	});
});

describe("route classification & decision matrix", () => {
	it("enforces unwind safety and public_api precedence over fake agent bearers", () => {
		expect(
			classifyGeoRoute({
				pathname: "/api/v1/poly/wallet/auto-wrap/consent",
				method: "POST",
				hasAgentBearerSyntax: false,
			}),
		).toBe("trading_open_write");
		expect(
			classifyGeoRoute({
				pathname: "/api/v1/poly/wallet/auto-wrap/consent",
				method: "DELETE",
				hasAgentBearerSyntax: false,
			}),
		).toBe("trading_exit_write");
		expect(
			classifyGeoRoute({
				pathname: "/api/v1/poly/account/algorithms",
				method: "POST",
				hasAgentBearerSyntax: false,
			}),
		).toBe("algorithm_apply_route");
		expect(
			classifyGeoRoute({
				pathname: "/api/v1/poly/account/settlement",
				method: "POST",
				hasAgentBearerSyntax: false,
			}),
		).toBe("algorithm_apply_route");
		expect(
			classifyGeoRoute({
				pathname: "/api/v1/public/poly/volatility",
				method: "GET",
				hasAgentBearerSyntax: true,
			}),
		).toBe("public_api");
		expect(
			classifyGeoRoute({
				pathname: "/api/v1/poly/wallet/status",
				method: "GET",
				hasAgentBearerSyntax: false,
			}),
		).toBe("session_api");
	});

	it("returns 451 on open writes from US/close-only/OFAC/lookup_unavailable and allows close-only exits", () => {
		for (const cc of [
			"us",
			"restricted_full",
			"restricted_close_only",
			"lookup_unavailable",
		] as const) {
			const decision = evaluateGeoDomainAccess({
				siteHost: "poly.cognidao.org",
				aliasHostPairs: PROD_PAIRS,
				countryClass: cc,
				routeClass: "trading_open_write",
				redirectEnabled: true,
			});
			expect(decision.status).toBe(451);
			expect(decision.alignment).toBe("misaligned_blocked");
			expect(decision.action).toBe("block_451");
		}

		// Close-only/US exit writes stay allowed; OFAC exit writes are 451.
		expect(
			evaluateGeoDomainAccess({
				siteHost: "poly.cognidao.org",
				aliasHostPairs: PROD_PAIRS,
				countryClass: "us",
				routeClass: "trading_exit_write",
				redirectEnabled: true,
			}).status,
		).toBe(200);
		expect(
			evaluateGeoDomainAccess({
				siteHost: "poly.cognidao.org",
				aliasHostPairs: PROD_PAIRS,
				countryClass: "restricted_full",
				routeClass: "trading_exit_write",
				redirectEnabled: true,
			}).status,
		).toBe(451);
	});

	it("gates page_read redirects cleanly and records misaligned_served pre-DNS", () => {
		const preDns = evaluateGeoDomainAccess({
			siteHost: "poly.cognidao.org",
			aliasHostPairs: PROD_PAIRS,
			countryClass: "us",
			routeClass: "page_read",
			redirectEnabled: false,
		});
		expect(preDns).toMatchObject({
			status: 200,
			effectiveJurisdiction: "us",
			alignment: "misaligned_served",
			action: "header_us_fallback",
		});

		const postDns = evaluateGeoDomainAccess({
			siteHost: "poly.cognidao.org",
			aliasHostPairs: PROD_PAIRS,
			countryClass: "us",
			routeClass: "page_read",
			redirectEnabled: true,
		});
		expect(postDns).toMatchObject({
			status: 307,
			redirectHost: "poly-us.cognidao.org",
			alignment: "misaligned_blocked",
			action: "redirect_us",
		});

		const usNonUs = evaluateGeoDomainAccess({
			siteHost: "poly-us.cognidao.org",
			aliasHostPairs: PROD_PAIRS,
			countryClass: "allowed",
			routeClass: "page_read",
			redirectEnabled: true,
		});
		expect(usNonUs).toMatchObject({
			status: 307,
			redirectHost: "poly.cognidao.org",
			alignment: "misaligned_blocked",
			action: "redirect_global",
		});

		const publicApiUsOnGlobal = evaluateGeoDomainAccess({
			siteHost: "poly.cognidao.org",
			aliasHostPairs: PROD_PAIRS,
			countryClass: "us",
			routeClass: "public_api",
			redirectEnabled: true,
		});
		expect(publicApiUsOnGlobal).toMatchObject({
			status: 200,
			effectiveJurisdiction: "us",
			alignment: "misaligned_served",
			action: "header_us_fallback",
		});

		for (const path of ["/version", "/readyz", "/livez", "/api/metrics"]) {
			const rc = classifyGeoRoute({
				pathname: path,
				method: "GET",
				hasAgentBearerSyntax: false,
			});
			expect(rc).toBe("infra");
			expect(
				evaluateGeoDomainAccess({
					siteHost: "poly.cognidao.org",
					aliasHostPairs: PROD_PAIRS,
					countryClass: "us",
					routeClass: rc,
					redirectEnabled: true,
				}),
			).toMatchObject({
				status: 200,
				redirectHost: null,
			});
		}

		const qualRc = classifyGeoRoute({
			pathname: "/api/v1/deploy/qualification",
			method: "POST",
			hasAgentBearerSyntax: false,
		});
		expect(qualRc).toBe("public_api");
		expect(
			evaluateGeoDomainAccess({
				siteHost: "poly.cognidao.org",
				aliasHostPairs: PROD_PAIRS,
				countryClass: "us",
				routeClass: qualRc,
				redirectEnabled: true,
			}),
		).toMatchObject({
			status: 200,
			redirectHost: null,
		});
	});

	it("allows algorithm disable unwind for US/close-only, gates non-prod to paper_only, and fails closed on prod/missing/OFAC", () => {
		expect(
			evaluateAlgorithmApplyGeo({
				countryClassHeader: "us",
				action: "disable",
				environment: "production",
			}),
		).toEqual({ allow: true });
		expect(
			evaluateAlgorithmApplyGeo({
				countryClassHeader: "us",
				action: "disable",
				environment: "candidate-a",
			}),
		).toEqual({ allow: true });
		expect(
			evaluateAlgorithmApplyGeo({
				countryClassHeader: "us",
				action: "enable",
				environment: "production",
			}),
		).toEqual({ allow: false, reason: "us" });
		for (const env of ["candidate-a", "preview", "local"] as const) {
			expect(
				evaluateAlgorithmApplyGeo({
					countryClassHeader: "us",
					action: "enable",
					environment: env,
				}),
			).toEqual({ allow: "paper_only", reason: "us" });
			expect(
				evaluateAlgorithmApplyGeo({
					countryClassHeader: "restricted_close_only",
					action: "configure",
					environment: env,
				}),
			).toEqual({ allow: "paper_only", reason: "restricted_close_only" });
			expect(
				evaluateAlgorithmApplyGeo({
					countryClassHeader: null,
					action: "enable",
					environment: env,
				}),
			).toEqual({ allow: "paper_only", reason: "lookup_unavailable" });
			expect(
				evaluateAlgorithmApplyGeo({
					countryClassHeader: "restricted_full",
					action: "disable",
					environment: env,
				}),
			).toEqual({ allow: false, reason: "restricted_full" });
		}
		for (const env of [
			undefined,
			null,
			"",
			"prod",
			"Production",
			"staging",
			"CANDIDATE-A",
		]) {
			expect(
				evaluateAlgorithmApplyGeo({
					countryClassHeader: "us",
					action: "enable",
					environment: env,
				}),
			).toEqual({ allow: false, reason: "us" });
		}
		expect(
			evaluateAlgorithmApplyGeo({
				countryClassHeader: "allowed",
				action: "configure",
				environment: "production",
			}),
		).toEqual({ allow: true });
	});
});

describe("geo-perimeter 0.2.0 adoption invariants (task.1791071427)", () => {
	const evalAt = (
		siteHost: string,
		countryClass: Parameters<typeof evaluateGeoDomainAccess>[0]["countryClass"],
		routeClass: Parameters<typeof evaluateGeoDomainAccess>[0]["routeClass"],
		redirectEnabled = true,
	) =>
		evaluateGeoDomainAccess({
			siteHost,
			aliasHostPairs: PROD_PAIRS,
			countryClass,
			routeClass,
			redirectEnabled,
		});

	it("keeps the exact exit_write and algorithm/agent/session matrix cells", () => {
		expect(
			evalAt("poly.cognidao.org", "us", "trading_exit_write"),
		).toMatchObject({ status: 200, alignment: "aligned", action: "pass" });
		expect(
			evalAt("poly.cognidao.org", "lookup_unavailable", "trading_exit_write"),
		).toMatchObject({ status: 200, alignment: "internal_or_unknown" });
		expect(
			evalAt("poly.cognidao.org", "internal", "trading_open_write"),
		).toMatchObject({ status: 200, alignment: "internal_or_unknown" });
		for (const routeClass of [
			"algorithm_apply_route",
			"agent_api",
			"session_api",
		] as const) {
			expect(evalAt("poly.cognidao.org", "us", routeClass)).toMatchObject({
				status: 200,
				alignment: "internal_or_unknown",
				siteJurisdiction: "global",
				effectiveJurisdiction: "us",
			});
			expect(
				evalAt("poly-us.cognidao.org", "lookup_unavailable", routeClass),
			).toMatchObject({ status: 200, effectiveJurisdiction: "us" });
			// Non-US classes are `global` even on the alias host.
			expect(
				evalAt("poly-us.cognidao.org", "restricted_close_only", routeClass),
			).toMatchObject({
				status: 200,
				siteJurisdiction: "us",
				effectiveJurisdiction: "global",
			});
		}
	});

	it("serves read pages to OFAC visitors (no package 451 for the blocked tier)", () => {
		expect(
			evalAt("poly.cognidao.org", "restricted_full", "page_read"),
		).toMatchObject({ status: 200, alignment: "aligned", action: "pass" });
		expect(
			evalAt("poly.cognidao.org", "restricted_full", "public_api"),
		).toMatchObject({ status: 200, alignment: "aligned" });
		expect(
			evalAt("poly.cognidao.org", "restricted_full", "trading_open_write"),
		).toMatchObject({ status: 451, action: "block_451" });
	});

	it("never redirects from an unpaired host (CLOSED_REDIRECT_HOSTS)", () => {
		for (const host of ["poly-evil.cognidao.org", "10.0.0.5"]) {
			expect(evalAt(host, "us", "page_read")).toMatchObject({
				status: 200,
				redirectHost: null,
				alignment: "misaligned_served",
				action: "header_us_fallback",
				siteJurisdiction: "global",
			});
		}
		// No alias pairing (te* env, or no APP_ALIAS_HOSTS): header fallback, never a redirect.
		expect(
			evaluateGeoDomainAccess({
				siteHost: "poly-teabcdef.cognidao.org",
				aliasHostPairs: createPolyAliasHostPairs({
					baseUrl: "https://poly-teabcdef.cognidao.org",
					aliasHosts: undefined,
				}),
				countryClass: "us",
				routeClass: "page_read",
				redirectEnabled: true,
			}),
		).toMatchObject({
			status: 200,
			redirectHost: null,
			action: "header_us_fallback",
		});
	});

	it("keeps Poly class tokens in x-poly-country-class and the decision (CLASS_IDENTITY)", () => {
		for (const countryClass of [
			"restricted_close_only",
			"restricted_full",
			"frontend_only",
			"lookup_unavailable",
		] as const) {
			const decision = evalAt("poly.cognidao.org", countryClass, "page_read");
			expect(decision.countryClass).toBe(countryClass);
			const sanitized = buildPolySanitizedGeoHeaders(
				new Headers({ "x-poly-country-class": "allowed" }),
				decision,
				null,
			);
			expect(sanitized.get("x-poly-country-class")).toBe(countryClass);
			expect(sanitized.get("x-poly-country-tier")).toBeNull();
		}
		const blocked = evalAt(
			"poly.cognidao.org",
			"restricted_close_only",
			"trading_open_write",
		);
		expect(blocked).toMatchObject({
			status: 451,
			countryClass: "restricted_close_only",
		});
		expect(
			evaluateAlgorithmApplyGeo({
				countryClassHeader: buildPolySanitizedGeoHeaders(
					new Headers(),
					evalAt(
						"poly.cognidao.org",
						"restricted_close_only",
						"algorithm_apply_route",
					),
					"GB",
				).get(GEO_HEADERS.countryClass),
				action: "configure",
				environment: "production",
			}),
		).toEqual({ allow: false, reason: "restricted_close_only" });
	});

	it("maps 0.2.0 tiers back to Poly classes, including local frontend_only", () => {
		expect(classifyCountryCode("US")).toBe("us");
		expect(classifyCountryCode("IR")).toBe("restricted_full");
		expect(classifyCountryCode("GB")).toBe("restricted_close_only");
		expect(classifyCountryCode("JP")).toBe("frontend_only");
		expect(classifyCountryCode("FI")).toBe("allowed");
		expect(classifyCountryCode(null)).toBe("internal");
		expect(classifyCountryCode(null, "lookup_unavailable")).toBe(
			"lookup_unavailable",
		);
	});

	it("wires the real geoip-country lookup into the default resolver (dual check)", () => {
		expect(defaultGeoCountryLookup).toBeTypeOf("function");
		expect(
			resolveVisitorCountry(new Headers({ "x-real-ip": "8.8.8.8" }), {
				trustCloudflareHeaders: false,
			}),
		).toMatchObject({
			country: "US",
			countryClass: "us",
			source: "geoip",
			geoipCountry: "US",
		});
	});
});

describe("IP normalization, header trust, and geoip-country self-test", () => {
	it("unwraps canonical and non-canonical IPv4-mapped IPv6 and rejects private/CGNAT/loopback addresses", () => {
		expect(normalizeIp("::ffff:10.0.0.1")).toBe("10.0.0.1");
		expect(normalizeIp("::ffff:0a00:0001")).toBe("10.0.0.1");
		expect(normalizeIp("0::ffff:172.64.1.1")).toBe("172.64.1.1");
		expect(normalizeIp("0:0::ffff:172.64.1.1")).toBe("172.64.1.1");
		expect(normalizeIp("::0:0:ffff:172.64.1.1")).toBe("172.64.1.1");
		expect(normalizeIp("0::ffff:ac40:0101")).toBe("172.64.1.1");
		expect(isPublicIp("::ffff:10.0.0.1")).toBeNull();
		expect(isPublicIp("100.64.1.2")).toBeNull();
		expect(isPublicIp("0.1.2.3")).toBeNull();
		expect(isPublicIp("127.0.0.1")).toBeNull();
		expect(isPublicIp("8.8.8.8")).toBe("8.8.8.8");
		expect(parseCfCountryHeader("XX")).toBeNull();
		expect(parseCfCountryHeader("T1")).toBeNull();
		expect(parseCfCountryHeader("us")).toBe("US");
	});

	it("matches official Cloudflare IPv4/IPv6 CIDRs with exact ±1 boundaries and RFC 4291 dotted-tail IPv6", () => {
		expect(isCloudflarePeerIp("172.64.0.0")).toBe(true);
		expect(isCloudflarePeerIp("172.71.255.255")).toBe(true);
		expect(isCloudflarePeerIp("172.63.255.255")).toBe(false);
		expect(isCloudflarePeerIp("172.72.0.0")).toBe(false);
		expect(isCloudflarePeerIp("104.16.0.1")).toBe(true);
		expect(isCloudflarePeerIp("104.24.0.1")).toBe(true);
		expect(isCloudflarePeerIp("104.28.0.1")).toBe(false);
		expect(isCloudflarePeerIp("::ffff:172.64.1.1")).toBe(true);
		expect(isCloudflarePeerIp("0::ffff:172.64.1.1")).toBe(true);
		expect(isCloudflarePeerIp("2606:4700::1")).toBe(true);
		expect(isCloudflarePeerIp("2606:4701::1")).toBe(false);
		// @cogni/geo-perimeter/server parses RFC 4291 dotted-tail IPv6 literals.
		expect(isCloudflarePeerIp("2606:4700::172.64.1.1")).toBe(true);
		expect(isCloudflarePeerIp("2606:4701::172.64.1.1")).toBe(false);
		expect(isCloudflarePeerIp("8.8.8.8")).toBe(false);
		expect(isCloudflarePeerIp("187.40.63.53")).toBe(false);
		expect(isCloudflarePeerIp("10.0.0.1")).toBe(false);
		expect(isCloudflarePeerIp(null)).toBe(false);
	});

	it("gates CF-* headers behind trustCloudflareHeaders AND verified dual-header Cloudflare peer CIDRs", () => {
		// Non-CF peer (Hetzner FI) MUST ignore CF-* headers even when trustCloudflareHeaders=true.
		const spoofedDirect = new Headers({
			"cf-connecting-ip": "1.1.1.1",
			"cf-ipcountry": "IR",
			"x-forwarded-for": "8.8.8.8, 95.216.46.103, 10.0.0.5",
		});
		expect(
			extractPublicClientIp(spoofedDirect, { trustCloudflareHeaders: false }),
		).toBe("95.216.46.103");
		expect(
			extractPublicClientIp(spoofedDirect, { trustCloudflareHeaders: true }),
		).toBe("95.216.46.103");
		expect(
			resolveVisitorCountry(spoofedDirect, {
				trustCloudflareHeaders: true,
				lookupFn: () => "FI",
			}),
		).toMatchObject({
			country: "FI",
			countryClass: "allowed",
			source: "geoip",
			mismatch: false,
		});

		// Dual-header disagreement: forged CF X-Real-IP + real non-CF rightmost XFF -> reject CF trust & return non-CF IP.
		const splitHeaders = new Headers({
			"x-real-ip": "172.64.1.1",
			"x-forwarded-for": "172.64.1.1, 187.40.63.53",
			"cf-connecting-ip": "8.8.8.8",
			"cf-ipcountry": "US",
		});
		expect(
			extractPublicClientIp(splitHeaders, { trustCloudflareHeaders: true }),
		).toBe("187.40.63.53");
		expect(
			resolveVisitorCountry(splitHeaders, {
				trustCloudflareHeaders: true,
				lookupFn: defaultGeoCountryLookup,
			}),
		).toMatchObject({
			country: "FI",
			countryClass: "allowed",
			source: "geoip",
			mismatch: false,
		});

		// Verified CF IPv4 peer: MaxMind FI beats stale CF DE (using real 187.40.63.53 lookup).
		const cfStaleDe = new Headers({
			"x-real-ip": "172.64.1.1",
			"x-forwarded-for": "187.40.63.53, 172.64.1.1",
			"cf-connecting-ip": "187.40.63.53",
			"cf-ipcountry": "DE",
		});
		expect(
			extractPublicClientIp(cfStaleDe, { trustCloudflareHeaders: true }),
		).toBe("187.40.63.53");
		expect(
			resolveVisitorCountry(cfStaleDe, {
				trustCloudflareHeaders: true,
				lookupFn: defaultGeoCountryLookup,
			}),
		).toMatchObject({
			country: "FI",
			countryClass: "allowed",
			source: "geoip_cf_conflict",
			mismatch: true,
			geoipCountry: "FI",
			cfCountry: "DE",
		});

		// Verified CF IPv6 peer: OFAC restricted_full cfCountry (IR) overrides MaxMind FI.
		const cfOfac = new Headers({
			"x-real-ip": "2606:4700::1",
			"cf-connecting-ip": "187.40.63.53",
			"cf-ipcountry": "IR",
		});
		expect(
			resolveVisitorCountry(cfOfac, {
				trustCloudflareHeaders: true,
				lookupFn: () => "FI",
			}),
		).toMatchObject({
			country: "IR",
			countryClass: "restricted_full",
			source: "geoip_cf_conflict",
			mismatch: true,
			geoipCountry: "FI",
			cfCountry: "IR",
		});

		// Verified CF peer with missing/private cf-connecting-ip: NEVER geolocates CF edge (US) or returns internal.
		const cfMissingIpWithCountry = new Headers({
			"x-real-ip": "172.64.1.1",
			"cf-connecting-ip": "10.0.0.2",
			"cf-ipcountry": "FI",
		});
		expect(
			resolveVisitorCountry(cfMissingIpWithCountry, {
				trustCloudflareHeaders: true,
				lookupFn: defaultGeoCountryLookup,
			}),
		).toMatchObject({
			country: "FI",
			countryClass: "allowed",
			source: "cf_header",
			mismatch: false,
		});
		const cfMissingIpAndCountry = new Headers({
			"x-real-ip": "172.64.1.1",
		});
		expect(
			resolveVisitorCountry(cfMissingIpAndCountry, {
				trustCloudflareHeaders: true,
				lookupFn: defaultGeoCountryLookup,
			}),
		).toMatchObject({
			country: null,
			countryClass: "lookup_unavailable",
			source: "none",
			mismatch: false,
		});

		// Verified CF peer with cf_header fallback when MaxMind returns null (1.1.1.1).
		const cfFallback = new Headers({
			"x-real-ip": "104.16.1.1",
			"cf-connecting-ip": "1.1.1.1",
			"cf-ipcountry": "FI",
		});
		expect(
			resolveVisitorCountry(cfFallback, {
				trustCloudflareHeaders: true,
				lookupFn: () => null,
			}),
		).toMatchObject({
			country: "FI",
			countryClass: "allowed",
			source: "cf_header",
			mismatch: false,
		});
		// Default-on CF trust when options are omitted.
		expect(
			resolveVisitorCountry(cfFallback, {
				lookupFn: () => null,
			}),
		).toMatchObject({
			country: "FI",
			countryClass: "allowed",
			source: "cf_header",
			mismatch: false,
		});
		expect(pickStrictestCountry("CA", "IR")).toBe("IR");
	});

	it("passes real geoip-country self-test (8.8.8.8 -> US) and separates lookup_unavailable", () => {
		const selfTest = runGeoIpSelfTest();
		expect(selfTest.ok).toBe(true);
		expect(selfTest.sampleCountry).toBe("US");

		const unavailable = resolveVisitorCountry(
			new Headers({ "x-real-ip": "8.8.8.8" }),
			{
				trustCloudflareHeaders: false,
				lookupFn: () => null,
			},
		);
		expect(unavailable.countryClass).toBe("lookup_unavailable");
	});
});

describe("buildJurisdictionVenueLinks strict origin validation", () => {
	it("never copies .com slugs to .us and rejects lookalike/userinfo URLs", () => {
		const usFallback = buildJurisdictionVenueLinks({
			jurisdiction: "us",
			eventSlug: "nba-okc-min",
			marketSlug: "spread",
			polymarketUrl: "https://polymarket.com/event/nba-okc-min/spread",
			polymarketUsUrl: "https://polymarket.us.evil.com/event/fake",
			kalshiUrl: "https://kalshi.com@evil.com/markets/kxnbagame",
		});
		expect(usFallback).toEqual({
			polymarketLabel: "Polymarket US",
			polymarketUrl: "https://polymarket.us",
			polymarketIsExact: false,
			kalshiUrl: "https://kalshi.com",
			kalshiIsExact: false,
		});

		const usExact = buildJurisdictionVenueLinks({
			jurisdiction: "us",
			eventSlug: "nba-okc-min",
			polymarketUsUrl: "https://polymarket.us/market/nba-okc-min",
			kalshiUrl: "https://kalshi.com/markets/kxnbagame",
		});
		expect(usExact).toEqual({
			polymarketLabel: "Polymarket US",
			polymarketUrl: "https://polymarket.us/market/nba-okc-min",
			polymarketIsExact: true,
			kalshiUrl: "https://kalshi.com/markets/kxnbagame",
			kalshiIsExact: true,
		});

		const global = buildJurisdictionVenueLinks({
			jurisdiction: "global",
			eventSlug: "nba-okc-min",
			marketSlug: "spread",
		});
		expect(global.polymarketLabel).toBe("Polymarket");
		expect(global.polymarketUrl).toBe(
			"https://polymarket.com/event/nba-okc-min/spread",
		);
	});
});
