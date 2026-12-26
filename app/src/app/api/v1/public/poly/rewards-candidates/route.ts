// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/public/poly/rewards-candidates`
 * Purpose: Public GET endpoint serving ranked calm non-sports Polymarket
 *   Liquidity Rewards pools (`poly.rewards-candidates.v1`). Uses
 *   `wrapPublicRoute` with zero DB/session imports.
 * Scope: Transport only — validates `?version=`, `?slotCapUsd=`, `?limit=`,
 *   delegates to `getRewardsScannerService()`, validates against Zod contract,
 *   and sets `Cache-Control: no-store` on non-`ok` responses.
 * Invariants:
 *   - PUBLIC_SAFE: no session, DB, account, or private order identifiers.
 *   - NO_STORE_ON_INCOMPLETE: `warming`, `degraded`, `400`, and `503` return
 *     `Cache-Control: no-store`.
 * Side-effects: emits `poly.rewards.candidates.complete`.
 * Links: https://poly.cognidao.org/knowledge/liquidity-rewards-roadmap,
 *   work/items/task.1791071197
 * @public
 */

import { PolyRewardsCandidatesResponseSchema } from "@cogni/poly-node-contracts";
import { NextResponse } from "next/server";
import { wrapPublicRoute } from "@/bootstrap/http";
import { getRewardsScannerService } from "@/bootstrap/rewards-scanner";
import { EVENT_NAMES } from "@/shared/observability";

export const dynamic = "force-dynamic";

const MIN_SLOT_CAP_USD = 0.01;
const MAX_SLOT_CAP_USD = 1_000_000;
const MIN_LIMIT = 1;
const MAX_LIMIT = 50;

function parseSlotCapParam(raw: string | null): number | undefined | "invalid" {
	if (raw === null || raw.trim() === "") return undefined;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < MIN_SLOT_CAP_USD || n > MAX_SLOT_CAP_USD) {
		return "invalid";
	}
	return n;
}

function parseLimitParam(raw: string | null): number | undefined | "invalid" {
	if (raw === null || raw.trim() === "") return undefined;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < MIN_LIMIT || n > MAX_LIMIT) return "invalid";
	return n;
}

export const GET = wrapPublicRoute(
	{
		routeId: "poly.rewards.candidates",
		cacheTtlSeconds: 20,
		staleWhileRevalidateSeconds: 40,
	},
	async (ctx, request) => {
		const startedAt = performance.now();
		const params = new URL(request.url).searchParams;
		const versionParam = params.get("version") ?? undefined;
		const slotCapUsd = parseSlotCapParam(params.get("slotCapUsd"));
		const limit = parseLimitParam(params.get("limit"));

		if (slotCapUsd === "invalid" || limit === "invalid") {
			return NextResponse.json(
				{ error: "invalid_query" },
				{ status: 400, headers: { "Cache-Control": "no-store" } },
			);
		}

		const outcome = await getRewardsScannerService().getCandidates({
			version: versionParam,
			slotCapUsd,
			limit,
		});
		const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

		if (!outcome.ok) {
			const status = outcome.error === "unknown_selector_version" ? 400 : 503;
			ctx.log.info(
				{
					event: EVENT_NAMES.POLY_REWARDS_CANDIDATES_COMPLETE,
					outcome: outcome.error,
					status,
					durationMs,
				},
				"rewards candidates refused",
			);
			return NextResponse.json(
				outcome.error === "upstream_unavailable"
					? { error: outcome.error, warnings: outcome.warnings }
					: { error: outcome.error },
				{ status, headers: { "Cache-Control": "no-store" } },
			);
		}

		const parsed = PolyRewardsCandidatesResponseSchema.parse(outcome.snapshot);
		ctx.log.info(
			{
				event: EVENT_NAMES.POLY_REWARDS_CANDIDATES_COMPLETE,
				outcome: parsed.status,
				selector_version: parsed.selectorVersion,
				eligible_count: parsed.universeCounts.eligible,
				returned_count: parsed.universeCounts.returned,
				durationMs,
			},
			"rewards candidates served",
		);

		const headers: Record<string, string> = {
			"Server-Timing": `rewards;dur=${durationMs}`,
		};
		if (parsed.status !== "ok") {
			headers["Cache-Control"] = "no-store";
		}
		return NextResponse.json(parsed, { status: 200, headers });
	},
);
