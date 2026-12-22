// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5253 — the per-lane summary of per-game Gamma reads: phase bins, failures by kind,
 * reads per second, per-feed phase drift, and the feed's own recording. Pure; no network.
 */

import { describe, expect, it } from "vitest";

import { DEFAULT_MARKET_MAKER_CONFIG } from "@/features/algorithms/market-maker";
import {
	createMarketMakerFactsFeed,
	marketMakerAssignment,
} from "@/features/algorithms/market-maker/runtime";
import {
	classifyGameReadFailure,
	createGameReadStats,
	GAME_READ_DETAIL_MAX_FEEDS,
	GAME_READ_DETAIL_MAX_HELD_PER_FEED,
	GAME_READ_DETAIL_MAX_READS_PER_FEED,
	type GameReadRecord,
} from "@/features/algorithms/market-maker/runtime/lane/game-read-stats";

const T0 = 1_800_000_000_000; // a multiple of 10 s
const read = (over: Partial<GameReadRecord> = {}): GameReadRecord => ({
	billingAccountId: "lane-a",
	conditionId: "0xc1",
	startedAtMs: T0,
	durationMs: 120,
	kind: "poll",
	failure: null,
	...over,
});

describe("classifyGameReadFailure", () => {
	it("buckets by name and message, never returns the message", () => {
		expect(
			classifyGameReadFailure(new Error("This operation was aborted")),
		).toBe("timeout");
		const abort = new Error("x");
		abort.name = "TimeoutError";
		expect(classifyGameReadFailure(abort)).toBe("timeout");
		expect(
			classifyGameReadFailure(new Error("Gamma 429 Too Many Requests")),
		).toBe("rate_limited");
		expect(classifyGameReadFailure(new Error("Gamma responded 503"))).toBe(
			"http_5xx",
		);
		expect(classifyGameReadFailure("boom")).toBe("other");
	});
});

