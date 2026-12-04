// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/tests/unit/features/copy-trade/target-book-apply-failure`
 * Purpose: Prove a throwing target book can never drop fills the chain source already drained (bug.5079).
 * Scope: Fake source + fake book; no network or database.
 * Invariants: BOOK_NEVER_DROPS_FILLS.
 * Side-effects: none
 * Links: bug.5079
 * @internal
 */

import type { Fill } from "@cogni/poly-market-provider";
import { describe, expect, it, vi } from "vitest";

import { applyBookOnFetch } from "@/features/copy-trade/target-book-reads";
import type { TargetFillBook } from "@/features/copy-trade/target-fill-book";
import { EVENT_NAMES } from "@/shared/observability/events";

function chainFill(block: number): Fill {
	return {
		target_wallet: "0x5005d16a84ceefa912d4e380cd32e7ff827875ea",
		fill_id: `chain:0x${block}:0:BUY`,
		source: "chain",
		market_id: "prediction-market:polymarket:condition",
		outcome: "YES",
		side: "BUY",
		price: 0.5,
		size_usdc: 5,
		observed_at: "2026-12-04T04:00:00.000Z",
		attributes: {
			asset: "token-1",
			condition_id: "condition",
			transaction_hash: `0x${block}`,
			log_index: 0,
			block_number: String(block),
		},
	};
}

describe("applyBookOnFetch — BOOK_NEVER_DROPS_FILLS (bug.5079)", () => {
	it("returns every drained fill and logs the registered event when applyFills throws", async () => {
		const fills = [chainFill(1), chainFill(2), chainFill(3)];
		const applyFills = vi.fn(() => {
			throw new Error("book bug");
		});
		const logger = { error: vi.fn() };
		const source = applyBookOnFetch(
			{ fetchSince: async () => ({ fills, newSince: 42 }) },
			{ applyFills } as unknown as TargetFillBook,
			() => 1_000,
			logger,
		);

		const result = await source.fetchSince(0);

		expect(applyFills).toHaveBeenCalledTimes(1);
		expect(result.fills).toEqual(fills);
		expect(result.newSince).toBe(42);
		expect(logger.error).toHaveBeenCalledWith(
			expect.objectContaining({
				event: EVENT_NAMES.POLY_MIRROR_TARGET_BOOK_APPLY_FAILED,
				fills: 3,
				err: "book bug",
			}),
			expect.any(String),
		);
	});

	it("does not log when the book applies cleanly", async () => {
		const fills = [chainFill(1)];
		const logger = { error: vi.fn() };
		const source = applyBookOnFetch(
			{ fetchSince: async () => ({ fills, newSince: 1 }) },
			{ applyFills: vi.fn() } as unknown as TargetFillBook,
			() => 1_000,
			logger,
		);
		expect((await source.fetchSince()).fills).toEqual(fills);
		expect(logger.error).not.toHaveBeenCalled();
	});
});
