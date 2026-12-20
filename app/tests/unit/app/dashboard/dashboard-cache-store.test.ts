// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Admission rules for the saved dashboard copy: build, age, shape, allowlist. */
import { describe, expect, it } from "vitest";
import {
	isPersistedDashboardQueryKey,
	isRefusal,
	isSavableSnapshot,
} from "@/app/(app)/dashboard/_hooks/DashboardCacheBoundary";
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

	it("saves only the portfolio snapshot", () => {
		expect(
			isPersistedDashboardQueryKey(["dashboard-wallet-snapshot", "1W"]),
		).toBe(true);
		expect(
			isPersistedDashboardQueryKey([
				"dashboard-market-deltas",
				"aggregate",
				"1D",
			]),
		).toBe(false);
		expect(isPersistedDashboardQueryKey(["poly-wallet-status"])).toBe(false);
		expect(
			isPersistedDashboardQueryKey(["account-algorithms", "owner", "user-a"]),
		).toBe(false);
	});

	it("never saves a snapshot with an unavailable leg", () => {
		expect(isSavableSnapshot({ warnings: [{ code: "orders_stale" }] })).toBe(
			true,
		);
		// Chronic on the production CEO account; must not block saving.
		expect(
			isSavableSnapshot({ warnings: [{ code: "wallet_total_unavailable" }] }),
		).toBe(true);
		expect(
			isSavableSnapshot({ warnings: [{ code: "positions_unavailable" }] }),
		).toBe(false);
		expect(isSavableSnapshot(undefined)).toBe(false);
	});

	it("treats 401, 403 and 404 as refusals that purge the saved copy", () => {
		for (const status of [401, 403, 404]) {
			expect(isRefusal(Object.assign(new Error("x"), { status }))).toBe(true);
		}
		expect(isRefusal(Object.assign(new Error("x"), { status: 500 }))).toBe(
			false,
		);
		expect(isRefusal(new Error("network"))).toBe(false);
	});
});
