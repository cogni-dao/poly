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
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("tracks subscribers cleanly, cancels RAF, and removes visibilitychange listener at zero", () => {
		let nextRafId = 1;
		const cancelSpy = vi.fn();
		const rafSpy = vi.fn(() => nextRafId++);
		const docListeners = new Map<string, Set<EventListener>>();
		const mockDoc = {
			visibilityState: "visible",
			addEventListener: vi.fn((type: string, cb: EventListener) => {
				const set = docListeners.get(type) ?? new Set<EventListener>();
				set.add(cb);
				docListeners.set(type, set);
			}),
			removeEventListener: vi.fn((type: string, cb: EventListener) => {
				docListeners.get(type)?.delete(cb);
			}),
		};
		vi.stubGlobal("window", {
			matchMedia: () => ({ matches: false }),
		});
		vi.stubGlobal("document", mockDoc);
		vi.stubGlobal("requestAnimationFrame", rafSpy);
		vi.stubGlobal("cancelAnimationFrame", cancelSpy);

		const calls: number[] = [];
		const unsubA = subscribeTickAgeClock((nowMs) => calls.push(nowMs));
		const unsubB = subscribeTickAgeClock((nowMs) => calls.push(nowMs));
		expect(getTickAgeSubscriberCount()).toBe(2);
		expect(rafSpy).toHaveBeenCalledTimes(1);
		expect(mockDoc.addEventListener).toHaveBeenCalledWith(
			"visibilitychange",
			expect.any(Function),
		);

		// Hidden tab pauses RAF; visible resumes it.
		mockDoc.visibilityState = "hidden";
		for (const cb of docListeners.get("visibilitychange") ?? []) {
			cb(new Event("visibilitychange"));
		}
		expect(cancelSpy).toHaveBeenCalledTimes(1);

		mockDoc.visibilityState = "visible";
		for (const cb of docListeners.get("visibilitychange") ?? []) {
			cb(new Event("visibilitychange"));
		}
		expect(rafSpy).toHaveBeenCalledTimes(2);

		unsubA();
		expect(getTickAgeSubscriberCount()).toBe(1);
		unsubB();
		expect(getTickAgeSubscriberCount()).toBe(0);
		expect(cancelSpy).toHaveBeenCalledTimes(2);
		expect(mockDoc.removeEventListener).toHaveBeenCalledWith(
			"visibilitychange",
			expect.any(Function),
		);
	});

	it("uses 1s setInterval fallback under prefers-reduced-motion and clears on unsubscribe", () => {
		vi.useFakeTimers();
		vi.stubGlobal("window", {
			matchMedia: () => ({ matches: true }),
		});
		vi.stubGlobal("document", {
			visibilityState: "visible",
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		});

		const calls: boolean[] = [];
		const unsub = subscribeTickAgeClock((_nowMs, reduced) =>
			calls.push(reduced),
		);
		expect(calls).toEqual([true]);

		vi.advanceTimersByTime(2_100);
		expect(calls).toHaveLength(3);

		unsub();
		vi.advanceTimersByTime(3_000);
		expect(calls).toHaveLength(3);
		expect(getTickAgeSubscriberCount()).toBe(0);
	});
});
