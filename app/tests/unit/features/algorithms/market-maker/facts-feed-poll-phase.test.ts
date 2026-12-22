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

function feedWith() {
	const assignment = marketMakerAssignment(
		{
			lane: "candidate-a",
			billingAccountId: "7d9d3380-cc6f-4a43-9c68-dc0c4830c900",
			createdByUserId: "22222222-2222-4222-8222-222222222222",
			venue: "paper",
			market: { kind: "first_live_nba_moneyline" },
			config: DEFAULT_MARKET_MAKER_CONFIG,
		},
		CONDITION,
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
		wallNow: () => 1_000_000,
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
	return { feed, assignment, timeouts, intervals, reads: () => reads };
}

describe("facts feed game poll phase", () => {
	it("schedules the game interval only after the per-feed phase, then polls once and every period", async () => {
		const h = feedWith();
		const expected = gamePollPhaseMs(
			h.assignment.billingAccountId,
			h.assignment.conditionId,
			10_000,
		);
		expect(h.timeouts).toHaveLength(1);
		expect(h.timeouts[0]?.ms).toBe(expected);
		// Only the metadata interval exists before the phase elapses.
		expect(h.intervals.map((i) => i.ms)).toEqual([30_000]);
		h.timeouts[0]?.fn();
		await Promise.resolve();
		expect(h.reads()).toBe(1);
		expect(h.intervals.map((i) => i.ms)).toEqual([30_000, 10_000]);
		h.intervals[1]?.fn();
		await Promise.resolve();
		expect(h.reads()).toBe(2);
	});

	it("stop before the phase elapses cancels it and never starts the game interval", () => {
		const h = feedWith();
		h.feed.stop();
		expect(h.timeouts[0]?.cleared).toBe(true);
		h.timeouts[0]?.fn();
		expect(h.intervals.map((i) => i.ms)).toEqual([30_000]);
		expect(h.reads()).toBe(0);
	});

	it("stop after the phase cancels the game interval", () => {
		const h = feedWith();
		h.timeouts[0]?.fn();
		h.feed.stop();
		expect(h.intervals[1]?.cleared).toBe(true);
	});
});
