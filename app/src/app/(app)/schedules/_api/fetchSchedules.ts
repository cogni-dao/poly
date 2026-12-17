// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/schedules/_api/fetchSchedules`
 * Purpose: Client-side fetch wrapper for schedules list.
 * Scope: Calls /api/v1/schedules with type-safe contract. Does not implement business logic.
 * Invariants: Returns only the requested page with owner-scoped counts
 * Side-effects: IO
 * Links: [schedules.overview.v1.contract](../../../../contracts/schedules.overview.v1.contract.ts)
 * @internal
 */

import {
  overviewPage,
  type OverviewQuery,
} from "@/contracts/schedules.overview.v1.contract";

export async function fetchSchedules({ filter, offset, limit }: OverviewQuery) {
  const params = new URLSearchParams({
    view: "overview",
    filter,
    offset: String(offset),
    limit: String(limit),
  });
  const response = await fetch(`/api/v1/schedules?${params}`, {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
    },
    credentials: "same-origin",
    cache: "no-store",
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({
      error: "Failed to fetch schedules",
    }));
    throw new Error(error.error || `HTTP ${response.status}`);
  }

  return overviewPage.parse(await response.json());
}
