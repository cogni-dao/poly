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
 *     `trustCloudflareHeaders === true` AND every present public peer header
 *     (`x-real-ip` and rightmost public `x-forwarded-for`) matches Cloudflare's
 *     official published CIDRs (fetched 2026-12-26). Monitor spikes in
 *     `poly.geo.domain_access` `alignment: "misaligned_served"` for CIDR drift.
 *   - NO_CF_EDGE_FALLBACK: verified CF peers with missing/non-public
 *     `cf-connecting-ip` never geolocate Cloudflare's edge IP and never return
 *     `countryClass: "internal"`.
 * Side-effects: lazy binary DB load by `geoip-country` (once per process).
 * Links: https://poly.cognidao.org/knowledge/polymarket-two-geo-boundaries,
 *   work/items/task.1791071341
 * @public
 */

import { isIP } from "node:net";
import geoip from "geoip-country";
import { type CountryClass, classifyCountryCode } from "./jurisdiction-policy";

export type GeoCountryLookupFn = (ip: string) => string | null;

const ISO2_RE = /^[A-Z]{2}$/;
const IGNORED_CF_COUNTRY_CODES = new Set(["XX", "T1"]);
const HEXTET_RE = /^[0-9a-f]{1,4}$/;

/**
 * Official Cloudflare IPv4 & IPv6 proxy egress CIDRs (fetched 2026-12-26 from
 * https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6).
 * Fails closed to non-CF if Cloudflare adds a new range; monitor spikes in
 * `poly.geo.domain_access` `alignment: "misaligned_served"` for CIDR drift.
 */
const CLOUDFLARE_IPV4_CIDRS = [
	"173.245.48.0/20",
	"103.21.244.0/22",
	"103.22.200.0/22",
	"103.31.4.0/22",
	"141.101.64.0/18",
	"108.162.192.0/18",
	"190.93.240.0/20",
	"188.114.96.0/20",
	"197.234.240.0/22",
	"198.41.128.0/17",
	"162.158.0.0/15",
	"104.16.0.0/13",
	"104.24.0.0/14",
	"172.64.0.0/13",
	"131.0.72.0/22",
] as const;

const CLOUDFLARE_IPV6_CIDRS = [
	"2400:cb00::/32",
	"2606:4700::/32",
	"2803:f800::/32",
	"2405:b500::/32",
	"2405:8100::/32",
	"2a06:98c0::/29",
	"2c0f:f248::/32",
] as const;

function ipv4ToUint32(ip: string): number | null {
	if (isIP(ip) !== 4) return null;
	const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
	if (
		parts.length !== 4 ||
		parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
	) {
		return null;
	}
	const [a, b, c, d] = parts as [number, number, number, number];
	return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

/**
 * Expand a pure hex IPv6 literal (no embedded dotted IPv4) into 8 numeric
 * 16-bit hextets. Returns null for malformed literals or embedded IPv4 forms.
 */
function expandIpv6Hextets(ip: string): number[] | null {
	if (ip.includes(".")) return null;
	const parts = ip.split("::");
	if (parts.length > 2) return null;
	if (parts.length === 2) {
		const leftRaw = parts[0] ?? "";
		const rightRaw = parts[1] ?? "";
		const left = leftRaw ? leftRaw.split(":") : [];
		const right = rightRaw ? rightRaw.split(":") : [];
		const missing = 8 - (left.length + right.length);
		if (missing < 1) return null;
		const full = [...left, ...Array<string>(missing).fill("0"), ...right];
		if (full.length !== 8 || full.some((g) => !HEXTET_RE.test(g))) return null;
		return full.map((g) => Number.parseInt(g, 16));
	}
	const groups = ip.split(":");
	if (groups.length !== 8 || groups.some((g) => !HEXTET_RE.test(g))) {
		return null;
	}
	return groups.map((g) => Number.parseInt(g, 16));
}

function ipv6ToBigInt(ip: string): bigint | null {
	const hextets = expandIpv6Hextets(ip.toLowerCase());
	if (!hextets) return null;
	let value = 0n;
	for (const h of hextets) {
		value = (value << 16n) | BigInt(h);
	}
	return value;
}

const PARSED_CF_V4: readonly {
	readonly network: number;
	readonly mask: number;
}[] = CLOUDFLARE_IPV4_CIDRS.map((cidr) => {
	const [addr = "", prefixRaw = ""] = cidr.split("/");
	const prefix = Number.parseInt(prefixRaw, 10);
	const ipNum = ipv4ToUint32(addr);
	if (
		ipNum === null ||
		!Number.isInteger(prefix) ||
		prefix < 0 ||
		prefix > 32
	) {
		throw new Error(`invalid_cf_ipv4_cidr:${cidr}`);
	}
	const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
	return { network: (ipNum & mask) >>> 0, mask };
});

const PARSED_CF_V6: readonly {
	readonly network: bigint;
	readonly mask: bigint;
}[] = CLOUDFLARE_IPV6_CIDRS.map((cidr) => {
	const [addr = "", prefixRaw = ""] = cidr.split("/");
	const prefix = Number.parseInt(prefixRaw, 10);
	const ipNum = ipv6ToBigInt(addr);
	if (
		ipNum === null ||
		!Number.isInteger(prefix) ||
		prefix < 0 ||
		prefix > 128
	) {
		throw new Error(`invalid_cf_ipv6_cidr:${cidr}`);
	}
	const mask =
		prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix);
	return { network: ipNum & mask, mask };
});

