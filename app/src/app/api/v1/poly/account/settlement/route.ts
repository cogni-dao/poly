// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
	polyAccountReadSettlementOperation,
	polyAccountReadSettlementOwnerOperation,
	polyAccountWriteSettlementOperation,
} from "@cogni/poly-node-contracts";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { accountWritePostHandler } from "@/app/_lib/capability-plane/account-write-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	createSettlementApplyHandler,
	settlementReadHandler,
} from "@/features/capability-plane/settlement-control-handler";
import { evaluateAlgorithmApplyGeo, GEO_HEADERS } from "@/features/geo";
import { serverEnv } from "@/shared/env/server-env";
import { EVENT_NAMES, polyGeoDomainAccessTotal } from "@/shared/observability";

export const dynamic = "force-dynamic";

const requireEnvironment = (): string => {
	const environment = serverEnv().DEPLOY_ENVIRONMENT;
	if (!environment) throw new Error("deploy_environment_missing");
	return environment;
};

const readBinding = () => settlementReadHandler(requireEnvironment());

const explicitGet = accountReadGetHandler({
	resolveDb: resolveAppDb,
	operation: polyAccountReadSettlementOperation,
	eventName: EVENT_NAMES.POLY_ACCOUNT_SETTLEMENT_COMPLETE,
	handler: (...args) => readBinding()(...args),
});

const ownerGet = accountReadGetHandler({
	resolveDb: resolveAppDb,
	operation: polyAccountReadSettlementOwnerOperation,
	eventName: EVENT_NAMES.POLY_ACCOUNT_SETTLEMENT_COMPLETE,
	handler: (...args) => readBinding()(...args),
});

export const GET = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.settlement",
		auth: { mode: "required", getSessionUser },
	},
	(ctx, request, user) =>
		new URL(request.url).searchParams.has("billing_account_id")
			? explicitGet(ctx, request, user)
			: ownerGet(ctx, request, user),
);

const applyPostHandler = accountWritePostHandler({
	resolveDb: resolveAppDb,
	operation: polyAccountWriteSettlementOperation,
	eventName: EVENT_NAMES.POLY_ACCOUNT_SETTLEMENT_APPLY_COMPLETE,
	handler: (...args) =>
		createSettlementApplyHandler(requireEnvironment())(...args),
});

function buildRegionRestrictedResponse(
	visitorCountry: string | null,
	tier: string,
	siteJurisdiction: "us" | "global",
): NextResponse {
	return NextResponse.json(
		{
			error: "region_restricted",
			country: visitorCountry,
			tier,
			siteJurisdiction,
		},
		{ status: 451, headers: { "cache-control": "no-store" } },
	);
}

export const POST = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.settlement_apply",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, request, user) => {
		const siteJurisdiction =
			request.headers.get(GEO_HEADERS.siteJurisdiction) === "us"
				? "us"
				: "global";
		const visitorCountry = request.headers.get(GEO_HEADERS.visitorCountry);
		const countryClassHeader = request.headers.get(GEO_HEADERS.countryClass);
		let parsedMergeMode: string | null = null;
		try {
			const body = (await request.clone().json()) as { merge_mode?: unknown };
			if (typeof body?.merge_mode === "string") {
				parsedMergeMode = body.merge_mode;
			}
		} catch {
			parsedMergeMode = null;
		}
		let deployEnvironment: string | undefined;
		try {
			deployEnvironment = serverEnv().DEPLOY_ENVIRONMENT;
		} catch {
			deployEnvironment = undefined;
		}
		// Turning merge_mode off is always unwind-safe except OFAC. Settlement is
		// live-only, so non-prod paper_only exemptions do not authorize enabling it.
		const geoCheck = evaluateAlgorithmApplyGeo({
			countryClassHeader,
			action: parsedMergeMode === "off" ? "disable" : "enable",
			environment: deployEnvironment,
		});
		if (geoCheck.allow !== true) {
			try {
				polyGeoDomainAccessTotal.inc({
					site_jurisdiction: siteJurisdiction,
					alignment: "misaligned_blocked",
					action: "block_451",
				});
				ctx.log.info(
					{
						event: EVENT_NAMES.POLY_GEO_DOMAIN_ACCESS,
						route: "/api/v1/poly/account/settlement",
						method: "POST",
						site_jurisdiction: siteJurisdiction,
						country: visitorCountry,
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
			return buildRegionRestrictedResponse(
				visitorCountry,
				geoCheck.reason,
				siteJurisdiction,
			);
		}
		return applyPostHandler(ctx, request, user);
	},
);
