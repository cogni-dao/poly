// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@/proxy`
 * Purpose: Next.js 16 proxy (formerly middleware) for route protection.
 * Scope: Root-level proxy. Enforces session auth on /api/v1/* routes and page-level routing (redirect unauthenticated users away from app routes, redirect authenticated users from landing to /chat). Does not handle public infrastructure endpoints (e.g., /api/metrics, /api/health).
 * Invariants: /api/v1/public/* accessible without auth; /api/v1/* with cogni_ag_sk_v1_ bearer
 *   passes through (route handler validates token); a revocable-key bearer (`cogni_ag_sk_v2_`) passes
 *   only when its shape and checksum hold (else 401 `bad_key_format` here before any DB read);
 *   other /api/v1/* require session. Single authority for auth routing — no client-side redirect logic.
 * Side-effects: none
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/security-auth.md
 * @public
 */

/* eslint-disable boundaries/no-unknown-files */

import { randomUUID } from "node:crypto";
import {
	isRevocableKey,
	isWellFormedRevocableKey,
} from "@cogni/agent-grants/credentials";
import { type NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";

import { authOptions, authSecret } from "@/auth";
import {
	buildPolySanitizedGeoHeaders,
	classifyGeoRoute,
	evaluateGeoDomainAccess,
	GEO_HEADERS,
	type GeoDomainDecision,
	getAllowedGeoHosts,
	getRuntimePolyAliasHostPairs,
	isGeoRedirectEligiblePage,
	resolveRequestHostname,
} from "@/features/geo";
import {
	resolveVisitorCountry,
	runGeoIpSelfTest,
} from "@/features/geo/visitor-geo";
import { getNodeId } from "@/shared/config";
import {
	EVENT_NAMES,
	makeLogger,
	polyGeoDomainAccessTotal,
} from "@/shared/observability";

/** App routes that require authentication — unauthenticated visitors are redirected to /. */
const APP_ROUTES = [
	"/chat",
	"/dashboard",
	"/profile",
	"/credits",
	"/gov",
	"/knowledge",
	"/metrics",
	"/schedules",
	"/setup",
	"/work",
	"/activity",
	"/admin",
];

function isAppRoute(pathname: string): boolean {
	return APP_ROUTES.some(
		(route) => pathname === route || pathname.startsWith(`${route}/`),
	);
}

const SIGNED_AGENT_KEY_PREFIX = "cogni_ag_sk_v1_";

function extractBearerToken(authHeader: string | null): string | null {
	if (!authHeader?.toLowerCase().startsWith("bearer ")) return null;
	const token = authHeader.slice(7).trimStart();
	return token || null;
}

function isPublicApiRoute(pathname: string): boolean {
	// Agent register is the one bootstrap seam left open: register → key →
	// everything else (cognition included) requires that principal.
	//
	// The attestation START leg is the HUMAN bootstrap seam, for the same reason
	// (task.5042): someone signing in with GitHub has no session yet, so requiring
	// one here is a deadlock — it is the request that gets them a session. Safe to
	// expose because the leg reads nothing and returns nothing sensitive: it mints
	// a single-use challenge and hands back a URL built entirely from THIS node's
	// own configured origin and node id. Nothing about who is asking changes it.
	// The signed-in LINK mode of the same route still resolves its session inside
	// the handler, so nothing is weakened for that path.
	return (
		pathname.startsWith("/api/v1/public/") ||
		pathname === "/api/v1/agent/register" ||
		// Purpose-separated JWT is verified by this exact route, never session auth.
		pathname === "/api/v1/deploy/qualification" ||
		pathname === "/api/v1/identity/bindings/import/start"
	);
}

function isAgentApiRoute(pathname: string): boolean {
	// Any /api/v1/* route may accept machine bearer tokens — route handlers
	// do the actual token validation and return 401 for invalid/missing creds.
	return pathname.startsWith("/api/v1/");
}

/**
 * A service assertion is a compact JWT (three base64url segments).
 * The route's identity resolver verifies it against trusted homes in `.cogni/service-links.yaml`.
 */
const SERVICE_ASSERTION_TOKEN =
	/^[A-Za-z0-9_-]{4,2048}\.[A-Za-z0-9_-]{4,2048}\.[A-Za-z0-9_-]{4,512}$/;

/**
 * A revocable-key bearer whose shape or checksum fails (CHECKSUM_BEFORE_DB).
 * Refused at the perimeter before reaching any route handler or DB pool.
 */
function hasMalformedRevocableBearer(req: NextRequest): boolean {
	const token = extractBearerToken(req.headers.get("authorization"));
	return (
		token !== null && isRevocableKey(token) && !isWellFormedRevocableKey(token)
	);
}

function hasAgentBearer(req: NextRequest): boolean {
	const token = extractBearerToken(req.headers.get("authorization"));
	return (
		token !== null &&
		(token.startsWith(SIGNED_AGENT_KEY_PREFIX) ||
			isRevocableKey(token) ||
			SERVICE_ASSERTION_TOKEN.test(token))
	);
}

// Perimeter denials are rejected here, before any route handler runs, so the
// request-scoped logger (wrapRouteHandlerWithLogging) never observes them —
// leaving auth failures invisible in Loki. Emit a structured denial event from
// the proxy instead. Lazy + fully guarded: observability must never crash the
// auth decision (or middleware init / tests).
let perimeterLogger: ReturnType<typeof makeLogger> | undefined;
function perimeterLog(): ReturnType<typeof makeLogger> {
	if (!perimeterLogger) {
		let nodeId = "unknown";
		try {
			nodeId = getNodeId();
		} catch {
			// repo-spec unavailable (e.g. test env) — fall back to "unknown".
		}
		perimeterLogger = makeLogger({ nodeId });
	}
	return perimeterLogger;
}

/** Why an unauthenticated /api/v1 request was rejected at the perimeter. */
type PerimeterDenyReason = "no_session" | "no_auth_secret" | "bad_key_format";

function logPerimeterDenial(
	req: NextRequest,
	reason: PerimeterDenyReason,
): void {
	try {
		// Direct logger call (not logEvent): AUTH_PERIMETER_DENIED is an
		// operator-local event, and logEvent only types the shared registry —
		// the same pattern as ADAPTER_GITHUB_REPO_WRITE_ERROR / NODE_*_COMPLETE.
		perimeterLog().info(
			{
				event: EVENT_NAMES.AUTH_PERIMETER_DENIED,
				reqId: randomUUID(),
				routeId: "auth.perimeter",
				route: req.nextUrl.pathname,
				method: req.method,
				reason,
				status: 401,
			},
			EVENT_NAMES.AUTH_PERIMETER_DENIED,
		);
	} catch {
		// Never let an observability failure break the auth perimeter.
	}
}

/** Only declared operations on this exact endpoint get a permission terminal event. */
function permissionOperation(req: NextRequest): "list" | "on" | "off" | null {
	if (req.nextUrl.pathname !== "/api/v1/admin/ai-access") return null;
	switch (req.method) {
		case "GET":
			return "list";
		case "POST":
			return "on";
		case "DELETE":
			return "off";
		default:
			return null;
	}
}

function permissionRefusal(
	operation: "list" | "on" | "off",
	method: string,
	reason: PerimeterDenyReason | "auth_resolution_unavailable",
	status: 401 | 503,
	started: number,
): NextResponse {
	const reqId = randomUUID();
	const response = NextResponse.json(
		{ error: status === 401 ? "Unauthorized" : "authz_unavailable" },
		{ status, headers: { "x-request-id": reqId, "cache-control": "no-store" } },
	);
	try {
		// App-local registry: use the same guarded direct logger as the generic denial.
		perimeterLog().info(
			{
				event: EVENT_NAMES.AI_PERMISSION_COMPLETE,
				reqId,
				routeId: "admin.ai-access",
				method,
				actorUserId: null,
				operation,
				principalSlug: "node-ai",
				scope: "sandbox:exec",
				resource: "node",
				status,
				outcome: status === 401 ? "denied" : "unavailable",
				errorCode: status === 401 ? "unauthorized" : "authz_unavailable",
				reason,
				durationMs: Math.max(0, performance.now() - started),
			},
			EVENT_NAMES.AI_PERMISSION_COMPLETE,
		);
	} catch {
		// Logging failure must never weaken or break the refusal.
	}
	return response;
}

function denyAtPerimeter(
	req: NextRequest,
	reason: PerimeterDenyReason,
	started: number,
): NextResponse {
	const operation = permissionOperation(req);
	if (operation)
		return permissionRefusal(operation, req.method, reason, 401, started);
	logPerimeterDenial(req, reason);
	return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

let geoSelfTestLogged = false;

function recordGeoObservability(
	decision: GeoDomainDecision,
	country: string | null,
	mismatch: boolean,
	geoipCountry: string | null,
	cfCountry: string | null,
	pathname: string,
	method: string,
): void {
	try {
		if (!geoSelfTestLogged) {
			geoSelfTestLogged = true;
			const selfTest = runGeoIpSelfTest();
			perimeterLog().info(
				{
					event: EVENT_NAMES.POLY_GEO_SELF_TEST,
					ok: selfTest.ok,
					sample_country: selfTest.sampleCountry,
					...(selfTest.error ? { error: selfTest.error } : {}),
				},
				EVENT_NAMES.POLY_GEO_SELF_TEST,
			);
		}
		if (decision.countMetric) {
			polyGeoDomainAccessTotal.inc({
				site_jurisdiction: decision.siteJurisdiction,
				alignment: decision.alignment,
				action: decision.action,
			});
		}
		if (
			decision.alignment === "misaligned_blocked" ||
			decision.alignment === "misaligned_served" ||
			mismatch
		) {
			perimeterLog().info(
				{
					event: EVENT_NAMES.POLY_GEO_DOMAIN_ACCESS,
					route: pathname,
					method,
					site_jurisdiction: decision.siteJurisdiction,
					effective_jurisdiction: decision.effectiveJurisdiction,
					country,
					country_class: decision.countryClass,
					alignment: decision.alignment,
					action: decision.action,
					status: decision.status,
					mismatch,
					...(mismatch
						? { geoip_country: geoipCountry, cf_country: cfCountry }
						: {}),
				},
				EVENT_NAMES.POLY_GEO_DOMAIN_ACCESS,
			);
		}
	} catch {
		// Never let geo observability break request handling.
	}
}

export async function proxy(req: NextRequest): Promise<NextResponse> {
	const started = performance.now();
	const { pathname } = req.nextUrl;
	const isPublicApi = isPublicApiRoute(pathname);
	const isAgentBearerRequest = isAgentApiRoute(pathname) && hasAgentBearer(req);

	// --- User-boundary IP/country-domain awareness (runs before public early return) ---
	const aliasHostPairs = getRuntimePolyAliasHostPairs();
	const allowedHosts = getAllowedGeoHosts(aliasHostPairs);
	const siteHost = resolveRequestHostname(
		req.headers.get("host") ?? req.nextUrl.host,
		req.headers.get("x-forwarded-host"),
		{ allowedHosts },
	);
	const routeClass = classifyGeoRoute({
		pathname,
		method: req.method,
		hasAgentBearerSyntax: isAgentBearerRequest,
	});
	const visitorGeo =
		routeClass === "infra"
			? {
					country: null,
					countryClass: "internal" as const,
					source: "none" as const,
					mismatch: false,
					geoipCountry: null,
					cfCountry: null,
				}
			: resolveVisitorCountry(req.headers);
	const isSafeRedirectMethod = req.method === "GET" || req.method === "HEAD";
	const geoDecision = evaluateGeoDomainAccess({
		siteHost,
		aliasHostPairs,
		countryClass: visitorGeo.countryClass,
		routeClass,
		method: req.method,
		redirectEnabled:
			isSafeRedirectMethod && isGeoRedirectEligiblePage(pathname),
	});

	recordGeoObservability(
		geoDecision,
		visitorGeo.country,
		visitorGeo.mismatch,
		visitorGeo.geoipCountry,
		visitorGeo.cfCountry,
		pathname,
		req.method,
	);

	if (geoDecision.status === 451) {
		return NextResponse.json(
			{
				error: "region_restricted",
				country: visitorGeo.country,
				tier: geoDecision.countryClass,
				siteJurisdiction: geoDecision.siteJurisdiction,
			},
			{
				status: 451,
				headers: {
					"cache-control": "no-store",
					[GEO_HEADERS.siteJurisdiction]: geoDecision.siteJurisdiction,
				},
			},
		);
	}

	if (
		geoDecision.status === 307 &&
		geoDecision.redirectHost &&
		isSafeRedirectMethod
	) {
		const rawPath = req.nextUrl.pathname;
		const safePath =
			rawPath.startsWith("/") &&
			!rawPath.startsWith("//") &&
			!rawPath.startsWith("/\\")
				? rawPath
				: "/";
		const expectedOrigin = `https://${geoDecision.redirectHost}`;
		const targetUrl = new URL(
			`${safePath}${req.nextUrl.search}`,
			expectedOrigin,
		);
		if (targetUrl.origin !== expectedOrigin) {
			targetUrl.href = expectedOrigin;
		} else if (targetUrl.pathname.startsWith("//")) {
			targetUrl.pathname = targetUrl.pathname.replace(/^\/+/, "/");
		}
		const redirectRes = NextResponse.redirect(targetUrl, 307);
		redirectRes.headers.set("cache-control", "no-store");
		redirectRes.headers.set(
			GEO_HEADERS.siteJurisdiction,
			geoDecision.siteJurisdiction,
		);
		return redirectRes;
	}

	const requestHeaders = buildPolySanitizedGeoHeaders(
		req.headers,
		geoDecision,
		visitorGeo.country,
	);
	const passNext = (): NextResponse => {
		const res = NextResponse.next({ request: { headers: requestHeaders } });
		res.headers.set(GEO_HEADERS.siteJurisdiction, geoDecision.siteJurisdiction);
		return res;
	};

	// Allow public namespace without authentication
	if (isPublicApi) {
		return passNext();
	}

	if (isAgentApiRoute(pathname) && hasMalformedRevocableBearer(req)) {
		return denyAtPerimeter(req, "bad_key_format", started);
	}

	// Resolve token once — reused for both page and API checks.
	// Only call getToken when the route actually needs auth checking.
	const needsAuth =
		pathname === "/" ||
		isAppRoute(pathname) ||
		(pathname.startsWith("/api/v1/") && !isAgentBearerRequest);
	const tokenSecret = authSecret || authOptions.secret;

	if (
		!tokenSecret &&
		pathname.startsWith("/api/v1/") &&
		!isAgentBearerRequest
	) {
		return denyAtPerimeter(req, "no_auth_secret", started);
	}

	let token: Awaited<ReturnType<typeof getToken>> = null;
	try {
		token =
			tokenSecret && needsAuth
				? await getToken({ req, secret: tokenSecret })
				: null;
	} catch (error) {
		const operation = permissionOperation(req);
		if (!operation) throw error;
		return permissionRefusal(
			operation,
			req.method,
			"auth_resolution_unavailable",
			503,
			started,
		);
	}

	const isLoggedIn = !!token;

	// --- Page-level routing (single authority, replaces client-side redirects) ---

	// Authenticated on landing page → redirect to /chat
	if (pathname === "/" && isLoggedIn) {
		return NextResponse.redirect(new URL("/chat", req.url));
	}

	// Unauthenticated on app routes → redirect to /
	if (isAppRoute(pathname) && !isLoggedIn) {
		return NextResponse.redirect(new URL("/", req.url));
	}

	// --- API route protection ---

	// Protect /api/v1/* routes (except /api/v1/public/* which was early-returned above)
	// IMPORTANT: All route handlers under /api/v1 must still call getServerSession() server-side.
	// This proxy provides early rejection for unauthenticated requests, but handlers
	// are responsible for their own auth enforcement.
	// Public unauthenticated endpoints must use /api/v1/public/* namespace.
	if (pathname.startsWith("/api/v1/")) {
		if (isAgentBearerRequest) {
			return passNext();
		}
		if (!isLoggedIn) {
			return denyAtPerimeter(req, "no_session", started);
		}
	}

	return passNext();
}

export const config = {
	// Run proxy on page routes (landing, public /volatility, + app) and API routes for uniform auth + geo perimeter
	matcher: [
		"/",
		"/volatility",
		"/volatility/:path*",
		"/chat/:path*",
		"/dashboard/:path*",
		"/profile/:path*",
		"/credits/:path*",
		"/gov/:path*",
		"/knowledge/:path*",
		"/metrics/:path*",
		"/schedules/:path*",
		"/setup/:path*",
		"/work/:path*",
		"/activity/:path*",
		"/admin/:path*",
		"/api/v1/:path*",
	],
};
