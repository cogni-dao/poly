// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * bug.5283 ids on demand: the maker decides on its validated input, so
 * `join(split(input))` must strictly equal `input` and decide the same plan.
 * This is the replay guard: it fails when `MarketMakerInput` gains a key that
 * `splitMarketMakerInput` drops (poly-algorithm-contract, Run facts and replay).
 * Strict equality matters: `toEqual` ignores keys whose value is `undefined`.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
	ALGORITHM_DEFINITIONS,
	evaluateAlgorithm,
	hashCanonical,
} from "@/features/algorithms";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	joinMarketMakerInput,
	type MarketMakerInput,
	splitMarketMakerInput,
} from "@/features/algorithms/market-maker";

const DEFINITION = ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"];
const NOW = Date.parse("2026-12-10T23:00:00.000Z");
const REVISION = "0123456789abcdef0123456789abcdef01234567";
const A = "1001";
const B = "1002";

/** Every key present, nested ones included: a new key breaks compilation here. */
type DeepRequired<T> = T extends readonly (infer U)[]
	? readonly DeepRequired<U>[]
	: T extends object
		? { readonly [K in keyof T]-?: DeepRequired<Exclude<T[K], undefined>> }
		: T;

/** One full object literal with every optional key set (`placedAtMs` is a number here). */
const FULL = {
	nowMs: NOW,
	conditionId: "0xc0ffee",
	tokens: [
		{
			tokenId: A,
			outcome: "Lakers",
			book: {
				bestBid: 0.47,
				bestBidShares: 120,
				bestAsk: 0.49,
				bestAskShares: 80,
				observedAtMs: NOW - 200,
			},
			bookHistory: [
				{
					bestBid: 0.47,
					bestAsk: 0.49,
					observedAtMs: NOW - 4_000,
					bidDepthWithin2c: 200,
				},
				{
					bestBid: 0.4700000000000001,
					bestAsk: 0.49,
					observedAtMs: NOW - 2_000,
					bidDepthWithin2c: 180,
				},
			],
			metadata: {
				tickSize: 0.01,
				minOrderShares: 5,
				minOrderUsdc: 1,
				feeRateBps: 0,
				negRisk: false,
				acceptingOrders: true,
				observedAtMs: NOW - 30_000,
			},
		},
		{
			tokenId: B,
			outcome: "Celtics",
			book: {
				bestBid: 0.51,
				bestBidShares: 90,
				bestAsk: 0.53,
				bestAskShares: 70,
				observedAtMs: NOW - 150,
			},
			bookHistory: [
				{
					bestBid: 0.51,
					bestAsk: 0.53,
					observedAtMs: NOW - 4_000,
					bidDepthWithin2c: 150,
				},
				{
					bestBid: 0.51,
					bestAsk: 0.53,
					observedAtMs: NOW - 2_000,
					bidDepthWithin2c: 140,
				},
			],
			metadata: {
				tickSize: 0.01,
				minOrderShares: 5,
				minOrderUsdc: 1,
				feeRateBps: 0,
				negRisk: false,
				acceptingOrders: true,
				observedAtMs: NOW - 30_000,
			},
		},
	],
	game: {
		startedAtMs: NOW - 20 * 60_000,
		ended: false,
		endedConfirmed: true,
		lifecyclePhase: "live",
		requiresLivePeriod: true,
		openingLive: false,
		period: "Q2",
		score: "52-49",
		scoreChangedAtMs: NOW - 15_000,
		observedAtMs: NOW - 5_000,
	},
	account: {
		holdings: [
			{
				tokenId: A,
				shares: 10,
				costUsdc: 4.7,
				lots: [{ shares: 10, costUsdc: 4.7 }],
			},
		],
		foreignExposure: [
			{ tokenId: B, algorithmId: "poly.late-settle", kind: "position" },
		],
		observedAtMs: NOW - 3_000,
		lastFillAtByToken: { [A]: NOW - 40_000 },
		takeUnresolved: true,
		lastTakeNoFillAtMs: NOW - 90_000,
	},
	ownOrders: [
		{
			orderId: "o-a",
			tokenId: A,
			level: 0,
			limitPrice: 0.47,
			shares: 5,
			placedAtMs: NOW - 1_000,
			fairAtPlacement: 0.48,
			gameStateKeyAtPlacement: "key-1",
		},
	],
} as const satisfies DeepRequired<MarketMakerInput>;

/**
 * Runtime key coverage (CI does not type-check tests, so `satisfies` above is not
 * enough): every property path of `MarketMakerInput`, optional and nested ones
 * included, must be set in `FULL`. Walks the planner's own source with the
 * TypeScript compiler API, so a new key fails this file without a type check.
 */
