// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/tests/polymarket-protocol-registry`
 * Purpose: Pin every Polymarket trading address in the ONE protocol registry, its emitter -> protocol reverse map, and the zero-network position-id ledger rule against real token ids.
 * Scope: Pure — no RPC, no network. Fixture ids were read live from Gamma `positionIds` / `clobTokenIds` on 2026-12-04 and each one's ledger was confirmed against Data API `/v2/tokens` `module`.
 * Invariants: ONE_PROTOCOL_REGISTRY, LEDGER_FROM_ID_LAYOUT, NEG_RISK_IS_NOT_A_VENUE, UNKNOWN_PROTOCOL_IS_UNAVAILABLE.
 * Side-effects: none
 * Links: src/adapters/polymarket/polymarket.protocol.ts, https://poly.cognidao.org/knowledge/poly-protocol-v2-adoption, work/items/task.1791071013
 * @internal
 */

import {
	decodeFunctionData,
	encodeFunctionData,
	getAddress,
	toEventSelector,
	toFunctionSelector,
} from "viem";
import { describe, expect, it } from "vitest";

import {
	buySpendersFor,
	findLedgerMismatches,
	ledgerAddressFromPositionId,
	ledgerFromPositionId,
	ledgerFromTokenModule,
	mergeTargetFor,
	PARENT_COLLECTION_ID_ZERO,
	POLYGON_CONDITIONAL_TOKENS,
	POLYGON_NEG_RISK_ADAPTER,
	POLYGON_NEG_RISK_WRAPPED_COLLATERAL,
	POLYGON_POLYMARKET_AUTO_REDEEMER,
	POLYGON_POLYMARKET_BINARY_MODULE,
	POLYGON_POLYMARKET_COMBINATORIAL_MODULE,
	POLYGON_POLYMARKET_EXCHANGE_V2,
	POLYGON_POLYMARKET_EXCHANGE_V3,
	POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2,
	POLYGON_POLYMARKET_NEG_RISK_MODULE,
	POLYGON_POLYMARKET_POSITION_MANAGER,
	POLYGON_POLYMARKET_ROUTER,
	POLYGON_USDC_E,
	POLYMARKET_ORDER_FILLED_EMITTERS,
	POLYMARKET_PROTOCOLS,
	polymarketCtfEventsAbi,
	polymarketCtfMergeAbi,
	polymarketNegRiskAdapterAbi,
	polymarketRouterMergeAbi,
	protocolFromEmitter,
	redeemTargetFor,
	sellOperatorsFor,
} from "../src/adapters/polymarket/index.js";

