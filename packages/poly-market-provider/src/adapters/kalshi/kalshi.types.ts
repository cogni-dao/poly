// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/kalshi/kalshi.types`
 * Purpose: Zod schemas for raw Kalshi Trading API response shapes.
 * Scope: Pure type definitions for API response validation. Does not contain I/O or runtime logic.
 * Invariants: PACKAGES_NO_ENV.
 * Side-effects: none
 * @public
 */

import { z } from "zod";

/**
 * Raw market shape from Kalshi Trading API: GET /trade-api/v2/markets
 * Prices are dollar strings (e.g. "0.6200") — parse to float, multiply by 100 for cents, then by 100 for bps.
 * Status values: "active", "open", "closed", "settled".
 */
export const KalshiRawMarketSchema = z.object({
  ticker: z.string(),
  title: z.string(),
  event_ticker: z.string(),
  series_ticker: z.string().optional().nullable(),
  status: z.string(),
  expiration_time: z.string().optional().nullable(),
  close_time: z.string().optional().nullable(),
  floor_strike: z.number().finite().optional().nullable(),
  yes_sub_title: z.string().optional().nullable(),
  no_sub_title: z.string().optional().nullable(),
  /** Dollar-denominated string prices */
  yes_bid_dollars: z.string().default("0.0000"),
  yes_ask_dollars: z.string().default("0.0000"),
  no_bid_dollars: z.string().default("0.0000"),
  no_ask_dollars: z.string().default("0.0000"),
  /** Dollar-denominated string volumes & liquidity */
  volume_fp: z.string().default("0.00"),
  volume_24h_fp: z.string().default("0.00"),
  liquidity_dollars: z.string().optional().nullable(),
  /** Price format indicator */
  response_price_units: z.string().optional(),
});
export type KalshiRawMarket = z.infer<typeof KalshiRawMarketSchema>;

/** Kalshi paginated response envelope */
export const KalshiMarketsResponseSchema = z.object({
  markets: z.array(KalshiRawMarketSchema),
  cursor: z.string().optional().nullable(),
});
export type KalshiMarketsResponse = z.infer<typeof KalshiMarketsResponseSchema>;
