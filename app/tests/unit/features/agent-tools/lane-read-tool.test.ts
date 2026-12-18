// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/agent-tools/lane-read-tool`
 * Purpose: Falsifiers for `core__poly_lane_read` (task.1791071166): the listing needs no IO; a lane
 *   or arm outside the code directory is refused before any fetch; a failed fetch is a gap with no
 *   data; `select` and the size cap behave as on the account read. Pure.
 * Links: task.1791071166
 */

import { describe, expect, it, vi } from "vitest";
import { type LaneArmStampFetch, runPolyLaneReadTool } from "@/features/agent-tools";

const lanes = [
	{ lane: "preview", arms: ["rank1217-i5", "reference-01"] },
	{ lane: "candidate-a", arms: ["proof-source-01"] },
];
const stamp = {
	version: { state: "known" },
	settled: { markets: 3, net_pnl_usdc: -2.5 },
	arm: { alias: "rank1217-i5" },
};
const NOW = "2026-12-18T23:00:00.000Z";

function run(fetchArmStamp: LaneArmStampFetch, input: Parameters<typeof runPolyLaneReadTool>[1]) {
	return runPolyLaneReadTool({ lanes, fetchArmStamp, now: () => NOW }, input);
}

describe("core__poly_lane_read", () => {
	it("lists lanes and aliases with no fetch", async () => {
		const fetch = vi.fn<LaneArmStampFetch>();
		const r = await run(fetch, {});
		expect(r).toMatchObject({ status: "ok", operation: null, lane: null, lanes });
		expect(fetch).not.toHaveBeenCalled();
	});

	it("refuses an unlisted lane or arm before any fetch", async () => {
		const fetch = vi.fn<LaneArmStampFetch>();
		for (const input of [
			{ lane: "production", arm: "rank1217-i5" },
			{ lane: "preview", arm: "proof-source-01" },
			{ lane: "preview" },
		]) {
			const r = await run(fetch, input);
			expect(r).toMatchObject({ status: "unavailable", reason: "invalid_input", lanes });
			expect(r.data).toBeUndefined();
		}
		expect(fetch).not.toHaveBeenCalled();
	});

	it("returns the stamp unchanged in the envelope", async () => {
		const fetch = vi.fn<LaneArmStampFetch>(async () => ({ status: "ok", stamp }));
		const r = await run(fetch, { lane: "preview", arm: "rank1217-i5" });
		expect(fetch).toHaveBeenCalledWith("preview", "rank1217-i5");
		expect(r).toMatchObject({
			envelope: "poly.account-read.v1",
			status: "ok",
			operation: "poly.maker.arm-stamp.v1",
			lane: "preview",
			read_at: NOW,
			data: stamp,
		});
	});

	it("reports a failed fetch as a gap with no data", async () => {
		const r = await run(async () => ({ status: "failed", reason: "stamp_unreachable" }), {
			lane: "preview",
			arm: "rank1217-i5",
		});
		expect(r).toMatchObject({ status: "unavailable", reason: "source_unavailable" });
		expect(r.message).toContain("stamp_unreachable");
		expect(r.data).toBeUndefined();
		const thrown = await run(async () => {
			throw new Error("boom");
		}, { lane: "preview", arm: "rank1217-i5" });
		expect(thrown).toMatchObject({ status: "unavailable", reason: "read_failed" });
	});

	it("keeps only selected paths and refuses an oversize stamp with an outline", async () => {
		const ok = await run(async () => ({ status: "ok", stamp }), {
			lane: "preview",
			arm: "rank1217-i5",
			select: ["settled.net_pnl_usdc"],
		});
		expect(ok.data).toEqual({ settled: { net_pnl_usdc: -2.5 } });
		expect(ok.selected).toEqual(["settled.net_pnl_usdc"]);
		const big = { ...stamp, blob: "x".repeat(30_000) };
		const r = await run(async () => ({ status: "ok", stamp: big }), {
			lane: "preview",
			arm: "rank1217-i5",
		});
		expect(r).toMatchObject({ status: "unavailable", reason: "too_large" });
		expect(r.outline?.blob?.type).toBe("string");
		expect(r.data).toBeUndefined();
	});
});
