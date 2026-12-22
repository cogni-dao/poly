// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/assignment-guards/guard`
 * Purpose: The assignment guard's halt state machine (story.5046) on its own.
 *   The lane-level parity cases (night stop, budget, open cost, unreadable,
 *   pre-start, stale reads across Off/On per bug.5180, slot capacity) stay in
 *   `market-maker-lane.test.ts` and now run through this guard.
 * Links: https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate
 */

import { describe, expect, it, vi } from "vitest";
import {
	type AssignmentGuardContext,
	type AssignmentRiskReading,
	createAssignmentRiskGuard,
	GUARD_UNREADABLE_HALT_AFTER,
	guardNightStartMs,
} from "@/features/assignment-guards";

const NOW = Date.parse("2026-12-19T02:00:00Z");
const LIMITS = {
	nightLossStopUsd: 30,
	lossBudgetUsd: 100,
	maxOpenCostUsd: 100,
	startMs: NOW - 86_400_000,
};

function ctx(nowMs = NOW, live = true): AssignmentGuardContext {
	const log = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		child: () => log,
	};
	return {
		log: log as unknown as AssignmentGuardContext["log"],
		nowMs,
		live,
		activeMarkets: 0,
	};
}

function reading(
	over: Partial<AssignmentRiskReading> = {},
	nowMs = NOW,
): AssignmentRiskReading {
	return {
		nightStartMs: guardNightStartMs(nowMs),
		nightLossUsd: 0,
		totalLossUsd: 0,
		openCostUsd: 0,
		unmarkedShares: 0,
		...over,
	};
}

describe("assignment guard (story.5046)", () => {
	it("holds a night stop for the rest of the night even after the loss recovers, then lifts next night", () => {
		const guard = createAssignmentRiskGuard({ limits: LIMITS });
		const tripped = guard.readingArrived(reading({ nightLossUsd: 30 }), ctx());
		expect(tripped).toMatchObject({ kind: "halt", reason: "night_loss_stop" });
		if (tripped.kind !== "halt") throw new Error("expected halt");
		expect(guard.recordHalt(tripped.reason, tripped.reading)).toBe(true);

		const recovered = guard.readingArrived(
			reading({ nightLossUsd: -10 }),
			ctx(),
		);
		expect(recovered).toEqual({
			kind: "refuse",
			stopReason: "night_loss_stop",
		});

		const nextNight = NOW + 86_400_000;
		expect(
			guard.readingArrived(reading({}, nextNight), ctx(nextNight)),
		).toEqual({ kind: "admit", stopReason: null });
		expect(guard.haltReason()).toBeNull();
	});

	it("keeps a spent budget refused before any read in this process", () => {
		const guard = createAssignmentRiskGuard({ limits: LIMITS });
		const v = guard.readingArrived(reading({ totalLossUsd: 100 }), ctx());
		expect(v).toMatchObject({ kind: "halt", reason: "loss_budget_spent" });
		guard.recordHalt("loss_budget_spent", reading({ totalLossUsd: 100 }));
		expect(guard.refuseBeforeRead(ctx())).toEqual({
			kind: "refuse",
			stopReason: "loss_budget_spent",
		});
	});

	it("retries nine failed reads, gives up on the tenth, and a reset (execution off) starts the count over (bug.5263)", () => {
		const guard = createAssignmentRiskGuard({ limits: LIMITS });
		const fail = () => guard.readFailed(new TypeError("down"), ctx());
		expect(GUARD_UNREADABLE_HALT_AFTER).toBe(10);
		for (let i = 1; i < GUARD_UNREADABLE_HALT_AFTER; i++) {
			expect(fail()).toEqual({
				kind: "refuse",
				stopReason: "risk_read_failed",
			});
		}
		guard.resetFailures();
		for (let i = 1; i < GUARD_UNREADABLE_HALT_AFTER; i++) {
			expect(fail()).toEqual({
				kind: "refuse",
				stopReason: "risk_read_failed",
			});
		}
		expect(fail()).toMatchObject({
			kind: "halt",
			reason: "risk_unreadable",
			consecutiveFailures: GUARD_UNREADABLE_HALT_AFTER,
		});
	});

	it("logs one line per failed read, each with its count, and a good reading resets the count (bug.5263)", () => {
		const guard = createAssignmentRiskGuard({ limits: LIMITS });
		const lines: Record<string, unknown>[] = [];
		const c = {
			...ctx(),
			log: {
				...ctx().log,
				warn: (f: Record<string, unknown>) => lines.push(f),
			},
		} as ReturnType<typeof ctx>;
		for (let i = 0; i < 3; i++) guard.readFailed(new TypeError("down"), c);
		expect(lines.map((l) => l.consecutive_failures)).toEqual([1, 2, 3]);
		expect(lines[2]).toMatchObject({
			phase: "risk_read_failed",
			halt_after: GUARD_UNREADABLE_HALT_AFTER,
		});
		guard.readingArrived(reading({}), ctx());
		guard.readFailed(new TypeError("down"), c);
		expect(lines.at(-1)?.consecutive_failures).toBe(1);
	});

	it("gives a new slot zero capacity without a reading, and its share of headroom with one", () => {
		const guard = createAssignmentRiskGuard({ limits: LIMITS });
		expect(guard.slotCapUsd(60, 4)).toBe(0);
		guard.readingArrived(reading({ openCostUsd: 20 }), ctx());
		expect(guard.slotCapUsd(60, 4)).toBe(20);
		guard.invalidate();
		expect(guard.slotCapUsd(60, 4)).toBe(0);
	});

	it("fails closed without a reader and admits nothing before the risk start", async () => {
		const guard = createAssignmentRiskGuard({
			limits: { ...LIMITS, startMs: NOW + 60_000 },
		});
		await expect(guard.read()).rejects.toThrow("risk_reader_missing");
		expect(guard.refuseBeforeRead(ctx())).toEqual({
			kind: "refuse",
			stopReason: "canary_not_started",
		});
	});

	it("changes no stop reason for a caller that is no longer live", () => {
		const guard = createAssignmentRiskGuard({ limits: LIMITS });
		expect(
			guard.readingArrived(reading({ nightLossUsd: 30 }), ctx(NOW, false)),
		).toEqual({ kind: "refuse" });
		expect(guard.readFailed(new Error("x"), ctx(NOW, false))).toEqual({
			kind: "refuse",
		});
	});
});
