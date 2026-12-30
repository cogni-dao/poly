// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/backtest/_auth`
 * Purpose: Authorization gate for all hosted backtest and calibration routes
 *   (`start`, `list`, `status`, `stop`, `calibrations.list`, `calibrations.write`)
 *   using `@cogni/agent-grants`'s `agentAuthority` (`DECLARE_NEVER_BUILD`, `SAME_DOOR`).
 * Scope: Zero custom grant tables, zero `AdminSession` casts (`ONE_MINT` stays in `admin-session.ts`).
 *   - Browser session: requires same-origin on non-GET writes and `adminCheck(user.id) === "allow"`.
 *   - Bearer agent: allowed with a live `poly.backtest:run` node role (`authorizeRoute`) OR `adminCheck === "allow"`.
 * Invariants:
 *   - FAIL_CLOSED_WITH_DISTINCTION: unauthenticated 401; denied 403 `authz_denied`; store/admin outage 503 `authz_unavailable`.
 *   - COOKIE_WRITES_ARE_SAME_ORIGIN: cookie POST requires Origin host == public host (`x-forwarded-host` else `host`).
 *   - REVOCATION_IMMEDIATE: `authorizeRoute` checks live `agent_roles` rows on every request (never cached).
 * Links: app/src/node-extensions.ts, app/src/bootstrap/agent-authority.ts
 * @internal
 */

import {
	CredentialRateLimitedError,
	CredentialStoreUnavailableError,
	credentialErrorHttp,
	isRevocableKey,
	storeFailureFields,
	V1SupersededError,
} from "@cogni/agent-grants/credentials";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer } from "@/bootstrap/container";
import { POLY_BACKTEST_RUN_CAPABILITY } from "@/node-extensions";
import { EVENT_NAMES } from "@/shared/observability";

export type BacktestAccessResult =
	| {
			readonly ok: true;
			readonly userId: string;
			readonly via: "bearer" | "session";
	  }
	| { readonly ok: false; readonly response: NextResponse };

const refuse = (error: string, status: number): BacktestAccessResult => ({
	ok: false,
	response: NextResponse.json(
		{ error },
		{ status, headers: { "cache-control": "no-store" } },
	),
});

function bearerFromHeader(authHeader: string | null): string | null {
	if (!authHeader?.toLowerCase().startsWith("bearer ")) return null;
	const token = authHeader.slice(7).trimStart();
	return token || null;
}

function isPublicOrigin(request: Request): boolean {
	const origin = request.headers.get("origin");
	const host =
		request.headers.get("x-forwarded-host") ?? request.headers.get("host");
	if (!origin || !host) return false;
	try {
		return new URL(origin).host === host;
	} catch {
		return false;
	}
}

/** Admit a node admin (session or bearer) or a bearer agent holding live `poly.backtest:run`. */
export async function requireBacktestAccess(
	request: Request,
	action: string,
	routeId:
		| "poly.backtest.start"
		| "poly.backtest.list"
		| "poly.backtest.status"
		| "poly.backtest.stop"
		| "poly.backtest.calibrations.list"
		| "poly.backtest.calibrations.write"
		| "poly.backtest.research.start"
		| "poly.backtest.research.list"
		| "poly.backtest.research.status"
		| "poly.backtest.research.stop",
): Promise<BacktestAccessResult> {
	const container = getContainer();
	let user: Awaited<ReturnType<typeof getSessionUser>>;
	try {
		user = await getSessionUser();
	} catch (error) {
		const http = credentialErrorHttp(error);
		if (http) {
			if (error instanceof V1SupersededError) {
				container.log.warn(
					{
						event: EVENT_NAMES.AGENT_CREDENTIAL_V1_SUPERSEDED_DENIED,
						routeId,
						userId: error.userId,
					},
					EVENT_NAMES.AGENT_CREDENTIAL_V1_SUPERSEDED_DENIED,
				);
			} else if (error instanceof CredentialRateLimitedError) {
				container.log.warn(
					{ event: EVENT_NAMES.AGENT_CREDENTIAL_RATE_LIMITED, routeId },
					EVENT_NAMES.AGENT_CREDENTIAL_RATE_LIMITED,
				);
			} else if (error instanceof CredentialStoreUnavailableError) {
				container.log.warn(
					{
						event: EVENT_NAMES.AGENT_CREDENTIAL_STORE_UNAVAILABLE,
						routeId,
						...storeFailureFields(error),
					},
					EVENT_NAMES.AGENT_CREDENTIAL_STORE_UNAVAILABLE,
				);
			}
			return {
				ok: false,
				response: NextResponse.json(http.body, {
					status: http.status,
					headers: { ...http.headers },
				}),
			};
		}
		return refuse("authz_unavailable", 503);
	}
	if (!user) {
		const bearer = bearerFromHeader(request.headers.get("authorization"));
		if (bearer && isRevocableKey(bearer)) {
			container.log.warn(
				{ event: EVENT_NAMES.AGENT_CREDENTIAL_INVALID_DENIED, routeId },
				EVENT_NAMES.AGENT_CREDENTIAL_INVALID_DENIED,
			);
		}
		return refuse("unauthorized", 401);
	}

	const authHeader = request.headers.get("authorization") ?? "";
	const via: "bearer" | "session" = /^bearer\s+\S+/i.test(authHeader.trim())
		? "bearer"
		: "session";

	if (
		via === "session" &&
		request.method !== "GET" &&
		!isPublicOrigin(request)
	) {
		return refuse("authz_denied", 403);
	}

	if (via === "bearer") {
		const routeDecision = await container.agentAuthority
			.authorizeRoute({
				toolId: POLY_BACKTEST_RUN_CAPABILITY,
				routeId,
				userId: user.id,
				via: "bearer",
			})
			.catch(() => ({
				decision: "deny" as const,
				code: "authz_unavailable" as const,
				reason: "authorize_route_failed",
			}));
		if (routeDecision.decision === "allow") {
			container.log.info(
				{
					event: EVENT_NAMES.ADMIN_ACTION,
					action,
					userId: user.id,
					via,
					basis: routeDecision.basis,
				},
				EVENT_NAMES.ADMIN_ACTION,
			);
			return { ok: true, userId: user.id, via };
		}
		if (routeDecision.code === "authz_unavailable") {
			return refuse("authz_unavailable", 503);
		}
	}

	const allowed = await container.agentAuthority
		.adminCheck(user.id)
		.catch(() => "unavailable" as const);
	if (allowed === "unavailable") return refuse("authz_unavailable", 503);
	if (allowed !== "allow") {
		container.log.warn(
			{ event: EVENT_NAMES.ADMIN_DENIED, action, userId: user.id, via },
			EVENT_NAMES.ADMIN_DENIED,
		);
		return refuse("authz_denied", 403);
	}

	container.log.info(
		{
			event: EVENT_NAMES.ADMIN_ACTION,
			action,
			adminUserId: user.id,
			via,
			basis: "node_admin",
		},
		EVENT_NAMES.ADMIN_ACTION,
	);
	return { ok: true, userId: user.id, via };
}
