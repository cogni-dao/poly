// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import {
	polyAccountReadAlgorithmsOperation,
	polyAccountReadAlgorithmsOwnerOperation,
	polyAccountWriteAlgorithmsOperation,
} from "@cogni/poly-node-contracts";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { accountWritePostHandler } from "@/app/_lib/capability-plane/account-write-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { sizingPolicyKindForTargetWallet } from "@/bootstrap/jobs/copy-trade-mirror.job";
import { LATE_SETTLE_LANE_ASSIGNMENTS } from "@/bootstrap/jobs/late-settle.job";
import { resolveMarketMakerLane } from "@/bootstrap/jobs/market-maker-quote.job";
import { algorithmImplementationRevision } from "@/features/capability-plane";
import {
	algorithmInventoryHandler,
	createAlgorithmApplyHandler,
} from "@/features/capability-plane/algorithm-control-handler";
import { serverEnv } from "@/shared/env/server-env";
import { EVENT_NAMES } from "@/shared/observability";
export const dynamic = "force-dynamic";
const binding = () => {
	const environment = serverEnv().DEPLOY_ENVIRONMENT;
	return algorithmInventoryHandler(
		{
			resolveEffectiveKind: sizingPolicyKindForTargetWallet,
			implementationRevision: algorithmImplementationRevision(
				serverEnv().APP_BUILD_SHA ?? serverEnv().COGNI_REPO_SHA,
			),
		},
		environment ?? "unavailable",
		{
			known: Boolean(environment),
			makerPolicies: resolveMarketMakerLane(
				environment,
				undefined,
				serverEnv().POLY_LOCAL_MAKER_ACCOUNT_ID,
			).flatMap((resolved) => {
				if (!resolved.ok || !resolved.lane.risk) return [];
				const lane = resolved.lane;
				const risk = lane.risk;
				if (!risk) return [];
				return [
					{
						accountId: lane.billingAccountId,
						config: {
							venue: lane.venue,
							market: lane.market,
							config: lane.config,
							maxMarkets: lane.maxMarkets,
							risk: lane.risk,
						},
						riskStart: new Date(risk.canaryStartMs),
					},
				];
			}),
			lateSettleAccount:
				(environment
					? LATE_SETTLE_LANE_ASSIGNMENTS[environment]?.billingAccountId
					: undefined) ?? null,
		},
	);
};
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
export const POST = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.algorithms_apply",
		auth: { mode: "required", getSessionUser },
	},
	accountWritePostHandler({
		resolveDb: resolveAppDb,
		operation: polyAccountWriteAlgorithmsOperation,
		eventName: EVENT_NAMES.POLY_ACCOUNT_ALGORITHMS_APPLY_COMPLETE,
		handler: (...args) => {
			const environment = serverEnv().DEPLOY_ENVIRONMENT ?? "unavailable";
			const resolved = resolveMarketMakerLane(
				environment,
				undefined,
				serverEnv().POLY_LOCAL_MAKER_ACCOUNT_ID,
			).find((item) => item.ok);
			const lane = resolved?.ok ? resolved.lane : undefined;
			if (!lane?.billingAccountId || !lane.risk)
				return createAlgorithmApplyHandler(undefined, environment)(...args);
			return createAlgorithmApplyHandler(
				{
					accountId: lane.billingAccountId,
					config: {
						venue: lane.venue,
						market: lane.market,
						config: lane.config,
						maxMarkets: lane.maxMarkets,
						risk: lane.risk,
					},
					riskStart: new Date(lane.risk.canaryStartMs),
				},
				environment,
			)(...args);
		},
	}),
);