function collectTypeKeyPaths(sourceText: string, rootName: string): string[] {
	const sf = ts.createSourceFile(
		"plan.ts",
		sourceText,
		ts.ScriptTarget.Latest,
		true,
	);
	const decls = new Map<string, ts.Node>();
	sf.forEachChild((node) => {
		if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
			decls.set(node.name.text, node);
		}
	});
	const out = new Set<string>();
	const visiting = new Set<string>();

	const walkType = (type: ts.TypeNode, prefix: string): void => {
		if (ts.isParenthesizedTypeNode(type)) {
			walkType(type.type, prefix);
			return;
		}
		if (ts.isTypeOperatorNode(type)) {
			walkType(type.type, prefix);
			return;
		}
		if (ts.isArrayTypeNode(type)) {
			walkType(type.elementType, `${prefix}[]`);
			return;
		}
		if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) {
			for (const member of type.types) walkType(member, prefix);
			return;
		}
		if (ts.isTypeLiteralNode(type)) {
			walkMembers(type.members, prefix);
			return;
		}
		if (ts.isTypeReferenceNode(type)) {
			const name = type.typeName.getText(sf);
			if (name === "Array" || name === "ReadonlyArray") {
				const element = type.typeArguments?.[0];
				if (element) walkType(element, `${prefix}[]`);
				return;
			}
			const decl = decls.get(name);
			if (decl === undefined || visiting.has(name)) return; // Record, Readonly, literals: leaves
			visiting.add(name);
			if (ts.isInterfaceDeclaration(decl)) walkMembers(decl.members, prefix);
			else walkType(decl.type, prefix);
			visiting.delete(name);
		}
	};
	const walkMembers = (
		members: ts.NodeArray<ts.TypeElement>,
		prefix: string,
	): void => {
		for (const member of members) {
			if (!ts.isPropertySignature(member) || member.type === undefined)
				continue;
			const path =
				prefix === ""
					? member.name.getText(sf)
					: `${prefix}.${member.name.getText(sf)}`;
			out.add(path);
			walkType(member.type, path);
		}
	};
	const root = decls.get(rootName);
	if (root === undefined || !ts.isInterfaceDeclaration(root)) {
		throw new Error(`${rootName} is not an interface in the source`);
	}
	walkMembers(root.members, "");
	return [...out].sort();
}

/** Every property path set on `value`, arrays folded to `[]` (union over elements). */
function valueKeyPaths(value: unknown, prefix = ""): string[] {
	const out = new Set<string>();
	const visit = (v: unknown, at: string): void => {
		if (Array.isArray(v)) {
			for (const item of v) visit(item, `${at}[]`);
			return;
		}
		if (v === null || typeof v !== "object") return;
		for (const [key, child] of Object.entries(v)) {
			const next = at === "" ? key : `${at}.${key}`;
			out.add(next);
			visit(child, next);
		}
	};
	visit(value, prefix);
	return [...out].sort();
}

const PLAN_SOURCE = readFileSync(
	path.resolve(
		process.cwd(),
		"src/features/algorithms/market-maker/planner/plan.ts",
	),
	"utf8",
);

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) deepFreeze(child);
	}
	return value;
}

function clone<T>(value: T): T {
	return structuredClone(value);
}

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };
type Fixture = Mutable<MarketMakerInput>;

function fixture(edit: (input: Fixture) => void = () => {}): MarketMakerInput {
	const input = clone(FULL) as unknown as Fixture;
	edit(input);
	return input as MarketMakerInput;
}

function withTick(tick: number | null): MarketMakerInput {
	return fixture((input) => {
		for (const token of input.tokens) {
			if (tick === null) token.metadata = null;
			else if (token.metadata !== null) token.metadata.tickSize = tick;
		}
	});
}

