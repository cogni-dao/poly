// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/geo/visitor-geo`
 * Purpose: Server-only visitor IP normalization and country resolution using
 *   self-hosted OSS `geoip-country` (8.7 MB unpacked) with opt-in Cloudflare
 *   header trust and a lazy startup self-test (`8.8.8.8 -> "US"`).
 * Scope: Server-only (Node.js runtime). Never imports into client bundles.
 * Invariants:
 *   - NO_RAW_IP_LOGS: callers never log raw IPs returned by extractPublicClientIp.
 *   - NO_FS_WATCHER: never invokes geoip-country's startWatchingDataUpdate().
 *   - TRUST_GATE: CF-Connecting-IP and CF-IPCountry are ignored unless
 *     `trustCloudflareHeaders === true`.
 * Side-effects: lazy binary DB load by `geoip-country` (once per process).
 * Links: https://poly.cognidao.org/knowledge/polymarket-two-geo-boundaries,
 *   work/items/task.1791071341
 * @public
 */

import { isIP } from "node:net";
import geoip from "geoip-country";
import {
	type CountryClass,
	classifyCountryCode,
	pickStrictestCountry,
} from "./jurisdiction-policy";

export type GeoCountryLookupFn = (ip: string) => string | null;

const ISO2_RE = /^[A-Z]{2}$/;
const IGNORED_CF_COUNTRY_CODES = new Set(["XX", "T1"]);

/**
 * Normalize an IP literal: trim whitespace, strip IPv6 brackets, and unwrap
 * dotted or hex IPv4-mapped IPv6 (`::ffff:10.0.0.1`, `::ffff:0a00:0001`).
 */
export function normalizeIp(raw: string | null | undefined): string | null {
	if (!raw) return null;
	let ip = raw.trim();
	if (!ip) return null;
	if (ip.startsWith("[") && ip.endsWith("]")) {
		ip = ip.slice(1, -1).trim();
	}
	const lower = ip.toLowerCase();
	// Dotted IPv4-mapped IPv6 (e.g. ::ffff:10.0.0.1 or 0:0:0:0:0:ffff:10.0.0.1)
	const dottedMapped =
		lower.match(/^(?:0+:){0,5}ffff:(\d+\.\d+\.\d+\.\d+)$/) ??
		lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
	if (dottedMapped?.[1] && isIP(dottedMapped[1]) === 4) {
		return dottedMapped[1];
	}
	// Hex IPv4-mapped IPv6 (e.g. ::ffff:0a00:0001)
	const hexMapped = lower.match(
		/^(?:(?:0+:){5}|::)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/,
	);
	if (hexMapped?.[1] && hexMapped[2]) {
		const hi = Number.parseInt(hexMapped[1], 16);
		const lo = Number.parseInt(hexMapped[2], 16);
		return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
	}
	return isIP(ip) !== 0 ? lower : null;
}

function isPrivateOrNonPublicIpv4(ip: string): boolean {
	const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
	if (
		parts.length !== 4 ||
		parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)
	) {
		return true;
	}
	const [a, b] = parts as [number, number, number, number];
	if (a === 0) return true; // 0.0.0.0/8
	if (a === 10) return true; // RFC1918
	if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
	if (a === 127) return true; // Loopback
	if (a === 169 && b === 254) return true; // Link-local
	if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
	if (a === 192 && b === 168) return true; // RFC1918
	if (a >= 224) return true; // Multicast / reserved
	return false;
}

function isPrivateOrNonPublicIpv6(ip: string): boolean {
	const lower = ip.toLowerCase();
	if (lower === "::" || lower === "::1") return true;
	if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // ULA fc00::/7
	if (
		lower.startsWith("fe8") ||
		lower.startsWith("fe9") ||
		lower.startsWith("fea") ||
		lower.startsWith("feb")
	) {
		return true; // Link-local fe80::/10
	}
	if (lower.startsWith("ff")) return true; // Multicast
	return false;
}

export function isPublicIp(raw: string | null | undefined): string | null {
	const ip = normalizeIp(raw);
	if (!ip) return null;
	const family = isIP(ip);
	if (family === 4) {
		return isPrivateOrNonPublicIpv4(ip) ? null : ip;
	}
	if (family === 6) {
		return isPrivateOrNonPublicIpv6(ip) ? null : ip;
	}
	return null;
}

/**
 * Extract the client's public IP from request headers:
 *   1. `cf-connecting-ip` ONLY when `trustCloudflareHeaders === true`.
 *   2. `x-real-ip` (set by ingress/Caddy from TCP remote host).
 *   3. `x-forwarded-for` scanned RIGHT-TO-LEFT for the first public IP.
 */
