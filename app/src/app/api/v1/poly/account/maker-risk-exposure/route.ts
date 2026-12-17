// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/account/maker-risk-exposure/route`
 * Purpose: Expose the account-authorized maker risk exposure capability.
 * Scope: HTTP binding only; the capability plane owns authorization and reads.
 * Invariants: The deployment environment is resolved on the server.
 * Side-effects: PostgreSQL reads via the account-read executor.
 * Links: https://poly.cognidao.org/work/items/task.1791071122
 * @public
 */
import { polyAccountReadMakerRiskExposureOperation } from "@cogni/poly-node-contracts";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	makerRiskExposureAccountReadHandler,
} from "@/features/capability-plane";
import { serverEnv } from "@/shared/env/server-env";

export const dynamic = "force-dynamic";
const handler = accountReadGetHandler({
	resolveDb: resolveAppDb,
	operation: polyAccountReadMakerRiskExposureOperation,
	eventName:
		ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadMakerRiskExposureOperation.id],
	handler: (tx, input, accountId) =>
		makerRiskExposureAccountReadHandler(serverEnv().DEPLOY_ENVIRONMENT)(
			tx,
			input,
			accountId,
		),
});
export const GET = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.maker_risk_exposure",
		auth: { mode: "required", getSessionUser },
	},
	handler,
);
