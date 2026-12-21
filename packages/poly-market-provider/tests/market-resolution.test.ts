// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/tests/market-resolution`
 * Purpose: Unit tests for `uniqueWinnerTokenId` — the single "one winner" rule shared by the outcome writer and mark-price reader (bug.5086).
 * Scope: Pure function tests; no I/O.
 * Side-effects: none
 * Links: work/items/bug.5086
 * @internal
 */

import { describe, expect, it } from "vitest";

import {
	effectivePayout,
	uniqueWinnerTokenId,
} from "../src/analysis/market-resolution.js";

const token = (token_id: string, winner: boolean) => ({ token_id, winner });

describe("uniqueWinnerTokenId", () => {
	it("returns the token id of the single winner", () => {
		expect(
			uniqueWinnerTokenId({ tokens: [token("1", false), token("2", true)] }),
		).toBe("2");
	});

	it("is null for a 50-50 market where every token is winner:false", () => {
		expect(
			uniqueWinnerTokenId({ tokens: [token("1", false), token("2", false)] }),
		).toBeNull();
	});

	it("is null for contradictory evidence with more than one winner", () => {
		expect(
			uniqueWinnerTokenId({ tokens: [token("1", true), token("2", true)] }),
		).toBeNull();
	});

	it("is null when there are no tokens", () => {
		expect(uniqueWinnerTokenId({ tokens: [] })).toBeNull();
	});
});

describe("effectivePayout", () => {
	it("keeps a recorded payout: a 0.5 split pays 0.5 on a winner, a loser or an unknown row", () => {
		expect(effectivePayout("winner", "0.5")).toBe(0.5);
		expect(effectivePayout("loser", 0.5)).toBe(0.5);
		expect(effectivePayout("unknown", "0.5")).toBe(0.5);
	});

	it("falls back to winner 1 and loser 0 when no payout is recorded", () => {
		expect(effectivePayout("winner", null)).toBe(1);
		expect(effectivePayout("winner", undefined)).toBe(1);
		expect(effectivePayout("loser", null)).toBe(0);
	});

	it("is null for an unknown or missing outcome without a payout", () => {
		expect(effectivePayout("unknown", null)).toBeNull();
		expect(effectivePayout(null, null)).toBeNull();
		expect(effectivePayout(undefined, undefined)).toBeNull();
	});

	it('treats "" and NaN as absent, never as zero', () => {
		expect(effectivePayout("winner", "")).toBe(1);
		expect(effectivePayout("winner", Number.NaN)).toBe(1);
		expect(effectivePayout("winner", "not-a-number")).toBe(1);
	});

	it("keeps a recorded 0 on a winner at 0", () => {
		expect(effectivePayout("winner", "0")).toBe(0);
		expect(effectivePayout("winner", 0)).toBe(0);
	});
});
