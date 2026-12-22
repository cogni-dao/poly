// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Delegable saved-facts transport for `poly.account.maker-status.v1` (task.1791071233).
 * Transport binding only: authorization, isolation, output validation and the single
 * terminal event live in the executor.
 */

import { polyAccountReadMakerStatusOperation } from "@cogni/poly-node-contracts";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { makerStatusDeps } from "@/bootstrap/capabilities/maker-status-binding";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	makerStatusAccountReadHandler,
	makerStatusExtra,
} from "@/features/capability-plane";

export const dynamic = "force-dynamic";

export const GET = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.maker_status",
		auth: { mode: "required", getSessionUser },
	},
	accountReadGetHandler({
		resolveDb: resolveAppDb,
		operation: polyAccountReadMakerStatusOperation,
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadMakerStatusOperation.id],
		handler: (...args) =>
			makerStatusAccountReadHandler(makerStatusDeps())(...args),
		extra: makerStatusExtra,
	}),
);
