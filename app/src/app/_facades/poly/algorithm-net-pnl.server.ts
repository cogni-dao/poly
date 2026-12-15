// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Composes the authenticated account-read transport with its app-role resource. */
import { polyAccountReadAlgorithmNetPnlOperation } from "@cogni/poly-node-contracts";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	algorithmNetPnlAccountReadHandler,
	algorithmNetPnlExtra,
} from "@/features/capability-plane";

export const algorithmNetPnlGet = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.algorithm_net_pnl",
		auth: { mode: "required", getSessionUser },
	},
	accountReadGetHandler({
		resolveDb: resolveAppDb,
		operation: polyAccountReadAlgorithmNetPnlOperation,
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadAlgorithmNetPnlOperation.id],
		handler: algorithmNetPnlAccountReadHandler,
		extra: algorithmNetPnlExtra,
	}),
);
