// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/polygon-conversion-replay.test.ts
 * Purpose: Offline unit tests for Polygon `PositionsConverted` ABI/log decoding,
 *   multicall-safe receipt segmentation (V1 direct, V1 pUSD wrapper + sibling MERGE,
 *   V2 `NegRiskModule` + sibling MERGE, reverted tx), read-only RPC pool rotation/backoff,
 *   and full-event Trap #12 share/cashflow closure + verdict gating.
 * Scope: Pure node:test assertions (zero external network I/O).
 * Links: https://poly.cognidao.org/work/items/spike.5051,
 *   https://poly.cognidao.org/knowledge/polymarket-measurement-traps
 * @internal
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	computeWalletClosureVerdict,
	decodeConversionReceipt,
	decodeErc1155TransferBatch,
	decodeErc1155TransferSingle,
	type MinimalCurve,
	POLYGON_CONDITIONAL_TOKENS,
	POLYGON_NEG_RISK_ADAPTER,
	POLYGON_NEG_RISK_MODULE,
	POLYGON_NEG_RISK_WRAPPER,
	POLYGON_POSITION_MANAGER,
	POLYGON_PUSD,
	POLYGON_ROUTER,
	POLYGON_USDC_E,
	POLYGON_WCOL,
	PolygonRpcPool,
	popcountBigInt,
	type RpcLog,
	reconcileFullEventWithOnChainConversions,
	type SlimPos,
	TOPIC_CTF_POSITION_SPLIT,
	TOPIC_ERC20_TRANSFER,
	TOPIC_ERC1155_TRANSFER_BATCH,
	TOPIC_ERC1155_TRANSFER_SINGLE,
	TOPIC_NEG_RISK_ADAPTER_POSITIONS_CONVERTED,
	TOPIC_NEG_RISK_ADAPTER_POSITIONS_MERGE,
	TOPIC_V2_MODULE_POSITION_CONVERTED,
	TOPIC_V2_MODULE_POSITIONS_MERGED,
	TOPIC_V2_ROUTER_POSITION_CONVERTED,
	TOPIC_V2_ROUTER_POSITIONS_MERGED,
	TOPIC_WRAPPER_POSITIONS_CONVERTED,
	TOPIC_WRAPPER_POSITIONS_MERGED,
} from "./polygon-conversion-replay";

const WALLET = "0x5a218c7ad04135830a45c41aaed7294df7809318";
const ZERO = "0x0000000000000000000000000000000000000000";
const MARKET_V1 =
	"0x7e80c6cee8a61af5d04c1b6d1673feff6b2efcf689742b32aca106e5787f9000";
const EVENT_V2_PADDED =
	"0x0257a4e4808032cb2cff9a3c6d080c5a03001e00000000000000000000000000";

const wordHex = (v: bigint): string => v.toString(16).padStart(64, "0");
const topicAddr = (addr: string): string =>
	`0x${addr.replace(/^0x/, "").toLowerCase().padStart(64, "0")}`;

function encodeBatchData(ids: bigint[], vals: bigint[]): string {
	const idsOff = 64n;
	const valsOff = BigInt(64 + 32 + ids.length * 32);
	return `0x${[
		wordHex(idsOff),
		wordHex(valsOff),
		wordHex(BigInt(ids.length)),
		...ids.map(wordHex),
		wordHex(BigInt(vals.length)),
		...vals.map(wordHex),
	].join("")}`;
}

function erc20Log(
	token: string,
	from: string,
	to: string,
	amt: bigint,
): RpcLog {
	return {
		address: token,
		topics: [TOPIC_ERC20_TRANSFER, topicAddr(from), topicAddr(to)],
		data: `0x${wordHex(amt)}`,
	};
}

function erc1155Single(
	contract: string,
	operator: string,
	from: string,
	to: string,
	id: bigint,
	val: bigint,
): RpcLog {
	return {
		address: contract,
		topics: [
			TOPIC_ERC1155_TRANSFER_SINGLE,
			topicAddr(operator),
			topicAddr(from),
			topicAddr(to),
		],
		data: `0x${wordHex(id)}${wordHex(val)}`,
	};
}

function erc1155Batch(
	contract: string,
	operator: string,
	from: string,
	to: string,
	ids: bigint[],
	vals: bigint[],
): RpcLog {
	return {
		address: contract,
		topics: [
			TOPIC_ERC1155_TRANSFER_BATCH,
			topicAddr(operator),
			topicAddr(from),
			topicAddr(to),
		],
		data: encodeBatchData(ids, vals),
	};
}

function makeDummyCurve(
	positionPnl: number,
	realizedComboPnl = 0,
): MinimalCurve {
	return {
		positionPnl,
		realizedPnl: positionPnl,
		realizedComboPnl,
		unrealizedPnl: 0,
		feesPaid: 0,
		walletIncome: 0,
		identities: { allZeroWithinCent: true },
	};
}

