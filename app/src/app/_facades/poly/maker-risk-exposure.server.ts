// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_facades/poly/maker-risk-exposure.server`
 * Purpose: Bind the authorized maker risk exposure read to HTTP and app resources.
 * Scope: Request composition only; the capability plane owns the read and authorization.
 * Invariants: Resolve the deployment environment server-side and use the app-role database.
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

export const makerRiskExposureGet = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.maker_risk_exposure",
		auth: { mode: "required", getSessionUser },
	},
	accountReadGetHandler({
		resolveDb: resolveAppDb,
		operation: polyAccountReadMakerRiskExposureOperation,
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[
				polyAccountReadMakerRiskExposureOperation.id
			],
		handler: (tx, input, accountId) =>
			makerRiskExposureAccountReadHandler(serverEnv().DEPLOY_ENVIRONMENT)(
				tx,
				input,
				accountId,
			),
	}),
);
