// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/public/poly/volatility`
 * Purpose: Public GET endpoint serving the Maximum Volatility Radar snapshot
 *   (`poly.volatility.v1`). Uses `wrapPublicRoute` with zero DB/session imports.
 * Scope: Transport only — validates `?version=`, delegates to
 *   `getVolatilityService()`, validates response against Zod contract, and sets
 *   explicit `Cache-Control: no-store` on non-`ok` responses.
 * Invariants:
 *   - PUBLIC_SAFE: no session, DB, account, or private order identifiers.
 *   - NO_STORE_ON_INCOMPLETE: `warming`, `degraded`, `400`, and `503` always
 *     return `Cache-Control: no-store`. Healthy `ok` gets `10s + 20s SWR`.
 * Side-effects: emits `poly.volatility.snapshot.complete`.
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/story.5066, work/items/task.1791071329
 * @public
 */

import { PolyVolatilitySnapshotResponseSchema } from "@cogni/poly-node-contracts";
import { NextResponse } from "next/server";
import { wrapPublicRoute } from "@/bootstrap/http";
import { getVolatilityService } from "@/bootstrap/volatility";
import { EVENT_NAMES } from "@/shared/observability";

export const dynamic = "force-dynamic";

export const GET = wrapPublicRoute(
	{
		routeId: "poly.volatility.snapshot",
		cacheTtlSeconds: 10,
		staleWhileRevalidateSeconds: 20,
	},
	async (ctx, request) => {
		const startedAt = performance.now();
		const versionParam =
			new URL(request.url).searchParams.get("version") ?? undefined;
		const outcome = await getVolatilityService().getSnapshot(versionParam);
		const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

		if (!outcome.ok) {
			const status = outcome.error === "unknown_selector_version" ? 400 : 503;
			ctx.log.info(
				{
					event: EVENT_NAMES.POLY_VOLATILITY_SNAPSHOT_COMPLETE,
					outcome: outcome.error,
					status,
					durationMs,
				},
				"volatility snapshot refused",
			);
			return NextResponse.json(
				outcome.error === "upstream_unavailable"
					? { error: outcome.error, warnings: outcome.warnings }
					: { error: outcome.error },
				{ status, headers: { "Cache-Control": "no-store" } },
			);
		}

		const parsed = PolyVolatilitySnapshotResponseSchema.parse(outcome.snapshot);
		ctx.log.info(
			{
				event: EVENT_NAMES.POLY_VOLATILITY_SNAPSHOT_COMPLETE,
				outcome: parsed.status,
				selector_version: parsed.selectorVersion,
				market_count: parsed.markets.length,
				eligible_count: parsed.universeCounts.eligible,
				durationMs,
			},
			"volatility snapshot served",
		);

		const headers: Record<string, string> = {
			"Server-Timing": `volatility;dur=${durationMs}`,
		};
		if (parsed.status !== "ok") {
			headers["Cache-Control"] = "no-store";
		}
		return NextResponse.json(parsed, { status: 200, headers });
	},
);
