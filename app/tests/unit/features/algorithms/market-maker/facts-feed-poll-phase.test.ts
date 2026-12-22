// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5253 — per-game poll phase. Feeds created together must not poll Gamma in the
 * same second: each feed polls at a fixed phase of the period, the same on every
 * environment. The phase moves when a feed first polls, never how often.
 */

import { describe, expect, it } from "vitest";

import { DEFAULT_MARKET_MAKER_CONFIG } from "@/features/algorithms/market-maker";
import {
	createMarketMakerFactsFeed,
	marketMakerAssignment,
} from "@/features/algorithms/market-maker/runtime";
import { gamePollPhaseMs } from "@/features/algorithms/market-maker/runtime/lane/facts-feed";

const CONDITION = `0x${"cd".repeat(32)}`;

describe("gamePollPhaseMs", () => {
	it("is deterministic and inside the period", () => {
		const a = gamePollPhaseMs("acct-1", CONDITION, 10_000);
		expect(gamePollPhaseMs("acct-1", CONDITION, 10_000)).toBe(a);
		expect(a).toBeGreaterThanOrEqual(0);
		expect(a).toBeLessThan(10_000);
	});

	it("spreads 6 lanes x 20 conditions over the period instead of one second", () => {
		const slots = new Set<number>();
		const perSecond = new Map<number, number>();
		for (let lane = 0; lane < 6; lane++) {
			for (let c = 0; c < 20; c++) {
				const phase = gamePollPhaseMs(
					`acct-${lane}`,
					`0x${c.toString(16).padStart(64, "0")}`,
					10_000,
				);
				slots.add(phase);
				const sec = Math.floor(phase / 1000);
				perSecond.set(sec, (perSecond.get(sec) ?? 0) + 1);
			}
		}
		expect(slots.size).toBeGreaterThan(100);
		expect(perSecond.size).toBe(10);
		expect(Math.max(...perSecond.values())).toBeLessThanOrEqual(24);
	});

	it("returns 0 for a period that is not positive", () => {
		expect(gamePollPhaseMs("a", CONDITION, 0)).toBe(0);
		expect(gamePollPhaseMs("a", CONDITION, -5)).toBe(0);
	});
});

function feedWith(startMs = 1_000_000, conditionId = CONDITION) {
	const clock = { now: startMs };
	const assignment = marketMakerAssignment(
		{
			lane: "candidate-a",
			billingAccountId: "7d9d3380-cc6f-4a43-9c68-dc0c4830c900",
			createdByUserId: "22222222-2222-4222-8222-222222222222",
			venue: "paper",
			market: { kind: "first_live_nba_moneyline" },
			config: DEFAULT_MARKET_MAKER_CONFIG,
		},
		conditionId,
		[
			{ tokenId: "1111", outcome: "Home" },
			{ tokenId: "2222", outcome: "Away" },
		],
	);
	const timeouts: { fn: () => void; ms: number; cleared: boolean }[] = [];
	const intervals: { fn: () => void; ms: number; cleared: boolean }[] = [];
	let reads = 0;
	const silent = {
		debug() {},
		info() {},
		warn() {},
		error() {},
		child() {
			return silent;
		},
	};
	const feed = createMarketMakerFactsFeed({
		assignment,
		books: { subscribe: () => () => {} } as unknown as Parameters<
			typeof createMarketMakerFactsFeed
		>[0]["books"],
		readMetadata: async () => null,
		readGame: async () => {
			reads++;
			return null;
		},
		wallNow: () => clock.now,
		logger: silent as never,
		setTimeout: ((fn: () => void, ms: number) => {
			const t = { fn, ms, cleared: false };
			timeouts.push(t);
			return t;
		}) as unknown as typeof globalThis.setTimeout,
		clearTimeout: ((t: { cleared: boolean }) => {
			t.cleared = true;
		}) as unknown as typeof globalThis.clearTimeout,
		setInterval: ((fn: () => void, ms: number) => {
			const t = { fn, ms, cleared: false };
			intervals.push(t);
			return t;
		}) as unknown as typeof globalThis.setInterval,
		clearInterval: ((t: { cleared: boolean }) => {
			t.cleared = true;
		}) as unknown as typeof globalThis.clearInterval,
	});
	return { feed, assignment, timeouts, intervals, clock, reads: () => reads };
}

/** The delay from `now` to the next instant t with t mod period = phase (1..period). */
function expectedDelay(now: number, phase: number, period = 10_000): number {
	const into = (((now - phase) % period) + period) % period;
	return period - into;
}

