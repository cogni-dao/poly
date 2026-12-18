// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Composes the authenticated arm-metrics transport with its app-role resource (task.1791071148). */
import { polyPaperReadArmMetricsOperation } from "@cogni/poly-node-contracts";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	paperArmMetricsAccountReadHandler,
	paperArmMetricsExtra,
} from "@/features/capability-plane";

export const paperArmMetricsGet = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.paper_account.arm_metrics",
		auth: { mode: "required", getSessionUser },
	},
	accountReadGetHandler({
		resolveDb: resolveAppDb,
		operation: polyPaperReadArmMetricsOperation,
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyPaperReadArmMetricsOperation.id],
		handler: paperArmMetricsAccountReadHandler,
		extra: paperArmMetricsExtra,
	}),
);