export function extractPublicClientIp(
	headers: Pick<Headers, "get">,
	options: { readonly trustCloudflareHeaders: boolean },
): string | null {
	if (options.trustCloudflareHeaders) {
		const cfIp = isPublicIp(headers.get("cf-connecting-ip"));
		if (cfIp) return cfIp;
	}
	const realIp = isPublicIp(headers.get("x-real-ip"));
	if (realIp) return realIp;

	const xff = headers.get("x-forwarded-for");
	if (xff) {
		const parts = xff.split(",");
		for (let i = parts.length - 1; i >= 0; i -= 1) {
			const candidate = isPublicIp(parts[i]);
			if (candidate) return candidate;
		}
	}
	return null;
}

export function parseCfCountryHeader(raw: string | null): string | null {
	if (!raw) return null;
	const code = raw.trim().toUpperCase();
	if (!ISO2_RE.test(code)) return null;
	if (IGNORED_CF_COUNTRY_CODES.has(code)) return null;
	return code;
}

export const defaultGeoCountryLookup: GeoCountryLookupFn = (ip: string) => {
	const hit = geoip.lookup(ip);
	const code = hit?.country?.trim().toUpperCase();
	if (!code || !ISO2_RE.test(code)) return null;
	return code;
};

export interface GeoIpSelfTestResult {
	readonly ok: boolean;
	readonly sampleCountry: string | null;
	readonly error?: string;
}

let cachedSelfTest: GeoIpSelfTestResult | null = null;

/**
 * Verify that `geoip-country` loaded its binary `.dat` files and resolves
 * `8.8.8.8` -> `"US"`. Cached lazily per process. Never throws.
 */
export function runGeoIpSelfTest(
	lookupFn: GeoCountryLookupFn = defaultGeoCountryLookup,
): GeoIpSelfTestResult {
	if (lookupFn === defaultGeoCountryLookup && cachedSelfTest !== null) {
		return cachedSelfTest;
	}
	let result: GeoIpSelfTestResult;
	try {
		const sampleCountry = lookupFn("8.8.8.8");
		result = {
			ok: sampleCountry === "US",
			sampleCountry,
			...(sampleCountry === "US" ? {} : { error: "unexpected_sample_country" }),
		};
	} catch (error) {
		result = {
			ok: false,
			sampleCountry: null,
			error: error instanceof Error ? error.name : "geoip_load_error",
		};
	}
	if (lookupFn === defaultGeoCountryLookup) {
		cachedSelfTest = result;
	}
	return result;
}

export function _resetGeoIpSelfTestCacheForTest(): void {
	cachedSelfTest = null;
}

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

export function resolveVisitorCountry(
	headers: Pick<Headers, "get">,
	options: {
		readonly trustCloudflareHeaders: boolean;
		readonly lookupFn?: GeoCountryLookupFn;
	},
): VisitorGeoResolution {
	const lookupFn = options.lookupFn ?? defaultGeoCountryLookup;
	const ip = extractPublicClientIp(headers, {
		trustCloudflareHeaders: options.trustCloudflareHeaders,
	});
	const cfCountry = options.trustCloudflareHeaders
		? parseCfCountryHeader(headers.get("cf-ipcountry"))
		: null;

	if (!ip) {
		return {
			country: null,
			countryClass: "internal",
			source: "none",
			mismatch: false,
			geoipCountry: null,
			cfCountry: null,
		};
	}

	let geoipCountry: string | null = null;
	let lookupFailed = false;
	try {
		const raw = lookupFn(ip);
		geoipCountry =
			raw && ISO2_RE.test(raw.toUpperCase()) ? raw.toUpperCase() : null;
	} catch {
		lookupFailed = true;
	}

	if (geoipCountry && cfCountry && geoipCountry !== cfCountry) {
		const winner = pickStrictestCountry(geoipCountry, cfCountry);
		return {
			country: winner,
			countryClass: classifyCountryCode(winner),
			source: "geoip_cf_conflict",
			mismatch: true,
			geoipCountry,
			cfCountry,
		};
	}

	if (geoipCountry) {
		return {
			country: geoipCountry,
			countryClass: classifyCountryCode(geoipCountry),
			source: "geoip",
			mismatch: false,
			geoipCountry,
			cfCountry,
		};
	}

	if (cfCountry) {
		return {
			country: cfCountry,
			countryClass: classifyCountryCode(cfCountry),
			source: "cf_header",
			mismatch: false,
			geoipCountry: null,
			cfCountry,
		};
	}

	return {
		country: null,
		countryClass: "lookup_unavailable",
		source: lookupFailed ? "error" : "none",
		mismatch: false,
		geoipCountry: null,
		cfCountry: null,
	};
}
