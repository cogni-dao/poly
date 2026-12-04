// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/fill-protocol`
 * Purpose: The Polymarket protocol of a target fill, decided from the fill alone.
 * Scope: Pure. No IO, no env, no logger. Reads the registry in
 *   `@cogni/poly-market-provider/adapters/polymarket`.
 * Invariants:
 *   - EXCHANGE_FROM_FILL (bug.5080) — a fill-driven order takes its protocol from the target
 *     fill: the emitter (`attributes.exchange`, `protocolFromEmitter`) and the token-id layout
 *     (`attributes.asset`, `ledgerFromPositionId`). There is NEVER a network lookup on the fill
 *     path, so a market-data outage cannot block a fill-driven order.
 *   - EMITTER_AND_LAYOUT_AGREE — when both are known they must name the same protocol. A
 *     disagreement is `protocol_mismatch` and fails closed (the caller logs it and skips).
 *   - UNKNOWN_PROTOCOL_IS_UNAVAILABLE — an unknown emitter, or neither signal, is unavailable.
 *     It is never defaulted.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-protocol-v2-adoption, work/items/bug.5080
 * @public
 */

import type { Fill } from "@cogni/poly-market-provider";
import {
  ledgerFromPositionId,
  type PolymarketProtocol,
  protocolFromEmitter,
} from "@cogni/poly-market-provider/adapters/polymarket";

export type FillProtocol =
  | {
      readonly ok: true;
      readonly protocol: PolymarketProtocol;
      readonly source: "emitter" | "token_layout";
    }
  | {
      readonly ok: false;
      readonly detail: "protocol_mismatch" | "unknown_exchange" | "no_signal";
    };

export function protocolForFill(fill: Pick<Fill, "attributes">): FillProtocol {
  const exchange = fill.attributes?.exchange;
  const asset = fill.attributes?.asset;
  const fromEmitter =
    typeof exchange === "string" && exchange.length > 0
      ? protocolFromEmitter(exchange)
      : undefined;
  const fromLayout =
    typeof asset === "string" && asset.length > 0
      ? ledgerFromPositionId(asset)
      : null;

  // An emitter that is present but outside the registry is unavailable.
  if (fromEmitter === null) return { ok: false, detail: "unknown_exchange" };
  if (fromEmitter !== undefined) {
    if (fromLayout !== null && fromLayout !== fromEmitter) {
      return { ok: false, detail: "protocol_mismatch" };
    }
    return { ok: true, protocol: fromEmitter, source: "emitter" };
  }
  if (fromLayout !== null) {
    return { ok: true, protocol: fromLayout, source: "token_layout" };
  }
  return { ok: false, detail: "no_signal" };
}
