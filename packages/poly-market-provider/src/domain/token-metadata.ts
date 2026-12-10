// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/domain/token-metadata`
 * Purpose: The token-metadata fact — the venue rules for quoting one outcome token (tick, minimum order size, fee schedule, negRisk, accepting orders, closed) — read from the public CLOB market endpoints and cached per condition.
 * Scope: Pure types only. The reader lives in `adapters/polymarket/polymarket.token-metadata.ts`.
 * Invariants:
 *   - UNKNOWN_IS_UNAVAILABLE — a failed, unparseable or inconsistent read is a `TokenMetadataUnavailable` with one named reason, never a default tick, size or fee.
 *   - FEE_FROM_SCHEDULE — the fee rate is the CLOB `/clob-markets/{conditionId}` `fd {r, e, to}` schedule. `maker_base_fee`, `taker_base_fee` and `/fee-rate` are an on/off flag, not a rate (polymarket-taker-fees), so they are never read as one.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-maker-pricing-engine, https://poly.cognidao.org/knowledge/polymarket-taker-fees, work item task.1791071064
 * @public
 */

/** Token metadata is stale after 10 minutes (market-maker-pricing-engine §Inputs). */
export const TOKEN_METADATA_STALE_AFTER_MS = 600_000;

/** Polymarket fee schedule exactly as `/clob-markets` reports it: `fd.r` rate, `fd.e` exponent, `fd.to` taker-only. */
export interface PolymarketFeeSchedule {
  readonly rate: number;
  readonly exponent: number;
  readonly takerOnly: boolean;
}

export interface TokenMetadata {
  readonly conditionId: string;
  readonly tokenId: string;
  /** Outcome label from the market, e.g. `Cavaliers`. */
  readonly outcome: string;
  readonly tickSize: number;
  /** Minimum limit-order size, in shares. */
  readonly minOrderSize: number;
  readonly negRisk: boolean;
  readonly acceptingOrders: boolean;
  readonly closed: boolean;
  /** `null` means the venue reports fees disabled for this market (`fd: null`), not "unknown". */
  readonly feeSchedule: PolymarketFeeSchedule | null;
  /** Wall-clock epoch ms when the condition was read from the CLOB. */
  readonly observedAtMs: number;
}

export type TokenMetadataUnavailableReason =
  /** Not a 66-character `0x` condition id. */
  | "invalid_condition_id"
  /** The CLOB answered non-2xx. */
  | "http_error"
  /** Transport failure or timeout. */
  | "network"
  /** A required field is missing or out of range. */
  | "malformed"
  /** The token id is not one of this market's outcome tokens. */
  | "token_not_in_market";

export interface TokenMetadataAvailable {
  readonly status: "available";
  readonly metadata: TokenMetadata;
  /** `cache` when served from the per-condition cache. */
  readonly source: "clob" | "cache";
}

export interface TokenMetadataUnavailable {
  readonly status: "unavailable";
  readonly conditionId: string;
  readonly tokenId: string;
  readonly reason: TokenMetadataUnavailableReason;
  readonly detail?: string;
}

export type TokenMetadataRead = TokenMetadataAvailable | TokenMetadataUnavailable;
