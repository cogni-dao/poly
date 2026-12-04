// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5080 EXCHANGE_FROM_FILL — the fill's protocol comes from the fill alone
 * (emitter + token-id layout). No resolver, no network: this module imports none.
 */

import {
  POLYGON_POLYMARKET_EXCHANGE_V2,
  POLYGON_POLYMARKET_EXCHANGE_V3,
  POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it } from "vitest";

import { protocolForFill } from "@/features/copy-trade/fill-protocol";

const V2_ASSET = (
  (1n << 248n) |
  (0xabcdef0123456789n << 120n) |
  (2n << 104n) |
  1n
).toString();
const CTF_ASSET = "4242424242424242424242424242424242424242";
const fill = (attributes: Record<string, unknown> | undefined) => ({
  attributes,
});

describe("protocolForFill", () => {
  it("takes the protocol from the emitter (case-insensitive)", () => {
    expect(
      protocolForFill(
        fill({
          exchange: POLYGON_POLYMARKET_EXCHANGE_V3.toLowerCase(),
          asset: V2_ASSET,
        })
      )
    ).toEqual({ ok: true, protocol: "pm_v2", source: "emitter" });
    expect(
      protocolForFill(
        fill({
          exchange: POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2,
          asset: CTF_ASSET,
        })
      )
    ).toEqual({ ok: true, protocol: "ctf", source: "emitter" });
  });

  it("uses the emitter alone when the asset is unusable", () => {
    expect(
      protocolForFill(
        fill({ exchange: POLYGON_POLYMARKET_EXCHANGE_V2, asset: "token-1" })
      )
    ).toMatchObject({ ok: true, protocol: "ctf" });
  });

  it("derives the protocol from the token-id layout when the fill has no emitter", () => {
    expect(protocolForFill(fill({ asset: V2_ASSET }))).toEqual({
      ok: true,
      protocol: "pm_v2",
      source: "token_layout",
    });
    expect(protocolForFill(fill({ asset: CTF_ASSET }))).toEqual({
      ok: true,
      protocol: "ctf",
      source: "token_layout",
    });
  });

  it("fails closed when the emitter and the layout disagree", () => {
    expect(
      protocolForFill(
        fill({ exchange: POLYGON_POLYMARKET_EXCHANGE_V3, asset: CTF_ASSET })
      )
    ).toEqual({ ok: false, detail: "protocol_mismatch" });
    expect(
      protocolForFill(
        fill({ exchange: POLYGON_POLYMARKET_EXCHANGE_V2, asset: V2_ASSET })
      )
    ).toEqual({ ok: false, detail: "protocol_mismatch" });
  });

  it("is unavailable, never defaulted, for an unknown emitter or no signal", () => {
    expect(
      protocolForFill(
        fill({
          exchange: "0x1234567890123456789012345678901234567890",
          asset: V2_ASSET,
        })
      )
    ).toEqual({ ok: false, detail: "unknown_exchange" });
    expect(protocolForFill(fill({ asset: "token-1" }))).toEqual({
      ok: false,
      detail: "no_signal",
    });
    expect(protocolForFill(fill(undefined))).toEqual({
      ok: false,
      detail: "no_signal",
    });
  });
});
