// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { LoggerPort } from "@cogni/poly-market-provider";
import { describe, expect, it, vi } from "vitest";
import type { MarketMakerAssignment } from "@/features/algorithms/market-maker/runtime";
import {
	createMarketMakerFactsFeed,
	type MarketMakerBookUpdate,
} from "@/features/algorithms/market-maker/runtime/lane/facts-feed";
import {
	BAND_CENTS,
	COOLDOWN_MS,
	createShadowDepthCollapseDetector,
	DROP_THRESHOLD,
	MAX_DEQUE_ENTRIES,
	WINDOW_MS,
} from "@/features/algorithms/market-maker/runtime/lane/shadow-depth-collapse";
import { MARKET_MAKER_PLANNER_DIGEST } from "@/features/algorithms/market-maker/runtime/planner-digest";
import { EVENT_NAMES } from "@/shared/observability/events";

const TOKEN_A = "token-a";
const TOKEN_B = "token-b";
const TOKEN_C = "token-c";
const CONDITION = `0x${"cd".repeat(32)}`;

function makeUpdate(
	tokenId: string,
	observedAtMs: number,
	depth: number | null | undefined,
	bestBid = 0.5,
	bestAsk = 0.52,
	tickSize: number | null = 0.01,
): MarketMakerBookUpdate {
	return {
		tokenId,
		book: {
			bestBid,
			bestBidShares: 10,
			bestAsk,
			bestAskShares: 10,
			observedAtMs,
		},
		unavailableReason: null,
		tickSize,
		bidDepthWithin2c: depth,
		observedAtMs,
		sourceTsMs: observedAtMs,
	};
}

function unavailableUpdate(
	tokenId: string,
	observedAtMs: number,
	reason = "disconnected",
): MarketMakerBookUpdate {
	return {
		tokenId,
		book: null,
		unavailableReason: reason,
		tickSize: null,
		bidDepthWithin2c: null,
		observedAtMs,
		sourceTsMs: null,
	};
}

