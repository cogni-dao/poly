// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	buildJurisdictionVenueLinks,
	CLOSE_ONLY_COUNTRIES,
	classifyCountryCode,
	classifyGeoRoute,
	evaluateAlgorithmApplyGeo,
	evaluateGeoDomainAccess,
	FRONTEND_ONLY_COUNTRIES,
	OFAC_FULL_BLOCK_COUNTRIES,
	pickStrictestCountry,
	RESTRICTED_COUNTRIES,
	resolveRedirectHost,
	resolveRequestHostname,
	resolveSiteJurisdiction,
} from "@/features/geo";
import {
	extractPublicClientIp,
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

describe("host jurisdiction & closed redirect allow-list", () => {
	it("resolves US vs global hostnames and refuses open redirects", () => {
		expect(resolveSiteJurisdiction("poly-us.cognidao.org")).toBe("us");
		expect(resolveSiteJurisdiction("poly-us-test.cognidao.org:443")).toBe("us");
		expect(resolveSiteJurisdiction("poly.cognidao.org")).toBe("global");
		expect(
			resolveSiteJurisdiction("us.custom.example", "us.custom.example"),
		).toBe("us");
		expect(
			resolveRequestHostname("0.0.0.0:3200", "poly-us-test.cognidao.org"),
		).toBe("poly-us-test.cognidao.org");
		expect(
			resolveRequestHostname("poly.cognidao.org", "poly-us-test.cognidao.org"),
		).toBe("poly.cognidao.org");

		expect(
			resolveRedirectHost({
				siteHost: "poly.cognidao.org",
				targetJurisdiction: "us",
			}),
		).toBe("poly-us.cognidao.org");
		expect(
			resolveRedirectHost({
				siteHost: "poly-us-test.cognidao.org",
				targetJurisdiction: "global",
			}),
		).toBe("poly-test.cognidao.org");
		expect(
			resolveRedirectHost({
				siteHost: "evil.example.com",
				targetJurisdiction: "us",
			}),
		).toBeNull();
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
				siteJurisdiction: "global",
				siteHost: "poly.cognidao.org",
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
				siteJurisdiction: "global",
				siteHost: "poly.cognidao.org",
				countryClass: "us",
				routeClass: "trading_exit_write",
				redirectEnabled: true,
			}).status,
		).toBe(200);
		expect(
			evaluateGeoDomainAccess({
				siteJurisdiction: "global",
				siteHost: "poly.cognidao.org",
				countryClass: "restricted_full",
				routeClass: "trading_exit_write",
				redirectEnabled: true,
			}).status,
		).toBe(451);
	});

	it("gates page_read redirects cleanly and records misaligned_served pre-DNS", () => {
		const preDns = evaluateGeoDomainAccess({
			siteJurisdiction: "global",
			siteHost: "poly.cognidao.org",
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
			siteJurisdiction: "global",
			siteHost: "poly.cognidao.org",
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
			siteJurisdiction: "us",
			siteHost: "poly-us.cognidao.org",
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
			siteJurisdiction: "global",
			siteHost: "poly.cognidao.org",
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
	});

	it("allows algorithm disable unwind for US/close-only and fails closed on missing header", () => {
		expect(
			evaluateAlgorithmApplyGeo({
				countryClassHeader: "us",
				action: "disable",
			}),
		).toEqual({ allow: true });
		expect(
			evaluateAlgorithmApplyGeo({ countryClassHeader: "us", action: "enable" }),
		).toEqual({ allow: false, reason: "us" });
		expect(
			evaluateAlgorithmApplyGeo({
				countryClassHeader: "restricted_full",
				action: "disable",
			}),
		).toEqual({ allow: false, reason: "restricted_full" });
		expect(
			evaluateAlgorithmApplyGeo({ countryClassHeader: null, action: "enable" }),
		).toEqual({ allow: false, reason: "lookup_unavailable" });
		expect(
			evaluateAlgorithmApplyGeo({
				countryClassHeader: "allowed",
				action: "configure",
			}),
		).toEqual({ allow: true });
	});
});

describe("IP normalization, header trust, and geoip-country self-test", () => {
	it("unwraps IPv4-mapped IPv6 and rejects private/CGNAT/loopback addresses", () => {
		expect(normalizeIp("::ffff:10.0.0.1")).toBe("10.0.0.1");
		expect(normalizeIp("::ffff:0a00:0001")).toBe("10.0.0.1");
		expect(isPublicIp("::ffff:10.0.0.1")).toBeNull();
		expect(isPublicIp("100.64.1.2")).toBeNull();
		expect(isPublicIp("0.1.2.3")).toBeNull();
		expect(isPublicIp("127.0.0.1")).toBeNull();
		expect(isPublicIp("8.8.8.8")).toBe("8.8.8.8");
		expect(parseCfCountryHeader("XX")).toBeNull();
		expect(parseCfCountryHeader("T1")).toBeNull();
		expect(parseCfCountryHeader("us")).toBe("US");
	});

	it("scans XFF right-to-left and gates CF-* headers behind trustCloudflareHeaders", () => {
		const spoofed = new Headers({
			"cf-connecting-ip": "1.1.1.1",
			"cf-ipcountry": "IR",
			"x-forwarded-for": "8.8.8.8, 95.216.46.103, 10.0.0.5",
		});
		expect(
			extractPublicClientIp(spoofed, { trustCloudflareHeaders: false }),
		).toBe("95.216.46.103");
		expect(
			extractPublicClientIp(spoofed, { trustCloudflareHeaders: true }),
		).toBe("1.1.1.1");

		const untrusted = resolveVisitorCountry(spoofed, {
			trustCloudflareHeaders: false,
			lookupFn: () => "FI",
		});
		expect(untrusted).toMatchObject({
			country: "FI",
			countryClass: "allowed",
			mismatch: false,
		});

		const trustedConflict = resolveVisitorCountry(spoofed, {
			trustCloudflareHeaders: true,
			lookupFn: () => "FI",
		});
		expect(trustedConflict).toMatchObject({
			country: "IR",
			countryClass: "restricted_full",
			source: "geoip_cf_conflict",
			mismatch: true,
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
