// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5253 — a failed per-game Gamma read keeps the last good observation for
 * ONE missed poll (age + gameRefreshMs <= gameGapLimitMs) and no longer. The
 * hold reuses the lane's existing gap limit; it adds no threshold. Age is measured at the poll's start, so a read that times out slowly is held like a fast failure. Past it the
 * observation turns null as before and the lane unarms.
 */

import { describe, expect, it } from "vitest";
import { DEFAULT_MARKET_MAKER_CONFIG } from "@/features/algorithms/market-maker";
import {
	createMarketMakerFactsFeed,
	type MarketMakerGameMarket,
	marketMakerAssignment,
} from "@/features/algorithms/market-maker/runtime";
import { classifyObservationCondition } from "@/features/algorithms/market-maker/runtime/lane/lane";

const CONDITION = `0x${"ab".repeat(32)}`;
const TOKEN_A = "1111";
const TOKEN_B = "2222";
const START = "2026-12-22T01:30:00.000Z";
const ASSIGNMENT = marketMakerAssignment(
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
		{ tokenId: TOKEN_A, outcome: "Home" },
		{ tokenId: TOKEN_B, outcome: "Away" },
	],
);

function goodMarket(): MarketMakerGameMarket {
	return {
		conditionId: CONDITION,
		eventId: "e1",
		eventSlug: "game",
		closed: false,
		acceptingOrders: true,
		tokens: [
			{ tokenId: TOKEN_A, outcome: "Home" },
			{ tokenId: TOKEN_B, outcome: "Away" },
		],
		state: { startedAt: START, period: null, ended: false },
	} as unknown as MarketMakerGameMarket;
}

type Step = "good" | "fail" | "slow_fail" | "null";

function harness(opts: { listenerThrows?: boolean } = {}) {
	let now = 1_000_000;
	const steps: Step[] = [];
	const lines: { phase: string; held?: boolean; error?: string }[] = [];
	const logger = {
		debug() {},
		info() {},
		warn(fields: { phase?: string; held?: boolean; error?: string }) {
			lines.push({
				phase: fields.phase ?? "",
				...(fields.held === undefined ? {} : { held: fields.held }),
				...(fields.error === undefined ? {} : { error: fields.error }),
			});
		},
		error() {},
		child() {
			return logger;
		},
	};
	const release: (() => void) | null = null;
	const feed = createMarketMakerFactsFeed({
		assignment: ASSIGNMENT,
		books: {
			subscribe: () => () => {},
		} as unknown as Parameters<typeof createMarketMakerFactsFeed>[0]["books"],
		readMetadata: async () => null,
		readGame: async () => {
			const step = steps.shift() ?? "good";
			if (step === "fail") throw new Error("gamma_http_429");
			if (step === "slow_fail") {
				now += 5_800;
				throw new Error("This operation was aborted");
			}
			if (step === "null") return null;
			return goodMarket();
		},
		wallNow: () => now,
		logger: logger as never,
		setInterval: (() => 0) as unknown as typeof globalThis.setInterval,
		clearInterval: (() => {}) as unknown as typeof globalThis.clearInterval,
	});
	let notified = 0;
	feed.subscribeGame?.(() => {
		notified++;
		if (opts.listenerThrows) throw new Error("listener boom");
	});
	return {
		feed,
		lines,
		notified: () => notified,
		at(ms: number) {
			now = 1_000_000 + ms;
		},
		async poll(step: Step) {
			steps.push(step);
			await feed.refresh();
		},
		release: () => release?.(),
	};
}

