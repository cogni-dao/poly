// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/port/venue-stream.port`
 * Purpose: Venue-neutral quote/stream port and pure envelope builders for
 *   joining Polymarket and Kalshi market quotes under `poly.venue-quote.v1`.
 * Scope: Structural TS types and pure transforms only. Zero Node built-ins,
 *   zero env vars, zero runtime Zod cross-package imports (avoids v3/v4 split).
 * Invariants:
 *   - UNKNOWN_IS_NULL: unobserved numeric fields stay `null`, never `0`.
 *   - PACKAGES_NO_ENV, NO_FAKE_DEFAULTS.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/maximum-volatility-radar,
 *   work/items/task.1791071344
 * @public
 */

export type VenueStreamId = "polymarket" | "kalshi";
export type VenueStreamQuoteStatus =
	| "live"
	| "stale"
	| "unmatched"
	| "unavailable";
export type VenueStreamUnavailabilityReason =
	| "credentials_missing"
	| "stream_disconnected"
	| "no_confident_match"
	| "stale_quote"
	| "invalid_book";
export type VenueStreamState =
	| "disabled"
	| "connecting"
	| "live"
	| "reconnecting"
	| "error";

export interface VenueStreamAttribution {
	readonly label: string;
	readonly url: string;
	readonly jurisdictionScope: "global" | "us" | "both";
	readonly isExactMarketUrl: boolean;
}

export interface VenueQuoteEnvelope {
	readonly envelopeVersion: "poly.venue-quote.v1";
	readonly venue: VenueStreamId;
	readonly conditionId: string;
	readonly venueMarketId: string | null;
	readonly status: VenueStreamQuoteStatus;
	readonly outcomes: readonly [string, string];
	readonly mid: number | null;
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	readonly spreadCents: number | null;
	readonly volumeUsd: number | null;
	readonly liquidityUsd: number | null;
	readonly asOfMs: number | null;
	readonly invertedFromVenue: boolean;
	readonly matchConfidence: number | null;
	readonly matchKey: string | null;
	readonly attribution: VenueStreamAttribution;
	readonly unavailabilityReason: VenueStreamUnavailabilityReason | null;
}

export interface VenueTickerUpdate {
	readonly venue: VenueStreamId;
	readonly venueMarketId: string;
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	readonly lastPrice: number | null;
	readonly volumeUsd: number | null;
	readonly liquidityUsd: number | null;
	readonly asOfMs: number;
}

export type VenueQuoteUpdateListener = (update: VenueTickerUpdate) => void;

export interface VenueStreamPort {
	readonly venue: VenueStreamId;
	getState(): VenueStreamState;
	subscribeTickers(tickers: readonly string[]): void;
	getSnapshot(venueMarketId: string): VenueTickerUpdate | null;
	onUpdate(listener: VenueQuoteUpdateListener): () => void;
	start(): void;
	stop(): void;
}

export const KALSHI_FALLBACK_URL = "https://kalshi.com";
const KALSHI_SERIES_REGEX = /^[A-Z0-9]+$/i;

function isValidUnitProb(n: number | null | undefined): n is number {
	return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
}