const VARIANTS: readonly (readonly [string, MarketMakerInput])[] = [
	["full live-shaped input", fixture()],
	["tick 0.001", withTick(0.001)],
	[
		"tick 0.01 with sub-tick noise",
		fixture((input) => {
			const token = input.tokens[0];
			if (token?.book) token.book.bestBid = 0.47000000000000003;
			if (token?.book) token.book.bestAsk = 0.4900000000000002;
		}),
	],
	["tick 1 (no rounding)", withTick(1)],
	["tick above 1", withTick(5)],
	["tick 0", withTick(0)],
	["tick NaN", withTick(Number.NaN)],
	["metadata null (tick unknown)", withTick(null)],
	[
		"negative zero prices",
		fixture((input) => {
			const token = input.tokens[1];
			if (token?.book) token.book.bestBid = -0;
			const frame = token?.bookHistory?.[0];
			if (frame) frame.bestBid = -0;
		}),
	],
	[
		"NaN stamps on book, metadata, game, account and order",
		fixture((input) => {
			for (const token of input.tokens) {
				if (token.book) token.book.observedAtMs = Number.NaN;
				if (token.metadata) token.metadata.observedAtMs = Number.NaN;
			}
			if (input.game) input.game.observedAtMs = Number.NaN;
			if (input.account) input.account.observedAtMs = Number.NaN;
			const order = input.ownOrders[0];
			if (order) order.placedAtMs = Number.NaN;
		}),
	],
	[
		"book null, game null, account null",
		fixture((input) => {
			for (const token of input.tokens) token.book = null;
			input.game = null;
			input.account = null;
		}),
	],
	[
		"no bookHistory",
		fixture((input) => {
			for (const token of input.tokens) delete token.bookHistory;
		}),
	],
	[
		"empty bookHistory",
		fixture((input) => {
			for (const token of input.tokens) token.bookHistory = [];
		}),
	],
	[
		"no lastFillAtByToken, no take facts",
		fixture((input) => {
			if (input.account) {
				delete input.account.lastFillAtByToken;
				delete input.account.takeUnresolved;
				delete input.account.lastTakeNoFillAtMs;
			}
		}),
	],
	[
		"take facts only",
		fixture((input) => {
			if (input.account) {
				delete input.account.lastFillAtByToken;
				input.account.takeUnresolved = true;
			}
		}),
	],
	[
		"own order without placedAt or placement meta",
		fixture((input) => {
			const order = input.ownOrders[0];
			if (order) {
				delete order.placedAtMs;
				delete order.fairAtPlacement;
				delete order.gameStateKeyAtPlacement;
			}
		}),
	],
	[
		"own order with null placement meta",
		fixture((input) => {
			const order = input.ownOrders[0];
			if (order) {
				order.fairAtPlacement = null;
				order.gameStateKeyAtPlacement = null;
			}
		}),
	],
	[
		"score fields absent",
		fixture((input) => {
			if (input.game) {
				delete input.game.score;
				delete input.game.scoreChangedAtMs;
			}
		}),
	],
	[
		"scoreChangedAtMs null",
		fixture((input) => {
			if (input.game) {
				input.game.scoreChangedAtMs = null;
			}
		}),
	],
	[
		"no own orders",
		fixture((input) => {
			input.ownOrders = [];
		}),
	],
	[
		"held lots absent",
		fixture((input) => {
			for (const holding of input.account?.holdings ?? []) delete holding.lots;
		}),
	],
	[
		"one-sided and crossed books",
		fixture((input) => {
			const first = input.tokens[0];
			if (first?.book) first.book.bestBid = null;
			const second = input.tokens[1];
			if (second?.book) {
				second.book.bestBid = 0.6;
				second.book.bestAsk = 0.4;
			}
		}),
	],
];

