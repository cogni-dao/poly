// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/twin-arm-stamp`
 * Purpose: Falsifiers for the published paper-arm stamp (task.1791071166): the arm body is the
 *   twin-source body plus alias and settled cost, never an account id; an unnamed alias or lane
 *   resolves to nothing; the fetch refuses a body that does not echo the alias asked for (an older
 *   build ignores `?arm=`). Pure; no database, no network.
 * Links: https://poly.cognidao.org/knowledge/production-twin
 */

import {
	type PolyAccountAlgorithmNetPnlResponse,
	PolyMakerArmStampSchema,
	type PolyMakerTwinSource,
} from "@cogni/poly-node-contracts";
import { describe, expect, it, vi } from "vitest";
import {
	armAccountFor,
	armAliasesFor,
	armStampUrl,
} from "@/bootstrap/twin/bindings";
import { type MakerRow, makerSideOf } from "@/bootstrap/twin/node-ai-maker-reads";
import { fetchArmStamp } from "@/bootstrap/twin/stamp-fetch";
import { createTwinSourceService } from "@/bootstrap/twin/twin-source-service";
import { MARKET_MAKER_REFERENCE_CONFIG } from "@/features/algorithms/market-maker/presets";

const MAKER = "poly.market-maker.two-sided" as const;
const DIGEST = "46037dc0cb10916235b0bf6daabd09145b240b58";
const T = Date.parse("2026-12-18T21:00:00.000Z");
const ACCOUNT = "fc6aa251-572a-48ec-89cd-6d38ee28ad56";

const row: MakerRow & { revision: number } = {
	assignmentId: "market-maker:preview",
	algorithmId: MAKER,
	desiredEnabled: true,
	revision: 7,
	configStatus: "available",
	effectiveConfig: {
		market: { kind: "ranked_universe", liveSlots: 4, paperSlots: 0 },
		config: { ...MARKET_MAKER_REFERENCE_CONFIG },
		maxMarkets: 4,
		risk: { nightLossStopUsd: 40, lossBudgetUsd: 50, maxOpenCostUsd: 120 },
	},
	riskStartMs: 0,
	stopStatus: null,
	stopObservedAt: null,
	observation: {
		observedRevision: 7,
		leaderEpoch: 1,
		buildSha: "a".repeat(40),
		plannerDigest: DIGEST,
		status: "ENABLED",
		observedAt: new Date(T).toISOString(),
		freshUntil: null,
		availabilityReason: null,
	},
};

const settledZero = {
	markets: 3,
	fills: 12,
	buy_cost_usdc: 41.5,
	sell_proceeds_usdc: 0,
	settlement_usdc: 39,
	fees_usdc: 0,
	net_pnl_usdc: -2.5,
	maker_fills: 12,
	recorded_fee_fills: 12,
	unknown_fee_fills: 0,
	fill_size_unknown: 0,
	net_short_tokens: 0,
	outcome_conflicts: 0,
	lookback_truncated: 0,
	lookback_complete: true,
};

const aggregate = (): PolyAccountAlgorithmNetPnlResponse => ({
	billing_account_id: ACCOUNT,
	algorithm_id: MAKER,
	window_start: new Date(T - 7 * 86_400_000).toISOString(),
	window_end: new Date(T).toISOString(),
	lookback_start: new Date(T - 14 * 86_400_000).toISOString(),
	read_at: new Date(T).toISOString(),
	outcomes_as_of: new Date(T - 60_000).toISOString(),
	modes: ["paper"],
	settled: settledZero,
	open: { markets: 2, cost_usdc: 18.25 },
	orders: { placed: 30, taker: 0, unproven: 0 },
	spine: "poly_copy_trade_fills",
});

function service(over: { armAlias?: string } = {}) {
	return createTwinSourceService({
		sourceAccountId: ACCOUNT,
		readSide: async () => ({ status: "ok", side: makerSideOf(row, "paper") }),
		readNetPnl: async () => ({ status: "ok", aggregate: aggregate() }),
		now: () => T + 5 * 60_000,
		...over,
	});
}

describe("arm stamp service", () => {
	it("adds the alias and settled cost, and never an account id", async () => {
		const r = await service({ armAlias: "rank1217-i5" })({ settled: true });
		expect(r.status).toBe("ok");
		if (r.status !== "ok") return;
		const body = PolyMakerArmStampSchema.parse(r.body);
		expect(body.arm).toEqual({
			alias: "rank1217-i5",
			buy_cost_usdc: 41.5,
			open_markets: 2,
			open_cost_usdc: 18.25,
		});
		expect(body.settled?.net_pnl_usdc).toBe(-2.5);
		expect(JSON.stringify(body)).not.toContain(ACCOUNT);
	});

	it("keeps cost unknown, not zero, when the settled part is not requested", async () => {
		const r = await service({ armAlias: "rank1217-i5" })({ settled: false });
		expect(r.status === "ok" && PolyMakerArmStampSchema.parse(r.body).arm).toEqual({
			alias: "rank1217-i5",
			buy_cost_usdc: null,
			open_markets: null,
			open_cost_usdc: null,
		});
	});

	it("leaves the production twin body without an arm block", async () => {
		const r = await service()({ settled: true });
		expect(r.status === "ok" && "arm" in r.body).toBe(false);
	});
});

describe("arm bindings", () => {
	it("names the six preview arms and the candidate-a proof arm", () => {
		expect(armAliasesFor("preview")).toEqual([
			"reference-01",
			"hedge-100-01",
			"rank1217-i5",
			"rank1217-u4",
			"rank1217-h103",
			"rank1217-s3",
		]);
		expect(armAliasesFor("candidate-a")).toEqual(["proof-source-01"]);
		expect(armAliasesFor("production")).toEqual([]);
	});

	it("resolves nothing for an unnamed alias, lane or prototype key", () => {
		expect(armAccountFor("preview", "rank1217-i5")).toBe(ACCOUNT);
		expect(armAccountFor("preview", "nope")).toBeNull();
		expect(armAccountFor("preview", "constructor")).toBeNull();
		expect(armAccountFor("production", "rank1217-i5")).toBeNull();
		expect(armStampUrl("preview", "rank1217-i5")).toBe(
			"https://poly-preview.cognidao.org/api/v1/public/poly/maker-twin-source?arm=rank1217-i5&settled=1",
		);
		expect(armStampUrl("preview", "proof-source-01")).toBeNull();
		expect(armStampUrl("https://evil.example", "rank1217-i5")).toBeNull();
	});
});

describe("fetchArmStamp", () => {
	const respond = (body: unknown) =>
		vi.fn(async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;

	it("refuses a twin body from a build that ignores ?arm=", async () => {
		const r = await service()({ settled: true });
		const twin = (r.status === "ok" ? r.body : null) as PolyMakerTwinSource;
		expect(await fetchArmStamp("https://x.invalid", "rank1217-i5", respond(twin))).toEqual({
			status: "failed",
			reason: "stamp_invalid",
		});
	});

	it("refuses a stamp for another alias, and accepts its own", async () => {
		const r = await service({ armAlias: "rank1217-u4" })({ settled: true });
		const body = r.status === "ok" ? r.body : null;
		expect(await fetchArmStamp("https://x.invalid", "rank1217-i5", respond(body))).toEqual({
			status: "failed",
			reason: "stamp_alias_mismatch",
		});
		expect((await fetchArmStamp("https://x.invalid", "rank1217-u4", respond(body))).status).toBe("ok");
	});
});
