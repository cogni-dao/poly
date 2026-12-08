// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * A fill label probe may only name a field a fill `raw` can carry
 * (task.1791071032). A probe on any other field never matches, so it reads and
 * detoasts the whole (wallet, condition, token) fill history to return nothing.
 */
import type { PolymarketUserTrade } from "@cogni/poly-market-provider";
import { normalizePolymarketDataApiFill } from "@cogni/poly-market-provider/adapters/polymarket";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
  FILL_RAW_LABEL_FIELDS,
  positionMetadataSelect,
} from "@/features/wallet-analysis/server/position-metadata-read";

const LABEL_NAMES = [
  "title",
  "slug",
  "eventTitle",
  "eventSlug",
  "outcome",
  "oppositeAsset",
  "opposite_token_id",
] as const;

const TRADE: PolymarketUserTrade = {
  proxyWallet: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
  side: "BUY",
  asset: "45953877158527602938687517048564712668969366599892180145846810423614781133361",
  conditionId:
    "0x302f5a4e8b475db09ef63f2df542ce3330599c3c4b4aa58173208a60229e1374",
  size: 4.967,
  price: 0.602,
  timestamp: 1713300000,
  title: "A market",
  slug: "a-market",
  eventSlug: "an-event",
  icon: "",
  outcome: "Yes",
  outcomeIndex: 0,
  transactionHash:
    "0x2c800bf0692f5b7b691a136e1413eab5298352bec342ea1a97433f8f25178b7b",
};

const render = (sqlObject: Parameters<PgDialect["sqlToQuery"]>[0]) =>
  new PgDialect().sqlToQuery(sqlObject).sql;
const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("fill label probes", () => {
  it("lists exactly the label names a data-api fill carries at the top level of raw", () => {
    const result = normalizePolymarketDataApiFill(TRADE);
    if (!result.ok) throw new Error("fixture fill must normalize");
    const topLevel = LABEL_NAMES.filter((name) => name in result.fill);
    expect(new Set(topLevel)).toEqual(FILL_RAW_LABEL_FIELDS);
  });

  it("probes poly_trader_fills once (outcome), not once per display field", () => {
    const evidence = render(
      positionMetadataSelect([
        {
          conditionId: TRADE.conditionId,
          tokenId: TRADE.asset,
          wallet: TRADE.proxyWallet,
          mode: "live",
        },
      ]),
    );
    expect(count(evidence, "poly_trader_fills p")).toBe(
      FILL_RAW_LABEL_FIELDS.size,
    );
    // The saved sources still probe every field.
    expect(count(evidence, "poly_trader_position_snapshots p")).toBe(6);
    expect(count(evidence, "poly_trader_current_positions p")).toBe(6);
  });
});
