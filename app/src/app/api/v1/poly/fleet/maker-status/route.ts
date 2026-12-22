// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.fleet-status.v1` transport (task.1791071233): the maker status of every account the
 * principal can read. Transport only: the principal comes from the session or agent key, and
 * `runMakerFleetStatus` owns the list, the per-account reads and every authorization.
 */

import { PolyFleetStatusQuerySchema } from "@cogni/poly-node-contracts";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { makerFleetDeps } from "@/bootstrap/capabilities/maker-status-binding";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { runMakerFleetStatus } from "@/features/capability-plane";

export const dynamic = "force-dynamic";

export const GET = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.fleet.maker_status",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, request, sessionUser) => {
		if (!sessionUser) throw new Error("sessionUser required");
		const query = PolyFleetStatusQuerySchema.safeParse(
			Object.fromEntries(new URL(request.url).searchParams.entries()),
		);
		if (!query.success) {
			return NextResponse.json(
				{ error: "invalid_query", message: query.error.message },
				{ status: 400 },
			);
		}
		const fleet = await runMakerFleetStatus(
			makerFleetDeps({
				db: resolveAppDb(),
				ctx,
				principalId: sessionUser.id,
			}),
			query.data,
		);
		return NextResponse.json(fleet);
	},
);