describe("protocol registry: pinned addresses (docs.polymarket.com/resources/contracts)", () => {
	// Literal strings on purpose: a silent edit of any constant must fail here.
	const PINNED = {
		ctfExchangeV2: "0xE111180000d2663C0091e4f400237545B87B996B",
		negRiskExchangeV2: "0xe2222d279d744050d28e00520010520000310F59",
		exchangeV3: "0xe3333700cA9d93003F00f0F71f8515005F6c00Aa",
		positionManager: "0x006F54F7f9A22e0000CC2AB60031000000ae9fEF",
		router: "0x12121212006e4CD160D18e3f00711DA5c3372600",
		binaryModule: "0x1000008dD9001B968442c1000017eaE6E0dA00Ba",
		negRiskModule: "0x200000900045e3B6259600682756002200028933",
		combinatorialModule: "0x30000034706C7d8e12009DAB006Be20000c031A8",
		autoRedeemer: "0xa1200000d0002264C9a1698e001292D00E1b00af",
		conditionalTokens: "0x4D97DCd97eC945f40cF65F87097ACe5EA0476045",
		negRiskAdapter: "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296",
		negRiskWrappedCollateral: "0x3A3BD7bb9528E159577F7C2e685CC81A765002E2",
	} as const;

	it("exports every V1 and V2 trading address exactly", () => {
		expect(POLYGON_POLYMARKET_EXCHANGE_V2).toBe(PINNED.ctfExchangeV2);
		expect(POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2).toBe(
			PINNED.negRiskExchangeV2,
		);
		expect(POLYGON_POLYMARKET_EXCHANGE_V3).toBe(PINNED.exchangeV3);
		expect(POLYGON_POLYMARKET_POSITION_MANAGER).toBe(PINNED.positionManager);
		expect(POLYGON_POLYMARKET_ROUTER).toBe(PINNED.router);
		expect(POLYGON_POLYMARKET_BINARY_MODULE).toBe(PINNED.binaryModule);
		expect(POLYGON_POLYMARKET_NEG_RISK_MODULE).toBe(PINNED.negRiskModule);
		expect(POLYGON_POLYMARKET_COMBINATORIAL_MODULE).toBe(
			PINNED.combinatorialModule,
		);
		expect(POLYGON_POLYMARKET_AUTO_REDEEMER).toBe(PINNED.autoRedeemer);
		expect(POLYGON_CONDITIONAL_TOKENS).toBe(PINNED.conditionalTokens);
		expect(POLYGON_NEG_RISK_ADAPTER).toBe(PINNED.negRiskAdapter);
		expect(POLYGON_NEG_RISK_WRAPPED_COLLATERAL).toBe(
			PINNED.negRiskWrappedCollateral,
		);
	});

	it("every pinned address is a valid EIP-55 checksum address", () => {
		for (const address of Object.values(PINNED)) {
			expect(getAddress(address)).toBe(address);
		}
	});

	it("ctf protocol: two CTF exchanges, CTF ledger, domain version 2", () => {
		const ctf = POLYMARKET_PROTOCOLS.ctf;
		expect(ctf.orderFilledEmitters).toEqual([
			PINNED.ctfExchangeV2,
			PINNED.negRiskExchangeV2,
		]);
		expect(ctf.ledger).toBe(PINNED.conditionalTokens);
		expect(ctf.eip712DomainVersion).toBe("2");
	});

	it("pm_v2 protocol: ExchangeV3 only, PositionManager ledger, domain version 3", () => {
		const v2 = POLYMARKET_PROTOCOLS.pm_v2;
		expect(v2.orderFilledEmitters).toEqual([PINNED.exchangeV3]);
		expect(v2.ledger).toBe(PINNED.positionManager);
		expect(v2.eip712DomainVersion).toBe("3");
	});

	it("the single-subscription emitter array is every protocol emitter once", () => {
		expect([...POLYMARKET_ORDER_FILLED_EMITTERS]).toEqual([
			PINNED.ctfExchangeV2,
			PINNED.negRiskExchangeV2,
			PINNED.exchangeV3,
		]);
		expect(
			new Set(POLYMARKET_ORDER_FILLED_EMITTERS.map((a) => a.toLowerCase()))
				.size,
		).toBe(3);
	});
});

