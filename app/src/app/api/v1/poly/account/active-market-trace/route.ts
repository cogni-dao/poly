// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Dual owner/agent saved-facts transport for `poly.account.active-market-trace.v1`
 * (task.1791071342). Presence of `?billing_account_id=` selects the delegable
 * catalog descriptor (`accountFrom: "input"`); absence selects the unpublished
 * owner-session descriptor (`accountFrom: "principal"`).
 */

import {
	polyAccountReadActiveMarketTraceOperation,
	polyAccountReadActiveMarketTraceOwnerOperation,
} from "@cogni/poly-node-contracts";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	createActiveMarketTraceRequestBinding,
} from "@/features/capability-plane";
import { serverEnv } from "@/shared/env/server-env";

export const dynamic = "force-dynamic";

const requireEnvironment = (): string => {
	const environment = serverEnv().DEPLOY_ENVIRONMENT;
	if (!environment) throw new Error("deploy_environment_missing");
	return environment;
};

const eventName =
	ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadActiveMarketTraceOperation.id];

const explicitGet = accountReadGetHandler({
	resolveDb: resolveAppDb,
	operation: polyAccountReadActiveMarketTraceOperation,
	eventName,
	createRequestBinding: () =>
		createActiveMarketTraceRequestBinding(requireEnvironment()),
});

const ownerGet = accountReadGetHandler({
	resolveDb: resolveAppDb,
	operation: polyAccountReadActiveMarketTraceOwnerOperation,
	eventName,
	createRequestBinding: () =>
		createActiveMarketTraceRequestBinding(requireEnvironment()),
});

export const GET = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.active_market_trace",
		auth: { mode: "required", getSessionUser },
	},
	(ctx, request, user) =>
		new URL(request.url).searchParams.has("billing_account_id")
			? explicitGet(ctx, request, user)
			: ownerGet(ctx, request, user),
);
