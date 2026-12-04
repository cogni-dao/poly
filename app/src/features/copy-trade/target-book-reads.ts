// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/target-book-reads`
 * Purpose: Book-first target reads for the mirror pipeline (bug.5074). The chain-fed fill book answers the per-fill condition position and the whole-book value when it can; any unavailable answer runs the injected Data API fallback, unchanged.
 * Scope: Composition only. The Data API reads arrive as injected closures; this file calls neither the Data API nor RPC, and holds no state of its own.
 * Invariants:
 *   - HOT_PATH_NO_DATA_API — an available book answer makes zero fallback calls.
 *   - FALLBACK_IS_THE_EXISTING_READ — an unavailable book answer (or a fill without chain coordinates) runs the injected per-fill read; a failed read throws, so the pipeline fails closed. Zero is never substituted.
 *   - APPLY_ON_ARRIVAL — `applyBookOnFetch` runs right after `fetchSince`, before any per-fill logic can return early.
 *   - BOOK_NEVER_DROPS_FILLS — the chain source's buffer is already spliced when `fetchSince` returns, so a book failure is logged and swallowed: the drained fills still reach the pipeline (their decisions fall back to the Data API read).
 * Side-effects: none
 * Links: ./target-fill-book.ts, work/items/bug.5074
 * @public
 */

import type { Fill, LoggerPort } from "@cogni/poly-market-provider";

import type { WalletActivitySource } from "@/features/wallet-watch";
import { EVENT_NAMES } from "@/shared/observability/events";

import {
	type BookFill,
	bookFillFromFill,
	type TargetFillBook,
} from "./target-fill-book";
import type {
	TargetConditionPositionView,
	TargetPortfolioValueRead,
	TargetPositionRead,
} from "./types";

/**
 * Wrap a source so every drained fill reaches the book right after
 * `fetchSince` and before the caller's per-fill loop. Fills without chain
 * coordinates are skipped (their decision falls back).
 */
export function applyBookOnFetch<S extends WalletActivitySource>(
	source: S,
	book: TargetFillBook,
	now_ms: () => number,
	logger: Pick<LoggerPort, "error">,
): S {
	return {
		...source,
		async fetchSince(since) {
			const result = await source.fetchSince(since);
			const applied: BookFill[] = [];
			for (const fill of result.fills) {
				const bookFill = bookFillFromFill(fill);
				if (bookFill) applied.push(bookFill);
			}
			try {
				book.applyFills(applied, now_ms());
			} catch (err) {
				// The drain already emptied the source buffer; throwing here would
				// lose every fill in `result` (bug.5079). Log and still return them.
				logger.error(
					{
						event: EVENT_NAMES.POLY_MIRROR_TARGET_BOOK_APPLY_FAILED,
						fills: result.fills.length,
						err: err instanceof Error ? err.message : String(err),
					},
					"mirror target book: applyFills threw — fills still delivered, decisions fall back to the Data API",
				);
			}
			return result;
		},
	};
}

/**
 * The per-fill Data API fallback failed. Carries why the book could not answer,
 * so a window of `target_position_unavailable` skips is diagnosable from the
 * pipeline's own log line. `message` and `cause` are the original error's.
 */
export class TargetFallbackReadError extends Error {
	constructor(
		cause: unknown,
		readonly book_unavailable_reason: string,
	) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "TargetFallbackReadError";
	}
}

export function createBookFirstTargetReads(args: {
	book: TargetFillBook;
	now_ms: () => number;
	/** The existing per-fill Data API condition read. */
	readConditionFallback: (
		conditionId: string,
	) => Promise<TargetConditionPositionView>;
	/** The existing whole-book Data API value read. */
	readPortfolioFallback: () => Promise<number>;
}): {
	getTargetConditionPosition: (params: {
		targetWallet: string;
		conditionId: string;
		fill: Fill;
	}) => Promise<TargetPositionRead>;
	getTargetPortfolioCurrentValue: (
		targetWallet: string,
	) => Promise<TargetPortfolioValueRead>;
} {
	const { book, now_ms } = args;
	return {
		async getTargetConditionPosition(params) {
			const bookFill = bookFillFromFill(params.fill);
			let reason = "no_fill_key"; // the fill lacks chain coordinates
			if (bookFill) {
				const read = book.viewAsOf({
					condition_id: params.conditionId,
					fill: bookFill,
					now_ms: now_ms(),
				});
				if (read.status === "available") {
					return {
						view: read.view,
						source: "book",
						book_age_ms: read.book_age_ms,
						book_rows_after_fill: read.rows_after_fill,
						book_unavailable_reason: null,
					};
				}
				reason = read.reason;
			}
			try {
				return {
					view: await args.readConditionFallback(params.conditionId),
					source: "fallback",
					book_age_ms: null,
					book_rows_after_fill: null,
					book_unavailable_reason: reason,
				};
			} catch (err) {
				throw new TargetFallbackReadError(err, reason);
			}
		},
		async getTargetPortfolioCurrentValue() {
			const booked = book.portfolioValue(now_ms());
			if (booked) {
				return {
					valueUsdc: booked.value_usdc,
					observedAtMs: booked.observed_at_ms,
				};
			}
			const valueUsdc = await args.readPortfolioFallback();
			return { valueUsdc, observedAtMs: now_ms() };
		},
	};
}
