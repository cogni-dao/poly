// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Purpose: Expose fresh venue orders and exact candidate cancellation.
 * Scope: Account-plane HTTP bindings.
 * Side-effects: Authorized database and venue I/O through injected bindings.
 * Links: https://poly.cognidao.org/knowledge/maker-venue-truth
 */
import {
	polyAccountCancelVenueOrderOperation,
	polyAccountReadVenueOpenOrdersOperation,
} from "@cogni/poly-node-contracts";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { accountWritePostHandler } from "@/app/_lib/capability-plane/account-write-route";
import {
	cancelVenueOrder,
	readVenueOpenOrders,
} from "@/bootstrap/capabilities/venue-open-orders";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { venueOrderCancelGuard } from "@/features/capability-plane/venue-order-guard";
import { serverEnv } from "@/shared/env/server-env";
import { EVENT_NAMES } from "@/shared/observability";

export const dynamic = "force-dynamic";
export const GET = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.venue_open_orders",
		auth: { mode: "required", getSessionUser },
	},
	accountReadGetHandler({
		resolveDb: resolveAppDb,
		operation: polyAccountReadVenueOpenOrdersOperation,
		eventName: EVENT_NAMES.POLY_ACCOUNT_VENUE_OPEN_ORDERS_COMPLETE,
		handler: async () => ({ status: "unavailable" as const }),
		extra: ({ data }) => ({
			complete: data && "complete" in data ? data.complete : false,
			pages: data && "pages" in data ? data.pages : undefined,
			orderCount: data && "orders" in data ? data.orders.length : undefined,
			source: data && "source" in data ? data.source : undefined,
			venueDurationMs:
				data &&
				"startedAt" in data &&
				Number.isFinite(
					Date.parse(data.observedAt) - Date.parse(data.startedAt),
				)
					? Date.parse(data.observedAt) - Date.parse(data.startedAt)
					: undefined,
		}),
		readExternal: async (_input, accountId) => {
			try {
				return await readVenueOpenOrders(accountId);
			} catch {
				return { status: "unavailable" as const };
			}
		},
	}),
);
export const POST = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.venue_order_cancel",
		auth: { mode: "required", getSessionUser },
	},
	accountWritePostHandler({
		resolveDb: resolveAppDb,
		operation: polyAccountCancelVenueOrderOperation,
		eventName: EVENT_NAMES.POLY_ACCOUNT_VENUE_ORDER_CANCEL_COMPLETE,
		guard: (tx, input, context) =>
			venueOrderCancelGuard(serverEnv().DEPLOY_ENVIRONMENT)(tx, input, context),
		writeExternal: (input, accountId, verify, reqId) =>
			cancelVenueOrder(
				accountId,
				input.order_id,
				input.expected_revision,
				verify,
				reqId,
			),
	}),
);
