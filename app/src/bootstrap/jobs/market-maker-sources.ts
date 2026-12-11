// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/market-maker-sources`
 * Purpose: Build the market-maker book and token-rule sources from the slice-1a
 *   market-data facts (task.1791071064: BookTop from the market-channel stream,
 *   the CLOB token-metadata reader) mapped into planner types.
 * Scope: Wiring. Returns `null` until slice 1a is on main, so the quote session
 *   never starts on guessed facts; the container logs `facts_feed_unavailable`.
 * Invariants: PLANNER_OWNS_ITS_TYPES — provider types stop here.
 * Side-effects: none today.
 * Links: task.1791071064, task.1791071054
 * @internal
 */

import type { LoggerPort } from "@cogni/poly-market-provider";

import type {
	MarketMakerBookSource,
	MarketMakerMetadataReader,
} from "@/bootstrap/jobs/market-maker-facts-feed";

export interface MarketMakerSources {
	readonly books: MarketMakerBookSource;
	readonly readMetadata: MarketMakerMetadataReader;
	close(): Promise<void>;
}

/** Slice-1a sources, or null while that stream is not on main. */
export function createMarketMakerSources(
	_logger: LoggerPort,
): MarketMakerSources | null {
	return null;
}
