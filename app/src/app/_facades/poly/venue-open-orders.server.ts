// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Purpose: Expose fresh venue orders and derived locks.
 * Scope: Account-plane HTTP bindings.
 * Side-effects: Authorized database and venue I/O through injected bindings.
 * Links: https://poly.cognidao.org/knowledge/maker-venue-truth
 */
import { polyAccountReadVenueOpenOrdersOperation } from "@cogni/poly-node-contracts";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { readVenueOpenOrders } from "@/bootstrap/poly-venue-open-orders";
import { venueOpenOrdersExtra } from "@/features/capability-plane/venue-open-orders";
import { EVENT_NAMES } from "@/shared/observability";

export const venueOpenOrdersGet = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.venue_open_orders",
		auth: { mode: "required", getSessionUser },
	},
	accountReadGetHandler({
		resolveDb: resolveAppDb,
		operation: polyAccountReadVenueOpenOrdersOperation,
		eventName: EVENT_NAMES.POLY_ACCOUNT_VENUE_OPEN_ORDERS_COMPLETE,
		handler: async () => ({ status: "unavailable" as const }),
		extra: venueOpenOrdersExtra,
		readExternal: async (_input, accountId) => {
			try {
				return await readVenueOpenOrders(accountId);
			} catch {
				return { status: "unavailable" as const };
			}
		},
	}),
);