describe("protocol registry: per-protocol spenders, operators, redeem targets", () => {
	it("ctf standard market: CTF exchange spender/operator, CTF redeem and merge", () => {
		expect(buySpendersFor("ctf", false)).toEqual([
			POLYGON_POLYMARKET_EXCHANGE_V2,
		]);
		expect(sellOperatorsFor("ctf", false)).toEqual([
			POLYGON_POLYMARKET_EXCHANGE_V2,
		]);
		expect(redeemTargetFor("ctf", false)).toBe(POLYGON_CONDITIONAL_TOKENS);
		expect(mergeTargetFor("ctf", false)).toBe(POLYGON_CONDITIONAL_TOKENS);
	});

	it("ctf neg-risk market: NegRisk exchange + NegRiskAdapter, adapter redeem and merge", () => {
		const expected = [
			POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2,
			POLYGON_NEG_RISK_ADAPTER,
		];
		expect(buySpendersFor("ctf", true)).toEqual(expected);
		expect(sellOperatorsFor("ctf", true)).toEqual(expected);
		expect(redeemTargetFor("ctf", true)).toBe(POLYGON_NEG_RISK_ADAPTER);
		expect(mergeTargetFor("ctf", true)).toBe(POLYGON_NEG_RISK_ADAPTER);
	});

	it("NEG_RISK_IS_NOT_A_VENUE: pm_v2 answers are identical for neg_risk true and false", () => {
		for (const negRisk of [false, true]) {
			expect(buySpendersFor("pm_v2", negRisk)).toEqual([
				POLYGON_POLYMARKET_EXCHANGE_V3,
			]);
			expect(sellOperatorsFor("pm_v2", negRisk)).toEqual([
				POLYGON_POLYMARKET_EXCHANGE_V3,
			]);
			expect(redeemTargetFor("pm_v2", negRisk)).toBe(POLYGON_POLYMARKET_ROUTER);
			expect(mergeTargetFor("pm_v2", negRisk)).toBe(POLYGON_POLYMARKET_ROUTER);
		}
	});

	it("pins merge function selectors and PositionsMerge topic0 (task.1791071364, task.1791071433)", () => {
		const routerMerge = polymarketRouterMergeAbi.find(
			(item) => item.type === "function" && item.name === "merge",
		);
		const ctfMerge = polymarketCtfMergeAbi.find(
			(item) => item.type === "function" && item.name === "mergePositions",
		);
		const negRiskMerges = polymarketNegRiskAdapterAbi.filter(
			(item) => item.type === "function" && item.name === "mergePositions",
		);
		const positionsMerge = polymarketCtfEventsAbi.find(
			(item) => item.type === "event" && item.name === "PositionsMerge",
		);
		const negRiskPositionsMerge = polymarketNegRiskAdapterAbi.find(
			(item) => item.type === "event" && item.name === "PositionsMerge",
		);
		expect(routerMerge && toFunctionSelector(routerMerge)).toBe("0x5b63685e");
		expect(ctfMerge && toFunctionSelector(ctfMerge)).toBe("0x9e7212ad");
		expect(negRiskMerges.map((item) => toFunctionSelector(item))).toEqual([
			"0xb10c5c17",
			"0x9e7212ad",
		]);
		expect(positionsMerge && toEventSelector(positionsMerge)).toBe(
			"0x6f13ca62553fcc2bcd2372180a43949c1e4cebba603901ede2f4e14f36b282ca",
		);
		expect(
			negRiskPositionsMerge && toEventSelector(negRiskPositionsMerge),
		).toBe(
			"0xba33ac50d8894676597e6e35dc09cff59854708b642cd069d21eb9c7ca072a04",
		);
	});

	it("round-trips NegRiskAdapter (2-arg & 5-arg) and CTF mergePositions encodings deterministically", () => {
		const conditionId =
			"0x7ad403c3508f8e3912940fd1a913f227591145ca0614074208e0b962d5fcc422" as const;
		const amount = 25_100_000n;

		const nrTwoArgData = encodeFunctionData({
			abi: polymarketNegRiskAdapterAbi,
			functionName: "mergePositions",
			args: [conditionId, amount],
		});
		expect(nrTwoArgData.slice(0, 10)).toBe("0xb10c5c17");
		expect(
			decodeFunctionData({
				abi: polymarketNegRiskAdapterAbi,
				data: nrTwoArgData,
			}),
		).toEqual({
			functionName: "mergePositions",
			args: [conditionId, amount],
		});

		const nrFiveArgData = encodeFunctionData({
			abi: polymarketNegRiskAdapterAbi,
			functionName: "mergePositions",
			args: [
				POLYGON_USDC_E,
				PARENT_COLLECTION_ID_ZERO,
				conditionId,
				[1n, 2n],
				amount,
			],
		});
		expect(nrFiveArgData.slice(0, 10)).toBe("0x9e7212ad");
		expect(
			decodeFunctionData({
				abi: polymarketNegRiskAdapterAbi,
				data: nrFiveArgData,
			}),
		).toEqual({
			functionName: "mergePositions",
			args: [
				POLYGON_USDC_E,
				PARENT_COLLECTION_ID_ZERO,
				conditionId,
				[1n, 2n],
				amount,
			],
		});

		const ctfFiveArgData = encodeFunctionData({
			abi: polymarketCtfMergeAbi,
			functionName: "mergePositions",
			args: [
				POLYGON_USDC_E,
				PARENT_COLLECTION_ID_ZERO,
				conditionId,
				[1n, 2n],
				amount,
			],
		});
		expect(ctfFiveArgData).toBe(nrFiveArgData);
		expect(
			decodeFunctionData({
				abi: polymarketCtfMergeAbi,
				data: ctfFiveArgData,
			}),
		).toEqual({
			functionName: "mergePositions",
			args: [
				POLYGON_USDC_E,
				PARENT_COLLECTION_ID_ZERO,
				conditionId,
				[1n, 2n],
				amount,
			],
		});
	});
});