describe("facts feed game poll phase", () => {
	it("arms one poll timeout at the next instant on its phase and no game interval", async () => {
		const h = feedWith(1_000_000);
		const phase = gamePollPhaseMs(
			h.assignment.billingAccountId,
			h.assignment.conditionId,
			10_000,
		);
		expect(h.timeouts).toHaveLength(1);
		expect(h.timeouts[0]?.ms).toBe(expectedDelay(1_000_000, phase));
		// Only the metadata interval exists: the game poll is not an interval.
		expect(h.intervals.map((i) => i.ms)).toEqual([30_000]);
		h.clock.now += h.timeouts[0]?.ms ?? 0;
		h.timeouts[0]?.fn();
		await Promise.resolve();
		expect(h.reads()).toBe(1);
		expect(h.intervals.map((i) => i.ms)).toEqual([30_000]);
		expect(h.timeouts).toHaveLength(2);
		expect(h.timeouts[1]?.ms).toBe(10_000);
	});

	it("keeps every read on its phase when the event loop stalls (fake-timer stall)", async () => {
		const h = feedWith(1_000_000);
		const phase = gamePollPhaseMs(
			h.assignment.billingAccountId,
			h.assignment.conditionId,
			10_000,
		);
		const instants: number[] = [];
		// Fire each armed timeout when its delay has elapsed, but let the loop stall
		// before the 2nd and 4th fire: the timer runs 3 s and 12 s late.
		const stalls = [0, 3_000, 0, 12_000, 0, 0];
		for (let i = 0; i < stalls.length; i++) {
			const t = h.timeouts[i];
			expect(t).toBeDefined();
			h.clock.now += (t?.ms ?? 0) + (stalls[i] ?? 0);
			t?.fn();
			await Promise.resolve();
			instants.push(h.clock.now);
		}
		expect(h.reads()).toBe(stalls.length);
		// A late fire delays that one read; the next timeout is armed for the next
		// phase instant, so the schedule never moves off t mod period = phase.
		for (let i = 0; i < stalls.length; i++) {
			const armedFor = (h.timeouts[i + 1]?.ms ?? 0) + (instants[i] ?? 0);
			expect((((armedFor - phase) % 10_000) + 10_000) % 10_000).toBe(0);
		}
		// The 12 s stall skipped a whole period: one read per fire, not a replay.
		expect(h.reads()).toBe(stalls.length);
		expect(h.timeouts[4]?.ms).toBeGreaterThan(0);
		expect(h.timeouts[4]?.ms).toBeLessThanOrEqual(10_000);
	});

	it("after a stall past two periods the next read is back on the phase", async () => {
		const a = feedWith(2_000_000);
		const b = feedWith(2_000_000);
		const pa = a.timeouts[0]?.ms ?? 0;
		const pb = b.timeouts[0]?.ms ?? 0;
		// Same condition and account here, so phases are equal; the property under test
		// is the arithmetic: after a stall past both, each re-arms on its own phase.
		a.clock.now += pa + 25_000;
		b.clock.now += pb + 25_000;
		a.timeouts[0]?.fn();
		b.timeouts[0]?.fn();
		await Promise.resolve();
		const phaseOf = (h: ReturnType<typeof feedWith>) =>
			gamePollPhaseMs(
				h.assignment.billingAccountId,
				h.assignment.conditionId,
				10_000,
			);
		for (const h of [a, b]) {
			const armedFor = (h.timeouts[1]?.ms ?? 0) + h.clock.now;
			expect((((armedFor - phaseOf(h)) % 10_000) + 10_000) % 10_000).toBe(0);
		}
	});

	it("stop cancels the pending poll timeout and a late callback reads nothing", () => {
		const h = feedWith();
		h.feed.stop();
		expect(h.timeouts[0]?.cleared).toBe(true);
		h.timeouts[0]?.fn();
		expect(h.timeouts).toHaveLength(1);
		expect(h.reads()).toBe(0);
	});

	it("stop after a poll cancels the re-armed timeout", async () => {
		const h = feedWith();
		h.clock.now += h.timeouts[0]?.ms ?? 0;
		h.timeouts[0]?.fn();
		await Promise.resolve();
		h.feed.stop();
		expect(h.timeouts[1]?.cleared).toBe(true);
	});

	it("a wall clock that steps back more than a period re-snaps onto the phase", async () => {
		const h = feedWith(1_000_000);
		const phase = gamePollPhaseMs(
			h.assignment.billingAccountId,
			h.assignment.conditionId,
			10_000,
		);
		h.clock.now += h.timeouts[0]?.ms ?? 0;
		h.clock.now -= 30_000; // NTP step back before the callback runs
		h.timeouts[0]?.fn();
		await Promise.resolve();
		const delay = h.timeouts[1]?.ms ?? 0;
		expect(delay).toBeGreaterThan(0);
		expect(delay).toBeLessThanOrEqual(10_000);
		expect((((h.clock.now + delay - phase) % 10_000) + 10_000) % 10_000).toBe(
			0,
		);
	});

	it.each([1, 5, 40])(
		"a timer firing %i ms early arms one full period, not a second read",
		async (earlyMs) => {
			const h = feedWith(1_000_000);
			h.clock.now += (h.timeouts[0]?.ms ?? 0) - earlyMs;
			h.timeouts[0]?.fn();
			await Promise.resolve();
			expect(h.reads()).toBe(1);
			expect(h.timeouts).toHaveLength(2);
			expect(h.timeouts[1]?.ms).toBe(10_000 + earlyMs);
		},
	);

	it("two feeds with different phases arm different instants after the same stall", async () => {
		const other = `0x${"ab".repeat(32)}`;
		const a = feedWith(2_000_000, CONDITION);
		const b = feedWith(2_000_000, other);
		const phaseA = gamePollPhaseMs(
			a.assignment.billingAccountId,
			a.assignment.conditionId,
			10_000,
		);
		const phaseB = gamePollPhaseMs(
			b.assignment.billingAccountId,
			b.assignment.conditionId,
			10_000,
		);
		expect(phaseA).not.toBe(phaseB);
		// One stall that outlasts both pending timeouts: both fire at the same instant.
		const stalledUntil = 2_000_000 + 25_000;
		a.clock.now = stalledUntil;
		b.clock.now = stalledUntil;
		a.timeouts[0]?.fn();
		b.timeouts[0]?.fn();
		await Promise.resolve();
		const armedA = stalledUntil + (a.timeouts[1]?.ms ?? 0);
		const armedB = stalledUntil + (b.timeouts[1]?.ms ?? 0);
		expect(armedA).not.toBe(armedB);
		expect((((armedA - phaseA) % 10_000) + 10_000) % 10_000).toBe(0);
		expect((((armedB - phaseB) % 10_000) + 10_000) % 10_000).toBe(0);
	});
});
