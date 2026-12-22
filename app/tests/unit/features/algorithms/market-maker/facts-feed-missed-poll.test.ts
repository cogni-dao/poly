// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5275 — the missed-poll hold. With `gameMissedPollsHeld: 1` a failed poll right
 * after a good one keeps that observation exactly (same sequence, same stamp); a second
 * failure in a row, a null observation, a resolved null or a dropped superseded poll in
 * between gives the null observation as today. At 0 (the default) nothing changes and
 * the poll is only recorded as one the hold would have covered.
 */

import { MarketMakerPlannerConfigSchema } from "@cogni/poly-node-contracts";
import { describe, expect, it } from "vitest";

import {
	DEFAULT_MARKET_MAKER_CONFIG,
	MarketMakerConfigSchema,
} from "@/features/algorithms/market-maker";
import {
	createMarketMakerFactsFeed,
	marketMakerAssignment,
} from "@/features/algorithms/market-maker/runtime";
import type { GameReadRecord } from "@/features/algorithms/market-maker/runtime/lane/game-read-stats";

const CONDITION = `0x${"ab".repeat(32)}`;
const MARKET = { conditionId: CONDITION, state: null } as never;

type Step = "good" | "reject" | "resolved_null";

function setup(heldConfig?: unknown, gameRefreshMs?: number) {
	const clock = { now: 1_000_000 };
	const assignment = marketMakerAssignment(
		{
			lane: "candidate-a",
			billingAccountId: "7d9d3380-cc6f-4a43-9c68-dc0c4830c900",
			createdByUserId: "22222222-2222-4222-8222-222222222222",
			venue: "paper",
			market: { kind: "first_live_nba_moneyline" },
			config: {
				...DEFAULT_MARKET_MAKER_CONFIG,
				...(heldConfig === undefined
					? {}
					: { gameMissedPollsHeld: heldConfig }),
			} as never,
		},
		CONDITION,
		[
			{ tokenId: "1111", outcome: "Home" },
			{ tokenId: "2222", outcome: "Away" },
		],
	);
	const timeouts: { fn: () => void; cleared: boolean }[] = [];
	const records: GameReadRecord[] = [];
	const script: (Step | Promise<unknown>)[] = [];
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
		...(gameRefreshMs === undefined ? {} : { gameRefreshMs }),
		books: { subscribe: () => () => {} } as never,
		readMetadata: async () => null,
		readGame: async () => {
			const next = script.shift();
			if (next === "good") return MARKET;
			if (next === "resolved_null") return null;
			if (next === "reject") throw new Error("aborted");
			if (next === undefined) throw new Error("script ended");
			return (await next) as never;
		},
		wallNow: () => {
			clock.now += 1;
			return clock.now;
		},
		logger: silent as never,
		gameReadStats: { record: (r: GameReadRecord) => void records.push(r) },
		setTimeout: ((fn: () => void) => {
			const t = { fn, cleared: false };
			timeouts.push(t);
			return t;
		}) as unknown as typeof globalThis.setTimeout,
		clearTimeout: ((t: { cleared: boolean }) => {
			t.cleared = true;
		}) as unknown as typeof globalThis.clearTimeout,
		setInterval: (() => ({})) as unknown as typeof globalThis.setInterval,
		clearInterval: (() => {}) as unknown as typeof globalThis.clearInterval,
	});
	/** Fire the newest armed poll timer and let its read settle. */
	const poll = async () => {
		const t = [...timeouts].reverse().find((x) => !x.cleared);
		if (!t) throw new Error("no armed poll");
		t.cleared = true;
		t.fn();
		await new Promise((r) => setTimeout(r, 0));
	};
	return { feed, script, poll, records };
}

const obs = (feed: ReturnType<typeof setup>["feed"]) =>
	feed.gameObservation?.();