function finiteNonNegative(n: number | null | undefined): number | null {
	return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Validate `0 <= bid <= ask <= 1`, optionally flip orientation for inverted
 * venue outcomes (`bid' = 1 - ask`, `ask' = 1 - bid`), and derive mid/spread.
 */
export function normalizeBinaryBook(input: {
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	readonly lastPrice?: number | null;
	readonly invert: boolean;
}): {
	readonly mid: number | null;
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	readonly spreadCents: number | null;
	readonly valid: boolean;
} {
	const { bestBid, bestAsk, lastPrice, invert } = input;
	const isDegenerateEmptyBook =
		bestBid === bestAsk && (bestBid === 0 || bestBid === 1);
	if (
		isValidUnitProb(bestBid) &&
		isValidUnitProb(bestAsk) &&
		!isDegenerateEmptyBook
	) {
		if (bestAsk < bestBid) {
			return {
				mid: null,
				bestBid: null,
				bestAsk: null,
				spreadCents: null,
				valid: false,
			};
		}
		const rawMid = (bestBid + bestAsk) / 2;
		const adjBid = invert ? Math.max(0, Math.min(1, 1 - bestAsk)) : bestBid;
		const adjAsk = invert ? Math.max(0, Math.min(1, 1 - bestBid)) : bestAsk;
		const adjMid = invert ? Math.max(0, Math.min(1, 1 - rawMid)) : rawMid;
		const spreadCents = Math.max(
			0,
			Math.round((adjAsk - adjBid) * 10_000) / 100,
		);
		return {
			mid: adjMid,
			bestBid: adjBid,
			bestAsk: adjAsk,
			spreadCents,
			valid: true,
		};
	}
	if (isValidUnitProb(lastPrice) && lastPrice > 0 && lastPrice < 1) {
		const adjMid = invert ? Math.max(0, Math.min(1, 1 - lastPrice)) : lastPrice;
		return {
			mid: adjMid,
			bestBid: null,
			bestAsk: null,
			spreadCents: null,
			valid: true,
		};
	}
	return {
		mid: null,
		bestBid: null,
		bestAsk: null,
		spreadCents: null,
		valid: false,
	};
}

export function buildPolymarketVenueEnvelope(input: {
	readonly conditionId: string;
	readonly outcomes: readonly [string, string];
	readonly mid: number;
	readonly bestBid: number;
	readonly bestAsk: number;
	readonly spreadCents: number | null;
	readonly volumeUsd: number | null;
	readonly liquidityUsd: number | null;
	readonly asOfMs: number;
	readonly polymarketUrl: string;
}): VenueQuoteEnvelope {
	const book = normalizeBinaryBook({
		bestBid: input.bestBid,
		bestAsk: input.bestAsk,
		lastPrice: input.mid,
		invert: false,
	});
	return {
		envelopeVersion: "poly.venue-quote.v1",
		venue: "polymarket",
		conditionId: input.conditionId,
		venueMarketId: input.conditionId,
		status: book.valid ? "live" : "unavailable",
		outcomes: [input.outcomes[0], input.outcomes[1]],
		mid: book.mid,
		bestBid: book.bestBid,
		bestAsk: book.bestAsk,
		spreadCents: book.valid
			? (finiteNonNegative(input.spreadCents) ?? book.spreadCents)
			: null,
		volumeUsd: finiteNonNegative(input.volumeUsd),
		liquidityUsd: finiteNonNegative(input.liquidityUsd),
		asOfMs: Number.isFinite(input.asOfMs) ? input.asOfMs : null,
		invertedFromVenue: false,
		matchConfidence: 1,
		matchKey: `poly:${input.conditionId}`,
		attribution: {
			label: "Polymarket",
			url: input.polymarketUrl,
			jurisdictionScope: "global",
			isExactMarketUrl: true,
		},
		unavailabilityReason: book.valid ? null : "invalid_book",
	};
}

export function buildKalshiVenueUrl(seriesTicker: string | null | undefined): {
	readonly url: string;
	readonly isExactMarketUrl: boolean;
} {
	const trimmed = seriesTicker?.trim() ?? "";
	if (trimmed.length > 0 && KALSHI_SERIES_REGEX.test(trimmed)) {
		return {
			url: `https://kalshi.com/markets/${trimmed.toLowerCase()}`,
			isExactMarketUrl: true,
		};
	}
	return { url: KALSHI_FALLBACK_URL, isExactMarketUrl: false };
}

export function buildKalshiVenueEnvelope(input: {
	readonly conditionId: string;
	readonly outcomes: readonly [string, string];
	readonly status: VenueStreamQuoteStatus;
	readonly venueMarketId?: string | null;
	readonly seriesTicker?: string | null;
	readonly bestBid?: number | null;
	readonly bestAsk?: number | null;
	readonly lastPrice?: number | null;
	readonly volumeUsd?: number | null;
	readonly liquidityUsd?: number | null;
	readonly asOfMs?: number | null;
	readonly invertedFromVenue?: boolean;
	readonly matchConfidence?: number | null;
	readonly matchKey?: string | null;
	readonly unavailabilityReason?: VenueStreamUnavailabilityReason | null;
}): VenueQuoteEnvelope {
	const invert = input.invertedFromVenue === true;
	const link = buildKalshiVenueUrl(input.seriesTicker);
	const outcomes: [string, string] = [input.outcomes[0], input.outcomes[1]];

	if (input.status === "unmatched" || input.status === "unavailable") {
		return {
			envelopeVersion: "poly.venue-quote.v1",
			venue: "kalshi",
			conditionId: input.conditionId,
			venueMarketId: input.venueMarketId ?? null,
			status: input.status,
			outcomes,
			mid: null,
			bestBid: null,
			bestAsk: null,
			spreadCents: null,
			volumeUsd: null,
			liquidityUsd: null,
			asOfMs:
				typeof input.asOfMs === "number" && Number.isFinite(input.asOfMs)
					? input.asOfMs
					: null,
			invertedFromVenue: invert,
			matchConfidence:
				typeof input.matchConfidence === "number" &&
				Number.isFinite(input.matchConfidence) &&
				input.matchConfidence >= 0 &&
				input.matchConfidence <= 1
					? input.matchConfidence
					: null,
			matchKey: input.matchKey ?? null,
			attribution: {
				label: "Kalshi",
				url: input.status === "unmatched" ? KALSHI_FALLBACK_URL : link.url,
				jurisdictionScope: "us",
				isExactMarketUrl:
					input.status === "unmatched" ? false : link.isExactMarketUrl,
			},
			unavailabilityReason:
				input.unavailabilityReason ??
				(input.status === "unmatched"
					? "no_confident_match"
					: "stream_disconnected"),
		};
	}

	const book = normalizeBinaryBook({
		bestBid: input.bestBid ?? null,
		bestAsk: input.bestAsk ?? null,
		lastPrice: input.lastPrice ?? null,
		invert,
	});

	if (!book.valid) {
		return {
			envelopeVersion: "poly.venue-quote.v1",
			venue: "kalshi",
			conditionId: input.conditionId,
			venueMarketId: input.venueMarketId ?? null,
			status: "unavailable",
			outcomes,
			mid: null,
			bestBid: null,
			bestAsk: null,
			spreadCents: null,
			volumeUsd: finiteNonNegative(input.volumeUsd),
			liquidityUsd: finiteNonNegative(input.liquidityUsd),
			asOfMs:
				typeof input.asOfMs === "number" && Number.isFinite(input.asOfMs)
					? input.asOfMs
					: null,
			invertedFromVenue: invert,
			matchConfidence: input.matchConfidence ?? null,
			matchKey: input.matchKey ?? null,
			attribution: {
				label: "Kalshi",
				url: link.url,
				jurisdictionScope: "us",
				isExactMarketUrl: link.isExactMarketUrl,
			},
			unavailabilityReason: "invalid_book",
		};
	}

	return {
		envelopeVersion: "poly.venue-quote.v1",
		venue: "kalshi",
		conditionId: input.conditionId,
		venueMarketId: input.venueMarketId ?? null,
		status: input.status,
		outcomes,
		mid: book.mid,
		bestBid: book.bestBid,
		bestAsk: book.bestAsk,
		spreadCents: book.spreadCents,
		volumeUsd: finiteNonNegative(input.volumeUsd),
		liquidityUsd: finiteNonNegative(input.liquidityUsd),
		asOfMs:
			typeof input.asOfMs === "number" && Number.isFinite(input.asOfMs)
				? input.asOfMs
				: null,
		invertedFromVenue: invert,
		matchConfidence: input.matchConfidence ?? null,
		matchKey: input.matchKey ?? null,
		attribution: {
			label: "Kalshi",
			url: link.url,
			jurisdictionScope: "us",
			isExactMarketUrl: link.isExactMarketUrl,
		},
		unavailabilityReason:
			input.status === "stale"
				? (input.unavailabilityReason ?? "stale_quote")
				: null,
	};
}
