// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Delegable saved-facts transport for `poly.account.algorithm-failures.v1` (task.1791071228).
 * Transport binding only: authorization, isolation, output validation and the single
 * terminal event live in the executor.
 */

import { polyAccountReadAlgorithmFailuresOperation } from "@cogni/poly-node-contracts";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	algorithmFailuresAccountReadHandler,
	algorithmFailuresExtra,
} from "@/features/capability-plane";

export const dynamic = "force-dynamic";

export const GET = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.algorithm_failures",
		auth: { mode: "required", getSessionUser },
	},
	accountReadGetHandler({
		resolveDb: resolveAppDb,
		operation: polyAccountReadAlgorithmFailuresOperation,
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[
				polyAccountReadAlgorithmFailuresOperation.id
			],
		handler: algorithmFailuresAccountReadHandler,
		extra: algorithmFailuresExtra,
	}),
);