describe("missed-poll hold (bug.5275)", () => {
	it("count 1: a rejected poll right after a good one keeps that observation exactly", async () => {
		const { feed, script, poll, records } = setup(1);
		script.push("good", "good", "reject");
		await feed.refresh();
		await poll();
		const good = obs(feed);
		expect(good?.market).not.toBeNull();
		await poll();
		expect(obs(feed)).toBe(good);
		expect(obs(feed)?.sequence).toBe(good?.sequence);
		expect(records.at(-1)).toMatchObject({ failure: "timeout", hold: "held" });
	});

	it("count 1: a second failure in a row gives the null observation", async () => {
		const { feed, script, poll } = setup(1);
		script.push("good", "good", "reject", "reject");
		await feed.refresh();
		await poll();
		await poll();
		expect(obs(feed)?.market).not.toBeNull();
		await poll();
		expect(obs(feed)?.market).toBeNull();
	});

	it("a good read resets the count: fail, good, fail is held again", async () => {
		const { feed, script, poll, records } = setup(1);
		script.push("good", "good", "reject", "good", "reject");
		await feed.refresh();
		await poll();
		await poll();
		await poll();
		await poll();
		expect(obs(feed)?.market).not.toBeNull();
		expect(records.filter((r) => r.hold === "held")).toHaveLength(2);
	});

	it("a resolved null is a null observation and is never held, nor the failure after it", async () => {
		const { feed, script, poll, records } = setup(1);
		script.push("good", "resolved_null", "reject");
		await feed.refresh();
		await poll();
		expect(obs(feed)?.market).toBeNull();
		await poll();
		expect(obs(feed)?.market).toBeNull();
		expect(records.some((r) => r.hold)).toBe(false);
	});

	it("a failure after a dropped superseded poll is not held", async () => {
		const { feed, script, poll, records } = setup(1);
		let rejectSlow: (e: Error) => void = () => {};
		const slow = new Promise((_, reject) => {
			rejectSlow = reject;
		});
		script.push("good", slow, "reject");
		await feed.refresh();
		await poll(); // poll 2: pending
		await poll(); // poll 3 starts, supersedes poll 2, rejects as the newest poll
		expect(obs(feed)?.market).toBeNull();
		rejectSlow(new Error("aborted")); // poll 2 settles late: dropped
		await new Promise((r) => setTimeout(r, 0));
		expect(obs(feed)?.market).toBeNull();
		expect(records.some((r) => r.hold === "held")).toBe(false);
	});

	it("count 0 (default) behaves as today and only records the poll the hold would cover", async () => {
		const { feed, script, poll, records } = setup();
		script.push("good", "good", "reject");
		await feed.refresh();
		await poll();
		await poll();
		expect(obs(feed)?.market).toBeNull();
		expect(records.at(-1)).toMatchObject({
			failure: "timeout",
			hold: "would_hold",
		});
	});

	it("a stored out-of-range value reaches the feed as 0, never widened", async () => {
		const { feed, script, poll, records } = setup(2);
		script.push("good", "good", "reject");
		await feed.refresh();
		await poll();
		await poll();
		expect(obs(feed)?.market).toBeNull();
		expect(records.at(-1)?.hold).toBe("would_hold");
	});

	it("a throw after a good read (a game listener) keeps today's null observation at count 1", async () => {
		const { feed, script, poll, records } = setup(1);
		script.push("good", "good");
		await feed.refresh();
		let thrown = false;
		feed.subscribeGame?.(() => {
			// Throws once, inside the read's try; the catch then notifies again.
			if (thrown) return;
			thrown = true;
			throw new Error("listener");
		});
		await poll();
		expect(obs(feed)?.market).toBeNull();
		expect(records.some((r) => r.hold)).toBe(false);
	});
});

