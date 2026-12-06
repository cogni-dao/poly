// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Exact-count coverage contract. Since story.5031 no delta is sampled from the snapshot: the |Δ|
 * histogram reads the saved market-delta rows, so `sampled` is the full comparable population
 * (zero only when identity is ambiguous), never a count of finite edge gaps.
 */
import {
  WalletDashboardComparisonCoverageLeafSchema,
  type WalletExecutionPosition,
} from "@cogni/poly-node-contracts";
import { describe, expect, it } from "vitest";
import {
  materializeComparisonCoverage,
  unavailableComparisonCoverage,
} from "@/features/wallet-analysis/server/market-exposure-service";

function position(
  conditionId: string,
  status: "live" | "closed"
): WalletExecutionPosition {
  return {
    conditionId,
    asset: `${conditionId}-our-token`,
    status: status === "live" ? "open" : "closed",
  } as WalletExecutionPosition;
}

describe("wallet dashboard comparison coverage", () => {
  it("rejects contradictory, duplicate, and false-unavailable reason states", () => {
    const complete = {
      eligible: 2,
      comparable: 2,
      dropped: 0,
      sampled: 2,
      complete: true,
      reasons: [],
    };
    expect(WalletDashboardComparisonCoverageLeafSchema.safeParse(complete).success).toBe(true);
    expect(
      WalletDashboardComparisonCoverageLeafSchema.safeParse({
        ...complete,
        complete: false,
        reasons: ["preview_truncated", "preview_truncated"],
      }).success
    ).toBe(false);
    expect(
      WalletDashboardComparisonCoverageLeafSchema.safeParse({
        ...complete,
        complete: false,
        reasons: ["source_unavailable"],
      }).success
    ).toBe(false);
    expect(
      WalletDashboardComparisonCoverageLeafSchema.safeParse({
        ...complete,
        eligible: 3,
      }).success
    ).toBe(false);
    expect(
      WalletDashboardComparisonCoverageLeafSchema.safeParse({
        eligible: null,
        comparable: null,
        dropped: null,
        sampled: null,
        complete: false,
        reasons: ["source_unavailable"],
      }).success
    ).toBe(true);
  });

  it("keeps exact population counts and never samples a gap from the snapshot", () => {
    const coverage = materializeComparisonCoverage({
      counts: [
        { entity: "markets", status: "live", eligible: 4, comparable: 3, ambiguous: 1, source_ambiguous: false },
        { entity: "markets", status: "closed", eligible: 0, comparable: 0, ambiguous: 0, source_ambiguous: false },
        { entity: "positions", status: "live", eligible: 5, comparable: 3, ambiguous: 1, source_ambiguous: false },
        { entity: "positions", status: "closed", eligible: 0, comparable: 0, ambiguous: 0, source_ambiguous: false },
      ],
      livePositions: [
        position("cond-a", "live"),
        position("COND-B", "live"),
      ],
      closedPositions: [],
      sourceComplete: false,
      previewTruncated: true,
    });

    expect(coverage.markets.live).toEqual({
      eligible: 4,
      comparable: 3,
      dropped: 1,
      sampled: 0,
      complete: false,
      reasons: [
        "source_incomplete",
        "comparison_missing",
        "identity_ambiguous",
        "preview_truncated",
      ],
    });
    expect(coverage.positions.live.sampled).toBe(0);
    expect(coverage.positions.live.eligible).toBe(5);
  });

  it("a populated closed list is not reported as an empty sample under an incomplete source (prod 1M CEO shape)", () => {
    // Prod 3102becb: closed eligible 37 / comparable 19 / dropped 18, live 2/2/0,
    // positionStatus=partial (sourceComplete=false), preview truncated.
    const coverage = materializeComparisonCoverage({
      counts: [
        { entity: "markets", status: "live", eligible: 2, comparable: 2, ambiguous: 0, source_ambiguous: false },
        { entity: "markets", status: "closed", eligible: 37, comparable: 19, ambiguous: 0, source_ambiguous: false },
        { entity: "positions", status: "live", eligible: 2, comparable: 2, ambiguous: 0, source_ambiguous: false },
        { entity: "positions", status: "closed", eligible: 37, comparable: 19, ambiguous: 0, source_ambiguous: false },
      ],
      livePositions: [position("live-0", "live"), position("live-1", "live")],
      closedPositions: Array.from({ length: 19 }, (_, i) => position(`closed-${i}`, "closed")),
      sourceComplete: false,
      previewTruncated: true,
    });
    for (const leaf of [coverage.markets.closed, coverage.positions.closed]) {
      expect(leaf).toEqual({
        eligible: 37,
        comparable: 19,
        dropped: 18,
        sampled: 19,
        complete: false,
        reasons: ["source_incomplete", "comparison_missing", "preview_truncated"],
      });
    }
    expect(coverage.markets.live).toMatchObject({ comparable: 2, sampled: 2, complete: false });
    expect(coverage.markets.live.reasons).toEqual(["source_incomplete", "preview_truncated"]);
    expect(WalletDashboardComparisonCoverageLeafSchema.safeParse(coverage.positions.closed).success).toBe(true);
  });

  it("a complete source with every comparable position is complete", () => {
    const coverage = materializeComparisonCoverage({
      counts: [
        { entity: "markets", status: "live", eligible: 2, comparable: 2, ambiguous: 0, source_ambiguous: false },
        { entity: "markets", status: "closed", eligible: 0, comparable: 0, ambiguous: 0, source_ambiguous: false },
        { entity: "positions", status: "live", eligible: 2, comparable: 2, ambiguous: 0, source_ambiguous: false },
        { entity: "positions", status: "closed", eligible: 0, comparable: 0, ambiguous: 0, source_ambiguous: false },
      ],
      livePositions: [position("live-0", "live"), position("live-1", "live")],
      closedPositions: [],
      sourceComplete: true,
      previewTruncated: false,
    });
    expect(coverage.markets.live).toMatchObject({ comparable: 2, sampled: 2, complete: true, reasons: [] });
  });

  it("uses null counts instead of fabricated zeroes when the source fails", () => {
    const coverage = unavailableComparisonCoverage();
    expect(coverage.positions.live).toEqual({
      eligible: null,
      comparable: null,
      dropped: null,
      sampled: null,
      complete: false,
      reasons: ["source_unavailable"],
    });
  });
});
