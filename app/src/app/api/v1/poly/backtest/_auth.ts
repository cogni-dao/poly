// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/backtest/_auth`
 * Purpose: Authorization gate for `POST /api/v1/poly/backtest` and `GET /api/v1/poly/backtest/[runId]`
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
		| "poly.backtest.calibrations.list",
): Promise<BacktestAccessResult> {
	const container = getContainer();
	const user = await getSessionUser().catch(() => "unavailable" as const);
	if (user === "unavailable") return refuse("authz_unavailable", 503);
	if (!user) return refuse("unauthorized", 401);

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

/**
 * Admit ONLY a node admin (session or bearer); never calls `authorizeRoute`,
 * so bearer agents with `poly.backtest:run` cannot forge calibration KPI rows
 * (task.1791071327, Rev 3).
 */
export async function requireBacktestAdmin(
	request: Request,
	action: string,
): Promise<BacktestAccessResult> {
	const container = getContainer();
	const user = await getSessionUser().catch(() => "unavailable" as const);
	if (user === "unavailable") return refuse("authz_unavailable", 503);
	if (!user) return refuse("unauthorized", 401);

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