describe("polygon-conversion-replay", () => {
	it("computes arbitrary-width popcount and decodes ERC-1155 Single/Batch", () => {
		assert.equal(popcountBigInt(0n), 0);
		assert.equal(popcountBigInt(0x400n), 1);
		assert.equal(popcountBigInt(0x600n), 2);
		assert.equal(popcountBigInt((1n << 128n) | (1n << 64n) | 0x7n), 5);

		const s = decodeErc1155TransferSingle(
			erc1155Single(
				POLYGON_CONDITIONAL_TOKENS,
				WALLET,
				WALLET,
				ZERO,
				42n,
				5_000_000n,
			),
		);
		assert.ok(s);
		assert.equal(s.id, 42n);
		assert.equal(s.value, 5_000_000n);

		const b = decodeErc1155TransferBatch(
			erc1155Batch(
				POLYGON_CONDITIONAL_TOKENS,
				POLYGON_NEG_RISK_WRAPPER,
				WALLET,
				POLYGON_NEG_RISK_WRAPPER,
				[101n, 202n, 303n],
				[1_000_000n, 1_000_000n, 1_000_000n],
			),
		);
		assert.ok(b);
		assert.equal(b.items.length, 3);
		assert.equal(b.items[2]?.id, 303n);
		assert.equal(b.items[2]?.value, 1_000_000n);
	});

	it("decodes V1 direct CTF conversion for k=1 ($0) and k=3 ($200 USDC.e)", () => {
		const amt = 100_000_000n;
		const rK1 = decodeConversionReceipt(
			{
				transactionHash: `0x${"a".repeat(64)}`,
				blockNumber: "0x5f5e100",
				status: "0x1",
				logs: [
					erc1155Single(
						POLYGON_CONDITIONAL_TOKENS,
						POLYGON_NEG_RISK_ADAPTER,
						WALLET,
						POLYGON_NEG_RISK_ADAPTER,
						1n,
						amt,
					),
					erc1155Single(
						POLYGON_CONDITIONAL_TOKENS,
						POLYGON_NEG_RISK_ADAPTER,
						POLYGON_NEG_RISK_ADAPTER,
						WALLET,
						2n,
						amt,
					),
					{
						address: POLYGON_NEG_RISK_ADAPTER,
						topics: [
							TOPIC_NEG_RISK_ADAPTER_POSITIONS_CONVERTED,
							topicAddr(WALLET),
							MARKET_V1,
							`0x${wordHex(0x4n)}`,
						],
						data: `0x${wordHex(amt)}`,
					},
				],
			},
			WALLET,
		);
		assert.equal(rK1.conversions.length, 1);
		assert.equal(rK1.conversions[0]?.protocol, "ctf_direct");
		assert.equal(rK1.conversions[0]?.kConverted, 1);
		assert.equal(rK1.conversions[0]?.onChainCollateralUsdc, 0);
		assert.equal(rK1.conversions[0]?.collateralInvariantOk, true);
		assert.equal(rK1.conversions[0]?.erc1155InvariantOk, true);

		const rK3 = decodeConversionReceipt(
			{
				transactionHash: `0x${"b".repeat(64)}`,
				blockNumber: "0x5f5e101",
				status: "0x1",
				logs: [
					erc1155Batch(
						POLYGON_CONDITIONAL_TOKENS,
						POLYGON_NEG_RISK_ADAPTER,
						WALLET,
						POLYGON_NEG_RISK_ADAPTER,
						[1n, 2n, 3n],
						[amt, amt, amt],
					),
					erc1155Single(
						POLYGON_CONDITIONAL_TOKENS,
						POLYGON_NEG_RISK_ADAPTER,
						POLYGON_NEG_RISK_ADAPTER,
						WALLET,
						4n,
						amt,
					),
					erc20Log(POLYGON_USDC_E, POLYGON_WCOL, WALLET, 200_000_000n),
					{
						address: POLYGON_NEG_RISK_ADAPTER,
						topics: [
							TOPIC_NEG_RISK_ADAPTER_POSITIONS_CONVERTED,
							topicAddr(WALLET),
							MARKET_V1,
							`0x${wordHex(0x7n)}`,
						],
						data: `0x${wordHex(amt)}`,
					},
				],
			},
			WALLET,
		);
		assert.equal(rK3.conversions.length, 1);
		assert.equal(rK3.conversions[0]?.kConverted, 3);
		assert.equal(rK3.conversions[0]?.formulaCollateralUsdc, 200);
		assert.equal(rK3.conversions[0]?.onChainCollateralUsdc, 200);
		assert.equal(rK3.conversions[0]?.collateralToken, "USDC.e");
		assert.equal(rK3.conversions[0]?.collateralInvariantOk, true);
		assert.equal(rK3.conversions[0]?.erc1155InvariantOk, true);
	});

	it("deduplicates V1 pUSD wrapper conversion and isolates sibling MERGE in same multicall tx", () => {
		const convAmt = 104_249_478n;
		const mergeAmt = 235_000_000n;
		const dec = decodeConversionReceipt(
			{
				transactionHash: `0x${"c".repeat(64)}`,
				blockNumber: "0x5ed6f58",
				status: "0x1",
				logs: [
					erc1155Batch(
						POLYGON_CONDITIONAL_TOKENS,
						POLYGON_NEG_RISK_WRAPPER,
						WALLET,
						POLYGON_NEG_RISK_WRAPPER,
						[11n, 12n],
						[convAmt, convAmt],
					),
					// Internal CTF.PositionSplit emitted by NegRiskAdapter during convertPositions MUST be ignored as a boundary!
					{
						address: POLYGON_CONDITIONAL_TOKENS,
						topics: [
							TOPIC_CTF_POSITION_SPLIT,
							topicAddr(POLYGON_NEG_RISK_ADAPTER),
							`0x${"0".repeat(64)}`,
							MARKET_V1,
						],
						data: `0x${wordHex(convAmt)}`,
					},
					erc20Log(
						POLYGON_USDC_E,
						POLYGON_WCOL,
						POLYGON_NEG_RISK_WRAPPER,
						convAmt,
					),
					{
						address: POLYGON_NEG_RISK_ADAPTER,
						topics: [
							TOPIC_NEG_RISK_ADAPTER_POSITIONS_CONVERTED,
							topicAddr(POLYGON_NEG_RISK_WRAPPER),
							MARKET_V1,
							`0x${wordHex(0x600n)}`,
						],
						data: `0x${wordHex(convAmt)}`,
					},
					erc1155Batch(
						POLYGON_CONDITIONAL_TOKENS,
						POLYGON_NEG_RISK_WRAPPER,
						POLYGON_NEG_RISK_WRAPPER,
						WALLET,
						[21n, 22n],
						[convAmt, convAmt],
					),
					{
						address: POLYGON_NEG_RISK_WRAPPER,
						topics: [
							TOPIC_WRAPPER_POSITIONS_CONVERTED,
							topicAddr(WALLET),
							MARKET_V1,
							`0x${wordHex(0x600n)}`,
						],
						data: `0x${wordHex(convAmt)}${wordHex(convAmt)}`,
					},
					erc20Log(
						POLYGON_USDC_E,
						POLYGON_NEG_RISK_WRAPPER,
						POLYGON_PUSD,
						convAmt,
					),
					erc20Log(POLYGON_PUSD, ZERO, WALLET, convAmt),
					// Sibling MERGE right after conversion in same multicall tx.
					erc1155Batch(
						POLYGON_CONDITIONAL_TOKENS,
						POLYGON_NEG_RISK_WRAPPER,
						WALLET,
						POLYGON_NEG_RISK_WRAPPER,
						[31n, 32n],
						[mergeAmt, mergeAmt],
					),
					erc20Log(
						POLYGON_USDC_E,
						POLYGON_WCOL,
						POLYGON_NEG_RISK_WRAPPER,
						mergeAmt,
					),
					{
						address: POLYGON_NEG_RISK_ADAPTER,
						topics: [
							TOPIC_NEG_RISK_ADAPTER_POSITIONS_MERGE,
							topicAddr(POLYGON_NEG_RISK_WRAPPER),
							MARKET_V1,
						],
						data: `0x${wordHex(mergeAmt)}`,
					},
					erc20Log(POLYGON_PUSD, ZERO, WALLET, mergeAmt),
					{
						address: POLYGON_NEG_RISK_WRAPPER,
						topics: [
							TOPIC_WRAPPER_POSITIONS_MERGED,
							topicAddr(WALLET),
							MARKET_V1,
						],
						data: `0x${wordHex(mergeAmt)}`,
					},
				],
			},
			WALLET,
		);
		assert.equal(dec.conversions.length, 1);
		assert.equal(dec.conversions[0]?.protocol, "ctf_pusd_wrapper");
		assert.equal(dec.conversions[0]?.collateralToken, "pUSD");
		assert.equal(dec.conversions[0]?.onChainCollateralUsdc, 104.249478);
		assert.equal(dec.conversions[0]?.collateralInvariantOk, true);
		assert.equal(dec.conversions[0]?.erc1155InvariantOk, true);
		assert.equal(dec.conversions[0]?.tokensOut.length, 2);
		assert.equal(dec.conversions[0]?.tokensIn.length, 2);
		assert.equal(dec.siblingSplitCount, 0);
		assert.equal(dec.siblingMergeCount, 1);
		assert.equal(dec.siblingMergeUsdc, 235);
		assert.equal(dec.txTotalUserCollateralInUsdc, 339.25);
	});

	it("decodes V2 pm_v2 conversion + sibling MERGE without leaking merge pUSD mint and ignores reverted tx", () => {
		const amt = 50_000_000n;
		const dec = decodeConversionReceipt(
			{
				transactionHash: `0x${"d".repeat(64)}`,
				blockNumber: "0x5f4e055",
				status: "0x1",
				logs: [
					erc1155Single(
						POLYGON_POSITION_MANAGER,
						POLYGON_ROUTER,
						WALLET,
						POLYGON_NEG_RISK_MODULE,
						1001n,
						amt,
					),
					erc1155Batch(
						POLYGON_POSITION_MANAGER,
						POLYGON_NEG_RISK_MODULE,
						ZERO,
						WALLET,
						[2001n, 2002n],
						[amt, amt],
					),
					{
						address: POLYGON_NEG_RISK_MODULE,
						topics: [
							TOPIC_V2_MODULE_POSITION_CONVERTED,
							topicAddr(POLYGON_ROUTER),
							EVENT_V2_PADDED,
							topicAddr(WALLET),
						],
						data: `0x${wordHex(28n)}${wordHex(amt)}`,
					},
					{
						address: POLYGON_ROUTER,
						topics: [
							TOPIC_V2_ROUTER_POSITION_CONVERTED,
							topicAddr(WALLET),
							EVENT_V2_PADDED,
						],
						data: `0x${wordHex(28n)}${wordHex(amt)}`,
					},
					// Sibling V2 MERGE immediately following conversion.
					erc1155Single(
						POLYGON_POSITION_MANAGER,
						POLYGON_ROUTER,
						WALLET,
						POLYGON_NEG_RISK_MODULE,
						2001n,
						amt,
					),
					erc1155Single(
						POLYGON_POSITION_MANAGER,
						POLYGON_ROUTER,
						WALLET,
						POLYGON_NEG_RISK_MODULE,
						2002n,
						amt,
					),
					erc20Log(POLYGON_PUSD, ZERO, WALLET, amt),
					{
						address: POLYGON_NEG_RISK_MODULE,
						topics: [
							TOPIC_V2_MODULE_POSITIONS_MERGED,
							topicAddr(POLYGON_ROUTER),
							EVENT_V2_PADDED,
							topicAddr(WALLET),
						],
						data: `0x${wordHex(amt)}`,
					},
					{
						address: POLYGON_ROUTER,
						topics: [
							TOPIC_V2_ROUTER_POSITIONS_MERGED,
							topicAddr(WALLET),
							EVENT_V2_PADDED,
						],
						data: `0x${wordHex(amt)}`,
					},
				],
			},
			WALLET,
		);
		assert.equal(dec.conversions.length, 1);
		assert.equal(dec.conversions[0]?.protocol, "pm_v2");
		assert.equal(dec.conversions[0]?.kConverted, 1);
		assert.equal(dec.conversions[0]?.conditionIndex, 28);
		assert.equal(dec.conversions[0]?.onChainCollateralUsdc, 0);
		assert.equal(dec.conversions[0]?.collateralInvariantOk, true);
		assert.equal(dec.conversions[0]?.erc1155InvariantOk, true);
		assert.equal(
			dec.conversions[0]?.marketOrEventId,
			"0x0257a4e4808032cb2cff9a3c6d080c5a03001e00000000000000000000",
		);
		assert.equal(dec.siblingSplitCount, 0);
		assert.equal(dec.siblingMergeCount, 1);
		assert.equal(dec.siblingMergeUsdc, 50);

		const reverted = decodeConversionReceipt(
			{ transactionHash: `0x${"e".repeat(64)}`, status: "0x0", logs: [] },
			WALLET,
		);
		assert.equal(reverted.statusOk, false);
		assert.equal(reverted.conversions.length, 0);
	});

	it("rotates Polygon RPC pool on HTTP 429 and rejects write RPC methods", async () => {
		const seen: string[] = [];
		const pool = new PolygonRpcPool({
			urls: ["https://rpc-a.invalid", "https://rpc-b.invalid"],
			minSpacingMs: 0,
			cooldownMs: 60_000,
			maxRetries: 2,
			sleepFn: async () => {},
			fetchImpl: (async (url: string | URL | Request) => {
				const u = String(url);
				seen.push(u);
				if (u.includes("rpc-a"))
					return new Response("rate limited", { status: 429 });
				return new Response(
					JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x89" }),
					{ status: 200 },
				);
			}) as typeof fetch,
		});
		const chainId = await pool.call<string>("eth_chainId", []);
		assert.equal(chainId, "0x89");
		assert.deepEqual(seen, ["https://rpc-a.invalid", "https://rpc-b.invalid"]);
		await assert.rejects(
			() => pool.call("eth_sendRawTransaction", ["0x00"]),
			/allowlisted/,
		);
	});

	it("closes both share conservation and cashflow pnl after replaying on-chain conversion and gates wallet verdict", () => {
		// Scenario: buy 100 NO on c1 @ $0.40 ($40) and 100 NO on c2 @ $0.40 ($40).
		// Convert k=2 (c1 NO + c2 NO) -> releases $100 USDC.e + 100 YES on c3.
		// c3 settles YES=1; redeem 100 c3 YES -> $100 USDC.e.
		// True PnL = -$40 - $40 + $100 (conv) + $100 (redeem) = +$120.
		// Raw /v2/positions reports inflated +$220 due to Trap #12 basis distortion.
		const positions: SlimPos[] = [
			{
				tid: "c1_no",
				cid: "c1",
				eid: "e1",
				slug: "ev1",
				title: "Ev1",
				evTitle: "Ev1",
				status: "CLOSED",
				nr: true,
				outcomeIdx: 1,
				curSz: 0,
				curPx: 0,
				curVal: 0,
				rp: 60,
				tp: 60,
				fees: 0,
			},
			{
				tid: "c2_no",
				cid: "c2",
				eid: "e1",
				slug: "ev1",
				title: "Ev1",
				evTitle: "Ev1",
				status: "CLOSED",
				nr: true,
				outcomeIdx: 1,
				curSz: 0,
				curPx: 0,
				curVal: 0,
				rp: 60,
				tp: 60,
				fees: 0,
			},
			{
				tid: "c3_yes",
				cid: "c3",
				eid: "e1",
				slug: "ev1",
				title: "Ev1",
				evTitle: "Ev1",
				status: "CLOSED",
				nr: true,
				outcomeIdx: 0,
				curSz: 0,
				curPx: 0,
				curVal: 0,
				rp: 100,
				tp: 100,
				fees: 0,
			},
		];
		const tokenMeta = new Map([
			["c1_no", { cid: "c1", outcomeIdx: 1, resolvedPayout: 1, closed: true }],
			["c2_no", { cid: "c2", outcomeIdx: 1, resolvedPayout: 1, closed: true }],
			["c3_yes", { cid: "c3", outcomeIdx: 0, resolvedPayout: 1, closed: true }],
		]);
		const tokensByCid = new Map([
			["c1", ["c1_yes", "c1_no"]],
			["c2", ["c2_yes", "c2_no"]],
			["c3", ["c3_yes", "c3_no"]],
		]);
		const closure = reconcileFullEventWithOnChainConversions({
			eventKey: "e1",
			eventSlug: "ev1",
			eventTitle: "Ev1",
			category: "other",
			isNegRisk: true,
			totalConditionsInEvent: 3,
			conditionsQueried: 3,
			positions,
			tokenMetaByTokenId: tokenMeta,
			tokensByCid,
			activityRows: [
				// Two identical partial fills in one tx MUST both be counted (Data API v2 omits log_index).
				{
					type: "TRADE",
					side: "BUY",
					condition_id: "c1",
					token_id: "c1_no",
					size: 50,
					usdc_size: 20,
					price: 0.4,
					transaction_hash: "0x1",
					timestamp: 1,
				},
				{
					type: "TRADE",
					side: "BUY",
					condition_id: "c1",
					token_id: "c1_no",
					size: 50,
					usdc_size: 20,
					price: 0.4,
					transaction_hash: "0x1",
					timestamp: 1,
				},
				{
					type: "TRADE",
					side: "BUY",
					condition_id: "c2",
					token_id: "c2_no",
					size: 100,
					usdc_size: 40,
					price: 0.4,
					transaction_hash: "0x2",
					timestamp: 2,
				},
				{
					type: "REDEEM",
					condition_id: "c3",
					token_id: "c3_yes",
					size: 100,
					usdc_size: 100,
					transaction_hash: "0x4",
					timestamp: 4,
				},
			],
			activityTruncated: false,
			dataApiConvRows: [
				{
					type: "CONVERSION",
					size: 100,
					usdc_size: 0,
					transaction_hash: "0x3",
				},
			],
			onChainConversions: [
				{
					protocol: "ctf_pusd_wrapper",
					txHash: "0x3",
					blockNumber: 100,
					logIndex: 0,
					emitter: POLYGON_NEG_RISK_WRAPPER,
					stakeholder: WALLET,
					marketOrEventId: MARKET_V1,
					marketOrEventIdPadded: MARKET_V1,
					indexSetHex: "0x3",
					conditionIndex: null,
					kConverted: 2,
					amountMicro: "100000000",
					amountShares: 100,
					wrapperAmountOutMicro: "100000000",
					formulaCollateralUsdc: 100,
					onChainCollateralUsdc: 100,
					collateralToken: "pUSD",
					collateralInvariantOk: true,
					tokensOut: [
						{
							ledger: "ctf",
							tokenId: "c1_no",
							amountMicro: "100000000",
							shares: 100,
						},
						{
							ledger: "ctf",
							tokenId: "c2_no",
							amountMicro: "100000000",
							shares: 100,
						},
					],
					tokensIn: [
						{
							ledger: "ctf",
							tokenId: "c3_yes",
							amountMicro: "100000000",
							shares: 100,
						},
					],
					erc1155InvariantOk: true,
				},
			],
			conversionReceiptsTotal: 1,
			conversionReceiptsDecoded: 1,
			conversionReceiptsComplete: true,
		});
		assert.equal(closure.beforeConvMaxShareErr, 100);
		assert.equal(closure.afterConvMaxShareErr, 0);
		assert.equal(closure.cashflowNetRecordedFeesUsd, 120);
		assert.equal(closure.trap12PhantomInflationUsd, 100);
		assert.equal(closure.convUsdcDiff, 100);
		assert.equal(closure.status, "CLOSED");

		// Wallet-level verdict CLOSED when adjusted drift <= 5%.
		const closedVerdict = computeWalletClosureVerdict({
			curve: makeDummyCurve(120),
			sumRawPositionsUsd: 220,
			fullBookTruncated: false,
			events: [closure],
		});
		assert.equal(closedVerdict.overallVerdict, "CLOSED");
		assert.equal(closedVerdict.residualDriftAfterAuditedPct, 0);
		assert.equal(closedVerdict.driftClosedSharePct, 100);

		// Wallet-level INCOMPLETE_DATA when unaudited events leave wallet drift > 5%.
		const incompleteVerdict = computeWalletClosureVerdict({
			curve: makeDummyCurve(120),
			sumRawPositionsUsd: 300,
			fullBookTruncated: false,
			events: [closure],
		});
		assert.equal(incompleteVerdict.eventLevelVerdict, "CLOSED");
		assert.equal(incompleteVerdict.walletLevelVerdict, "INCOMPLETE_DATA");
		assert.equal(incompleteVerdict.overallVerdict, "INCOMPLETE_DATA");

		// UNPROVEN if an untruncated complete event fails share conservation.
		const failedEvent = {
			...closure,
			status: "UNPROVEN" as const,
			shareConservationClosed: false,
			afterConvMaxShareErr: 50,
		};
		const unprovenVerdict = computeWalletClosureVerdict({
			curve: makeDummyCurve(120),
			sumRawPositionsUsd: 220,
			fullBookTruncated: false,
			events: [failedEvent],
		});
		assert.equal(unprovenVerdict.overallVerdict, "UNPROVEN");
	});

	it("closes open augmented NegRisk unlisted inactivePlaceholder YES mints while still rejecting negative balances", () => {
		const conv = {
			protocol: "ctf_pusd_wrapper" as const,
			txHash: "0x9",
			blockNumber: 123,
			logIndex: 0,
			emitter: POLYGON_NEG_RISK_WRAPPER,
			stakeholder: WALLET,
			marketOrEventId: MARKET_V1,
			marketOrEventIdPadded: MARKET_V1,
			indexSetHex: "0x1",
			conditionIndex: null,
			kConverted: 1,
			amountMicro: "50000000",
			amountShares: 50,
			wrapperAmountOutMicro: "0",
			formulaCollateralUsdc: 0,
			onChainCollateralUsdc: 0,
			collateralToken: "none" as const,
			collateralInvariantOk: true,
			tokensOut: [
				{
					ledger: "ctf" as const,
					tokenId: "c1_no",
					amountMicro: "50000000",
					shares: 50,
				},
			],
			tokensIn: [
				{
					ledger: "ctf" as const,
					tokenId: "c2_yes",
					amountMicro: "50000000",
					shares: 50,
				},
				{
					ledger: "ctf" as const,
					tokenId: "ph_yes",
					amountMicro: "50000000",
					shares: 50,
				},
			],
			erc1155InvariantOk: true,
		};
		const positions: SlimPos[] = [
			{
				tid: "c1_no",
				cid: "c1",
				eid: "e_aug",
				slug: "ev-aug",
				title: "Aug",
				evTitle: "Aug",
				status: "CLOSED",
				nr: true,
				outcomeIdx: 1,
				curSz: 0,
				curPx: 0,
				curVal: 0,
				rp: -10,
				tp: -10,
				fees: 0,
			},
			{
				tid: "c2_yes",
				cid: "c2",
				eid: "e_aug",
				slug: "ev-aug",
				title: "Aug",
				evTitle: "Aug",
				status: "OPEN",
				nr: true,
				outcomeIdx: 0,
				curSz: 50,
				curPx: 0.4,
				curVal: 20,
				rp: 0,
				tp: 10,
				fees: 0,
			},
		];
		const tokenMeta = new Map([
			[
				"c1_no",
				{
					cid: "c1",
					outcomeIdx: 1,
					resolvedPayout: null,
					closed: false,
					inactivePlaceholder: false,
				},
			],
			[
				"c2_yes",
				{
					cid: "c2",
					outcomeIdx: 0,
					resolvedPayout: null,
					closed: false,
					inactivePlaceholder: false,
				},
			],
			[
				"ph_yes",
				{
					cid: "c_ph",
					outcomeIdx: 0,
					resolvedPayout: null,
					closed: false,
					inactivePlaceholder: true,
				},
			],
		]);
		const tokensByCid = new Map([
			["c1", ["c1_yes", "c1_no"]],
			["c2", ["c2_yes", "c2_no"]],
			["c_ph", ["ph_yes", "ph_no"]],
		]);
		const okClosure = reconcileFullEventWithOnChainConversions({
			eventKey: "e_aug",
			eventSlug: "ev-aug",
			eventTitle: "Aug",
			category: "sports",
			isNegRisk: true,
			totalConditionsInEvent: 3,
			conditionsQueried: 3,
			positions,
			tokenMetaByTokenId: tokenMeta,
			tokensByCid,
			activityRows: [
				{
					type: "TRADE",
					side: "BUY",
					condition_id: "c1",
					token_id: "c1_no",
					size: 50,
					usdc_size: 20,
					price: 0.4,
					transaction_hash: "0x1",
					timestamp: 1,
				},
			],
			activityTruncated: false,
			dataApiConvRows: [
				{
					type: "CONVERSION",
					size: 50,
					usdc_size: 0,
					transaction_hash: "0x9",
				},
			],
			onChainConversions: [conv],
			conversionReceiptsTotal: 1,
			conversionReceiptsDecoded: 1,
			conversionReceiptsComplete: true,
		});
		assert.equal(okClosure.afterConvMaxShareErr, 0);
		assert.equal(okClosure.afterConvMinShareBal, 0);
		assert.equal(okClosure.status, "CLOSED");

		const negClosure = reconcileFullEventWithOnChainConversions({
			eventKey: "e_aug",
			eventSlug: "ev-aug",
			eventTitle: "Aug",
			category: "sports",
			isNegRisk: true,
			totalConditionsInEvent: 3,
			conditionsQueried: 3,
			positions,
			tokenMetaByTokenId: tokenMeta,
			tokensByCid,
			activityRows: [
				{
					type: "TRADE",
					side: "BUY",
					condition_id: "c1",
					token_id: "c1_no",
					size: 50,
					usdc_size: 20,
					price: 0.4,
					transaction_hash: "0x1",
					timestamp: 1,
				},
				{
					type: "TRADE",
					side: "SELL",
					condition_id: "c_ph",
					token_id: "ph_yes",
					size: 60,
					usdc_size: 6,
					price: 0.1,
					transaction_hash: "0x2",
					timestamp: 2,
				},
			],
			activityTruncated: false,
			dataApiConvRows: [
				{
					type: "CONVERSION",
					size: 50,
					usdc_size: 0,
					transaction_hash: "0x9",
				},
			],
			onChainConversions: [conv],
			conversionReceiptsTotal: 1,
			conversionReceiptsDecoded: 1,
			conversionReceiptsComplete: true,
		});
		assert.equal(negClosure.afterConvMinShareBal, -10);
		assert.equal(negClosure.afterConvMaxShareErr, 10);
		assert.equal(negClosure.shareConservationClosed, false);
		assert.equal(negClosure.status, "UNPROVEN");
	});

	it("books zero cashflow for burned losing REDEEM rows (usdc_size=0) while reducing share inventory", () => {
		const positions: SlimPos[] = [
			{
				tid: "c1_yes",
				cid: "c1",
				eid: "e_red",
				slug: "ev-red",
				title: "Red",
				evTitle: "Red",
				status: "CLOSED",
				nr: false,
				outcomeIdx: 0,
				curSz: 0,
				curPx: 0,
				curVal: 0,
				rp: -50,
				tp: -50,
				fees: 0,
			},
			{
				tid: "c1_no",
				cid: "c1",
				eid: "e_red",
				slug: "ev-red",
				title: "Red",
				evTitle: "Red",
				status: "CLOSED",
				nr: false,
				outcomeIdx: 1,
				curSz: 0,
				curPx: 1,
				curVal: 0,
				rp: 20,
				tp: 20,
				fees: 0,
			},
		];
		const tokenMeta = new Map([
			["c1_yes", { cid: "c1", outcomeIdx: 0, resolvedPayout: 0, closed: true }],
			["c1_no", { cid: "c1", outcomeIdx: 1, resolvedPayout: 1, closed: true }],
		]);
		const tokensByCid = new Map([["c1", ["c1_yes", "c1_no"]]]);
		const res = reconcileFullEventWithOnChainConversions({
			eventKey: "e_red",
			eventSlug: "ev-red",
			eventTitle: "Red",
			category: "politics",
			isNegRisk: false,
			totalConditionsInEvent: 1,
			conditionsQueried: 1,
			positions,
			tokenMetaByTokenId: tokenMeta,
			tokensByCid,
			activityRows: [
				{
					type: "TRADE",
					side: "BUY",
					condition_id: "c1",
					token_id: "c1_yes",
					size: 5000,
					usdc_size: 50,
					price: 0.01,
					transaction_hash: "0x1",
					timestamp: 1,
				},
				{
					type: "TRADE",
					side: "BUY",
					condition_id: "c1",
					token_id: "c1_no",
					size: 100,
					usdc_size: 80,
					price: 0.8,
					transaction_hash: "0x2",
					timestamp: 2,
				},
				{
					type: "REDEEM",
					condition_id: "c1",
					token_id: "c1_yes",
					size: 5000,
					usdc_size: 0,
					transaction_hash: "0x3",
					timestamp: 3,
				},
				{
					type: "REDEEM",
					condition_id: "c1",
					token_id: "c1_no",
					size: 100,
					usdc_size: 100,
					transaction_hash: "0x3",
					timestamp: 3,
				},
			],
			activityTruncated: false,
			dataApiConvRows: [],
			onChainConversions: [],
			conversionReceiptsTotal: 0,
			conversionReceiptsDecoded: 0,
			conversionReceiptsComplete: true,
		});
		assert.equal(res.redeemUsdc, 100);
		assert.equal(res.cashflowNetRecordedFeesUsd, -30);
		assert.equal(res.trap12PhantomInflationUsd, 0);
		assert.equal(res.afterConvMaxShareErr, 0);
		assert.equal(res.status, "CLOSED");
	});

	it("accepts k===N full-outcome conversions with zero minted YES tokens while rejecting k===1 empty mint", () => {
		const amt = 25_000_000n;
		const fullOut = decodeConversionReceipt(
			{
				transactionHash: `0x${"f".repeat(64)}`,
				blockNumber: "0x5f60000",
				status: "0x1",
				logs: [
					erc1155Batch(
						POLYGON_CONDITIONAL_TOKENS,
						POLYGON_NEG_RISK_WRAPPER,
						WALLET,
						POLYGON_NEG_RISK_WRAPPER,
						[1n, 2n, 3n, 4n],
						[amt, amt, amt, amt],
					),
					{
						address: POLYGON_NEG_RISK_WRAPPER,
						topics: [
							TOPIC_WRAPPER_POSITIONS_CONVERTED,
							topicAddr(WALLET),
							MARKET_V1,
							`0x${wordHex(0xfn)}`,
						],
						data: `0x${wordHex(amt)}${wordHex(75_000_000n)}`,
					},
					erc20Log(POLYGON_PUSD, ZERO, WALLET, 75_000_000n),
				],
			},
			WALLET,
		);
		assert.equal(fullOut.conversions.length, 1);
		assert.equal(fullOut.conversions[0]?.kConverted, 4);
		assert.equal(fullOut.conversions[0]?.tokensIn.length, 0);
		assert.equal(fullOut.conversions[0]?.collateralInvariantOk, true);
		assert.equal(fullOut.conversions[0]?.erc1155InvariantOk, true);

		const badK1 = decodeConversionReceipt(
			{
				transactionHash: `0x${"1".repeat(64)}`,
				blockNumber: "0x5f60001",
				status: "0x1",
				logs: [
					erc1155Single(
						POLYGON_CONDITIONAL_TOKENS,
						POLYGON_NEG_RISK_WRAPPER,
						WALLET,
						POLYGON_NEG_RISK_WRAPPER,
						1n,
						amt,
					),
					{
						address: POLYGON_NEG_RISK_WRAPPER,
						topics: [
							TOPIC_WRAPPER_POSITIONS_CONVERTED,
							topicAddr(WALLET),
							MARKET_V1,
							`0x${wordHex(0x1n)}`,
						],
						data: `0x${wordHex(amt)}${wordHex(0n)}`,
					},
				],
			},
			WALLET,
		);
		assert.equal(badK1.conversions.length, 1);
		assert.equal(badK1.conversions[0]?.kConverted, 1);
		assert.equal(badK1.conversions[0]?.tokensIn.length, 0);
		assert.equal(badK1.conversions[0]?.erc1155InvariantOk, false);
	});
});