describe("missed-poll hold: listeners and supersession (bug.5275)", () => {
	it("a held poll makes no game-listener call (the observation is unchanged)", async () => {
		const { feed, script, poll } = setup(1);
		script.push("good", "good", "reject");
		await feed.refresh();
		await poll();
		let calls = 0;
		feed.subscribeGame?.(() => {
			calls += 1;
		});
		await poll();
		expect(calls).toBe(0);
	});

	it("a rejection superseded by a newer poll is not held even with a good observation before it", async () => {
		const { feed, script, poll, records } = setup(1);
		let rejectSlow: (e: Error) => void = () => {};
		const slow = new Promise((_, reject) => {
			rejectSlow = reject;
		});
		let resolveSlow2: (v: unknown) => void = () => {};
		const slow2 = new Promise((resolve) => {
			resolveSlow2 = resolve;
		});
		script.push("good", slow, slow2);
		await feed.refresh(); // sequence 1, good
		await poll(); // poll 2 pending
		await poll(); // poll 3 pending: poll 2 is superseded
		rejectSlow(new Error("aborted"));
		await new Promise((r) => setTimeout(r, 0));
		expect(obs(feed)?.market).not.toBeNull(); // poll 2's rejection is dropped, nothing changes
		expect(records.some((r) => r.hold)).toBe(false);
		resolveSlow2(MARKET);
		await new Promise((r) => setTimeout(r, 0));
		expect(obs(feed)?.sequence).toBe(3);
	});
});

describe("gameMissedPollsHeld config (bug.5275)", () => {
	const base = { ...DEFAULT_MARKET_MAKER_CONFIG };
	it("accepts absent, 0 and 1 and rejects 2 at write", () => {
		expect(MarketMakerConfigSchema.safeParse(base).success).toBe(true);
		expect(
			MarketMakerConfigSchema.safeParse({ ...base, gameMissedPollsHeld: 0 })
				.success,
		).toBe(true);
		expect(
			MarketMakerConfigSchema.safeParse({ ...base, gameMissedPollsHeld: 1 })
				.success,
		).toBe(true);
		expect(
			MarketMakerConfigSchema.safeParse({ ...base, gameMissedPollsHeld: 2 })
				.success,
		).toBe(false);
	});

	it("the contract package schema rejects 2 as well", () => {
		expect(
			MarketMakerPlannerConfigSchema.safeParse({
				...base,
				gameMissedPollsHeld: 1,
			}).success,
		).toBe(true);
		expect(
			MarketMakerPlannerConfigSchema.safeParse({
				...base,
				gameMissedPollsHeld: 2,
			}).success,
		).toBe(false);
	});

	it("the default config does not carry the field, so stored config hashes do not move", () => {
		expect("gameMissedPollsHeld" in DEFAULT_MARKET_MAKER_CONFIG).toBe(false);
	});
});

describe("the gap limit counts polls like the hold does (bug.5275 slice 2)", () => {
	it("count 0 or absent: exactly today's 2 polls (20 s at the 10 s default), byte-identical", () => {
		expect(setup().feed.gameGapLimitMs).toBe(20_000);
		expect(setup(0).feed.gameGapLimitMs).toBe(20_000);
		expect(setup("1").feed.gameGapLimitMs).toBe(20_000);
		expect(setup(2).feed.gameGapLimitMs).toBe(20_000);
		expect(setup(0, 7_000).feed.gameGapLimitMs).toBe(14_000);
	});

	it("count 1: 3 polls, so a held poll cannot trip it (tonight's 20.004 s gap sits inside 30 s, outside 20 s)", () => {
		const held = setup(1).feed.gameGapLimitMs ?? 0;
		const off = setup(0).feed.gameGapLimitMs ?? 0;
		expect(held).toBe(30_000);
		// The gaps the first live use saw: 20.004 s and 20.006 s ended at count 0's limit.
		expect(20_004).toBeGreaterThan(off);
		expect(20_006).toBeGreaterThan(off);
		expect(20_004).toBeLessThanOrEqual(held);
		expect(20_006).toBeLessThanOrEqual(held);
	});

	it("the 60 s cap holds at both counts, and the polls held are the only difference", () => {
		expect(setup(0, 25_000).feed.gameGapLimitMs).toBe(50_000);
		expect(setup(1, 25_000).feed.gameGapLimitMs).toBe(60_000);
		expect(setup(1, 40_000).feed.gameGapLimitMs).toBe(60_000);
		expect(setup(0, 40_000).feed.gameGapLimitMs).toBe(60_000);
	});
});