function settle<T>(run: () => T): { ok: T } | { error: string } {
	try {
		return { ok: run() };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

describe("bug.5283: the maker can decide on its validated input", () => {
	it("types the fixture with every key, so a new input key breaks this file's compilation", () => {
		const input: MarketMakerInput = FULL;
		expect(Object.keys(input).sort()).toEqual([
			"account",
			"conditionId",
			"game",
			"nowMs",
			"ownOrders",
			"tokens",
		]);
	});

	it("sets every MarketMakerInput property path in the full fixture, optional and nested ones included", () => {
		const declared = collectTypeKeyPaths(PLAN_SOURCE, "MarketMakerInput");
		const set = new Set(valueKeyPaths(FULL));
		const missing = declared.filter((key) => !set.has(key));
		expect(missing).toStrictEqual([]);
		expect(declared).toContain("tokens[].bookHistory[].bestBid");
		expect(declared).toContain("account.lastTakeNoFillAtMs");
		expect(declared).toContain("ownOrders[].gameStateKeyAtPlacement");
	});

	it("the key walker reports a key the fixture lacks (a new input key would fail the test above)", () => {
		const withNewKey = PLAN_SOURCE.replace(
			"readonly nowMs: number;\n\treadonly conditionId: string;",
			"readonly nowMs: number;\n\treadonly brandNewFact?: number | undefined;\n\treadonly conditionId: string;",
		);
		expect(withNewKey).not.toBe(PLAN_SOURCE);
		const declared = collectTypeKeyPaths(withNewKey, "MarketMakerInput");
		const set = new Set(valueKeyPaths(FULL));
		expect(declared.filter((key) => !set.has(key))).toStrictEqual([
			"brandNewFact",
		]);
		const nested = PLAN_SOURCE.replace(
			"readonly negRisk: boolean;",
			"readonly negRisk: boolean;\n\treadonly brandNewMeta?: number | undefined;",
		);
		expect(
			collectTypeKeyPaths(nested, "MarketMakerInput").filter(
				(key) => !set.has(key),
			),
		).toStrictEqual(["tokens[].metadata.brandNewMeta"]);
	});

	it("flags a key that split drops: a fixture key missing from split+join breaks strict equality", () => {
		const frozen = deepFreeze(clone(FULL)) as unknown as MarketMakerInput;
		const { facts, runFacts } = splitMarketMakerInput(frozen);
		expect(valueKeyPaths(joinMarketMakerInput(facts, runFacts))).toStrictEqual(
			valueKeyPaths(frozen),
		);
	});

	for (const [name, variant] of VARIANTS) {
		describe(name, () => {
			it("joins split facts back to the exact input, strictly", () => {
				const frozen = deepFreeze(clone(variant));
				const { facts, runFacts } = splitMarketMakerInput(frozen);
				expect(joinMarketMakerInput(facts, runFacts)).toStrictEqual(frozen);
			});

			it("decides the same plan on the input and on join(split(input))", () => {
				const frozen = deepFreeze(clone(variant));
				const { facts, runFacts } = splitMarketMakerInput(frozen);
				const joined = joinMarketMakerInput(facts, runFacts);
				const direct = settle(() =>
					DEFINITION.decide(frozen, DEFAULT_MARKET_MAKER_CONFIG),
				);
				const viaJoin = settle(() =>
					DEFINITION.decide(joined, DEFAULT_MARKET_MAKER_CONFIG),
				);
				expect(direct).toStrictEqual(viaJoin);
			});

			it("hashes the split facts: the snapshot id is the canonical hash of algorithm, contract version and facts", () => {
				const frozen = deepFreeze(clone(variant));
				const { facts, runFacts } = splitMarketMakerInput(frozen);
				const evaluation = evaluateAlgorithm({
					definition: DEFINITION,
					input: frozen,
					config: DEFAULT_MARKET_MAKER_CONFIG,
					implementationRevision: REVISION,
					assignmentId: "assignment-1",
					correlationId: "session-1:1",
				});
				expect(evaluation.inputSnapshot.canonical_input).toStrictEqual(facts);
				expect(evaluation.runFacts).toStrictEqual(runFacts);
				expect(evaluation.lineage.input_snapshot_id).toBe(
					hashCanonical({
						algorithm_id: DEFINITION.algorithmId,
						input_contract_version: DEFINITION.inputContractVersion,
						canonical_input: facts,
					}),
				);
			});
		});
	}

	it("keeps legacy input_snapshot_id byte-identical when score and scoreChangedAtMs are absent", () => {
		const legacy = clone(FULL);
		if (legacy.game) {
			delete legacy.game.score;
			delete legacy.game.scoreChangedAtMs;
		}
		const evaluation = evaluateAlgorithm({
			definition: DEFINITION,
			input: legacy,
			config: DEFAULT_MARKET_MAKER_CONFIG,
			implementationRevision: REVISION,
			assignmentId: "assignment-1",
			correlationId: "session-1:1",
		});
		expect(evaluation.lineage.input_snapshot_id).toBe(
			"sha256:28f365d52d2ff1d5ce5cf48603ea2c4fb18695fdfd0bb786658b6d7db85197b0",
		);
	});

	it("keeps the stored ids of the full fixture byte-identical (frozen canonical bytes)", () => {
		const evaluation = evaluateAlgorithm({
			definition: DEFINITION,
			input: clone(FULL),
			config: DEFAULT_MARKET_MAKER_CONFIG,
			implementationRevision: REVISION,
			assignmentId: "assignment-1",
			correlationId: "session-1:1",
		});
		expect({
			config_hash: evaluation.lineage.config_hash,
			algorithm_version_id: evaluation.lineage.algorithm_version_id,
			input_snapshot_id: evaluation.lineage.input_snapshot_id,
		}).toStrictEqual(GOLDEN_IDS);
	});
});

const GOLDEN_IDS = {
	config_hash:
		"sha256:472a4bcb813878b8228d72caa47309b806134577c780216df7134ee3e0edd665",
	algorithm_version_id:
		"sha256:fc9e48a4d72fe8bf900c0adc9a82ce879582810d550fe8cb117fd428643baf8a",
	input_snapshot_id:
		"sha256:bfa97bcc123bdd1bcd49d713c9f6d35b7e8c9da8108b232a9252dc13d64252f9",
};
