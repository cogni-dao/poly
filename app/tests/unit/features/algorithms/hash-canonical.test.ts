// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5257: the streaming hashCanonical must produce the same bytes as the string-building
 * stableJson it replaced (poly-algorithm-contract, Canonical bytes). The old function is kept
 * here as the oracle; every case compares digests, or the thrown error type where it throws.
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { hashCanonical } from "@/features/algorithms";

/** The pre-bug.5257 implementation, verbatim. */
function legacyStableJson(value: unknown): string {
	if (value === null || typeof value !== "object") {
		if (typeof value === "number" && !Number.isFinite(value)) {
			return JSON.stringify(String(value));
		}
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map(legacyStableJson).join(",")}]`;
	}
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record)
		.filter((key) => record[key] !== undefined)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${legacyStableJson(record[key])}`)
		.join(",")}}`;
}

function legacyHash(value: unknown): string {
	return `sha256:${createHash("sha256").update(legacyStableJson(value)).digest("hex")}`;
}

function outcome(fn: () => string): string {
	try {
		return fn();
	} catch (error) {
		return `throws ${(error as Error).constructor.name}`;
	}
}

function expectSame(value: unknown): void {
	expect(outcome(() => hashCanonical(value))).toBe(
		outcome(() => legacyHash(value)),
	);
}

class Point {
	constructor(
		readonly x: number,
		readonly y: number,
	) {}
}

/** A real local maker snapshot (market-maker-facts-v2) with its stored input_snapshot_id. */
const REAL_SNAPSHOT = {
	id: "sha256:cc68865a9b7c7c670338cb4f51c839736c66eb20a23437708c6203df1150640e",
	algorithm_id: "poly.market-maker.two-sided",
	input_contract_version: "market-maker-facts-v2",
	canonical_input: {
		game: {
			ended: false,
			period: null,
			openingLive: false,
			startedAtMs: 1797900930280,
			lifecyclePhase: "pre_start",
			requiresLivePeriod: false,
		},
		tokens: [
			{
				book: { bestAsk: 0.34, bestBid: 0.31 },
				outcome: "Yurii Dzhavakian",
				tokenId:
					"475923987266535139929736680946837187364587721251101190959505572765783556096",
				metadata: {
					negRisk: false,
					tickSize: 0.01,
					feeRateBps: 500,
					minOrderUsdc: 1,
					minOrderShares: 5,
					acceptingOrders: true,
				},
				bookHistory: [
					{ bestAsk: 0.35, bestBid: 0.31 },
					{ bestAsk: 0.35, bestBid: 0.31 },
					{ bestAsk: 0.35, bestBid: 0.31 },
					{ bestAsk: 0.35, bestBid: 0.31 },
					{ bestAsk: 0.35, bestBid: 0.31 },
					{ bestAsk: 0.35, bestBid: 0.31 },
					{ bestAsk: 0.35, bestBid: 0.31 },
					{ bestAsk: 0.35, bestBid: 0.31 },
					{ bestAsk: 0.35, bestBid: 0.31 },
					{ bestAsk: 0.35, bestBid: 0.31 },
					{ bestAsk: 0.35, bestBid: 0.31 },
					{ bestAsk: 0.35, bestBid: 0.31 },
					{ bestAsk: 0.35, bestBid: 0.31 },
					{ bestAsk: 0.34, bestBid: 0.31 },
				],
			},
			{
				book: { bestAsk: 0.69, bestBid: 0.66 },
				outcome: "Ryuki Matsuda",
				tokenId:
					"475923987266535139929736680946837187364587721251101190959505572765783556097",
				metadata: {
					negRisk: false,
					tickSize: 0.01,
					feeRateBps: 500,
					minOrderUsdc: 1,
					minOrderShares: 5,
					acceptingOrders: true,
				},
				bookHistory: [
					{ bestAsk: 0.69, bestBid: 0.65 },
					{ bestAsk: 0.69, bestBid: 0.65 },
					{ bestAsk: 0.69, bestBid: 0.65 },
					{ bestAsk: 0.69, bestBid: 0.65 },
					{ bestAsk: 0.69, bestBid: 0.65 },
					{ bestAsk: 0.69, bestBid: 0.65 },
					{ bestAsk: 0.69, bestBid: 0.65 },
					{ bestAsk: 0.69, bestBid: 0.65 },
					{ bestAsk: 0.69, bestBid: 0.65 },
					{ bestAsk: 0.69, bestBid: 0.65 },
					{ bestAsk: 0.69, bestBid: 0.65 },
					{ bestAsk: 0.69, bestBid: 0.65 },
					{ bestAsk: 0.69, bestBid: 0.65 },
				],
			},
		],
		account: { holdings: [], foreignExposure: [] },
		ownOrders: [
			{
				level: 0,
				shares: 5,
				orderId: "3f4d44c13782ae88-3c1f6f1689a6-427",
				tokenId:
					"475923987266535139929736680946837187364587721251101190959505572765783556096",
				limitPrice: 0.32,
				fairAtPlacement: 0.33,
				gameStateKeyAtPlacement:
					"1797900930280|false|na|pre_start|false|false|",
			},
		],
		conditionId:
			"0x010d5d09ceebe7f6d29232bcd5d570341c000000000000000000000000000000",
	},
} as const;

/** Deterministic PRNG (mulberry32) so the random cases are reproducible. */
function rng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const QUIRKS: readonly unknown[] = [
	undefined,
	null,
	Number.NaN,
	Number.POSITIVE_INFINITY,
	Number.NEGATIVE_INFINITY,
	-0,
	() => 1,
	Symbol("s"),
	"é😀 \ud800",
	new Date(0),
	new Map([["a", 1]]),
];

function randomValue(next: () => number, depth: number): unknown {
	const pick = next();
	if (depth <= 0 || pick < 0.35) {
		const kind = Math.floor(next() * 7);
		if (kind === 0) return Math.round((next() - 0.5) * 1e6) / 1e3;
		if (kind === 1) return next() < 0.5;
		if (kind === 2) return null;
		if (kind === 3) return QUIRKS[Math.floor(next() * QUIRKS.length)];
		if (kind === 4) return Math.floor(next() * 1e9);
		if (kind === 5)
			return String.fromCharCode(
				...Array.from(
					{ length: 1 + Math.floor(next() * 6) },
					() => 32 + Math.floor(next() * 0x2fff),
				),
			);
		return next() * 1e-7;
	}
	if (pick < 0.65) {
		return Array.from({ length: Math.floor(next() * 6) }, () =>
			randomValue(next, depth - 1),
		);
	}
	const record: Record<string, unknown> = {};
	const count = Math.floor(next() * 22);
	for (let index = 0; index < count; index += 1) {
		const key =
			next() < 0.3
				? String(Math.floor(next() * 30))
				: String.fromCharCode(
						...Array.from(
							{ length: Math.floor(next() * 4) },
							() => 48 + Math.floor(next() * 0x500),
						),
					);
		record[key] = randomValue(next, depth - 1);
	}
	return record;
}

function makerInput(frames: number): unknown {
	const history = (offset: number) =>
		Array.from({ length: frames }, (_, index) => ({
			bestBid:
				Math.round((0.4 + offset + ((index % 7) - 3) * 0.01) * 100) / 100,
			bestAsk:
				Math.round((0.42 + offset + ((index % 5) - 2) * 0.01) * 100) / 100,
		}));
	return {
		algorithm_id: "poly.market-maker.two-sided",
		input_contract_version: "market-maker-facts-v2",
		canonical_input: {
			conditionId: `0x${"ab".repeat(32)}`,
			tokens: [
				{
					tokenId: "1".repeat(77),
					tick: 0.01,
					book: { bestBid: 0.41, bestAsk: 0.43 },
					bookHistory: history(0),
				},
				{
					tokenId: "2".repeat(77),
					tick: 0.01,
					book: { bestBid: 0.57, bestAsk: 0.59 },
					bookHistory: history(0.16),
				},
			],
			game: { live: true, period: "Q2", homeScore: 41, awayScore: 38 },
			account: { cashUsd: 9876.5, inventoryShares: { a: 5, b: 0 } },
			ownOrders: [
				{ tokenId: "1".repeat(77), price: 0.41, shares: 5, side: "BUY" },
			],
		},
	};
}

describe("hashCanonical streams the frozen canonical bytes (bug.5257)", () => {
	it.each<[string, unknown]>([
		["null", null],
		["true", true],
		["integer", 42],
		["float", 0.1 + 0.2],
		["tiny float", 1e-7],
		["huge float", 1.7976931348623157e308],
		["negative zero", -0],
		["NaN", Number.NaN],
		["+Infinity", Number.POSITIVE_INFINITY],
		["-Infinity", Number.NEGATIVE_INFINITY],
		["string with escapes", 'a"b\\c\n\u0000'],
		["unicode and lone surrogate", "é😀 \ud800"],
		["empty object", {}],
		["empty array", []],
		[
			"array of quirks",
			[undefined, () => 1, Symbol("s"), null, Number.NaN, -0],
		],
		// biome-ignore lint/suspicious/noSparseArray: holes are a frozen-bytes case
		["array with holes", [, 1, , 2, ,]],
		["object with undefined value", { a: undefined, b: 1 }],
		[
			"object with function and symbol values",
			{ f: () => 1, s: Symbol("s"), n: 1 },
		],
		["integer-like keys", { 10: "a", 2: "b", 1: "c", "-1": "d" }],
		[
			"unicode, empty and case-only keys",
			{ b: 1, B: 2, "": 3, é: 4, "😀": 5, "\ud800": 6, a: 7 },
		],
		[
			"more than 16 keys",
			Object.fromEntries(
				Array.from({ length: 40 }, (_, i) => [`k${(i * 37) % 41}`, i]),
			),
		],
		["Date", new Date(0)],
		["Map and Set", { m: new Map([["a", 1]]), s: new Set([1]) }],
		["class instance", new Point(1, 2)],
		["symbol keys ignored", { [Symbol("hidden")]: 1, shown: 2 }],
		["deep nesting", JSON.parse(`${"[".repeat(200)}1${"]".repeat(200)}`)],
		["512-frame maker input", makerInput(512)],
		[
			"over one 32 KB chunk",
			{ blob: "x".repeat(70_000), rest: makerInput(64) },
		],
	])("%s", (_name, value) => {
		expectSame(value);
	});

	it.each<[string, unknown]>([
		["top-level undefined", undefined],
		["top-level function", () => 1],
		["top-level symbol", Symbol("s")],
		["bigint", 1n],
		["nested bigint", { a: [1n] }],
	])("throws the same error for %s", (_name, value) => {
		expectSame(value);
		expect(outcome(() => hashCanonical(value))).toMatch(/^throws /);
	});

	it("throws on a cycle, as before", () => {
		const cyclic: Record<string, unknown> = { a: 1 };
		cyclic.self = cyclic;
		expect(() => hashCanonical(cyclic)).toThrow(RangeError);
		expect(() => legacyHash(cyclic)).toThrow(RangeError);
	});

	it("matches the stored input_snapshot_id of a real maker snapshot", () => {
		const wrapped = {
			algorithm_id: REAL_SNAPSHOT.algorithm_id,
			input_contract_version: REAL_SNAPSHOT.input_contract_version,
			canonical_input: REAL_SNAPSHOT.canonical_input,
		};
		expect(legacyHash(wrapped)).toBe(REAL_SNAPSHOT.id);
		expect(hashCanonical(wrapped)).toBe(REAL_SNAPSHOT.id);
	});

	it("matches the oracle on 2,000 seeded random values", () => {
		const next = rng(5257);
		for (let index = 0; index < 2_000; index += 1) {
			expectSame(randomValue(next, 5));
		}
	});
});
