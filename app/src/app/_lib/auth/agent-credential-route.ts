// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_lib/auth/agent-credential-route`
 * Purpose: Shared shell of the revocable key routes that authenticate WITH a revocable key (rotate, confirm, revoke):
 *   read the bearer, verify it against the credential store for the states the route accepts, answer 401/429/503,
 *   else hand the caller to the handler.
 * Scope: Auth and response plumbing only. The state machine lives in `@cogni-dao/agent-grants/credentials`.
 * Invariants:
 *   - FAIL_CLOSED_NON_DISCLOSING: missing, forged, revoked, expired, or wrong-state keys are the same 401 `invalid_token`.
 *   - STORE_OUTAGE_IS_NOT_401: store failures answer 503 `authz_unavailable` at verify and mid-handler via `answerStoreOutage`.
 *   - OVER_LIMIT_IS_429: drained clients answer 429 `rate_limited` with `retry-after: 60` and no store read.
 *   - SINGLE_EMISSION_SITE: logs `invalid_denied`, `rate_limited`, and `store_unavailable` here without key/hash material.
 *   - NEVER_CACHED: responses carry `cache-control: no-store`.
 * Side-effects: IO (credential store read)
 * Links: https://poly.cognidao.org/work/items/task.1791071437
 * @internal
 */

import {
	type CredentialHttpResponse,
	type CredentialState,
	credentialDenialHttp,
	credentialErrorHttp,
	storeFailureFields,
} from "@cogni/agent-grants/credentials";
import { type NextRequest, NextResponse } from "next/server";

import {
	currentBearerToken,
	verifyRevocableKey,
} from "@/app/_lib/auth/request-identity";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES, type RequestContext } from "@/shared/observability";

/** Convert a package `{ status, body, headers }` response into a NextResponse. */
export const credentialResponse = (
	http: CredentialHttpResponse,
): NextResponse =>
	NextResponse.json(http.body, {
		status: http.status,
		headers: { ...http.headers },
	});

/** Map `CredentialStoreUnavailableError` anywhere in a handler to 503 `authz_unavailable`. Other errors propagate. */
export async function answerStoreOutage(
	ctx: RequestContext,
	routeId: string,
	run: () => Promise<NextResponse>,
): Promise<NextResponse> {
	try {
		return await run();
	} catch (error) {
		const http = credentialErrorHttp(error);
		if (http?.status === 503) {
			logStoreUnavailable(ctx, routeId, error);
			return credentialResponse(http);
		}
		throw error;
	}
}

function logStoreUnavailable(
	ctx: RequestContext,
	routeId: string,
	source: unknown,
): void {
	ctx.log.warn(
		{
			event: EVENT_NAMES.AGENT_CREDENTIAL_STORE_UNAVAILABLE,
			routeId,
			...storeFailureFields(source),
		},
		EVENT_NAMES.AGENT_CREDENTIAL_STORE_UNAVAILABLE,
	);
}

export interface CredentialCaller {
	readonly userId: string;
	readonly credentialId: string;
}

export function credentialBearerRoute(options: {
	routeId: string;
	/** The key states this route accepts. */
	allow: readonly CredentialState[];
	handle: (input: {
		ctx: RequestContext;
		request: NextRequest;
		caller: CredentialCaller;
	}) => Promise<NextResponse>;
}) {
	return wrapRouteHandlerWithLogging(
		{ routeId: options.routeId, auth: { mode: "none" } },
		(ctx, request) =>
			answerStoreOutage(ctx, options.routeId, async () => {
				const token = await currentBearerToken();
				const verified = token
					? await verifyRevocableKey(token, options.allow)
					: null;
				if (verified?.ok) {
					return options.handle({
						ctx,
						request,
						caller: {
							userId: verified.userId,
							credentialId: verified.credentialId,
						},
					});
				}
				if (verified?.reason === "unavailable")
					logStoreUnavailable(ctx, options.routeId, verified);
				if (verified?.reason === "rate_limited") {
					ctx.log.warn(
						{
							event: EVENT_NAMES.AGENT_CREDENTIAL_RATE_LIMITED,
							routeId: options.routeId,
						},
						EVENT_NAMES.AGENT_CREDENTIAL_RATE_LIMITED,
					);
				}
				if (token && verified?.reason === "invalid") {
					ctx.log.warn(
						{
							event: EVENT_NAMES.AGENT_CREDENTIAL_INVALID_DENIED,
							routeId: options.routeId,
						},
						EVENT_NAMES.AGENT_CREDENTIAL_INVALID_DENIED,
					);
				}
				return credentialResponse(
					credentialDenialHttp(
						verified && !verified.ok ? verified.reason : "invalid",
					),
				);
			}),
	);
}
