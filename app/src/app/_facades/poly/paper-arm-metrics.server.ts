// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Composes the authenticated arm-metrics transport with its app-role resource (task.1791071148). */
import { polyPaperExperimentArmMetricsOperation } from "@cogni/poly-node-contracts";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	PAPER_ARM_METRICS_TERMINAL_EVENT,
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
		operation: polyPaperExperimentArmMetricsOperation,
		eventName: PAPER_ARM_METRICS_TERMINAL_EVENT,
		handler: paperArmMetricsAccountReadHandler,
		extra: paperArmMetricsExtra,
	}),
);
