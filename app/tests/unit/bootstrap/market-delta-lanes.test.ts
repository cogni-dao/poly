// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Lane gate of the market-delta writer (story.5031): production and candidate-a run it; nothing else does. */
import { describe, expect, it } from "vitest";
import {
	isMarketDeltaWriterLane,
	MARKET_DELTA_WRITER_LANES,
} from "@/bootstrap/jobs/market-delta-lanes";

describe("market-delta writer lanes", () => {
	it.each(["production", "candidate-a"])("runs on %s", (lane) => {
		expect(isMarketDeltaWriterLane(lane)).toBe(true);
	});

	it.each(["preview", "local", "", "Production", undefined])(
		"does not run on %s",
		(lane) => {
			expect(isMarketDeltaWriterLane(lane)).toBe(false);
		},
	);

	it("is exactly the two lanes", () => {
		expect([...MARKET_DELTA_WRITER_LANES].sort()).toEqual([
			"candidate-a",
			"production",
		]);
	});
});
