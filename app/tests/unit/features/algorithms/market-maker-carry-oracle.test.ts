// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5283 oracle: a scripted maker session replayed through the old
 * `evaluateAlgorithm` path. The runtime derives its assignment ids once and its
 * input snapshot only on `carry()`; every id, snapshot and run fact it carries
 * must equal what `evaluateAlgorithm` returns for the same planner input.
 * The planner input is captured at the `planTwoSidedQuotes` call, the exact
 * object the runtime decided on.
 */

import { describe, expect, it, vi } from "vitest";

import {
	ALGORITHM_DEFINITIONS,
	evaluateAlgorithm,
} from "@/features/algorithms";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	type MarketMakerConfig,
	type MarketMakerInput,
	type MarketMakerTokenFacts,
} from "@/features/algorithms/market-maker";
import { createMarketMakerRuntime } from "@/features/algorithms/market-maker/runtime";

const captured: MarketMakerInput[] = [];
const planner = { throwing: false };

vi.mock("@/features/algorithms/market-maker/planner/plan", async (original) => {
	const actual =
		await original<
			typeof import("@/features/algorithms/market-maker/planner/plan")
		>();
	return {
		...actual,
		planTwoSidedQuotes: (
			input: MarketMakerInput,
			config: MarketMakerConfig,
		) => {
			captured.push(input);
			if (planner.throwing) throw new Error("planner exploded");
			return actual.planTwoSidedQuotes(input, config);
		},
	};
});

const DEFINITION = ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"];
const NOW = Date.parse("2026-12-10T23:00:00.000Z");
const REVISION = "0123456789abcdef0123456789abcdef01234567";
const A = "1001";
const B = "1002";
const CONDITION = "0xc0ffee";

function token(
	tokenId: string,
	outcome: string,
	bid: number | null,
	ask: number | null,
	tickSize = 0.01,
): MarketMakerTokenFacts {
	return {
		tokenId,
		outcome,
		book: {
			bestBid: bid,
			bestBidShares: 120,
			bestAsk: ask,
			bestAskShares: 80,
			observedAtMs: NOW - 200,
		},
		metadata: {
			tickSize,
			minOrderShares: 5,
			minOrderUsdc: 1,
			feeRateBps: 0,
			negRisk: false,
			acceptingOrders: true,
			observedAtMs: NOW - 30_000,
		},
	};
}

const GAME = {
	startedAtMs: NOW - 20 * 60_000,
	ended: false,
	period: "Q2",
	observedAtMs: NOW - 5_000,
};

function runtimeOn(
	tokens: { current: MarketMakerTokenFacts[] },
	overrides: {
		config?: MarketMakerConfig;
		implementationRevision?: string;
	} = {},
) {
	return createMarketMakerRuntime({
		assignment: {
			assignmentId: "assignment-1",
			billingAccountId: "billing-1",
			createdByUserId: "user-1",
			conditionId: CONDITION,
			tokens: [
				{ tokenId: A, outcome: "Lakers" },
				{ tokenId: B, outcome: "Celtics" },
			],
			config: overrides.config ?? DEFAULT_MARKET_MAKER_CONFIG,
		},
		targetId: "7e0c3c2e-6a43-5f51-9d3a-0b8f3c1d2e4f",
		implementationRevision: overrides.implementationRevision ?? REVISION,
		plannerDigest: "f".repeat(40),
		facts: {
			current: () => ({
				conditionId: CONDITION,
				tokens: tokens.current,
				game: GAME,
			}),
			subscribe: () => () => {},
			stop: () => {},
		},
		readMarketExposure: async (): Promise<[]> => [],
		now: () => NOW,
	});
}

const frame = (correlationId: string, ownOrders: never[] = []) => ({
	nowMs: NOW,
	correlationId,
	trigger: { reason: "book_change", observedAtMs: NOW },
	ownOrders,
});

function oracle(
	input: unknown,
	correlationId: string,
	overrides: {
		config?: MarketMakerConfig | unknown;
		implementationRevision?: string;
	} = {},
) {
	return evaluateAlgorithm({
		definition: DEFINITION,
		input,
		config: overrides.config ?? DEFAULT_MARKET_MAKER_CONFIG,
		implementationRevision: overrides.implementationRevision ?? REVISION,
		assignmentId: "assignment-1",
		correlationId,
	});
}