describe("protocolFromEmitter (fill-driven: emitter -> protocol, no call)", () => {
	it.each([
		[POLYGON_POLYMARKET_EXCHANGE_V2, "ctf"],
		[POLYGON_POLYMARKET_NEG_RISK_EXCHANGE_V2, "ctf"],
		[POLYGON_POLYMARKET_EXCHANGE_V3, "pm_v2"],
	] as const)("%s -> %s", (address, protocol) => {
		expect(protocolFromEmitter(address)).toBe(protocol);
	});

	it("is case-insensitive (viem log.address is lower-case)", () => {
		expect(
			protocolFromEmitter(POLYGON_POLYMARKET_EXCHANGE_V3.toLowerCase()),
		).toBe("pm_v2");
		expect(
			protocolFromEmitter(
				POLYGON_POLYMARKET_EXCHANGE_V2.toUpperCase().replace("0X", "0x"),
			),
		).toBe("ctf");
	});

	it("every registry emitter round-trips to the protocol that lists it", () => {
		for (const entry of Object.values(POLYMARKET_PROTOCOLS)) {
			for (const emitter of entry.orderFilledEmitters) {
				expect(protocolFromEmitter(emitter)).toBe(entry.protocol);
			}
		}
	});

	it.each([
		["a non-emitter registry address", POLYGON_POLYMARKET_POSITION_MANAGER],
		["the zero address", "0x0000000000000000000000000000000000000000"],
		["garbage", "not-an-address"],
		["empty", ""],
		["undefined", undefined],
		["null", null],
	])(
		"unknown emitter (%s) is unavailable, never a default protocol",
		(_label, address) => {
			expect(
				protocolFromEmitter(address as string | null | undefined),
			).toBeNull();
		},
	);
});

describe("ledgerFromPositionId (LEDGER_FROM_ID_LAYOUT, zero network)", () => {
	// Real token ids, Gamma 2026-12-04; `module` is Data API /v2/tokens ground truth.
	const FIXTURE = [
		{
			label: "CTF binary (v1 market will-satoshi-move-any-bitcoin-in-2026)",
			id: "112007327373263623178671509828927834172092799802464528122988153704237637965568",
			module: "v1_ctf",
			ledger: "ctf",
		},
		{
			label: "CTF neg-risk (v1 fed-rates market, YES)",
			id: "42865728742506860386768556888821101266630139112044622335353850919229585308601",
			module: "v1_ctf",
			ledger: "ctf",
		},
		{
			label: "CTF neg-risk (v1 fed-rates market, NO)",
			id: "8077351031134730167836761678618167504307708651130165095377248922919635337796",
			module: "v1_ctf",
			ledger: "ctf",
		},
		{
			label:
				"PositionManager binary (v2 dota2-liquid-og-2026-12-04, outcome 0)",
			id: "647379842659849949820748992162186332118865734853244060971916626525534814208",
			module: "binary",
			ledger: "pm_v2",
		},
		{
			label: "PositionManager binary (same market, outcome 1)",
			id: "647379842659849949820748992162186332118865734853244060971916626525534814209",
			module: "binary",
			ledger: "pm_v2",
		},
		{
			label:
				"PositionManager neg_risk (migration family of v1 market spl-nsr-qad-2026-12-04-qad, outcome 0)",
			id: "990557488502141485769217991996841414306032969041889327178037255116433654272",
			module: "neg_risk",
			ledger: "pm_v2",
		},
		{
			label: "PositionManager neg_risk (same family, outcome 1)",
			id: "990557488502141485769217991996841414306032969041889327178037255116433654273",
			module: "neg_risk",
			ledger: "pm_v2",
		},
		{
			label: "CTF ids of the SAME migration-family market (clobTokenIds, YES)",
			id: "10832217281024656450154140470862219836717547836553657932333278055791698975755",
			module: "v1_ctf",
			ledger: "ctf",
		},
		{
			label: "CTF ids of the SAME migration-family market (clobTokenIds, NO)",
			id: "75038972910216439403891264312692962544826964446858217333737965008577610816838",
			module: "v1_ctf",
			ledger: "ctf",
		},
	] as const;

	it.each(FIXTURE)("$label -> $ledger", ({ id, ledger }) => {
		expect(ledgerFromPositionId(id)).toBe(ledger);
		expect(ledgerFromPositionId(BigInt(id))).toBe(ledger);
	});

	it("agrees with the /v2/tokens module for every fixture id (findLedgerMismatches is empty)", () => {
		expect(
			findLedgerMismatches(
				FIXTURE.map(({ id, module }) => ({ tokenId: id, module })),
			),
		).toEqual([]);
	});

	it("a v1 market's migration family reads PositionManager while its own clobTokenIds read CTF (ledger is per token)", () => {
		const [ctfYes, ctfNo] = [FIXTURE[7].id, FIXTURE[8].id];
		const [pmYes, pmNo] = [FIXTURE[5].id, FIXTURE[6].id];
		expect([ctfYes, ctfNo].map(ledgerFromPositionId)).toEqual(["ctf", "ctf"]);
		expect([pmYes, pmNo].map(ledgerFromPositionId)).toEqual(["pm_v2", "pm_v2"]);
	});

	it("returns the ledger contract address", () => {
		expect(ledgerAddressFromPositionId(FIXTURE[0].id)).toBe(
			POLYGON_CONDITIONAL_TOKENS,
		);
		expect(ledgerAddressFromPositionId(FIXTURE[3].id)).toBe(
			POLYGON_POLYMARKET_POSITION_MANAGER,
		);
		expect(ledgerAddressFromPositionId("abc")).toBeNull();
	});

	describe("layout boundaries (moduleId(8) | baseHash(128) | arity(16) | reserved(64) | chain(16) | cond(16) | outcome(8))", () => {
		const moduleShift = 248n;
		const base = 0xabcdefn << 120n; // some baseHash bits, reserved bits zero

		it.each([
			[1n, "pm_v2"],
			[2n, "pm_v2"],
			[3n, "pm_v2"],
			[0n, "ctf"],
			[4n, "ctf"],
			[255n, "ctf"],
		] as const)(
			"module byte %s with zero reserved bits -> %s",
			(moduleId, expected) => {
				expect(
					ledgerFromPositionId((moduleId << moduleShift) | base | 5n),
				).toBe(expected);
			},
		);

		it("any reserved bit (40-103) set on a module 1-3 id -> ctf", () => {
			for (const bit of [40n, 41n, 71n, 102n, 103n]) {
				const id = (1n << moduleShift) | base | (1n << bit);
				expect(ledgerFromPositionId(id)).toBe("ctf");
			}
		});

		it("bits just outside the reserved window do not break the pm_v2 rule", () => {
			for (const bit of [0n, 7n, 8n, 39n, 104n, 119n]) {
				const id = (2n << moduleShift) | (1n << bit);
				expect(ledgerFromPositionId(id)).toBe("pm_v2");
			}
		});
	});

	it.each([
		["empty string", ""],
		["non-numeric", "0xdeadbeef"],
		["negative", "-1"],
		["decimal with fraction", "1.5"],
		["more than uint256", (2n ** 256n).toString()],
		["79 digits", "1".repeat(79)],
	])(
		"unusable id (%s) is unavailable, never a guessed ledger",
		(_label, id) => {
			expect(ledgerFromPositionId(id)).toBeNull();
		},
	);

	it("rejects an out-of-range bigint", () => {
		expect(ledgerFromPositionId(-1n)).toBeNull();
		expect(ledgerFromPositionId(2n ** 256n)).toBeNull();
		expect(ledgerFromPositionId(2n ** 256n - 1n)).toBe("ctf");
	});
});

