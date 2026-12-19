// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Admission rules for the saved dashboard copy: build, age, shape, allowlist. */
import { describe, expect, it } from "vitest";
import { isPersistedDashboardQueryKey } from "@/app/(app)/dashboard/_hooks/DashboardCacheBoundary";
import {
	DASHBOARD_CACHE_MAX_AGE_MS,
	dashboardCacheBuster,
	dashboardCacheKey,
	isUsableDashboardRecord,
} from "@/app/(app)/dashboard/_lib/dashboard-cache-store";

const NOW = Date.parse("2026-12-19T21:00:00.000Z");
const BUSTER = dashboardCacheBuster("abc123");
const record = (overrides: Record<string, unknown> = {}) => ({
	buster: BUSTER,
	savedAt: NOW - 60_000,
	state: { queries: [], mutations: [] },
	...overrides,
});

describe("isUsableDashboardRecord", () => {
	it("admits a same-build record younger than the max age", () => {
		expect(isUsableDashboardRecord(record(), BUSTER, NOW)).toBe(true);
	});

	it("drops a record saved by another build", () => {
		expect(
			isUsableDashboardRecord(
				record({ buster: dashboardCacheBuster("old") }),
				BUSTER,
				NOW,
			),
		).toBe(false);
	});

	it("drops a record at or beyond the max age", () => {
		expect(
			isUsableDashboardRecord(
				record({ savedAt: NOW - DASHBOARD_CACHE_MAX_AGE_MS }),
				BUSTER,
				NOW,
			),
		).toBe(false);
	});

	it("drops malformed records", () => {
		expect(isUsableDashboardRecord(undefined, BUSTER, NOW)).toBe(false);
		expect(isUsableDashboardRecord(record({ state: null }), BUSTER, NOW)).toBe(
			false,
		);
		expect(
			isUsableDashboardRecord(record({ state: { queries: "x" } }), BUSTER, NOW),
		).toBe(false);
	});
});

describe("dashboard cache scope", () => {
	it("keys one record per principal", () => {
		expect(dashboardCacheKey("user-a")).not.toBe(dashboardCacheKey("user-b"));
	});

	it("saves wallet, market, maker and status reads but never algorithm controls", () => {
		expect(
			isPersistedDashboardQueryKey(["dashboard-wallet-snapshot", "1W"]),
		).toBe(true);
		expect(
			isPersistedDashboardQueryKey([
				"dashboard-market-deltas",
				"aggregate",
				"1D",
			]),
		).toBe(true);
		expect(
			isPersistedDashboardQueryKey(["poly-maker-activity", "all", 50]),
		).toBe(true);
		expect(isPersistedDashboardQueryKey(["poly-wallet-status"])).toBe(true);
		expect(
			isPersistedDashboardQueryKey(["account-algorithms", "owner", "user-a"]),
		).toBe(false);
		expect(isPersistedDashboardQueryKey(["dashboard-runs", "user"])).toBe(
			false,
		);
	});
});
