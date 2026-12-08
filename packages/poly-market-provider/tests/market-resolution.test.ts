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

import { uniqueWinnerTokenId } from "../src/analysis/market-resolution.js";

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
