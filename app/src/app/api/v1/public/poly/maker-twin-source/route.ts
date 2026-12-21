// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/public/poly/maker-twin-source/route`
 * Purpose: Public GET of this environment's `poly.maker.twin-source.v1` stamp: the named source
 *   maker's control revision and policy, policy hash, runtime-confirmed version key, and (with
 *   `?settled=1`) its settled net P&L subset (7-day window, or 24 h with `?window=24h`, bug.5237) (task.1791071152, hub atom `production-twin`).
 * Scope: Transport only. The service reads through the capability plane as `node-ai`.
 * Invariants:
 *   - OWNER_PUBLISHED_EXCEPTION: a fixed-shape body the source owner approved; no account,
 *     wallet, order or market id. Not delegated `node-ai` privilege.
 *   - NAMED_SOURCE_ONLY: no named source → 404 with no database read. `?arm=<alias>` serves one
 *     paper arm named in code (`poly.maker.arm-stamp.v1`, task.1791071166); an unnamed alias 404s
 *     with no database read.
 *   - BOUNDED: `wrapPublicRoute` rate limit; `Cache-Control` 15 s + 15 s stale.
 * Side-effects: IO (capability reads through the service).
 * Links: https://poly.cognidao.org/knowledge/production-twin, work/items/task.1791071152
 * @public
 */

import {
	PolyMakerStampWindowSchema,
	polyMakerArmStampOperation,
} from "@cogni/poly-node-contracts";
import { NextResponse } from "next/server";
import { wrapPublicRoute } from "@/bootstrap/http";
import { getArmStampService, getTwinSourceService } from "@/bootstrap/twin";
import { EVENT_NAMES } from "@/shared/observability";

export const dynamic = "force-dynamic";

export const GET = wrapPublicRoute(
	{
		routeId: "poly.maker.twin_source",
		cacheTtlSeconds: 15,
		staleWhileRevalidateSeconds: 15,
	},
	async (ctx, request) => {
		const params = new URL(request.url).searchParams;
		const settled = params.get("settled") === "1";
		// task.1791071166: `?arm=<alias>` serves one paper arm this environment names in code.
		const arm = params.get("arm");
		if (arm !== null && !polyMakerArmStampOperation.input.safeParse({ arm }).success) {
			return NextResponse.json({ error: "not_found" }, { status: 404 });
		}
		// bug.5237: `?window=24h|7d`. Absent keeps the old 7-day body; anything else is a 400.
		const windowParam = params.get("window");
		const windowResult =
			windowParam === null
				? undefined
				: PolyMakerStampWindowSchema.safeParse(windowParam);
		if (windowResult && !windowResult.success)
			return NextResponse.json({ error: "invalid_window" }, { status: 400 });
		const service = arm === null ? getTwinSourceService() : getArmStampService(arm);
		if (!service) return NextResponse.json({ error: "not_found" }, { status: 404 });
		const result = await service({
			settled,
			...(windowResult?.success ? { window: windowResult.data } : {}),
		});
		ctx.log.info(
			{
				event: EVENT_NAMES.POLY_MAKER_TWIN_SOURCE_COMPLETE,
				outcome: result.status,
				reason: result.status === "unavailable" ? result.reason : null,
				settled,
				arm,
				window: windowResult?.success ? windowResult.data : null,
			},
			"twin source stamp",
		);
		if (result.status === "not_configured")
			return NextResponse.json({ error: "not_found" }, { status: 404 });
		if (result.status === "unavailable")
			return NextResponse.json(
				{ error: "unavailable", reason: result.reason },
				{ status: 503, headers: { "Cache-Control": "no-store" } },
			);
		return NextResponse.json(result.body);
	},
);