describe("bug.5283: the runtime carries what evaluateAlgorithm returns", () => {
	it("matches the old path on every step of a scripted session", async () => {
		const tokens = {
			current: [
				token(A, "Lakers", 0.47, 0.49),
				token(B, "Celtics", 0.51, 0.53),
			],
		};
		const runtime = runtimeOn(tokens);
		await runtime.refreshAccount();
		const script: MarketMakerTokenFacts[][] = [
			[token(A, "Lakers", 0.47, 0.49), token(B, "Celtics", 0.51, 0.53)],
			[token(A, "Lakers", 0.46, 0.48), token(B, "Celtics", 0.52, 0.54)],
			[
				token(A, "Lakers", 0.47000000000000003, 0.49),
				token(B, "Celtics", 0.51, 0.53),
			],
			[
				token(A, "Lakers", 0.4, 0.6, 0.001),
				token(B, "Celtics", 0.4, 0.6, 0.001),
			],
			[
				{ ...token(A, "Lakers", 0.47, 0.49), book: null },
				token(B, "Celtics", 0.51, 0.53),
			],
			[token(A, "Lakers", null, 0.49), token(B, "Celtics", 0.51, 0.53)],
		];
		let step = 0;
		for (const facts of script) {
			step += 1;
			tokens.current = facts;
			const correlationId = `session-1:${step}`;
			captured.length = 0;
			const decision = await runtime.decide(frame(correlationId));
			const planned = captured.at(-1);
			expect(planned, `step ${step} decided`).toBeDefined();
			const expected = oracle(planned, correlationId);
			expect(decision.correlation_id).toBe(correlationId);
			expect(decision.status).toBe(expected.decision.status);
			expect(decision.reason).toBe(expected.decision.reason);
			const carried = decision.carry();
			expect(carried.lineage).toStrictEqual(expected.lineage);
			expect(carried.inputSnapshot).toStrictEqual(expected.inputSnapshot);
			expect(carried.runFacts).toStrictEqual(expected.runFacts);
		}
	});

	it("matches the old path on a frame decision", async () => {
		const tokens = {
			current: [
				token(A, "Lakers", 0.47, 0.49),
				token(B, "Celtics", 0.51, 0.53),
			],
		};
		const runtime = runtimeOn(tokens);
		await runtime.refreshAccount();
		tokens.current = [
			token(A, "Lakers", 0.46, 0.48),
			token(B, "Celtics", 0.52, 0.54),
		];
		const own = (orderId: string, tokenId: string, limitPrice: number) => ({
			clientOrderId: `c-${orderId}`,
			fillId: `f-${orderId}`,
			orderId,
			tokenId,
			level: 0,
			limitPrice,
			shares: 5,
			placedAtMs: NOW - 1_000,
		});
		captured.length = 0;
		const decision = runtime.frameCancels({
			...frame("session-1:frame:1"),
			ownOrders: [own("o-a", A, 0.47), own("o-b", B, 0.52)] as never[],
		});
		expect(decision).not.toBeNull();
		const decided = captured.at(-1);
		const expected = oracle(decided, "session-1:frame:1");
		const carried = decision?.carry();
		expect(carried?.lineage).toStrictEqual(expected.lineage);
		expect(carried?.inputSnapshot).toStrictEqual(expected.inputSnapshot);
		expect(carried?.runFacts).toStrictEqual(expected.runFacts);
	});

	it("matches the old path when the config is invalid (placeholder config hash, blocked)", async () => {
		const bad = { ...DEFAULT_MARKET_MAKER_CONFIG, sizeShares: -1 };
		const tokens = {
			current: [
				token(A, "Lakers", 0.47, 0.49),
				token(B, "Celtics", 0.51, 0.53),
			],
		};
		const runtime = runtimeOn(tokens, { config: bad });
		await runtime.refreshAccount();
		captured.length = 0;
		const decision = await runtime.decide(frame("session-1:bad-config"));
		expect(captured).toHaveLength(0);
		// The same facts through a valid-config runtime give the exact planner input
		// the invalid-config runtime builds but never plans on.
		const valid = runtimeOn(tokens);
		await valid.refreshAccount();
		captured.length = 0;
		await valid.decide(frame("session-1:bad-config"));
		const planned = captured.at(-1);
		expect(planned).toBeDefined();
		const expected = oracle(planned, "session-1:bad-config", { config: bad });
		expect(decision.status).toBe("blocked");
		expect(decision.reason).toBe("invalid_input");
		const carried = decision.carry();
		expect(carried.lineage.config_hash).toBe(expected.lineage.config_hash);
		expect(carried.lineage.algorithm_version_id).toBe(
			expected.lineage.algorithm_version_id,
		);
		// The snapshot id is the old path's placeholder too, and the whole record matches.
		expect(carried.lineage.input_snapshot_id).toBe(
			expected.lineage.input_snapshot_id,
		);
		expect(carried.lineage).toStrictEqual(expected.lineage);
		expect(carried.inputSnapshot).toStrictEqual(expected.inputSnapshot);
		expect(carried.runFacts).toStrictEqual(expected.runFacts);
	});

	it("matches the old path when the implementation revision is not a Git SHA", async () => {
		const tokens = {
			current: [
				token(A, "Lakers", 0.47, 0.49),
				token(B, "Celtics", 0.51, 0.53),
			],
		};
		const runtime = runtimeOn(tokens, { implementationRevision: "dev" });
		await runtime.refreshAccount();
		captured.length = 0;
		const decision = await runtime.decide(frame("session-1:bad-rev"));
		const expected = oracle(
			{
				nowMs: NOW,
				conditionId: CONDITION,
				tokens: tokens.current,
				game: GAME,
				account: null,
				ownOrders: [],
			},
			"session-1:bad-rev",
			{ implementationRevision: "dev" },
		);
		expect(decision.status).toBe("blocked");
		expect(decision.reason).toBe("invalid_input");
		expect(decision.carry().lineage.algorithm_version_id).toBe(
			expected.lineage.algorithm_version_id,
		);
	});

	it("matches the old path when the input is invalid (placeholder snapshot)", async () => {
		const tokens = {
			current: [
				token(A, "Lakers", 0.47, 0.49),
				token(B, "Celtics", 0.51, 0.53),
			],
		};
		const runtime = runtimeOn(tokens);
		await runtime.refreshAccount();
		captured.length = 0;
		const decision = await runtime.decide({
			...frame("session-1:bad-input"),
			nowMs: Number.NaN,
		});
		const expected = oracle({ nowMs: Number.NaN }, "session-1:bad-input");
		expect(decision.status).toBe("blocked");
		expect(decision.reason).toBe("invalid_input");
		const carried = decision.carry();
		expect(carried.lineage).toStrictEqual(expected.lineage);
		expect(carried.inputSnapshot).toStrictEqual(expected.inputSnapshot);
		expect(carried.runFacts).toStrictEqual(expected.runFacts);
	});

	it("matches the old path when decide throws: real ids, blocked, invalid_input", async () => {
		const tokens = {
			current: [
				token(A, "Lakers", 0.47, 0.49),
				token(B, "Celtics", 0.51, 0.53),
			],
		};
		const runtime = runtimeOn(tokens);
		await runtime.refreshAccount();
		captured.length = 0;
		planner.throwing = true;
		try {
			const decision = await runtime.decide(frame("session-1:throws"));
			const planned = captured.at(-1);
			expect(planned).toBeDefined();
			const expected = oracle(planned, "session-1:throws");
			expect(expected.decision.status).toBe("blocked");
			expect(decision.status).toBe("blocked");
			expect(decision.reason).toBe(expected.decision.reason);
			const carried = decision.carry();
			expect(carried.lineage).toStrictEqual(expected.lineage);
			expect(carried.inputSnapshot).toStrictEqual(expected.inputSnapshot);
			expect(carried.runFacts).toStrictEqual(expected.runFacts);
			// Real ids, not the invalid-config or invalid-input placeholders.
			expect(carried.lineage.input_snapshot_id).toMatch(
				/^sha256:[a-f0-9]{64}$/,
			);
		} finally {
			planner.throwing = false;
		}
	});

	it("carries the same value after an awaited tick as at return, on a deep-frozen planner input", async () => {
		const tokens = {
			current: [
				token(A, "Lakers", 0.47, 0.49),
				token(B, "Celtics", 0.51, 0.53),
			],
		};
		const runtime = runtimeOn(tokens);
		await runtime.refreshAccount();
		captured.length = 0;
		const decision = await runtime.decide(frame("session-1:tick"));
		const planned = captured.at(-1);
		expect(planned).toBeDefined();
		const freeze = (value: unknown): void => {
			if (
				value !== null &&
				typeof value === "object" &&
				!Object.isFrozen(value)
			) {
				Object.freeze(value);
				for (const child of Object.values(value)) freeze(child);
			}
		};
		freeze(planned);
		const atReturn = decision.carry();
		await new Promise((resolve) => setTimeout(resolve, 0));
		await Promise.resolve();
		const afterTick = decision.carry();
		expect(afterTick).toStrictEqual(atReturn);
		const expected = oracle(planned, "session-1:tick");
		expect(afterTick.lineage).toStrictEqual(expected.lineage);
		expect(afterTick.inputSnapshot).toStrictEqual(expected.inputSnapshot);
		expect(afterTick.runFacts).toStrictEqual(expected.runFacts);
	});

	it("derives ids only on carry(): deciding alone hashes nothing it carries", async () => {
		const tokens = {
			current: [
				token(A, "Lakers", 0.47, 0.49),
				token(B, "Celtics", 0.51, 0.53),
			],
		};
		const runtime = runtimeOn(tokens);
		await runtime.refreshAccount();
		const decision = await runtime.decide(frame("session-1:lazy"));
		expect("lineage" in decision).toBe(false);
		expect("inputSnapshot" in decision).toBe(false);
		expect(decision.record).not.toHaveProperty("run_facts");
		expect(decision.carry().lineage.input_snapshot_id).toMatch(
			/^sha256:[a-f0-9]{64}$/,
		);
	});
});