describe("facts feed game read hold (bug.5253)", () => {
	it("keeps the last good observation when the failed read times out after several seconds (bug.5275)", async () => {
		const h = harness();
		h.at(0);
		await h.poll("good");
		const before = h.feed.gameObservation?.();
		const calls = h.notified();
		h.at(10_000);
		await h.poll("slow_fail");
		expect(h.feed.gameObservation?.()).toBe(before);
		expect(h.notified()).toBe(calls);
		expect(h.lines).toEqual([
			{
				phase: "game_read_failed",
				held: true,
				error: "This operation was aborted",
			},
		]);
	});

	it("drops the hold when a second poll also times out", async () => {
		const h = harness();
		h.at(0);
		await h.poll("good");
		h.at(10_000);
		await h.poll("slow_fail");
		h.at(20_000);
		await h.poll("slow_fail");
		expect(h.lines.map((l) => l.held)).toEqual([true, false]);
		expect(h.feed.gameObservation?.()?.market).toBeNull();
	});

	it("keeps the last good observation across one failed poll and calls no listener", async () => {
		const h = harness();
		h.at(0);
		await h.poll("good");
		const before = h.feed.gameObservation?.();
		const calls = h.notified();
		expect(before?.market).not.toBeNull();
		h.at(10_000);
		await h.poll("fail");
		expect(h.feed.gameObservation?.()).toBe(before);
		expect(h.notified()).toBe(calls);
		expect(h.lines).toEqual([
			{ phase: "game_read_failed", held: true, error: "gamma_http_429" },
		]);
	});

	it("publishes null on the second failed poll (hold used up) and notifies once", async () => {
		const h = harness();
		h.at(0);
		await h.poll("good");
		h.at(10_000);
		await h.poll("fail");
		const calls = h.notified();
		h.at(20_000);
		await h.poll("fail");
		expect(h.feed.gameObservation?.()?.market).toBeNull();
		expect(h.notified()).toBe(calls + 1);
		expect(h.lines.map((l) => l.held)).toEqual([true, false]);
	});

	it("a good read after the hold replaces it with a new sequence", async () => {
		const h = harness();
		h.at(0);
		await h.poll("good");
		const first = h.feed.gameObservation?.();
		h.at(10_000);
		await h.poll("fail");
		h.at(20_000);
		await h.poll("good");
		const next = h.feed.gameObservation?.();
		expect(next?.market).not.toBeNull();
		expect(next?.observedAtMs).toBe(1_020_000);
		expect(next?.sequence).toBeGreaterThan(first?.sequence ?? 0);
	});

	it("a first read that fails publishes null as before", async () => {
		const h = harness();
		h.at(0);
		await h.poll("fail");
		expect(h.feed.gameObservation?.()?.market).toBeNull();
		expect(h.notified()).toBe(1);
		expect(h.lines[0]?.held).toBe(false);
	});

	it("a failure after a null observation publishes null again, not a hold", async () => {
		const h = harness();
		h.at(0);
		await h.poll("null");
		expect(h.feed.gameObservation?.()?.market).toBeNull();
		const calls = h.notified();
		h.at(10_000);
		await h.poll("fail");
		expect(h.feed.gameObservation?.()?.market).toBeNull();
		expect(h.notified()).toBe(calls + 1);
		expect(h.lines[0]?.held).toBe(false);
	});

	it("a listener error does not reject the refresh or rewrite the observation", async () => {
		const h = harness({ listenerThrows: true });
		h.at(0);
		await expect(h.poll("good")).resolves.toBeUndefined();
		const obs = h.feed.gameObservation?.();
		expect(obs?.market).not.toBeNull();
		expect(h.lines.map((l) => l.phase)).toEqual(["game_refresh_error"]);
		expect(h.lines.some((l) => l.phase === "game_read_failed")).toBe(false);
		expect(h.feed.gameObservation?.()).toBe(obs);
	});

	it("a failed read after stop changes nothing", async () => {
		const h = harness();
		h.at(0);
		await h.poll("good");
		const obs = h.feed.gameObservation?.();
		h.feed.stop();
		h.at(30_000);
		await h.poll("fail");
		expect(h.feed.gameObservation?.()).toBe(obs);
		expect(h.lines).toEqual([]);
	});
});

describe("the lane's gap check at the hold boundary (bug.5253)", () => {
	const input = (previousReadMs: number, observedAtMs: number) => ({
		conditionId: CONDITION,
		candidate: {
			eventId: "e1",
			eventSlug: "game",
			startMs: Date.parse(START),
			ready: true,
			tokens: [
				{ tokenId: TOKEN_A, outcome: "Home" },
				{ tokenId: TOKEN_B, outcome: "Away" },
			],
		},
		market: goodMarket(),
		period: null,
		observedAtMs,
		previousReadMs,
		gameGapLimitMs: 20_000,
		factsFailure: null,
	});

	it("a next good read exactly at the gap limit passes", () => {
		expect(classifyObservationCondition(input(1_000, 21_000)).kind).toBe("ok");
	});

	it("a next good read 1 ms past the gap limit drops with game_poll_gap", () => {
		const result = classifyObservationCondition(input(1_000, 21_001));
		expect(result).toMatchObject({ kind: "fatal", reason: "game_poll_gap" });
	});
});