describe("createShadowDepthCollapseDetector (task.1791071296)", () => {
	it("exposes expected dc2_both constants and tracks MARKET_MAKER_PLANNER_DIGEST", () => {
		expect(BAND_CENTS).toBe(2);
		expect(WINDOW_MS).toBe(2_000);
		expect(DROP_THRESHOLD).toBe(0.7);
		expect(COOLDOWN_MS).toBe(2_000);
		expect(MAX_DEQUE_ENTRIES).toBe(256);
		expect(MARKET_MAKER_PLANNER_DIGEST).toBe(
			"fffc2272a650cf86236268a423902737dba1333d",
		);
	});

	it("binary guard: returns null for 0, 1, 3 tokens, or duplicate token ids", () => {
		for (const ids of [
			[],
			[TOKEN_A],
			[TOKEN_A, TOKEN_B, TOKEN_C],
			[TOKEN_A, TOKEN_A],
		]) {
			const detector = createShadowDepthCollapseDetector(ids);
			expect(detector.observe(makeUpdate(TOKEN_A, 1_000, 100))).toBeNull();
			expect(detector.observe(makeUpdate(TOKEN_B, 1_000, 100))).toBeNull();
			expect(detector.observe(makeUpdate(TOKEN_A, 1_100, 0))).toBeNull();
			expect(detector.observe(makeUpdate(TOKEN_B, 1_100, 0))).toBeNull();
		}
	});

	it("does not fire on single-side collapse", () => {
		const detector = createShadowDepthCollapseDetector([TOKEN_A, TOKEN_B]);
		expect(detector.observe(makeUpdate(TOKEN_A, 1_000, 100))).toBeNull();
		expect(detector.observe(makeUpdate(TOKEN_B, 1_000, 100))).toBeNull();
		expect(detector.observe(makeUpdate(TOKEN_A, 1_200, 10))).toBeNull();
		expect(detector.observe(makeUpdate(TOKEN_B, 1_200, 50))).toBeNull(); // 50% < 70%
	});

	it("fires once on dual-side >=70% collapse (scale=100) and honors 2000ms cooldown", () => {
		const detector = createShadowDepthCollapseDetector([TOKEN_A, TOKEN_B]);
		expect(
			detector.observe(makeUpdate(TOKEN_A, 1_000, 100, 0.5, 0.52)),
		).toBeNull();
		expect(
			detector.observe(makeUpdate(TOKEN_B, 1_000, 200, 0.48, 0.5)),
		).toBeNull();

		// Exact 70% drop on A (100->30), 80% drop on B (200->40).
		expect(
			detector.observe(makeUpdate(TOKEN_A, 1_200, 30, 0.5, 0.52)),
		).toBeNull();
		const hit = detector.observe(makeUpdate(TOKEN_B, 1_300, 40, 0.48, 0.5));
		expect(hit).toEqual({
			token_a: TOKEN_A,
			token_b: TOKEN_B,
			drop_a_pct: 70,
			drop_b_pct: 80,
			ref_a: 100,
			cur_a: 30,
			ref_b: 200,
			cur_b: 40,
			bb_a: 0.5,
			bb_b: 0.48,
			ba_a: 0.52,
			ba_b: 0.5,
			band_cents: 2,
			window_ms: 2_000,
			cooldown_ms: 2_000,
			drop_threshold_pct: 70,
			observed_at_ms: 1_300,
		});

		// Still inside cooldown (until 3_300): suppressed.
		expect(
			detector.observe(makeUpdate(TOKEN_A, 2_000, 10, 0.5, 0.52)),
		).toBeNull();
		expect(
			detector.observe(makeUpdate(TOKEN_B, 3_299, 10, 0.48, 0.5)),
		).toBeNull();

		// Rebuild peaks and collapse again at cooldown expiry (3_300).
		expect(
			detector.observe(makeUpdate(TOKEN_A, 3_000, 100, 0.5, 0.52)),
		).toBeNull();
		expect(
			detector.observe(makeUpdate(TOKEN_B, 3_000, 100, 0.48, 0.5)),
		).toBeNull();
		expect(
			detector.observe(makeUpdate(TOKEN_A, 3_200, 20, 0.49, 0.51)),
		).toBeNull();
		const second = detector.observe(makeUpdate(TOKEN_B, 3_300, 25, 0.47, 0.49));
		expect(second).toMatchObject({
			drop_a_pct: 80,
			drop_b_pct: 75,
			observed_at_ms: 3_300,
		});
	});

	it("preserves exact prices for scale=1000 books and rounds drop pct to 2 decimals", () => {
		const detector = createShadowDepthCollapseDetector([TOKEN_A, TOKEN_B]);
		expect(
			detector.observe(makeUpdate(TOKEN_A, 1_000, 300, 0.501, 0.503, 0.001)),
		).toBeNull();
		expect(
			detector.observe(makeUpdate(TOKEN_B, 1_000, 300, 0.497, 0.499, 0.001)),
		).toBeNull();
		expect(
			detector.observe(makeUpdate(TOKEN_A, 1_100, 80, 0.501, 0.503, 0.001)),
		).toBeNull(); // (300-80)/300 = 73.3333% -> 73.33
		const hit = detector.observe(
			makeUpdate(TOKEN_B, 1_100, 89, 0.497, 0.499, 0.001),
		); // (300-89)/300 = 70.3333% -> 70.33
		expect(hit).toMatchObject({
			drop_a_pct: 73.33,
			drop_b_pct: 70.33,
			bb_a: 0.501,
			ba_a: 0.503,
			bb_b: 0.497,
			ba_b: 0.499,
		});
	});

	it("uses strictly prior ref for updating leg (first sample never fires against itself)", () => {
		const detector = createShadowDepthCollapseDetector([TOKEN_A, TOKEN_B]);
		expect(detector.observe(makeUpdate(TOKEN_B, 1_000, 100))).toBeNull();
		expect(detector.observe(makeUpdate(TOKEN_B, 1_050, 0))).toBeNull();
		// Token A's very first sample is 0 — no prior peak exists, so it must NOT fire.
		expect(detector.observe(makeUpdate(TOKEN_A, 1_100, 0))).toBeNull();
		// Next update on A has prior ref=0 (not > 0), still must NOT fire.
		expect(detector.observe(makeUpdate(TOKEN_A, 1_150, 0))).toBeNull();
	});

	it("retains pre-collapse peak dq[0] across bursts >256 entries", () => {
		const detector = createShadowDepthCollapseDetector([TOKEN_A, TOKEN_B]);
		expect(detector.observe(makeUpdate(TOKEN_B, 1_000, 100))).toBeNull();
		expect(detector.observe(makeUpdate(TOKEN_B, 1_010, 10))).toBeNull();

		// 300 strictly decreasing samples on A within 300ms (starting at 1000).
		for (let i = 0; i < 300; i += 1) {
			const res = detector.observe(makeUpdate(TOKEN_A, 1_000 + i, 1_000 - i));
			expect(res).toBeNull();
		}
		// Collapse A from 1000 -> 200 (80% drop against retained dq[0]=1000).
		const hit = detector.observe(makeUpdate(TOKEN_A, 1_350, 200));
		expect(hit).toMatchObject({
			ref_a: 1_000,
			cur_a: 200,
			drop_a_pct: 80,
			ref_b: 100,
			cur_b: 10,
			drop_b_pct: 90,
		});
	});

	it("clears leg state on book===null or invalid depth", () => {
		for (const bad of [
			unavailableUpdate(TOKEN_A, 1_100),
			makeUpdate(TOKEN_A, 1_100, null),
			makeUpdate(TOKEN_A, 1_100, undefined),
			makeUpdate(TOKEN_A, 1_100, Number.NaN),
			makeUpdate(TOKEN_A, 1_100, -1),
		]) {
			const detector = createShadowDepthCollapseDetector([TOKEN_A, TOKEN_B]);
			expect(detector.observe(makeUpdate(TOKEN_A, 1_000, 100))).toBeNull();
			expect(detector.observe(makeUpdate(TOKEN_B, 1_000, 100))).toBeNull();
			expect(detector.observe(makeUpdate(TOKEN_B, 1_050, 10))).toBeNull();
			expect(detector.observe(bad)).toBeNull();
			// First valid update after reset has no prior peak, so it cannot fire against 100.
			expect(detector.observe(makeUpdate(TOKEN_A, 1_200, 10))).toBeNull();
		}
	});

	it("rejects stale other leg >2000ms and accepts exact 2000ms boundary", () => {
		const stale = createShadowDepthCollapseDetector([TOKEN_A, TOKEN_B]);
		stale.observe(makeUpdate(TOKEN_A, 1_000, 100));
		stale.observe(makeUpdate(TOKEN_B, 1_000, 100));
		stale.observe(makeUpdate(TOKEN_B, 1_000, 10));
		expect(stale.observe(makeUpdate(TOKEN_A, 3_001, 10))).toBeNull();

		const boundary = createShadowDepthCollapseDetector([TOKEN_A, TOKEN_B]);
		boundary.observe(makeUpdate(TOKEN_A, 1_000, 100));
		boundary.observe(makeUpdate(TOKEN_B, 1_000, 100));
		boundary.observe(makeUpdate(TOKEN_B, 1_000, 10));
		expect(boundary.observe(makeUpdate(TOKEN_A, 3_000, 10))).toMatchObject({
			drop_a_pct: 90,
			drop_b_pct: 90,
			observed_at_ms: 3_000,
		});
	});

	it("resets token state on wall-clock step-back and refuses future-dated peer", () => {
		const detector = createShadowDepthCollapseDetector([TOKEN_A, TOKEN_B]);
		detector.observe(makeUpdate(TOKEN_A, 5_000, 100));
		detector.observe(makeUpdate(TOKEN_B, 5_000, 100));
		detector.observe(makeUpdate(TOKEN_B, 5_100, 10));
		// Step back on A: resets A's cur and deque so it cannot compare against 100,
		// and a subsequent A drop cannot pair against future-dated B (t=5_100).
		expect(detector.observe(makeUpdate(TOKEN_A, 4_000, 10))).toBeNull();
		expect(detector.observe(makeUpdate(TOKEN_A, 4_050, 0))).toBeNull();
		// Once B steps back too, its prior state clears cleanly and new causal cycles fire normally.
		expect(detector.observe(makeUpdate(TOKEN_B, 4_060, 100))).toBeNull();
		expect(detector.observe(makeUpdate(TOKEN_A, 4_070, 100))).toBeNull();
		expect(detector.observe(makeUpdate(TOKEN_B, 4_080, 10))).toBeNull();
		expect(detector.observe(makeUpdate(TOKEN_A, 4_090, 10))).toMatchObject({
			drop_a_pct: 90,
			drop_b_pct: 90,
			observed_at_ms: 4_090,
		});
	});

	it("resets stale cooldown after post-fire dual step-back, but not on single-leg backward frame", () => {
		const single = createShadowDepthCollapseDetector([TOKEN_A, TOKEN_B]);
		single.observe(makeUpdate(TOKEN_A, 9_900, 100));
		single.observe(makeUpdate(TOKEN_B, 9_900, 100));
		single.observe(makeUpdate(TOKEN_A, 10_000, 10));
		expect(single.observe(makeUpdate(TOKEN_B, 10_000, 10))).toMatchObject({
			observed_at_ms: 10_000,
		});
		// Single backward frame on A while B remains >= 10_000 must NOT clear cooldown (until 12_000).
		expect(single.observe(makeUpdate(TOKEN_A, 9_500, 100))).toBeNull();
		expect(single.observe(makeUpdate(TOKEN_A, 10_500, 100))).toBeNull();
		expect(single.observe(makeUpdate(TOKEN_B, 10_500, 100))).toBeNull();
		expect(single.observe(makeUpdate(TOKEN_A, 10_600, 10))).toBeNull();
		expect(single.observe(makeUpdate(TOKEN_B, 10_700, 10))).toBeNull();

		const both = createShadowDepthCollapseDetector([TOKEN_A, TOKEN_B]);
		both.observe(makeUpdate(TOKEN_A, 9_900, 100));
		both.observe(makeUpdate(TOKEN_B, 9_900, 100));
		both.observe(makeUpdate(TOKEN_A, 10_000, 10));
		expect(both.observe(makeUpdate(TOKEN_B, 10_000, 10))).toMatchObject({
			observed_at_ms: 10_000,
		});
		// Both legs step back to 4_000 -> cooldown clears, new causal collapse fires at 4_090.
		expect(both.observe(makeUpdate(TOKEN_A, 4_000, 100))).toBeNull();
		expect(both.observe(makeUpdate(TOKEN_B, 4_000, 100))).toBeNull();
		expect(both.observe(makeUpdate(TOKEN_A, 4_080, 10))).toBeNull();
		expect(both.observe(makeUpdate(TOKEN_B, 4_090, 10))).toMatchObject({
			drop_a_pct: 90,
			drop_b_pct: 90,
			observed_at_ms: 4_090,
		});
	});
});

