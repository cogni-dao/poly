// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5074: a Data API rate limit on the mirror's target read waits briefly
 * instead of failing the BUY closed. Pure classification of the wait.
 */
import { PolyDataApiRateLimitedError } from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it } from "vitest";
import {
	TARGET_READ_MAX_WAIT_MS,
	targetReadRateLimitWaitMs,
} from "@/features/copy-trade/mirror-pipeline";
import { isUpstreamRateLimit } from "@/features/wallet-analysis/server/top-wallet-stats-service";

describe("targetReadRateLimitWaitMs", () => {
	it("waits out the shared cooldown the client reports", () => {
		expect(targetReadRateLimitWaitMs(new PolyDataApiRateLimitedError("/v2/positions", 2_270))).toBe(2_270);
	});
	it("waits 1s on a bare 429 without a retry hint", () => {
		expect(targetReadRateLimitWaitMs({ status: 429 })).toBe(1_000);
	});
	it("fails closed when the cooldown is longer than the cap", () => {
		expect(targetReadRateLimitWaitMs(new PolyDataApiRateLimitedError("/v2/positions", TARGET_READ_MAX_WAIT_MS + 1))).toBeNull();
	});
	it("does not wait on other errors", () => {
		expect(targetReadRateLimitWaitMs(new Error("boom"))).toBeNull();
		expect(targetReadRateLimitWaitMs({ status: 500 })).toBeNull();
		expect(targetReadRateLimitWaitMs(undefined)).toBeNull();
	});
});

describe("isUpstreamRateLimit", () => {
	it("treats a client cooldown skip as a rate limit", () => {
		expect(isUpstreamRateLimit("Polymarket Data API rate-limit cooldown active; skipped /v2/trades (retry in 331ms)")).toBe(true);
	});
});