describe("ledgerFromTokenModule / findLedgerMismatches", () => {
	it.each([
		["v1_ctf", "ctf"],
		["binary", "pm_v2"],
		["neg_risk", "pm_v2"],
		["combinatorial", "pm_v2"],
		["something_new", null],
	] as const)("%s -> %s", (moduleName, expected) => {
		expect(ledgerFromTokenModule(moduleName)).toBe(expected);
	});

	const PM_ID =
		"647379842659849949820748992162186332118865734853244060971916626525534814208";
	const CTF_ID =
		"112007327373263623178671509828927834172092799802464528122988153704237637965568";

	it("reports a definite disagreement", () => {
		expect(
			findLedgerMismatches([{ tokenId: PM_ID, module: "v1_ctf" }]),
		).toEqual([
			{
				tokenId: PM_ID,
				module: "v1_ctf",
				fromLayout: "pm_v2",
				fromModule: "ctf",
			},
		]);
		expect(
			findLedgerMismatches([{ tokenId: CTF_ID, module: "binary" }]),
		).toHaveLength(1);
	});

	it("an unknown module or unusable id is unavailable, not a mismatch", () => {
		expect(
			findLedgerMismatches([{ tokenId: PM_ID, module: "something_new" }]),
		).toEqual([]);
		expect(
			findLedgerMismatches([{ tokenId: "oops", module: "binary" }]),
		).toEqual([]);
	});
});