describe("createMarketMakerFactsFeed shadow depth collapse integration", () => {
	function makeAssignment(): MarketMakerAssignment {
		return {
			billingAccountId: "acct-test",
			conditionId: CONDITION,
			tokens: [
				{ tokenId: TOKEN_A, outcome: "Yes" },
				{ tokenId: TOKEN_B, outcome: "No" },
			],
			config: {},
		} as unknown as MarketMakerAssignment;
	}

	it("emits shadow_depth_collapse log without polluting planner BookTop or failing on throwing logger", () => {
		let push: ((update: MarketMakerBookUpdate) => void) | null = null;
		const infoLines: Array<{ obj: Record<string, unknown>; msg?: string }> = [];
		const shouldThrow = { value: false };
		const logger: LoggerPort = {
			debug: () => {},
			info: (obj, msg) => {
				if (shouldThrow.value) throw new Error("log sink down");
				infoLines.push({
					obj: obj as Record<string, unknown>,
					...(msg !== undefined ? { msg } : {}),
				});
			},
			warn: () => {},
			error: () => {},
			child: () => logger,
		};

		const notifySpy = vi.fn();
		const feed = createMarketMakerFactsFeed({
			assignment: makeAssignment(),
			books: {
				subscribe(_tokenIds, onUpdate) {
					push = onUpdate;
					return () => {
						push = null;
					};
				},
			},
			readMetadata: async () => null,
			readGame: async () => null,
			wallNow: () => 10_000,
			logger,
			lane: "candidate-a",
			mode: "paper",
		});
		feed.subscribe(notifySpy);

		const emit = (u: MarketMakerBookUpdate) => {
			if (!push) throw new Error("not subscribed");
			push(u);
		};

		emit(makeUpdate(TOKEN_A, 1_000, 100, 0.5, 0.52, 0.01));
		emit(makeUpdate(TOKEN_B, 1_000, 100, 0.48, 0.5, 0.01));
		emit(makeUpdate(TOKEN_A, 1_100, 20, 0.5, 0.52, 0.01));
		emit(makeUpdate(TOKEN_B, 1_150, 25, 0.48, 0.5, 0.01));

		const collapseLines = infoLines.filter(
			(line) =>
				line.obj.event === EVENT_NAMES.POLY_MARKET_MAKER_SHADOW_DEPTH_COLLAPSE,
		);
		expect(collapseLines).toHaveLength(1);
		expect(collapseLines[0]?.obj).toEqual({
			event: EVENT_NAMES.POLY_MARKET_MAKER_SHADOW_DEPTH_COLLAPSE,
			billing_account_id: "acct-test",
			lane: "candidate-a",
			mode: "paper",
			token_a: TOKEN_A,
			token_b: TOKEN_B,
			drop_a_pct: 80,
			drop_b_pct: 75,
			ref_a: 100,
			cur_a: 20,
			ref_b: 100,
			cur_b: 25,
			bb_a: 0.5,
			bb_b: 0.48,
			ba_a: 0.52,
			ba_b: 0.5,
			band_cents: 2,
			window_ms: 2_000,
			cooldown_ms: 2_000,
			drop_threshold_pct: 70,
			observed_at_ms: 1_150,
			tick_size_a: 0.01,
			tick_size_b: 0.01,
		});
		expect(collapseLines[0]?.msg).toBe(
			"shadow dual-side 2c bid depth collapse detected",
		);

		// Planner MarketMakerBookTop does NOT carry bidDepthWithin2c.
		const tokenABook = feed.current()?.tokens[0]?.book;
		expect(tokenABook).not.toBeNull();
		expect(tokenABook).not.toHaveProperty("bidDepthWithin2c");
		expect(notifySpy).toHaveBeenCalledTimes(4);

		// If logger throws during emission, feed state and notify continue undisturbed.
		shouldThrow.value = true;
		emit(makeUpdate(TOKEN_A, 3_500, 100, 0.5, 0.52, 0.01));
		emit(makeUpdate(TOKEN_B, 3_500, 100, 0.48, 0.5, 0.01));
		emit(makeUpdate(TOKEN_A, 3_600, 10, 0.49, 0.51, 0.01));
		expect(() =>
			emit(makeUpdate(TOKEN_B, 3_650, 10, 0.47, 0.49, 0.01)),
		).not.toThrow();
		expect(notifySpy).toHaveBeenCalledTimes(8);
		expect(feed.current()?.tokens[1]?.book).toMatchObject({
			bestBid: 0.47,
			bestAsk: 0.49,
			observedAtMs: 3_650,
		});

		feed.stop();
	});
});