describe("createGameReadStats", () => {
	it("an aligned set of feeds fills one phase bin and one second; a spread set fills ten", () => {
		const aligned = createGameReadStats({
			periodMs: 10_000,
			windowStartedAtMs: T0,
		});
		for (let i = 0; i < 20; i++) {
			aligned.record(read({ conditionId: `0x${i}`, startedAtMs: T0 + 40 + i }));
		}
		const a = aligned.flush(T0 + 60_000)[0];
		expect(a?.phase_bins).toEqual([20, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
		expect(a?.lane_max_reads_per_second).toBe(20);
		expect(a?.feeds).toBe(20);

		const spread = createGameReadStats({
			periodMs: 10_000,
			windowStartedAtMs: T0,
		});
		for (let i = 0; i < 20; i++) {
			spread.record(read({ conditionId: `0x${i}`, startedAtMs: T0 + i * 500 }));
		}
		const s = spread.flush(T0 + 60_000)[0];
		expect(s?.phase_bins).toEqual([2, 2, 2, 2, 2, 2, 2, 2, 2, 2]);
		expect(s?.lane_max_reads_per_second).toBe(2);
	});

	it("keeps lanes apart and reports the process-wide most reads in one second", () => {
		const stats = createGameReadStats({
			periodMs: 10_000,
			windowStartedAtMs: T0,
		});
		stats.record(read({ billingAccountId: "lane-a", conditionId: "0x1" }));
		stats.record(
			read({
				billingAccountId: "lane-b",
				conditionId: "0x2",
				startedAtMs: T0 + 10,
			}),
		);
		stats.record(
			read({
				billingAccountId: "lane-b",
				conditionId: "0x3",
				startedAtMs: T0 + 20,
			}),
		);
		const out = stats.flush(T0 + 60_000);
		expect(out.map((l) => l.billing_account_id).sort()).toEqual([
			"lane-a",
			"lane-b",
		]);
		expect(out.every((l) => l.process_max_reads_per_second === 3)).toBe(true);
		expect(
			out.find((l) => l.billing_account_id === "lane-a")
				?.lane_max_reads_per_second,
		).toBe(1);
	});

	it("counts failures by kind and keeps initial reads out of the phase bins", () => {
		const stats = createGameReadStats({
			periodMs: 10_000,
			windowStartedAtMs: T0,
		});
		stats.record(read({ failure: "timeout", durationMs: 5_000 }));
		stats.record(read({ conditionId: "0x2", failure: "rate_limited" }));
		stats.record(
			read({ conditionId: "0x3", kind: "initial", startedAtMs: T0 + 5_500 }),
		);
		const l = stats.flush(T0 + 60_000)[0];
		expect(l?.reads).toBe(3);
		expect(l?.initial_reads).toBe(1);
		expect(l?.ok).toBe(1);
		expect(l?.failed).toBe(2);
		expect(l?.failed_by_kind).toEqual({
			timeout: 1,
			rate_limited: 1,
			http_5xx: 0,
			other: 0,
		});
		expect(l?.phase_bins.reduce((a, b) => a + b, 0)).toBe(2);
		expect(l?.max_duration_ms).toBe(5_000);
	});

	it("reads a feed that holds its phase as drift near 0 and one that wanders as large", () => {
		const stable = createGameReadStats({
			periodMs: 10_000,
			windowStartedAtMs: T0,
		});
		for (let k = 0; k < 6; k++) {
			stable.record(
				read({ startedAtMs: T0 + 3_000 + k * 10_000 + (k % 2) * 7 }),
			);
		}
		expect(
			stable.flush(T0 + 60_000)[0]?.feed_phase_drift_ms_max,
		).toBeLessThanOrEqual(7);

		const wander = createGameReadStats({
			periodMs: 10_000,
			windowStartedAtMs: T0,
		});
		wander.record(read({ startedAtMs: T0 + 3_000 }));
		wander.record(read({ startedAtMs: T0 + 18_000 }));
		expect(wander.flush(T0 + 60_000)[0]?.feed_phase_drift_ms_max).toBe(5_000);
	});

	it("flush resets the window and a lane with no reads emits nothing", () => {
		const stats = createGameReadStats({
			periodMs: 10_000,
			windowStartedAtMs: T0,
		});
		stats.record(read());
		expect(stats.flush(T0 + 60_000)).toHaveLength(1);
		expect(stats.flush(T0 + 120_000)).toHaveLength(0);
	});

	it("lists each polled feed's start times and offsets, capped, and carries no error text", () => {
		const stats = createGameReadStats({
			periodMs: 10_000,
			windowStartedAtMs: T0,
		});
		for (let k = 0; k < GAME_READ_DETAIL_MAX_READS_PER_FEED + 3; k++) {
			stats.record(
				read({
					conditionId: "0xfeed",
					startedAtMs: T0 + 3_210 + k * 10_000,
					failure: k === 0 ? "timeout" : null,
				}),
			);
		}
		stats.record(
			read({ conditionId: "0xinit", kind: "initial", startedAtMs: T0 + 500 }),
		);
		const l = stats.flush(T0 + 200_000)[0];
		expect(l?.feed_reads).toHaveLength(1);
		const f = l?.feed_reads[0];
		expect(f?.condition_id).toBe("0xfeed");
		expect(f?.starts_ms).toHaveLength(GAME_READ_DETAIL_MAX_READS_PER_FEED);
		expect(f?.starts_ms[0]).toBe(T0 + 3_210);
		expect(f?.offsets_ms.every((o) => o === 3_210)).toBe(true);
		expect(f?.failed).toBe(1);
		expect(l?.feed_reads_dropped).toBe(3);
		expect(JSON.stringify(l)).not.toContain("aborted");
	});

	it("lists at most the feed cap per lane and counts what it cut", () => {
		const stats = createGameReadStats({
			periodMs: 10_000,
			windowStartedAtMs: T0,
		});
		for (let i = 0; i < GAME_READ_DETAIL_MAX_FEEDS + 5; i++) {
			stats.record(read({ conditionId: `0x${i}`, startedAtMs: T0 + i }));
		}
		const l = stats.flush(T0 + 60_000)[0];
		expect(l?.feeds).toBe(GAME_READ_DETAIL_MAX_FEEDS + 5);
		expect(l?.feed_reads).toHaveLength(GAME_READ_DETAIL_MAX_FEEDS);
		expect(l?.feed_reads_dropped).toBe(5);
	});

	it("counts held and would-be-held polls apart from failed, lists their starts per feed, caps them and counts the cut (bug.5275)", () => {
		const stats = createGameReadStats({
			periodMs: 10_000,
			windowStartedAtMs: T0,
		});
		stats.record(read({ startedAtMs: T0, failure: "timeout", hold: "held" }));
		stats.record(
			read({
				startedAtMs: T0 + 10_000,
				failure: "timeout",
				hold: "would_hold",
			}),
		);
		stats.record(read({ startedAtMs: T0 + 20_000, failure: "timeout" }));
		for (let i = 0; i < GAME_READ_DETAIL_MAX_HELD_PER_FEED + 2; i++) {
			stats.record(
				read({
					conditionId: "0xc2",
					startedAtMs: T0 + i,
					failure: "timeout",
					hold: "held",
				}),
			);
		}
		const l = stats.flush(T0 + 60_000)[0];
		expect(l?.failed).toBe(3 + GAME_READ_DETAIL_MAX_HELD_PER_FEED + 2);
		expect(l?.held).toBe(1 + GAME_READ_DETAIL_MAX_HELD_PER_FEED + 2);
		expect(l?.would_hold).toBe(1);
		const c1 = l?.feed_reads.find((f) => f.condition_id === "0xc1");
		expect(c1?.held_starts_ms).toEqual([T0, T0 + 10_000]);
		const c2 = l?.feed_reads.find((f) => f.condition_id === "0xc2");
		expect(c2?.held_starts_ms).toHaveLength(GAME_READ_DETAIL_MAX_HELD_PER_FEED);
		expect(l?.held_starts_dropped).toBe(2);
		const next = stats.flush(T0 + 120_000);
		expect(next).toEqual([]);
		// An initial read that is held still counts in `held` (it stays out of the phase bins).
		stats.record(
			read({
				kind: "initial",
				failure: "timeout",
				hold: "held",
				startedAtMs: T0,
			}),
		);
		const init = stats.flush(T0 + 180_000)[0];
		expect(init?.held).toBe(1);
		expect(init?.initial_reads).toBe(1);
	});
});

describe("facts feed records its per-game reads", () => {
	function feedWith(
		readGame: () => Promise<null>,
		recorder?: { record: (r: GameReadRecord) => void },
	) {
		const records: GameReadRecord[] = [];
		const assignment = marketMakerAssignment(
			{
				lane: "candidate-a",
				billingAccountId: "7d9d3380-cc6f-4a43-9c68-dc0c4830c900",
				createdByUserId: "22222222-2222-4222-8222-222222222222",
				venue: "paper",
				market: { kind: "first_live_nba_moneyline" },
				config: DEFAULT_MARKET_MAKER_CONFIG,
			},
			`0x${"cd".repeat(32)}`,
			[
				{ tokenId: "1111", outcome: "Home" },
				{ tokenId: "2222", outcome: "Away" },
			],
		);
		const silent = {
			debug() {},
			info() {},
			warn() {},
			error() {},
			child() {
				return silent;
			},
		};
		const timers: { fn: () => void; ms: number }[] = [];
		const feed = createMarketMakerFactsFeed({
			assignment,
			books: { subscribe: () => () => {} } as unknown as Parameters<
				typeof createMarketMakerFactsFeed
			>[0]["books"],
			readMetadata: async () => null,
			readGame,
			wallNow: () => T0 + 1_234,
			logger: silent as never,
			gameReadStats: recorder ?? { record: (r) => records.push(r) },
			setTimeout: ((fn: () => void, ms: number) => {
				timers.push({ fn, ms });
				return { fn };
			}) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
			setInterval: ((fn: () => void, ms: number) => {
				timers.push({ fn, ms });
				return { fn };
			}) as unknown as typeof globalThis.setInterval,
			clearInterval: (() => {}) as unknown as typeof globalThis.clearInterval,
		});
		return { feed, records, timers, assignment };
	}

	it("records the explicit refresh as initial and a timed poll as poll, with the lane and condition", async () => {
		const h = feedWith(async () => null);
		await h.feed.refresh();
		expect(h.records).toHaveLength(1);
		expect(h.records[0]).toMatchObject({
			billingAccountId: h.assignment.billingAccountId,
			conditionId: h.assignment.conditionId,
			kind: "initial",
			failure: null,
		});
		const phase = h.timers.find((t) => t.ms < 10_000);
		phase?.fn();
		await Promise.resolve();
		await Promise.resolve();
		expect(h.records.at(-1)?.kind).toBe("poll");
	});

	it("records a failed read by kind and does not change the failure handling", async () => {
		const h = feedWith(async () => {
			throw new Error("This operation was aborted");
		});
		await h.feed.refresh();
		expect(h.records[0]).toMatchObject({ kind: "initial", failure: "timeout" });
		expect(h.feed.gameObservation?.()?.market).toBeNull();
	});

	it("a throwing recorder changes neither a good read nor the failure handling", async () => {
		const boom = {
			record: () => {
				throw new Error("recorder down");
			},
		};
		const good = feedWith(async () => null, boom);
		await expect(good.feed.refresh()).resolves.toBeUndefined();
		expect(good.feed.gameObservation?.()?.observedAtMs).toBe(T0 + 1_234);
		const bad = feedWith(async () => {
			throw new Error("This operation was aborted");
		}, boom);
		await expect(bad.feed.refresh()).resolves.toBeUndefined();
		expect(bad.feed.gameObservation?.()?.market).toBeNull();
	});
});

describe("joined reads (bug.5316)", () => {
	it("counts reads that joined another lane's request; requests sent = reads - joined", () => {
		const stats = createGameReadStats({
			periodMs: 10_000,
			windowStartedAtMs: T0,
		});
		stats.record(read({ startedAtMs: T0 + 1_000 }));
		stats.record(read({ startedAtMs: T0 + 1_010, joined: true }));
		stats.record(
			read({ startedAtMs: T0 + 1_020, joined: true, kind: "initial" }),
		);
		const [summary] = stats.flush(T0 + 60_000);
		expect(summary?.reads).toBe(3);
		expect(summary?.joined).toBe(2);
	});

	it("the feed marks a read that its source says joined", async () => {
		const records: GameReadRecord[] = [];
		const clock = { now: T0 };
		const silent = {
			debug() {},
			info() {},
			warn() {},
			error() {},
			child() {
				return silent;
			},
		};
		const assignment = marketMakerAssignment(
			{
				lane: "candidate-a",
				billingAccountId: "7d9d3380-cc6f-4a43-9c68-dc0c4830c900",
				createdByUserId: "22222222-2222-4222-8222-222222222222",
				venue: "paper",
				market: { kind: "first_live_nba_moneyline" },
				config: DEFAULT_MARKET_MAKER_CONFIG,
			},
			`0x${"cd".repeat(32)}`,
			[
				{ tokenId: "1111", outcome: "Home" },
				{ tokenId: "2222", outcome: "Away" },
			],
		);
		const feed = createMarketMakerFactsFeed({
			assignment,
			books: { subscribe: () => () => {} } as unknown as Parameters<
				typeof createMarketMakerFactsFeed
			>[0]["books"],
			readMetadata: async () => null,
			readGame: async (_id, onJoin) => {
				onJoin?.();
				return null;
			},
			wallNow: () => clock.now,
			logger: silent as never,
			gameReadStats: { record: (r) => records.push(r) },
			setTimeout: (() => 0) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
			setInterval: (() => 0) as unknown as typeof globalThis.setInterval,
			clearInterval: (() => {}) as unknown as typeof globalThis.clearInterval,
		});
		await feed.refresh();
		expect(records.at(-1)?.joined).toBe(true);
		feed.stop();
	});
});
