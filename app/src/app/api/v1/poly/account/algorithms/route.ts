// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
	polyAccountReadAlgorithmsOperation,
	polyAccountReadAlgorithmsOwnerOperation,
	polyAccountWriteAlgorithmsOperation,
} from "@cogni/poly-node-contracts";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { accountWritePostHandler } from "@/app/_lib/capability-plane/account-write-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	algorithmInventoryHandler,
	createAlgorithmApplyHandler,
} from "@/features/capability-plane/algorithm-control-handler";
import { evaluateAlgorithmApplyGeo, GEO_HEADERS } from "@/features/geo";
import { serverEnv } from "@/shared/env/server-env";
import { EVENT_NAMES, polyGeoDomainAccessTotal } from "@/shared/observability";

export const dynamic = "force-dynamic";

const requireEnvironment = (): string => {
	const environment = serverEnv().DEPLOY_ENVIRONMENT;
	if (!environment) throw new Error("deploy_environment_missing");
	return environment;
};

const binding = () => algorithmInventoryHandler(requireEnvironment());

const explicitGet = accountReadGetHandler({
	resolveDb: resolveAppDb,
	operation: polyAccountReadAlgorithmsOperation,
	eventName: EVENT_NAMES.POLY_ACCOUNT_ALGORITHMS_COMPLETE,
	handler: (...args) => binding()(...args),
});

const ownerGet = accountReadGetHandler({
	resolveDb: resolveAppDb,
	operation: polyAccountReadAlgorithmsOwnerOperation,
	eventName: EVENT_NAMES.POLY_ACCOUNT_ALGORITHMS_COMPLETE,
	handler: (...args) => binding()(...args),
});

export const GET = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.algorithms",
		auth: { mode: "required", getSessionUser },
	},
	(ctx, request, user) =>
		new URL(request.url).searchParams.has("billing_account_id")
			? explicitGet(ctx, request, user)
			: ownerGet(ctx, request, user),
);

const applyPostHandler = accountWritePostHandler({
	resolveDb: resolveAppDb,
	operation: polyAccountWriteAlgorithmsOperation,
	eventName: EVENT_NAMES.POLY_ACCOUNT_ALGORITHMS_APPLY_COMPLETE,
	handler: (...args) =>
		createAlgorithmApplyHandler(requireEnvironment())(...args),
});

export const POST = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.algorithms_apply",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, request, user) => {
		const siteJurisdiction =
			request.headers.get(GEO_HEADERS.siteJurisdiction) === "us"
				? "us"
				: "global";
		const countryClassHeader = request.headers.get(GEO_HEADERS.countryClass);
		let parsedAction: string | null = null;
		try {
			const body = (await request.clone().json()) as { action?: unknown };
			if (typeof body?.action === "string") {
				parsedAction = body.action;
			}
		} catch {
			parsedAction = null;
		}
		const geoCheck = evaluateAlgorithmApplyGeo({
			countryClassHeader,
			action: parsedAction,
		});
		if (!geoCheck.allow) {
			try {
				polyGeoDomainAccessTotal.inc({
					site_jurisdiction: siteJurisdiction,
					alignment: "misaligned_blocked",
					action: "block_451",
				});
				ctx.log.info(
					{
						event: EVENT_NAMES.POLY_GEO_DOMAIN_ACCESS,
						route: "/api/v1/poly/account/algorithms",
						method: "POST",
						site_jurisdiction: siteJurisdiction,
						country: request.headers.get(GEO_HEADERS.visitorCountry),
						country_class: geoCheck.reason,
						alignment: "misaligned_blocked",
						action: "block_451",
						status: 451,
					},
					EVENT_NAMES.POLY_GEO_DOMAIN_ACCESS,
				);
			} catch {
				// Never let geo telemetry break refusal.
			}
			return NextResponse.json(
				{
					error: "region_restricted",
					country: request.headers.get(GEO_HEADERS.visitorCountry),
					tier: geoCheck.reason,
					siteJurisdiction,
				},
				{ status: 451, headers: { "cache-control": "no-store" } },
			);
		}
		return applyPostHandler(ctx, request, user);
	},
);
