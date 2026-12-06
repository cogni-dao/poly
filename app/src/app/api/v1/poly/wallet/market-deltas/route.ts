// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Owner-session transport for the identical saved market-delta capability (story.5031 S3). */

import {
	polyAccountReadMarketDeltasOperation,
	polyAccountReadMarketDeltasOwnerOperation,
} from "@cogni/poly-node-contracts";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	classifyMarketDeltasError,
	marketDeltasAccountReadHandler,
	marketDeltasExtra,
} from "@/features/capability-plane";

export const dynamic = "force-dynamic";

export const GET = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.wallet.market_deltas",
		auth: { mode: "required", getSessionUser },
	},
	accountReadGetHandler({
		resolveDb: resolveAppDb,
		operation: polyAccountReadMarketDeltasOwnerOperation,
		eventName:
			ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadMarketDeltasOperation.id],
		handler: marketDeltasAccountReadHandler,
		extra: marketDeltasExtra,
		classifyError: classifyMarketDeltasError,
	}),
);