/**
 * Normalize an IP literal: trim whitespace, strip IPv6 brackets, and unwrap
 * canonical and non-canonical dotted/hex IPv4-mapped IPv6
 * (`::ffff:10.0.0.1`, `0:0::ffff:172.64.1.1`, `0::ffff:ac40:0101`).
 */
export function normalizeIp(raw: string | null | undefined): string | null {
	if (!raw) return null;
	let ip = raw.trim();
	if (!ip) return null;
	if (ip.startsWith("[") && ip.endsWith("]")) {
		ip = ip.slice(1, -1).trim();
	}
	const lower = ip.toLowerCase();
	const family = isIP(lower);
	if (family === 4) return lower;
	if (family !== 6) return null;

	// Dotted IPv4-mapped IPv6: validate pure IPv6 prefix expands to 5 zeros + ffff.
	const lastColon = lower.lastIndexOf(":");
	const tail = lastColon !== -1 ? lower.slice(lastColon + 1) : "";
	if (isIP(tail) === 4) {
		const prefixPart = lower.slice(0, lastColon);
		const probe = prefixPart.endsWith(":")
			? `${prefixPart}0:0`
			: `${prefixPart}:0:0`;
		const hextets = expandIpv6Hextets(probe);
		if (
			hextets &&
			hextets[0] === 0 &&
			hextets[1] === 0 &&
			hextets[2] === 0 &&
			hextets[3] === 0 &&
			hextets[4] === 0 &&
			hextets[5] === 0xffff
		) {
			return tail;
		}
		return lower;
	}

	// Hex IPv4-mapped IPv6 (e.g. ::ffff:0a00:0001 or 0::ffff:ac40:0101).
	const hextets = expandIpv6Hextets(lower);
	if (
		hextets &&
		hextets[0] === 0 &&
		hextets[1] === 0 &&
		hextets[2] === 0 &&
		hextets[3] === 0 &&
		hextets[4] === 0 &&
		hextets[5] === 0xffff
	) {
		const hi = hextets[6] as number;
		const lo = hextets[7] as number;
		return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
	}
	return lower;
}

/** Return true iff `raw` normalizes to an address inside Cloudflare's published CIDRs. */
export function isCloudflarePeerIp(raw: string | null | undefined): boolean {
	const ip = normalizeIp(raw);
	if (!ip) return false;
	const family = isIP(ip);
	if (family === 4) {
		const num = ipv4ToUint32(ip);
		if (num === null) return false;
		return PARSED_CF_V4.some(
			({ network, mask }) => (num & mask) >>> 0 === network,
		);
	}
	if (family === 6) {
		const num = ipv6ToBigInt(ip);
		if (num === null) return false;
		return PARSED_CF_V6.some(({ network, mask }) => (num & mask) === network);
	}
	return false;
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

function extractRightmostPublicXff(
	headers: Pick<Headers, "get">,
): string | null {
	const xff = headers.get("x-forwarded-for");
	if (!xff) return null;
	const parts = xff.split(",");
	for (let i = parts.length - 1; i >= 0; i -= 1) {
		const candidate = isPublicIp(parts[i]);
		if (candidate) return candidate;
	}
	return null;
}

function extractClientIpWithTrust(
	headers: Pick<Headers, "get">,
	options: { readonly trustCloudflareHeaders: boolean },
): { readonly ip: string | null; readonly isCfPeer: boolean } {
	const realIp = isPublicIp(headers.get("x-real-ip"));
	const xffIp = extractRightmostPublicXff(headers);
	if (!options.trustCloudflareHeaders) {
		return { ip: realIp ?? xffIp, isCfPeer: false };
	}

	const realIsCf = realIp !== null && isCloudflarePeerIp(realIp);
	const xffIsCf = xffIp !== null && isCloudflarePeerIp(xffIp);
	const isVerifiedCfPeer =
		(realIp !== null || xffIp !== null) &&
		(realIp === null || realIsCf) &&
		(xffIp === null || xffIsCf);

	if (isVerifiedCfPeer) {
		return { ip: isPublicIp(headers.get("cf-connecting-ip")), isCfPeer: true };
	}

	// Never let a forged CF-range header mask a non-CF peer IP in the sibling header.
	const nonCfIp =
		realIsCf && !xffIsCf
			? xffIp
			: xffIsCf && !realIsCf
				? realIp
				: (realIp ?? xffIp);
	return { ip: nonCfIp, isCfPeer: false };
}

/**
 * Extract the client's public IP from request headers:
 *   1. `cf-connecting-ip` ONLY when `trustCloudflareHeaders === true` AND every
 *      present public peer header (`x-real-ip` and rightmost public
 *      `x-forwarded-for`) belongs to Cloudflare's published CIDRs.
 *   2. Non-CF `x-real-ip` / rightmost public `x-forwarded-for` (preferring any
 *      non-CF peer header if the sibling header claims a CF address).
 */
export function extractPublicClientIp(
	headers: Pick<Headers, "get">,
	options: { readonly trustCloudflareHeaders: boolean },
): string | null {
	return extractClientIpWithTrust(headers, options).ip;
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
	const { ip, isCfPeer } = extractClientIpWithTrust(headers, {
		trustCloudflareHeaders: options.trustCloudflareHeaders,
	});
	const cfCountry = isCfPeer
		? parseCfCountryHeader(headers.get("cf-ipcountry"))
		: null;

	if (!ip) {
		if (isCfPeer) {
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
				source: "none",
				mismatch: false,
				geoipCountry: null,
				cfCountry: null,
			};
		}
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
		// OFAC sanctions fail closed; otherwise self-hosted MaxMind beats stale CF tags.
		const winner =
			classifyCountryCode(cfCountry) === "restricted_full"
				? cfCountry
				: geoipCountry;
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
