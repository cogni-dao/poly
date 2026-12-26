// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	formatTickAge,
	getTickAgeSubscriberCount,
	subscribeTickAgeClock,
} from "@/features/volatility/hooks/tickAgeClock";

describe("formatTickAge", () => {
	it("formats sub-10s with milliseconds, 10-59s cleanly, and >=60s capped", () => {
		expect(formatTickAge(-50, false)).toBe("-0.000s");
		expect(formatTickAge(1_294, false)).toBe("-1.294s");
		expect(formatTickAge(12_345, false)).toBe("-12.3s");
		expect(formatTickAge(125_000, false)).toBe("-2m+");
		expect(formatTickAge(4_900, true)).toBe("-4s");
		expect(formatTickAge(70_000, true)).toBe("-1m+");
	});
});

describe("subscribeTickAgeClock lifecycle", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("tracks subscribers cleanly and tears down when last subscriber leaves", () => {
		const calls: number[] = [];
		const unsubA = subscribeTickAgeClock((nowMs) => calls.push(nowMs));
		const unsubB = subscribeTickAgeClock((nowMs) => calls.push(nowMs));
		expect(getTickAgeSubscriberCount()).toBe(2);
		expect(calls.length).toBeGreaterThanOrEqual(2);

		unsubA();
		expect(getTickAgeSubscriberCount()).toBe(1);
		unsubB();
		expect(getTickAgeSubscriberCount()).toBe(0);
	});
});
