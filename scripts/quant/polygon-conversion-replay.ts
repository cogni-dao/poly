#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * scripts/quant/polygon-conversion-replay.ts — Read-only Polygon `PositionsConverted` /
 * multicall receipt decoder & Trap #12 residual closure CLI (`balthazar`, `0x66e7ce01`).
 * Zero keys, zero paid APIs, zero runtime imports, Node 22 `--permission` safe (`<64 KiB`).
 * Links: work/items/spike.5051, polymarket-measurement-traps, bet-exemplar-residual-closure
 * @internal
 */

// biome-ignore-all lint/suspicious/noConsole: CLI research tool

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	cachedFetchJson,
	DEFAULT_CACHE_ROOT,
	type GammaEventLike,
	logNon404,
	parseCliFlag,
	parseJsonArray,
	saveJson,
	sleep,
} from "./polymarket-research-lib";

export interface MinimalCurve {
	positionPnl: number;
	realizedPnl: number;
	realizedComboPnl: number;
	unrealizedPnl: number;
	feesPaid: number;
	walletIncome: number;
	identities: { allZeroWithinCent: boolean };
}
export interface UserPnlPointLike {
	timestamp: number;
	realized_market_pnl?: number | null;
	realized_lp_pnl?: number | null;
	realized_combo_pnl?: number | null;
	realized_pnl?: number | null;
	unrealized_pnl?: number | null;
	wallet_income?: number | null;
	position_pnl?: number | null;
	economic_pnl?: number | null;
	trade_pnl?: number | null;
	fees_paid?: number | null;
}
export interface ActivityRowLike {
	timestamp?: number;
	condition_id?: string | null;
	type?: string | null;
	side?: string | null;
	size?: number | string | null;
	usdc_size?: number | string | null;
	price?: number | string | null;
	token_id?: string | null;
	transaction_hash?: string | null;
	event_slug?: string | null;
	slug?: string | null;
}
export interface SlimPos {
	tid: string;
	cid: string;
	eid: string;
	slug: string;
	title: string;
	evTitle: string;
	status: "OPEN" | "REDEEMABLE" | "CLOSED";
	nr: boolean;
	outcomeIdx: number;
	curSz: number;
	curPx: number;
	curVal: number;
	rp: number;
	tp: number;
	fees: number;
}

export const POLYGON_USDC_E = "0x2791bca1f2de4661ed88a30c99a7a9449aa84174";
export const POLYGON_PUSD = "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb";
export const POLYGON_WCOL = "0x3a3bd7bb9528e159577f7c2e685cc81a765002e2";
export const POLYGON_CONDITIONAL_TOKENS =
	"0x4d97dcd97ec945f40cf65f87097ace5ea0476045";
export const POLYGON_NEG_RISK_ADAPTER =
	"0xd91e80cf2e7be2e162c6513ced06f1dd0da35296";
export const POLYGON_NEG_RISK_WRAPPER =
	"0xada2005600dec949baf300f4c6120000bdb6eaab";
export const POLYGON_POSITION_MANAGER =
	"0x006f54f7f9a22e0000cc2ab60031000000ae9fef";
export const POLYGON_ROUTER = "0x12121212006e4cd160d18e3f00711da5c3372600";
export const POLYGON_NEG_RISK_MODULE =
	"0x200000900045e3b6259600682756002200028933";
const ZERO = "0x0000000000000000000000000000000000000000";

export const TOPIC_NEG_RISK_ADAPTER_POSITIONS_CONVERTED =
	"0xb03d19dddbc72a87e735ff0ea3b57bef133ebe44e1894284916a84044deb367e";
export const TOPIC_WRAPPER_POSITIONS_CONVERTED =
	"0x1b8b64a5dd5755bb862006962dbcd07c11ab463091508bcaa350192a43022319";
export const TOPIC_V2_MODULE_POSITION_CONVERTED =
	"0x975e919c2cacb75b8a9fc78ddf455a5211812df2f388c877c8d3adfe156e2779";
export const TOPIC_V2_ROUTER_POSITION_CONVERTED =
	"0x87e385df53b4ec94408ffc0ae0728448abc68c13f48490c9e614af5262600282";
export const TOPIC_NEG_RISK_ADAPTER_POSITIONS_MERGE =
	"0xba33ac50d8894676597e6e35dc09cff59854708b642cd069d21eb9c7ca072a04";
export const TOPIC_WRAPPER_POSITIONS_MERGED =
	"0x08c15f31e413dbd9bbd3b4c01b191db840e1657ab4f8d1d7d448a9a5083ba255";
export const TOPIC_CTF_POSITIONS_MERGE =
	"0x6f13ca62553fcc2bcd2372180a43949c1e4cebba603901ede2f4e14f36b282ca";
export const TOPIC_CTF_POSITION_SPLIT =
	"0x2e6bb91f8cbcda0c93623c54d0403a43514fabc40084ec96b6d5379a74786298";
export const TOPIC_NEG_RISK_ADAPTER_POSITION_SPLIT =
	"0xbbed930dbfb7907ae2d60ddf78345610214f26419a0128df39b6cc3d9e5df9b0";
export const TOPIC_V2_MODULE_POSITIONS_MERGED =
	"0xf233f7be4ce81130a78e8eb2fa626497586c56094d27bfec2e196471e9c60301";
export const TOPIC_V2_ROUTER_POSITIONS_MERGED =
	"0x8eb905ea8eb4589289705df45fe31e6d4a35385a223b60c259691cc86dbfb982";
export const TOPIC_V2_MODULE_POSITION_SPLIT =
	"0x17ef387f7a6d032b8c63a5257b26096e3b13108032e8bebc1ef9414d80352753";
export const TOPIC_V2_ROUTER_POSITION_SPLIT =
	"0x04373eecd7397b9318ae470769098aaab46f432620d95b0d84fc2297a415704c";
export const TOPIC_ERC20_TRANSFER =
	"0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const TOPIC_ERC1155_TRANSFER_SINGLE =
	"0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
export const TOPIC_ERC1155_TRANSFER_BATCH =
	"0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";

const P_USDC = POLYGON_USDC_E;
const P_PUSD = POLYGON_PUSD;
const P_WCOL = POLYGON_WCOL;
const P_CTF = POLYGON_CONDITIONAL_TOKENS;
const P_NRA = POLYGON_NEG_RISK_ADAPTER;
const P_NRW = POLYGON_NEG_RISK_WRAPPER;
const P_PM = POLYGON_POSITION_MANAGER;
const P_RTR = POLYGON_ROUTER;
const P_MOD = POLYGON_NEG_RISK_MODULE;
const T_AC = TOPIC_NEG_RISK_ADAPTER_POSITIONS_CONVERTED;
const T_WC = TOPIC_WRAPPER_POSITIONS_CONVERTED;
const T_MC = TOPIC_V2_MODULE_POSITION_CONVERTED;
const T_RC = TOPIC_V2_ROUTER_POSITION_CONVERTED;
const T_AM = TOPIC_NEG_RISK_ADAPTER_POSITIONS_MERGE;
const T_WM = TOPIC_WRAPPER_POSITIONS_MERGED;
const T_CM = TOPIC_CTF_POSITIONS_MERGE;
const T_CS = TOPIC_CTF_POSITION_SPLIT;
const T_AS = TOPIC_NEG_RISK_ADAPTER_POSITION_SPLIT;
const T_MM = TOPIC_V2_MODULE_POSITIONS_MERGED;
const T_RM = TOPIC_V2_ROUTER_POSITIONS_MERGED;
const T_MS = TOPIC_V2_MODULE_POSITION_SPLIT;
const T_RS = TOPIC_V2_ROUTER_POSITION_SPLIT;
const T_20 = TOPIC_ERC20_TRANSFER;
const T_1S = TOPIC_ERC1155_TRANSFER_SINGLE;
const T_1B = TOPIC_ERC1155_TRANSFER_BATCH;

export const DEFAULT_POLYGON_RPCS: readonly string[] = [
	"https://polygon.drpc.org",
	"https://rpc-mainnet.matic.quiknode.pro",
	"https://polygon-bor-rpc.publicnode.com",
	"https://1rpc.io/matic",
];

const ALLOWED_RPC_METHODS = new Set([
	"eth_getTransactionReceipt",
	"eth_getLogs",
	"eth_blockNumber",
	"eth_chainId",
]);
const MERGE_TOPICS = new Set([T_AM, T_WM, T_CM, T_MM, T_RM]);
const SPLIT_TOPICS = new Set([T_CS, T_AS, T_MS, T_RS]);
const CONV_TOPICS = new Set([T_AC, T_WC, T_MC, T_RC]);
const LEDGER_SET = new Set([P_CTF, P_PM]);

export interface RpcLog {
	address: string;
	topics: string[];
	data: string;
	logIndex?: string;
	transactionHash?: string;
	blockNumber?: string;
	removed?: boolean;
}
export interface RpcReceipt {
	transactionHash?: string;
	blockNumber?: string;
	status?: string;
	to?: string | null;
	from?: string | null;
	logs: RpcLog[];
}
export interface TokenFlow {
	ledger: "ctf" | "pm_v2";
	tokenId: string;
	amountMicro: string;
	shares: number;
}
export type ConversionProtocol =
	| "ctf_direct"
	| "ctf_pusd_wrapper"
	| "ctf_other_wrapper"
	| "pm_v2";
export interface DecodedConversion {
	protocol: ConversionProtocol;
	txHash: string;
	blockNumber: number | null;
	logIndex: number;
	emitter: string;
	stakeholder: string;
	marketOrEventId: string;
	marketOrEventIdPadded: string;
	indexSetHex: string;
	conditionIndex: number | null;
	kConverted: number;
	amountMicro: string;
	amountShares: number;
	wrapperAmountOutMicro: string | null;
	formulaCollateralUsdc: number;
	onChainCollateralUsdc: number;
	collateralToken: "USDC.e" | "pUSD" | "none";
	collateralInvariantOk: boolean;
	tokensOut: TokenFlow[];
	tokensIn: TokenFlow[];
	erc1155InvariantOk: boolean;
}
export interface DecodedConversionReceipt {
	txHash: string;
	blockNumber: number | null;
	statusOk: boolean;
	conversions: DecodedConversion[];
	siblingMergeCount: number;
	siblingMergeUsdc: number;
	siblingSplitCount: number;
	txTotalUserCollateralInUsdc: number;
	unknownWrapperEmitters: string[];
}

const num = (v: unknown) => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
const round = (v: number, p: number) => Math.round(v * p) / p;
const r2 = (v: number) => round(v, 100);
const r4 = (v: number) => round(v, 10_000);
const r6 = (v: number) => round(v, 1_000_000);
const u2f = (v: bigint) => Number(v) / 1_000_000;
const lc = (v: unknown) =>
	String(v ?? "")
		.trim()
		.toLowerCase();
const stripHex = (raw: string) => {
	const s = lc(raw);
	return s.startsWith("0x") ? s.slice(2) : s;
};

export function popcountBigInt(mask: bigint): number {
	let x = mask < 0n ? -mask : mask;
	let n = 0;
	while (x > 0n) {
		x &= x - 1n;
		n += 1;
	}
	return n;
}

export function decodeTopicAddress(topic: string | undefined): string {
	const h = stripHex(topic ?? "");
	return h.length >= 40 && /^[0-9a-f]+$/.test(h) ? `0x${h.slice(-40)}` : "";
}

export function decodeWordBigInt(dataHex: string, wordIndex: number): bigint {
	const h = stripHex(dataHex);
	const start = wordIndex * 64;
	if (wordIndex < 0 || h.length < start + 64) {
		throw new Error(`ABI word ${wordIndex} truncated`);
	}
	return BigInt(`0x${h.slice(start, start + 64)}`);
}

function summarizeCurve(points: readonly UserPnlPointLike[]): MinimalCurve {
	const sorted = [...points]
		.filter((p) => Number.isFinite(p.timestamp))
		.sort((a, b) => a.timestamp - b.timestamp);
	const last = sorted.at(-1);
	if (!last) throw new Error("Empty /v2/user-pnl curve");
	const pos = num(last.position_pnl);
	const rel = num(last.realized_pnl);
	const combo = num(last.realized_combo_pnl);
	const unreal = num(last.unrealized_pnl);
	const win = num(last.wallet_income);
	const econ = num(last.economic_pnl);
	const trade = num(last.trade_pnl);
	const fees = num(last.fees_paid);
	const ok =
		Math.abs(
			num(last.realized_market_pnl) + num(last.realized_lp_pnl) + combo - rel,
		) <= 0.01 &&
		Math.abs(rel + unreal - pos) <= 0.01 &&
		Math.abs(pos + win - econ) <= 0.01 &&
		Math.abs(pos - fees - trade) <= 0.01;
	return {
		positionPnl: r2(pos),
		realizedPnl: r2(rel),
		realizedComboPnl: r2(combo),
		unrealizedPnl: r2(unreal),
		feesPaid: r2(fees),
		walletIncome: r2(win),
		identities: { allZeroWithinCent: ok },
	};
}

function classifyTag(s: string): string {
	const rules: Array<[RegExp, string]> = [
		[
			/\b(iran|israel|ukraine|russia|gaza|hamas|war|strike|hormuz|taiwan|ceasefire|missile|nuclear)\b/i,
			"geopolitics_conflict",
		],
		[
			/\b(nba|nfl|nhl|mlb|ncaa|soccer|football|tennis|ufc|ballon d'or|mvp|champion|playoffs)\b/i,
			"sports",
		],
		[
			/\b(highest temperature|lowest temperature|weather|rain|snow|hurricane|celsius|fahrenheit)\b/i,
			"weather",
		],
		[/\b(bitcoin|btc|ethereum|eth|solana|sol|xrp|crypto)\b/i, "crypto"],
		[
			/\b(election|president|senate|governor|mayor|parliament|minister|trump|house|midterms)\b/i,
			"politics",
		],
		[
			/\b(fed|fomc|interest rate|rate cut|cpi|inflation|central bank|gdp|oil|gold|silver)\b/i,
			"macro_econ",
		],
		[
			/\b(openai|anthropic|claude|grok|gemini|gpt|nvidia|ai model|spacex)\b/i,
			"tech_ai",
		],
		[/\b(movie|oscar|grammy|emmy|box office|awards|netflix)\b/i, "culture"],
	];
	return rules.find(([re]) => re.test(s))?.[1] ?? "other";
}

function isInternalAdapterCtfOp(log: RpcLog, t0: string): boolean {
	// Skip internal CTF split/merge logs emitted by NegRiskAdapter during convertPositions/mergePositions.
	return (
		(t0 === T_CS || t0 === T_CM) && decodeTopicAddress(log.topics[1]) === P_NRA
	);
}

function normId(rawTopic: string) {
	const h = stripHex(rawTopic).padStart(64, "0").slice(-64);
	const padded = `0x${h}`;
	return {
		id:
			h.startsWith("02") && h.endsWith("000000")
				? `0x${h.slice(0, 58)}`
				: padded,
		padded,
	};
}

export function decodeErc20Transfer(log: RpcLog) {
	if (log.topics.length < 3 || lc(log.topics[0]) !== T_20) return null;
	try {
		return {
			token: lc(log.address),
			from: decodeTopicAddress(log.topics[1]),
			to: decodeTopicAddress(log.topics[2]),
			amountMicro: decodeWordBigInt(log.data, 0),
		};
	} catch {
		return null;
	}
}

export function decodeErc1155TransferSingle(log: RpcLog) {
	if (log.topics.length < 4 || lc(log.topics[0]) !== T_1S) return null;
	try {
		return {
			contract: lc(log.address),
			operator: decodeTopicAddress(log.topics[1]),
			from: decodeTopicAddress(log.topics[2]),
			to: decodeTopicAddress(log.topics[3]),
			id: decodeWordBigInt(log.data, 0),
			value: decodeWordBigInt(log.data, 1),
		};
	} catch {
		return null;
	}
}

export function decodeErc1155TransferBatch(log: RpcLog) {
	if (log.topics.length < 4 || lc(log.topics[0]) !== T_1B) return null;
	try {
		const h = stripHex(log.data);
		if (h.length < 128 || h.length % 64 !== 0) return null;
		const words = h.length / 64;
		const idsOff = Number(decodeWordBigInt(h, 0));
		const valsOff = Number(decodeWordBigInt(h, 1));
		if (idsOff % 32 !== 0 || valsOff % 32 !== 0) return null;
		const iw = idsOff / 32;
		const vw = valsOff / 32;
		if (iw >= words || vw >= words) return null;
		const il = Number(decodeWordBigInt(h, iw));
		const vl = Number(decodeWordBigInt(h, vw));
		if (il !== vl || il < 0 || iw + 1 + il > words || vw + 1 + vl > words)
			return null;
		const items: Array<{ id: bigint; value: bigint }> = [];
		for (let i = 0; i < il; i++) {
			items.push({
				id: decodeWordBigInt(h, iw + 1 + i),
				value: decodeWordBigInt(h, vw + 1 + i),
			});
		}
		return {
			contract: lc(log.address),
			operator: decodeTopicAddress(log.topics[1]),
			from: decodeTopicAddress(log.topics[2]),
			to: decodeTopicAddress(log.topics[3]),
			items,
		};
	} catch {
		return null;
	}
}

export function decodePositionsConvertedLog(log: RpcLog) {
	const t0 = lc(log.topics[0]);
	const emitter = lc(log.address);
	const mk = <K extends "adapter" | "wrapper" | "v2_module" | "v2_router">(
		kind: K,
		sh: string,
		mid: string,
		pad: string,
		idx: string,
		ci: number | null,
		k: number,
		amt: bigint,
		out: bigint | null,
	) => ({
		kind,
		emitter,
		stakeholder: sh,
		marketOrEventId: mid,
		marketOrEventIdPadded: pad,
		indexSetHex: idx,
		conditionIndex: ci,
		kConverted: k,
		amountMicro: amt,
		amountOutMicro: out,
	});
	try {
		if (t0 === T_AC && emitter === P_NRA && log.topics.length >= 4) {
			const idx = BigInt(log.topics[3] ?? "0x0");
			const m = normId(log.topics[2] ?? "");
			return mk(
				"adapter",
				decodeTopicAddress(log.topics[1]),
				m.padded,
				m.padded,
				`0x${idx.toString(16)}`,
				null,
				popcountBigInt(idx),
				decodeWordBigInt(log.data, 0),
				null,
			);
		}
		if (t0 === T_WC && log.topics.length >= 4) {
			const idx = BigInt(log.topics[3] ?? "0x0");
			const m = normId(log.topics[2] ?? "");
			return mk(
				"wrapper",
				decodeTopicAddress(log.topics[1]),
				m.padded,
				m.padded,
				`0x${idx.toString(16)}`,
				null,
				popcountBigInt(idx),
				decodeWordBigInt(log.data, 0),
				decodeWordBigInt(log.data, 1),
			);
		}
		if (t0 === T_MC && emitter === P_MOD && log.topics.length >= 4) {
			const m = normId(log.topics[2] ?? "");
			const ci = Number(decodeWordBigInt(log.data, 0));
			return mk(
				"v2_module",
				decodeTopicAddress(log.topics[3]),
				m.id,
				m.padded,
				"0x0",
				Number.isSafeInteger(ci) ? ci : null,
				1,
				decodeWordBigInt(log.data, 1),
				0n,
			);
		}
		if (t0 === T_RC && emitter === P_RTR && log.topics.length >= 3) {
			const m = normId(log.topics[2] ?? "");
			const ci = Number(decodeWordBigInt(log.data, 0));
			return mk(
				"v2_router",
				decodeTopicAddress(log.topics[1]),
				m.id,
				m.padded,
				"0x0",
				Number.isSafeInteger(ci) ? ci : null,
				1,
				decodeWordBigInt(log.data, 1),
				0n,
			);
		}
	} catch {
		return null;
	}
	return null;
}

type ConvDec = NonNullable<ReturnType<typeof decodePositionsConvertedLog>>;
interface LogicalOp {
	kind: "conversion" | "merge" | "split";
	startIdx: number;
	endIdx: number;
	conv?: ConvDec;
	protocol?: ConversionProtocol;
	wrapperEmitter?: string;
}

/** Decode wallet conversions in a receipt while isolating sibling multicall MERGE/SPLIT windows. */
export function decodeConversionReceipt(
	receipt: RpcReceipt | null | undefined,
	walletRaw: string,
): DecodedConversionReceipt {
	const wallet = lc(walletRaw);
	const txHash = lc(receipt?.transactionHash);
	const blockNumber = receipt?.blockNumber
		? Number.parseInt(receipt.blockNumber, 16)
		: null;
	if (receipt?.status !== "0x1") {
		return {
			txHash,
			blockNumber,
			statusOk: false,
			conversions: [],
			siblingMergeCount: 0,
			siblingMergeUsdc: 0,
			siblingSplitCount: 0,
			txTotalUserCollateralInUsdc: 0,
			unknownWrapperEmitters: [],
		};
	}
	const logs = (receipt.logs ?? []).filter((l) => !l.removed);
	let txTotalIn = 0n;
	for (const log of logs) {
		const t = decodeErc20Transfer(log);
		if (t && (t.token === P_USDC || t.token === P_PUSD) && t.to === wallet)
			txTotalIn += t.amountMicro;
	}

	const bIdx: number[] = [];
	for (let i = 0; i < logs.length; i++) {
		const log = logs[i] as RpcLog;
		const t0 = lc(log.topics[0]);
		if (isInternalAdapterCtfOp(log, t0)) continue;
		if (CONV_TOPICS.has(t0) || MERGE_TOPICS.has(t0) || SPLIT_TOPICS.has(t0))
			bIdx.push(i);
	}

	const ops: LogicalOp[] = [];
	const unkW = new Set<string>();
	let smN = 0;
	let smU = 0n;
	let ssN = 0;

	for (let b = 0; b < bIdx.length; b++) {
		const idx = bIdx[b] ?? 0;
		const log = logs[idx] as RpcLog;
		const t0 = lc(log.topics[0]);
		if (CONV_TOPICS.has(t0)) {
			const dec = decodePositionsConvertedLog(log);
			if (!dec) continue;
			if (dec.kind === "adapter") {
				let pB: number | null = null;
				let pD: ConvDec | null = null;
				for (let j = b + 1; j < bIdx.length; j++) {
					const nl = logs[bIdx[j] ?? 0] as RpcLog;
					const nt0 = lc(nl.topics[0]);
					if (nt0 === T_WC) {
						const nd = decodePositionsConvertedLog(nl);
						if (
							nd &&
							nd.stakeholder === wallet &&
							nd.marketOrEventIdPadded === dec.marketOrEventIdPadded &&
							nd.indexSetHex === dec.indexSetHex &&
							nd.amountMicro === dec.amountMicro
						) {
							pB = j;
							pD = nd;
						}
						break;
					}
					if (
						CONV_TOPICS.has(nt0) ||
						MERGE_TOPICS.has(nt0) ||
						SPLIT_TOPICS.has(nt0)
					)
						break;
				}
				if (pB !== null && pD) {
					const ok = pD.emitter === P_NRW;
					if (!ok) unkW.add(pD.emitter);
					ops.push({
						kind: "conversion",
						startIdx: idx,
						endIdx: bIdx[pB] ?? idx,
						conv: pD,
						protocol: ok ? "ctf_pusd_wrapper" : "ctf_other_wrapper",
						wrapperEmitter: pD.emitter,
					});
					b = pB;
				} else if (dec.stakeholder === wallet) {
					ops.push({
						kind: "conversion",
						startIdx: idx,
						endIdx: idx,
						conv: dec,
						protocol: "ctf_direct",
					});
				} else {
					unkW.add(dec.stakeholder);
					ops.push({
						kind: "conversion",
						startIdx: idx,
						endIdx: idx,
						conv: dec,
						protocol: "ctf_other_wrapper",
						wrapperEmitter: dec.stakeholder,
					});
				}
			} else if (dec.kind === "wrapper" && dec.stakeholder === wallet) {
				const ok = dec.emitter === P_NRW;
				if (!ok) unkW.add(dec.emitter);
				ops.push({
					kind: "conversion",
					startIdx: idx,
					endIdx: idx,
					conv: dec,
					protocol: ok ? "ctf_pusd_wrapper" : "ctf_other_wrapper",
					wrapperEmitter: dec.emitter,
				});
			} else if (dec.kind === "v2_module") {
				let endIdx = idx;
				const nextIdx = bIdx[b + 1];
				if (nextIdx !== undefined) {
					const nl = logs[nextIdx] as RpcLog;
					if (lc(nl.topics[0]) === T_RC) {
						const nd = decodePositionsConvertedLog(nl);
						if (
							nd &&
							nd.marketOrEventIdPadded === dec.marketOrEventIdPadded &&
							nd.amountMicro === dec.amountMicro &&
							nd.conditionIndex === dec.conditionIndex
						) {
							endIdx = nextIdx;
							b += 1;
						}
					}
				}
				if (dec.stakeholder === wallet)
					ops.push({
						kind: "conversion",
						startIdx: idx,
						endIdx,
						conv: dec,
						protocol: "pm_v2",
					});
			}
			continue;
		}
		if (MERGE_TOPICS.has(t0)) {
			let endIdx = idx;
			let ma = 0n;
			const take = (l: RpcLog, tp: string) => {
				if (tp !== T_CM) {
					try {
						const a = decodeWordBigInt(l.data, 0);
						if (a > ma) ma = a;
					} catch {}
				}
			};
			take(log, t0);
			if (t0 === T_CM && b + 1 < bIdx.length) {
				const nIdx = bIdx[b + 1] ?? 0;
				const nt0 = lc(logs[nIdx]?.topics[0]);
				if (nt0 === T_AM || nt0 === T_WM) {
					endIdx = nIdx;
					take(logs[nIdx] as RpcLog, nt0);
					b += 1;
				}
			}
			if (
				b + 1 < bIdx.length &&
				(lc(log.address) === P_NRA || lc(log.address) === P_MOD || t0 === T_CM)
			) {
				const nIdx = bIdx[b + 1] ?? 0;
				const nt0 = lc(logs[nIdx]?.topics[0]);
				if (nt0 === T_WM || nt0 === T_RM) {
					endIdx = nIdx;
					take(logs[nIdx] as RpcLog, nt0);
					b += 1;
				}
			}
			smN += 1;
			smU += ma;
			ops.push({ kind: "merge", startIdx: idx, endIdx });
			continue;
		}
		if (SPLIT_TOPICS.has(t0)) {
			let endIdx = idx;
			if (b + 1 < bIdx.length) {
				const nIdx = bIdx[b + 1] ?? 0;
				const nt0 = lc(logs[nIdx]?.topics[0]);
				if ((t0 === T_CS && nt0 === T_AS) || (t0 === T_MS && nt0 === T_RS)) {
					endIdx = nIdx;
					b += 1;
				}
			}
			ssN += 1;
			ops.push({ kind: "split", startIdx: idx, endIdx });
		}
	}

	const used = new Set<number>();
	const conversions: DecodedConversion[] = [];
	const pushF = (
		arr: TokenFlow[],
		ledger: "ctf" | "pm_v2",
		id: bigint,
		val: bigint,
	) => {
		if (val > 0n)
			arr.push({
				ledger,
				tokenId: id.toString(10),
				amountMicro: val.toString(10),
				shares: u2f(val),
			});
	};

	for (let i = 0; i < ops.length; i++) {
		const op = ops[i] as LogicalOp;
		if (op.kind !== "conversion" || !op.conv || !op.protocol) continue;
		const pEnd = i > 0 ? (ops[i - 1]?.endIdx ?? -1) : -1;
		const nStart =
			i + 1 < ops.length ? (ops[i + 1]?.startIdx ?? logs.length) : logs.length;
		const tOut: TokenFlow[] = [];
		const tIn: TokenFlow[] = [];
		for (let li = pEnd + 1; li <= op.endIdx; li++) {
			const l = logs[li] as RpcLog;
			const addr = lc(l.address);
			if (!LEDGER_SET.has(addr)) continue;
			const ledger = addr === P_PM ? "pm_v2" : "ctf";
			const s = decodeErc1155TransferSingle(l);
			if (s) {
				if (s.from === wallet && s.to !== wallet)
					pushF(tOut, ledger, s.id, s.value);
				else if (s.to === wallet && s.from !== wallet)
					pushF(tIn, ledger, s.id, s.value);
				continue;
			}
			const bat = decodeErc1155TransferBatch(l);
			if (bat) {
				if (bat.from === wallet && bat.to !== wallet)
					for (const it of bat.items) pushF(tOut, ledger, it.id, it.value);
				else if (bat.to === wallet && bat.from !== wallet)
					for (const it of bat.items) pushF(tIn, ledger, it.id, it.value);
			}
		}

		let pLim = nStart;
		for (let li = op.endIdx + 1; li < nStart; li++) {
			const l = logs[li] as RpcLog;
			const t0 = lc(l.topics[0]);
			if (LEDGER_SET.has(lc(l.address)) && (t0 === T_1S || t0 === T_1B)) {
				pLim = li;
				break;
			}
		}

		const c = op.conv;
		const fMic =
			c.kConverted >= 2 ? BigInt(c.kConverted - 1) * c.amountMicro : 0n;
		let ocMic = 0n;
		let cTok: DecodedConversion["collateralToken"] = "none";

		if (op.protocol === "ctf_direct") {
			for (let li = pEnd + 1; li < pLim; li++) {
				if (used.has(li)) continue;
				const t = decodeErc20Transfer(logs[li] as RpcLog);
				if (
					t &&
					t.token === P_USDC &&
					t.to === wallet &&
					(t.from === P_WCOL || t.from === P_NRA)
				) {
					ocMic += t.amountMicro;
					cTok = "USDC.e";
					used.add(li);
				}
			}
		} else if (
			op.protocol === "ctf_pusd_wrapper" ||
			op.protocol === "ctf_other_wrapper"
		) {
			for (let li = op.endIdx + 1; li < pLim; li++) {
				if (used.has(li)) continue;
				const t = decodeErc20Transfer(logs[li] as RpcLog);
				if (t && t.token === P_PUSD && t.from === ZERO && t.to === wallet) {
					ocMic += t.amountMicro;
					cTok = "pUSD";
					used.add(li);
				}
			}
			if (ocMic === 0n && fMic > 0n) {
				for (let li = pEnd + 1; li < pLim; li++) {
					if (used.has(li)) continue;
					const t = decodeErc20Transfer(logs[li] as RpcLog);
					if (
						t &&
						t.token === P_USDC &&
						t.from === P_WCOL &&
						t.to === (op.wrapperEmitter ?? P_NRW) &&
						t.amountMicro === fMic
					) {
						ocMic += t.amountMicro;
						cTok = "USDC.e";
						used.add(li);
						break;
					}
				}
			}
		} else {
			for (let li = pEnd + 1; li < pLim; li++) {
				if (used.has(li)) continue;
				const t = decodeErc20Transfer(logs[li] as RpcLog);
				if (
					t &&
					(t.token === P_PUSD || t.token === P_USDC) &&
					t.to === wallet
				) {
					ocMic += t.amountMicro;
					cTok = t.token === P_PUSD ? "pUSD" : "USDC.e";
					used.add(li);
				}
			}
		}

		const amtStr = c.amountMicro.toString(10);
		const fU = u2f(fMic);
		const ocU = u2f(ocMic);
		conversions.push({
			protocol: op.protocol,
			txHash,
			blockNumber,
			logIndex: logs[op.startIdx]?.logIndex
				? Number.parseInt(logs[op.startIdx]?.logIndex ?? "0", 16)
				: op.startIdx,
			emitter: c.emitter,
			stakeholder: c.stakeholder,
			marketOrEventId: c.marketOrEventId,
			marketOrEventIdPadded: c.marketOrEventIdPadded,
			indexSetHex: c.indexSetHex,
			conditionIndex: c.conditionIndex,
			kConverted: c.kConverted,
			amountMicro: amtStr,
			amountShares: u2f(c.amountMicro),
			wrapperAmountOutMicro:
				c.amountOutMicro !== null ? c.amountOutMicro.toString(10) : null,
			formulaCollateralUsdc: r6(fU),
			onChainCollateralUsdc: r6(ocU),
			collateralToken: cTok,
			collateralInvariantOk: Math.abs(ocU - fU) <= 1e-6,
			tokensOut: tOut,
			tokensIn: tIn,
			erc1155InvariantOk:
				tOut.length === c.kConverted &&
				tOut.every((t) => t.amountMicro === amtStr) &&
				(c.kConverted >= 2 || tIn.length > 0) &&
				tIn.every((t) => t.amountMicro === amtStr),
		});
	}

	return {
		txHash,
		blockNumber,
		statusOk: true,
		conversions,
		siblingMergeCount: smN,
		siblingMergeUsdc: r2(u2f(smU)),
		siblingSplitCount: ssN,
		txTotalUserCollateralInUsdc: r2(u2f(txTotalIn)),
		unknownWrapperEmitters: [...unkW],
	};
}

export interface PolygonRpcPoolOptions {
	urls?: readonly string[];
	cacheDir?: string;
	minSpacingMs?: number;
	maxConcurrent?: number;
	cooldownMs?: number;
	maxRetries?: number;
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
	sleepFn?: (ms: number) => Promise<void>;
	nowFn?: () => number;
}
interface EpState {
	url: string;
	lastStart: number;
	cooldownUntil: number;
	active: number;
	okCount: number;
	errCount: number;
}

/** Read-only public Polygon JSON-RPC pool with spacing, cooldown, rotation, and receipt disk cache. */
export class PolygonRpcPool {
	private readonly states: EpState[];
	private readonly cacheDir: string | null;
	private readonly minSpacingMs: number;
	private readonly maxConcurrent: number;
	private readonly cooldownMs: number;
	private readonly maxRetries: number;
	private readonly timeoutMs: number;
	private readonly fetchImpl: typeof fetch;
	private readonly sleepFn: (ms: number) => Promise<void>;
	private readonly nowFn: () => number;
	private cursor = 0;

	constructor(opts: PolygonRpcPoolOptions = {}) {
		const urls = opts.urls?.length ? opts.urls : DEFAULT_POLYGON_RPCS;
		this.states = urls.map((url) => ({
			url,
			lastStart: 0,
			cooldownUntil: 0,
			active: 0,
			okCount: 0,
			errCount: 0,
		}));
		this.cacheDir = opts.cacheDir ?? null;
		this.minSpacingMs = opts.minSpacingMs ?? 150;
		this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? 2);
		this.cooldownMs = opts.cooldownMs ?? 15_000;
		this.maxRetries = Math.max(0, opts.maxRetries ?? 5);
		this.timeoutMs = opts.timeoutMs ?? 12_000;
		this.fetchImpl = opts.fetchImpl ?? fetch;
		this.sleepFn = opts.sleepFn ?? sleep;
		this.nowFn = opts.nowFn ?? Date.now;
	}

	stats() {
		return this.states.map((s) => ({
			url: s.url,
			okCount: s.okCount,
			errCount: s.errCount,
		}));
	}

	async call<T>(method: string, params: unknown[]): Promise<T> {
		if (!ALLOWED_RPC_METHODS.has(method))
			throw new Error(`RPC method not allowlisted (read-only): ${method}`);
		let lastErr: unknown;
		for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
			const ep = await this.pick();
			ep.active += 1;
			try {
				const now = this.nowFn();
				const wait = Math.max(0, ep.lastStart + this.minSpacingMs - now);
				ep.lastStart = now + wait;
				if (wait > 0) await this.sleepFn(wait);
				const res = await this.fetchImpl(ep.url, {
					method: "POST",
					signal: AbortSignal.timeout(this.timeoutMs),
					headers: {
						"content-type": "application/json",
						accept: "application/json",
						"user-agent": "poly-quant-research/1.0",
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
				});
				if (!res.ok) {
					ep.errCount += 1;
					ep.cooldownUntil = this.nowFn() + this.cooldownMs;
					await res.body?.cancel().catch(() => {});
					lastErr = new Error(`HTTP ${res.status} from ${ep.url}`);
					continue;
				}
				const json = (await res.json()) as {
					result?: T;
					error?: { code?: number; message?: string };
				};
				if (json.error) {
					ep.errCount += 1;
					ep.cooldownUntil = this.nowFn() + this.cooldownMs;
					lastErr = new Error(
						`RPC error ${json.error.code ?? "?"}: ${json.error.message ?? ""}`,
					);
					continue;
				}
				ep.okCount += 1;
				return json.result as T;
			} catch (err) {
				ep.errCount += 1;
				ep.cooldownUntil = this.nowFn() + this.cooldownMs;
				lastErr = err;
				if (attempt < this.maxRetries)
					await this.sleepFn(Math.min(5_000, 300 * 2 ** attempt));
			} finally {
				ep.active -= 1;
			}
		}
		throw lastErr instanceof Error
			? lastErr
			: new Error(`Polygon RPC failed: ${method}`);
	}

	private async pick(): Promise<EpState> {
		for (let t = 0; t < 20; t++) {
			const now = this.nowFn();
			const n = this.states.length;
			for (let pass = 0; pass < 2; pass++) {
				for (let i = 0; i < n; i++) {
					const idx = (this.cursor + i) % n;
					const s = this.states[idx] as EpState;
					if (
						(pass === 1 || s.cooldownUntil <= now) &&
						s.active < this.maxConcurrent
					) {
						this.cursor = (idx + 1) % n;
						return s;
					}
				}
			}
			await this.sleepFn(50);
		}
		return this.states[0] as EpState;
	}

	async getReceiptCached(txHashRaw: string): Promise<RpcReceipt | null> {
		const txHash = lc(txHashRaw);
		if (!/^0x[0-9a-f]{64}$/.test(txHash)) return null;
		const file = this.cacheDir
			? join(this.cacheDir, "polygon-receipts", `${txHash}.json`)
			: null;
		if (file && existsSync(file)) {
			try {
				return JSON.parse(readFileSync(file, "utf8")) as RpcReceipt;
			} catch {}
		}
		const rec = await this.call<RpcReceipt | null>(
			"eth_getTransactionReceipt",
			[txHash],
		);
		if (rec && file) {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, JSON.stringify(rec));
		}
		return rec;
	}

	async getLogsChunked(p: {
		address: string | string[];
		topics: Array<string | string[] | null>;
		fromBlock: number;
		toBlock: number;
		chunkSize?: number;
	}): Promise<RpcLog[]> {
		const chunk = Math.min(
			1_000,
			Math.max(1, Math.floor(p.chunkSize ?? 1_000)),
		);
		const out: RpcLog[] = [];
		for (let start = p.fromBlock; start <= p.toBlock; start += chunk) {
			const end = Math.min(p.toBlock, start + chunk - 1);
			const batch = await this.call<RpcLog[]>("eth_getLogs", [
				{
					address: p.address,
					topics: p.topics,
					fromBlock: `0x${start.toString(16)}`,
					toBlock: `0x${end.toString(16)}`,
				},
			]);
			if (Array.isArray(batch)) out.push(...batch);
		}
		return out;
	}
}

export interface EventTokenMeta {
	cid: string;
	outcomeIdx: number;
	resolvedPayout: number | null;
	closed: boolean;
	inactivePlaceholder?: boolean;
}
export interface FullEventClosure {
	eventKey: string;
	eventSlug: string;
	eventTitle: string;
	category: string;
	isNegRisk: boolean;
	totalConditionsInEvent: number;
	conditionsQueried: number;
	activityTruncated: boolean;
	conversionReceiptsTotal: number;
	conversionReceiptsDecoded: number;
	conversionReceiptsComplete: boolean;
	dataApiConvRows: number;
	tradeBuyUsdc: number;
	tradeSellUsdc: number;
	splitUsdc: number;
	mergeUsdc: number;
	dataApiConvUsdc: number;
	onChainConvCollateralUsdc: number;
	convUsdcDiff: number;
	redeemUsdc: number;
	openMtmUsd: number;
	recordedEntryFeesUsd: number;
	cashflowGrossFeesUsd: number;
	cashflowNetRecordedFeesUsd: number;
	rawPositionsTotalPnlUsd: number;
	trap12PhantomInflationUsd: number;
	beforeConvMaxShareErr: number;
	beforeConvMinShareBal: number;
	afterConvMaxShareErr: number;
	afterConvMinShareBal: number;
	shareConservationClosed: boolean;
	status: "CLOSED" | "INCOMPLETE_DATA" | "UNPROVEN";
}

/** Reconcile full-event cashflows and token-level share inventory before vs after conversion replay. */
export function reconcileFullEventWithOnChainConversions(args: {
	eventKey: string;
	eventSlug: string;
	eventTitle: string;
	category: string;
	isNegRisk: boolean;
	totalConditionsInEvent: number;
	conditionsQueried: number;
	positions: readonly SlimPos[];
	tokenMetaByTokenId: ReadonlyMap<string, EventTokenMeta>;
	tokensByCid: ReadonlyMap<string, readonly string[]>;
	activityRows: readonly ActivityRowLike[];
	activityTruncated: boolean;
	dataApiConvRows: readonly ActivityRowLike[];
	onChainConversions: readonly DecodedConversion[];
	conversionReceiptsTotal: number;
	conversionReceiptsDecoded: number;
	conversionReceiptsComplete: boolean;
}): FullEventClosure {
	let buy = 0;
	let sell = 0;
	let spl = 0;
	let mrg = 0;
	let rdm = 0;
	let mtm = 0;
	let fees = 0;
	const baseBal = new Map<string, number>();
	const convD = new Map<string, number>();
	const bump = (m: Map<string, number>, tid: string, d: number) => {
		if (tid && Number.isFinite(d) && d !== 0) m.set(tid, (m.get(tid) ?? 0) + d);
	};
	// Do NOT dedup TRADE rows: Data API v2 omits log_index and emits identical-shape partial fills in one tx.
	for (const r of args.activityRows) {
		const t = String(r.type ?? "").toUpperCase();
		if (t === "CONVERSION") continue;
		const sz = num(r.size);
		const u = num(r.usdc_size);
		const tid = String(r.token_id ?? "");
		const cid = lc(r.condition_id);
		if (t === "TRADE") {
			const sd = String(r.side ?? "").toUpperCase();
			const amt = u > 0 ? u : sz * num(r.price);
			if (sd === "BUY") {
				buy += amt;
				bump(baseBal, tid, sz);
			} else if (sd === "SELL") {
				sell += amt;
				bump(baseBal, tid, -sz);
			}
		} else if (t === "SPLIT" || t === "MERGE") {
			const amt = sz > 0 ? sz : u;
			if (t === "SPLIT") spl += amt;
			else mrg += amt;
			for (const tId of args.tokensByCid.get(cid) ?? [])
				bump(baseBal, tId, t === "SPLIT" ? amt : -amt);
		} else if (t === "REDEEM") {
			const pay =
				r.usdc_size !== undefined && r.usdc_size !== null
					? u
					: (args.tokenMetaByTokenId.get(tid)?.resolvedPayout ?? 0) * sz;
			rdm += pay;
			if (tid) bump(baseBal, tid, -sz);
			else {
				const cT = args.tokensByCid.get(cid) ?? [];
				const win = cT.find(
					(tId) => args.tokenMetaByTokenId.get(tId)?.resolvedPayout === 1,
				);
				if (win) bump(baseBal, win, -pay);
				else if (sz > 0)
					for (const tId of cT)
						if ((args.tokenMetaByTokenId.get(tId)?.resolvedPayout ?? 0) > 0)
							bump(baseBal, tId, -pay);
			}
		}
	}
	const daC = args.dataApiConvRows.reduce((s, r) => s + num(r.usdc_size), 0);
	let ocC = 0;
	for (const c of args.onChainConversions) {
		ocC += c.onChainCollateralUsdc;
		for (const f of c.tokensOut) bump(convD, f.tokenId, -f.shares);
		for (const f of c.tokensIn) bump(convD, f.tokenId, f.shares);
	}
	const posByTid = new Map<string, SlimPos>();
	let rawP = 0;
	for (const p of args.positions) {
		posByTid.set(p.tid, p);
		rawP += p.tp;
		fees += p.fees;
		if (p.status === "OPEN" || p.status === "REDEEMABLE")
			mtm += p.curSz >= 0 && p.curPx > 0 ? p.curSz * p.curPx : p.curVal;
	}
	const allTids = new Set<string>([
		...baseBal.keys(),
		...convD.keys(),
		...posByTid.keys(),
	]);
	const check = (inc: boolean) => {
		let maxErr = 0;
		let minBal = 0;
		for (const tid of allTids) {
			const bal = (baseBal.get(tid) ?? 0) + (inc ? (convD.get(tid) ?? 0) : 0);
			if (bal < minBal) minBal = bal;
			const p = posByTid.get(tid);
			const meta = args.tokenMetaByTokenId.get(tid);
			const exp =
				p && (p.status === "OPEN" || p.status === "REDEEMABLE")
					? p.curSz
					: (meta?.closed && meta.resolvedPayout === 0) ||
							(!p && meta?.inactivePlaceholder)
						? Math.max(0, bal)
						: 0;
			const err = Math.abs(bal - exp);
			if (err > maxErr) maxErr = err;
		}
		return { maxErr: r4(maxErr), minBal: r4(minBal) };
	};
	const bef = check(false);
	const aft = check(true);
	const scOk = aft.maxErr <= 0.05 && aft.minBal >= -0.05;
	const cfG = sell - buy - spl + mrg + ocC + rdm + mtm;
	const cfN = cfG - fees;
	const ph = rawP - cfN;
	const complete =
		!args.activityTruncated &&
		args.conditionsQueried >= args.totalConditionsInEvent &&
		args.conversionReceiptsComplete;
	return {
		eventKey: args.eventKey,
		eventSlug: args.eventSlug,
		eventTitle: args.eventTitle.slice(0, 90),
		category: args.category,
		isNegRisk: args.isNegRisk,
		totalConditionsInEvent: args.totalConditionsInEvent,
		conditionsQueried: args.conditionsQueried,
		activityTruncated: args.activityTruncated,
		conversionReceiptsTotal: args.conversionReceiptsTotal,
		conversionReceiptsDecoded: args.conversionReceiptsDecoded,
		conversionReceiptsComplete: args.conversionReceiptsComplete,
		dataApiConvRows: args.dataApiConvRows.length,
		tradeBuyUsdc: r2(buy),
		tradeSellUsdc: r2(sell),
		splitUsdc: r2(spl),
		mergeUsdc: r2(mrg),
		dataApiConvUsdc: r2(daC),
		onChainConvCollateralUsdc: r2(ocC),
		convUsdcDiff: r2(ocC - daC),
		redeemUsdc: r2(rdm),
		openMtmUsd: r2(mtm),
		recordedEntryFeesUsd: r2(fees),
		cashflowGrossFeesUsd: r2(cfG),
		cashflowNetRecordedFeesUsd: r2(cfN),
		rawPositionsTotalPnlUsd: r2(rawP),
		trap12PhantomInflationUsd: r2(ph),
		beforeConvMaxShareErr: bef.maxErr,
		beforeConvMinShareBal: bef.minBal,
		afterConvMaxShareErr: aft.maxErr,
		afterConvMinShareBal: aft.minBal,
		shareConservationClosed: scOk,
		status: !complete ? "INCOMPLETE_DATA" : scOk ? "CLOSED" : "UNPROVEN",
	};
}

export function computeWalletClosureVerdict(args: {
	curve: MinimalCurve;
	sumRawPositionsUsd: number;
	fullBookTruncated: boolean;
	events: readonly FullEventClosure[];
}) {
	const nr = args.events.filter((e) => e.isNegRisk);
	const ctrls = args.events.filter(
		(e) =>
			!e.isNegRisk &&
			e.totalConditionsInEvent === 1 &&
			e.onChainConvCollateralUsdc === 0 &&
			e.conversionReceiptsTotal === 0,
	);
	const nrComp = nr.filter((e) => e.status !== "INCOMPLETE_DATA");
	const nrOk = nr.filter((e) => e.status === "CLOSED");
	const nrBad = nrComp.filter((e) => e.status === "UNPROVEN");
	const sumRaw = nrOk.reduce((s, e) => s + e.rawPositionsTotalPnlUsd, 0);
	const sumTrue = nrOk.reduce((s, e) => s + e.cashflowNetRecordedFeesUsd, 0);
	const sumPh = nrOk.reduce((s, e) => s + e.trap12PhantomInflationUsd, 0);
	const denom = Math.max(1, Math.abs(args.curve.positionPnl));
	const rawD = args.sumRawPositionsUsd - args.curve.positionPnl;
	const exC = args.curve.positionPnl - args.curve.realizedComboPnl;
	const exD = args.sumRawPositionsUsd - exC;
	const adjP = args.sumRawPositionsUsd - sumPh;
	const resU = adjP - args.curve.positionPnl;
	const resP = (resU / denom) * 100;
	const evV: "CLOSED" | "UNPROVEN" | "INCOMPLETE_DATA" =
		nrComp.length === 0
			? "INCOMPLETE_DATA"
			: nrBad.length > 0
				? "UNPROVEN"
				: "CLOSED";
	const wV: "CLOSED" | "UNPROVEN" | "INCOMPLETE_DATA" = args.fullBookTruncated
		? "INCOMPLETE_DATA"
		: Math.abs(resP) <= 5
			? "CLOSED"
			: evV === "UNPROVEN"
				? "UNPROVEN"
				: "INCOMPLETE_DATA";
	const ovV: "CLOSED" | "UNPROVEN" | "INCOMPLETE_DATA" =
		wV === "CLOSED" && evV === "CLOSED"
			? "CLOSED"
			: evV === "UNPROVEN"
				? "UNPROVEN"
				: "INCOMPLETE_DATA";
	return {
		eventLevelVerdict: evV,
		walletLevelVerdict: wV,
		overallVerdict: ovV,
		negRiskAudited: nr.length,
		negRiskClosed: nrOk.length,
		controlsAudited: ctrls.length,
		controlsMaxAbsGapUsd:
			ctrls.length > 0
				? r2(
						Math.max(
							...ctrls.map((e) => Math.abs(e.trap12PhantomInflationUsd)),
						),
					)
				: null,
		sumRawNegRiskPnlUsd: r2(sumRaw),
		sumTrueNegRiskCashflowUsd: r2(sumTrue),
		sumPhantomInflationUsd: r2(sumPh),
		meanPhantomPerEventUsd: nrOk.length > 0 ? r2(sumPh / nrOk.length) : 0,
		beforeConvMaxShareErr:
			nrComp.length > 0
				? r4(Math.max(...nrComp.map((e) => e.beforeConvMaxShareErr)))
				: 0,
		afterConvMaxShareErr:
			nrComp.length > 0
				? r4(Math.max(...nrComp.map((e) => e.afterConvMaxShareErr)))
				: 0,
		rawDriftUsd: r2(rawD),
		rawDriftPct: r2((rawD / denom) * 100),
		exComboRawDriftUsd: r2(exD),
		exComboRawDriftPct: r2((exD / Math.max(1, Math.abs(exC))) * 100),
		adjustedWalletPnlUsd: r2(adjP),
		residualDriftAfterAuditedUsd: r2(resU),
		residualDriftAfterAuditedPct: r2(resP),
		driftClosedSharePct:
			Math.abs(rawD) > 1 ? r2(((rawD - resU) / rawD) * 100) : 100,
	};
}

interface PaginatedV2<T> {
	data?: T[];
	pagination?: { next_cursor?: string | null };
	next_cursor?: string | null;
}
type GlobalAct = ActivityRowLike;
interface GammaEvExt extends GammaEventLike {
	negRiskMarketID?: string;
}
const getCur = <T>(res: PaginatedV2<T> | null | undefined) => {
	const c = res?.pagination?.next_cursor ?? res?.next_cursor;
	return typeof c === "string" && c.trim() ? c.trim() : null;
};
const PRI: Record<string, number> = { REDEEMABLE: 3, OPEN: 2, CLOSED: 1 };

function toSlim(r: Record<string, unknown>): SlimPos | null {
	const tid = String(r.token_id ?? "");
	const cid = lc(r.condition_id);
	if (!tid || !cid) return null;
	const rawSt = String(r.status ?? "").toUpperCase();
	const status: SlimPos["status"] =
		rawSt === "REDEEMABLE" || r.redeemable === true
			? "REDEEMABLE"
			: rawSt === "OPEN"
				? "OPEN"
				: "CLOSED";
	const curSz = num(r.current_size);
	const curPx = num(r.current_price);
	const rp = num(r.realized_pnl);
	const up = num(r.unrealized_pnl);
	return {
		tid,
		cid,
		eid: String(r.event_id ?? r.event_slug ?? cid),
		slug: String(r.event_slug ?? r.slug ?? ""),
		title: String(r.title ?? ""),
		evTitle: String(r.event_title ?? r.title ?? ""),
		status,
		nr: Boolean(r.negative_risk),
		outcomeIdx: num(r.outcome_index),
		curSz,
		curPx,
		curVal: r.current_value != null ? num(r.current_value) : curSz * curPx,
		rp,
		tp: r.total_pnl != null ? num(r.total_pnl) : rp + up,
		fees: num(r.entry_fees_usdc),
	};
}

async function fetchPosWalk(
	wallet: string,
	status: "OPEN" | "REDEEMABLE" | "CLOSED",
	sortDir: "DESC" | "ASC",
	maxPages: number,
	cacheDir: string,
) {
	const rows: SlimPos[] = [];
	let cursor: string | null = null;
	let pages = 0;
	let truncated = false;
	const seen = new Set<string>();
	let lastRp =
		sortDir === "DESC" ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
	while (pages < maxPages) {
		const params = new URLSearchParams({ user: wallet, status, limit: "1000" });
		if (status === "CLOSED") {
			params.set("sort_by", "REALIZED_PNL");
			params.set("sort_direction", sortDir);
		}
		if (cursor) params.set("cursor", cursor);
		const res = await cachedFetchJson<PaginatedV2<Record<string, unknown>>>(
			`https://data-api.polymarket.com/v2/positions?${params}`,
			{
				namespace: `pos_${wallet.slice(0, 10)}_${status}_${sortDir}`,
				ttlMs: 3_600_000,
				maxRetries: 4,
				cacheDir,
			},
		);
		const batch = Array.isArray(res?.data) ? res.data : [];
		for (const raw of batch) {
			const s = toSlim(raw);
			if (s) {
				rows.push(s);
				lastRp = s.rp;
			}
		}
		pages += 1;
		const nxt = getCur(res);
		if (!nxt || batch.length === 0) break;
		if (seen.has(nxt)) {
			truncated = true;
			break;
		}
		seen.add(nxt);
		cursor = nxt;
		if (pages === maxPages) truncated = true;
	}
	return { rows, truncated, lastRp };
}

async function fetchFullBook(
	wallet: string,
	maxClosed: number,
	cacheDir: string,
) {
	const open = await fetchPosWalk(
		wallet,
		"OPEN",
		"DESC",
		Math.min(100, Math.max(15, Math.floor(maxClosed / 2))),
		cacheDir,
	);
	const desc = await fetchPosWalk(
		wallet,
		"CLOSED",
		"DESC",
		maxClosed,
		cacheDir,
	);
	let ascRows: SlimPos[] = [];
	let closedTruncated = desc.truncated;
	let closedOverlapped = !desc.truncated;
	if (desc.truncated) {
		const dSet = new Set(desc.rows.map((r) => r.tid));
		const asc = await fetchPosWalk(
			wallet,
			"CLOSED",
			"ASC",
			maxClosed,
			cacheDir,
		);
		ascRows = asc.rows;
		closedOverlapped =
			asc.rows.some((r) => dSet.has(r.tid)) || desc.lastRp <= asc.lastRp;
		closedTruncated = !closedOverlapped && (desc.truncated || asc.truncated);
	}
	const red =
		!open.truncated && open.rows.some((r) => r.status === "REDEEMABLE")
			? { rows: [] as SlimPos[], truncated: false }
			: await fetchPosWalk(wallet, "REDEEMABLE", "DESC", 40, cacheDir);
	const byTid = new Map<string, SlimPos>();
	for (const r of [...open.rows, ...desc.rows, ...ascRows, ...red.rows]) {
		const ex = byTid.get(r.tid);
		if (!ex || (PRI[r.status] ?? 0) > (PRI[ex.status] ?? 0))
			byTid.set(r.tid, r);
	}
	const deduped = [...byTid.values()];
	return {
		deduped,
		sumTotalPnl: r2(deduped.reduce((s, r) => s + r.tp, 0)),
		truncated: open.truncated || closedTruncated || red.truncated,
		openTruncated: open.truncated,
		closedTruncated,
		closedOverlapped,
		redeemableTruncated: red.truncated,
	};
}

async function fetchAct(
	wallet: string,
	maxPages: number,
	cacheDir: string,
	opts: { condition?: string; eventId?: string; type?: string },
) {
	const rows: GlobalAct[] = [];
	let cursor: string | null = null;
	let pages = 0;
	let truncated = false;
	const seen = new Set<string>();
	while (pages < maxPages) {
		const params = new URLSearchParams({ user: wallet, limit: "500" });
		if (opts.condition) params.set("condition", opts.condition);
		if (opts.eventId) params.set("event_id", opts.eventId);
		if (opts.type) params.set("type", opts.type);
		if (cursor) params.set("cursor", cursor);
		const res = await cachedFetchJson<PaginatedV2<GlobalAct>>(
			`https://data-api.polymarket.com/v2/activity?${params}`,
			{
				namespace: `act_${wallet.slice(0, 10)}${opts.eventId ? "_ev" : ""}${opts.type ? `_${opts.type}` : ""}`,
				ttlMs: 3_600_000,
				maxRetries: 4,
				cacheDir,
			},
		);
		const batch = Array.isArray(res?.data) ? res.data : [];
		rows.push(...batch);
		pages += 1;
		const nxt = getCur(res);
		if (!nxt || batch.length === 0) break;
		if (seen.has(nxt)) {
			truncated = true;
			break;
		}
		seen.add(nxt);
		cursor = nxt;
		if (pages === maxPages) truncated = true;
	}
	return { rows, truncated };
}

async function fetchGammaEv(
	slug: string,
	cacheDir: string,
): Promise<GammaEvExt | null> {
	if (!slug) return null;
	try {
		const res = await cachedFetchJson<GammaEvExt[] | GammaEvExt>(
			`https://gamma-api.polymarket.com/events?slug=${encodeURIComponent(slug)}`,
			{ namespace: "gamma_ev_slug", ttlMs: 3_600_000, maxRetries: 3, cacheDir },
		);
		return Array.isArray(res) ? (res[0] ?? null) : (res ?? null);
	} catch (err) {
		logNon404(`gamma ${slug}`, err);
		return null;
	}
}

function emitRes(data: unknown) {
	const dest = process.env.POLY_RESEARCH_RESULT_FILE;
	if (!dest) return;
	const raw = JSON.stringify(data);
	if (Buffer.byteLength(raw, "utf8") <= 240_000) {
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, raw);
	}
}

async function runCloseResidual(a: {
	wallet: string;
	maxClosedPages: number;
	maxConvPages: number;
	maxEvents: number;
	maxCondsPerEvent: number;
	maxPagesPerCond: number;
	maxReceipts: number;
	maxReceiptsPerEvent: number;
	cacheDir: string;
	outPath: string;
	rpcUrls: readonly string[];
}) {
	const wallet = lc(a.wallet);
	const rpc = new PolygonRpcPool({
		urls: a.rpcUrls,
		cacheDir: a.cacheDir,
		minSpacingMs: 120,
		maxConcurrent: 2,
	});
	console.log(
		`[trap12-polygon] wallet=${wallet} maxClosed=${a.maxClosedPages} maxConv=${a.maxConvPages} maxEvents=${a.maxEvents} maxReceipts=${a.maxReceipts}`,
	);
	const pnlRes = await cachedFetchJson<{
		data?: { points?: UserPnlPointLike[] };
	}>(
		`https://data-api.polymarket.com/v2/user-pnl?user=${wallet}&interval=all&fidelity=1d`,
		{
			namespace: "user_pnl",
			ttlMs: 3_600_000,
			maxRetries: 4,
			cacheDir: a.cacheDir,
		},
	);
	const curve = summarizeCurve(pnlRes?.data?.points ?? []);
	const book = await fetchFullBook(wallet, a.maxClosedPages, a.cacheDir);
	const convGlobal = await fetchAct(wallet, a.maxConvPages, a.cacheDir, {
		type: "CONVERSION",
	});
	const splitProbe = await fetchAct(wallet, 4, a.cacheDir, { type: "SPLIT" });

	const convBySlug = new Map<string, GlobalAct[]>();
	const convByMkt = new Map<string, GlobalAct[]>();
	const txSet = new Set<string>();
	let v1ZeroUsdc = 0;
	let v1NonZeroUsdc = 0;
	let v2ZeroUsdc = 0;
	let v2NonZeroUsdc = 0;
	for (const r of convGlobal.rows) {
		const slug = String(r.event_slug ?? r.slug ?? "").trim();
		const cid = lc(r.condition_id);
		const tx = lc(r.transaction_hash);
		const isV2 = cid.length > 0 && cid.length < 66;
		const nz = num(r.usdc_size) > 0;
		if (isV2) {
			if (nz) v2NonZeroUsdc += 1;
			else v2ZeroUsdc += 1;
		} else if (nz) v1NonZeroUsdc += 1;
		else v1ZeroUsdc += 1;
		if (tx) txSet.add(tx);
		if (slug) convBySlug.set(slug, [...(convBySlug.get(slug) ?? []), r]);
		if (cid) convByMkt.set(cid, [...(convByMkt.get(cid) ?? []), r]);
	}

	const evMap = new Map<
		string,
		{
			key: string;
			slug: string;
			title: string;
			isNr: boolean;
			rawPnl: number;
			cids: Set<string>;
			rows: SlimPos[];
		}
	>();
	for (const p of book.deduped) {
		const key = p.slug || p.eid;
		const g = evMap.get(key) ?? {
			key,
			slug: p.slug,
			title: p.evTitle,
			isNr: p.nr,
			rawPnl: 0,
			cids: new Set<string>(),
			rows: [],
		};
		g.rawPnl += p.tp;
		g.cids.add(p.cid);
		g.rows.push(p);
		evMap.set(key, g);
	}
	const allEvs = [...evMap.values()];
	const convCands = allEvs
		.filter((e) => {
			const cr = convBySlug.get(e.slug) ?? [];
			const uniq = new Set(
				cr.map((r) => lc(r.transaction_hash)).filter(Boolean),
			).size;
			return (
				e.isNr &&
				cr.length > 0 &&
				e.cids.size <= a.maxCondsPerEvent &&
				uniq <= a.maxReceiptsPerEvent
			);
		})
		.sort((x, y) => Math.abs(y.rawPnl) - Math.abs(x.rawPnl));
	const settledNr = convCands.filter((e) =>
		e.rows.every((r) => r.status !== "OPEN"),
	);
	const openNr = convCands.filter((e) =>
		e.rows.some((r) => r.status === "OPEN"),
	);
	const pickedNr = [
		...settledNr.slice(0, Math.ceil(a.maxEvents * 0.6)),
		...openNr,
	]
		.filter((e, i, arr) => arr.indexOf(e) === i)
		.slice(0, a.maxEvents);
	const controls = allEvs
		.filter(
			(e) =>
				!e.isNr &&
				e.cids.size === 1 &&
				(convBySlug.get(e.slug) ?? []).length === 0 &&
				e.rows.every((r) => r.status !== "OPEN"),
		)
		.sort((x, y) => Math.abs(y.rawPnl) - Math.abs(x.rawPnl))
		.slice(0, 3);

	const decCache = new Map<string, DecodedConversionReceipt>();
	let receiptFailures = 0;
	let receiptsFetched = 0;
	const getDec = async (
		tx: string,
	): Promise<DecodedConversionReceipt | null> => {
		const norm = lc(tx);
		if (decCache.has(norm)) return decCache.get(norm) ?? null;
		if (receiptsFetched >= a.maxReceipts) return null;
		receiptsFetched += 1;
		try {
			const dec = decodeConversionReceipt(
				await rpc.getReceiptCached(norm),
				wallet,
			);
			decCache.set(norm, dec);
			if (!dec.statusOk) receiptFailures += 1;
			return dec;
		} catch (err) {
			receiptFailures += 1;
			logNon404(`receipt ${norm.slice(0, 12)}`, err);
			return null;
		}
	};

	const perEvApiByTxId = new Map<string, number>();
	const eventClosures: FullEventClosure[] = [];
	for (const ev of [...pickedNr, ...controls]) {
		const gamma = await fetchGammaEv(ev.slug, a.cacheDir);
		const nrMktId = lc(gamma?.negRiskMarketID);
		const tokensByCid = new Map<string, string[]>();
		const tokenMeta = new Map<string, EventTokenMeta>();
		const cidSet = new Set<string>(ev.cids);
		for (const m of gamma?.markets ?? []) {
			const cid = lc(m.conditionId);
			if (!cid) continue;
			cidSet.add(cid);
			const tids = parseJsonArray<string>(m.clobTokenIds).map(String);
			const prices = parseJsonArray<string | number>(m.outcomePrices).map(
				Number,
			);
			if (tids.length > 0) tokensByCid.set(cid, tids);
			for (let oi = 0; oi < tids.length; oi++) {
				const pr = prices[oi];
				tokenMeta.set(tids[oi] as string, {
					cid,
					outcomeIdx: oi,
					resolvedPayout:
						m.closed && pr !== undefined && Number.isFinite(pr) ? pr : null,
					closed: Boolean(m.closed),
					inactivePlaceholder: m.active === false && !m.closed,
				});
			}
		}
		for (const p of ev.rows) {
			const ex = tokensByCid.get(p.cid) ?? [];
			if (!ex.includes(p.tid)) ex.push(p.tid);
			tokensByCid.set(p.cid, ex);
			if (!tokenMeta.has(p.tid))
				tokenMeta.set(p.tid, {
					cid: p.cid,
					outcomeIdx: p.outcomeIdx,
					resolvedPayout: null,
					closed: p.status !== "OPEN",
				});
		}
		let evConvRows: GlobalAct[] = [];
		let evConvTrunc = false;
		if (ev.isNr) {
			const fallback = () => {
				const cMap = new Map<string, GlobalAct>();
				for (const r of [
					...(convBySlug.get(ev.slug) ?? []),
					...(nrMktId ? (convByMkt.get(nrMktId) ?? []) : []),
				]) {
					cMap.set(
						`${r.transaction_hash ?? ""}:${r.condition_id ?? ""}:${r.size ?? ""}:${r.timestamp ?? ""}`,
						r,
					);
				}
				return [...cMap.values()];
			};
			if (gamma?.id != null) {
				try {
					const ec = await fetchAct(wallet, 20, a.cacheDir, {
						eventId: String(gamma.id),
						type: "CONVERSION",
					});
					const fb = fallback();
					if (ec.rows.length > 0 || fb.length === 0) {
						evConvRows = ec.rows;
						evConvTrunc = ec.truncated;
					} else {
						evConvRows = fb;
						evConvTrunc = convGlobal.truncated;
					}
				} catch (err) {
					logNon404(`conv ev ${gamma.id}`, err);
					evConvRows = fallback();
					evConvTrunc = convGlobal.truncated;
				}
			} else {
				evConvRows = fallback();
				evConvTrunc = convGlobal.truncated;
			}
		}
		const evPairSum = new Map<string, number>();
		for (const r of evConvRows) {
			const tx = lc(r.transaction_hash);
			const cid = lc(r.condition_id);
			if (tx && cid) {
				const pk = `${tx}:${cid}`;
				evPairSum.set(pk, (evPairSum.get(pk) ?? 0) + num(r.usdc_size));
			}
		}
		for (const [pk, v] of evPairSum) perEvApiByTxId.set(pk, v);
		const evTxs = [
			...new Set(evConvRows.map((r) => lc(r.transaction_hash)).filter(Boolean)),
		];
		const evIds = new Set<string>(
			evConvRows.map((r) => lc(r.condition_id)).filter(Boolean),
		);
		if (nrMktId) evIds.add(nrMktId);

		const onChainConvs: DecodedConversion[] = [];
		let decCnt = 0;
		for (const tx of evTxs) {
			const dec = await getDec(tx);
			if (dec?.statusOk) {
				decCnt += 1;
				for (const c of dec.conversions)
					if (
						evIds.size === 0 ||
						evIds.has(c.marketOrEventId) ||
						evIds.has(c.marketOrEventIdPadded)
					)
						onChainConvs.push(c);
			}
		}
		const cidsToQ = [...cidSet].slice(0, a.maxCondsPerEvent);
		const actRows: GlobalAct[] = [];
		let actTrunc = cidsToQ.length < cidSet.size;
		for (const cid of cidsToQ) {
			try {
				const res = await fetchAct(wallet, a.maxPagesPerCond, a.cacheDir, {
					condition: cid,
				});
				actRows.push(...res.rows);
				if (res.truncated) actTrunc = true;
			} catch (err) {
				actTrunc = true;
				logNon404(`act ${cid.slice(0, 12)}`, err);
			}
		}
		eventClosures.push(
			reconcileFullEventWithOnChainConversions({
				eventKey: ev.key,
				eventSlug: ev.slug,
				eventTitle: ev.title,
				category: classifyTag(`${ev.title} ${ev.slug}`),
				isNegRisk: ev.isNr,
				totalConditionsInEvent: cidSet.size,
				conditionsQueried: cidsToQ.length,
				positions: ev.rows,
				tokenMetaByTokenId: tokenMeta,
				tokensByCid,
				activityRows: actRows,
				activityTruncated: actTrunc,
				dataApiConvRows: evConvRows,
				onChainConversions: onChainConvs,
				conversionReceiptsTotal: evTxs.length,
				conversionReceiptsDecoded: decCnt,
				conversionReceiptsComplete: !evConvTrunc && decCnt === evTxs.length,
			}),
		);
	}

	const pickStratum = (pred: (r: GlobalAct) => boolean, cap: number) => {
		const out: string[] = [];
		const seen = new Set<string>();
		for (const r of convGlobal.rows) {
			const tx = lc(r.transaction_hash);
			if (!tx || seen.has(tx) || decCache.has(tx)) continue;
			if (pred(r)) {
				seen.add(tx);
				out.push(tx);
				if (out.length >= cap) break;
			}
		}
		return out;
	};
	const rem = Math.max(0, a.maxReceipts - receiptsFetched);
	const per = Math.floor(rem / 3);
	for (const tx of [
		...pickStratum(
			(r) => lc(r.condition_id).length === 66 && num(r.usdc_size) > 0,
			per,
		),
		...pickStratum(
			(r) => lc(r.condition_id).length === 66 && num(r.usdc_size) === 0,
			per,
		),
		...pickStratum((r) => lc(r.condition_id).length < 66, rem - 2 * per),
	]) {
		await getDec(tx);
	}

	const globalByTxId = new Map<string, number>();
	for (const r of convGlobal.rows) {
		const tx = lc(r.transaction_hash);
		const cid = lc(r.condition_id);
		if (tx && cid) {
			const pk = `${tx}:${cid}`;
			globalByTxId.set(pk, (globalByTxId.get(pk) ?? 0) + num(r.usdc_size));
		}
	}
	const apiByTxId = new Map(globalByTxId);
	for (const [pk, v] of perEvApiByTxId)
		if (!apiByTxId.has(pk)) apiByTxId.set(pk, v);
	const matchedKeys = new Set<string>();
	let convEvents = 0;
	let v1Direct = 0;
	let v1Wrapper = 0;
	let v1Other = 0;
	let v2Cnt = 0;
	let k1Cnt = 0;
	let kGe2Cnt = 0;
	let multiMerge = 0;
	let maxColErr = 0;
	let ercPass = 0;
	let onChainTotal = 0;
	let apiMatchedTotal = 0;
	const unknownWrappers = new Set<string>();
	for (const d of decCache.values()) {
		if (!d.statusOk) continue;
		if (d.siblingMergeCount > 0) multiMerge += 1;
		for (const uw of d.unknownWrapperEmitters) unknownWrappers.add(uw);
		for (const c of d.conversions) {
			convEvents += 1;
			if (c.protocol === "ctf_direct") v1Direct += 1;
			else if (c.protocol === "ctf_pusd_wrapper") v1Wrapper += 1;
			else if (c.protocol === "ctf_other_wrapper") v1Other += 1;
			else v2Cnt += 1;
			if (c.kConverted <= 1) k1Cnt += 1;
			else kGe2Cnt += 1;
			maxColErr = Math.max(
				maxColErr,
				Math.abs(c.onChainCollateralUsdc - c.formulaCollateralUsdc),
			);
			if (c.erc1155InvariantOk) ercPass += 1;
			const k1 = `${d.txHash}:${c.marketOrEventId}`;
			const k2 = `${d.txHash}:${c.marketOrEventIdPadded}`;
			const mk = apiByTxId.has(k1) ? k1 : apiByTxId.has(k2) ? k2 : null;
			if (mk) {
				if (!matchedKeys.has(mk)) {
					matchedKeys.add(mk);
					apiMatchedTotal += apiByTxId.get(mk) ?? 0;
				}
				onChainTotal += c.onChainCollateralUsdc;
			}
		}
	}

	const verdict = computeWalletClosureVerdict({
		curve,
		sumRawPositionsUsd: book.sumTotalPnl,
		fullBookTruncated: book.truncated,
		events: eventClosures,
	});
	const report = {
		generatedAt: new Date().toISOString(),
		mode: "close-residual",
		wallet,
		curve: {
			positionPnl: curve.positionPnl,
			realizedPnl: curve.realizedPnl,
			realizedComboPnl: curve.realizedComboPnl,
			unrealizedPnl: curve.unrealizedPnl,
			feesPaid: curve.feesPaid,
			walletIncome: curve.walletIncome,
			allIdentitiesZeroWithinCent: curve.identities.allZeroWithinCent,
		},
		fullBook: {
			dedupedTokens: book.deduped.length,
			sumTotalPnlRawPositions: book.sumTotalPnl,
			openTruncated: book.openTruncated,
			closedTruncated: book.closedTruncated,
			closedOverlapped: book.closedOverlapped,
			redeemableTruncated: book.redeemableTruncated,
			truncated: book.truncated,
		},
		globalActivityProbes: {
			conversionRows: convGlobal.rows.length,
			conversionTruncated: convGlobal.truncated,
			uniqueConversionTxs: txSet.size,
			uniqueConversionSlugs: convBySlug.size,
			v1ZeroUsdc,
			v1NonZeroUsdc,
			v2ZeroUsdc,
			v2NonZeroUsdc,
			splitSampleRows: splitProbe.rows.length,
			splitSampleTruncated: splitProbe.truncated,
			splitSampleHasSubCid: splitProbe.rows.some(
				(r) =>
					lc(r.condition_id).length === 66 &&
					!lc(r.condition_id).endsWith("00"),
			),
		},
		receiptParity: {
			receiptsAttempted: receiptsFetched,
			receiptsDecoded: decCache.size - receiptFailures,
			receiptFailures,
			conversionEventsDecoded: convEvents,
			v1DirectCount: v1Direct,
			v1WrapperCount: v1Wrapper,
			v1OtherWrapperCount: v1Other,
			v2Count: v2Cnt,
			k1ZeroCollateralCount: k1Cnt,
			kGe2CollateralCount: kGe2Cnt,
			multicallWithMergeCount: multiMerge,
			maxReceiptCollateralErrUsd: r6(maxColErr),
			erc1155InvariantPassCount: ercPass,
			matchedDataApiConvUsdc: r2(apiMatchedTotal),
			totalOnChainConvUsdc: r2(onChainTotal),
			dataApiVsOnChainDiffUsdc: r2(onChainTotal - apiMatchedTotal),
			unknownWrappers: [...unknownWrappers],
			rpcStats: rpc.stats(),
		},
		eventClosures,
		verdict,
	};
	saveJson(a.outPath, report);
	emitRes(report);
	console.log(
		`[trap12-polygon] DONE wallet=${wallet} overall=${verdict.overallVerdict} event=${verdict.eventLevelVerdict} walletVerdict=${verdict.walletLevelVerdict} nrClosed=${verdict.negRiskClosed}/${verdict.negRiskAudited} maxColErr=${r6(maxColErr)} rawDrift=${verdict.rawDriftPct}% adjDrift=${verdict.residualDriftAfterAuditedPct}%`,
	);
	return report;
}

async function main() {
	const argv = process.argv.slice(2);
	const mode = parseCliFlag(argv, "--mode") ?? "close-residual";
	const wallet = parseCliFlag(argv, "--wallet") ?? "";
	const txHash = parseCliFlag(argv, "--tx") ?? "";
	const rpcUrls =
		parseCliFlag(argv, "--rpc-urls")
			?.split(",")
			.map((s) => s.trim())
			.filter(Boolean) ?? DEFAULT_POLYGON_RPCS;
	const cacheDir = resolve(
		parseCliFlag(argv, "--cache-dir") ??
			`${DEFAULT_CACHE_ROOT}/../polygon-conv-cache`,
	);
	const outPath = resolve(
		parseCliFlag(argv, "--out") ?? `${cacheDir}/${mode}-report.json`,
	);
	if (mode === "decode-tx") {
		if (!/^0x[a-f0-9]{40}$/i.test(wallet) || !/^0x[a-f0-9]{64}$/i.test(txHash))
			throw new Error("--wallet and --tx required");
		const dec = decodeConversionReceipt(
			await new PolygonRpcPool({ urls: rpcUrls, cacheDir }).getReceiptCached(
				txHash,
			),
			wallet,
		);
		saveJson(outPath, dec);
		emitRes(dec);
		console.log(JSON.stringify(dec, null, 2));
		return;
	}
	if (mode === "scan-logs") {
		const fromBlock = Number(parseCliFlag(argv, "--from-block") ?? "0");
		const toBlock = Number(parseCliFlag(argv, "--to-block") ?? "0");
		if (
			!/^0x[a-f0-9]{40}$/i.test(wallet) ||
			fromBlock <= 0 ||
			toBlock < fromBlock
		)
			throw new Error("--wallet, --from-block, --to-block required");
		const rpc = new PolygonRpcPool({ urls: rpcUrls, cacheDir });
		const pw = `0x${stripHex(wallet).padStart(64, "0")}`;
		const [v1, v1w, v2] = await Promise.all([
			rpc.getLogsChunked({
				address: P_NRA,
				topics: [T_AC, pw],
				fromBlock,
				toBlock,
			}),
			rpc.getLogsChunked({
				address: P_NRW,
				topics: [T_WC, pw],
				fromBlock,
				toBlock,
			}),
			rpc.getLogsChunked({
				address: P_MOD,
				topics: [T_MC, null, null, pw],
				fromBlock,
				toBlock,
			}),
		]);
		const out = {
			wallet: lc(wallet),
			fromBlock,
			toBlock,
			v1DirectLogs: v1.length,
			v1WrapperLogs: v1w.length,
			v2ModuleLogs: v2.length,
			sampleDecoded: [...v1, ...v1w, ...v2]
				.slice(0, 20)
				.map((l) => decodePositionsConvertedLog(l)),
		};
		saveJson(outPath, out);
		emitRes(out);
		console.log(JSON.stringify(out, null, 2));
		return;
	}
	if (mode === "close-residual") {
		if (!/^0x[a-f0-9]{40}$/i.test(wallet))
			throw new Error("--wallet 0x<40-hex> required");
		await runCloseResidual({
			wallet,
			maxClosedPages: Number(parseCliFlag(argv, "--max-closed-pages") ?? "120"),
			maxConvPages: Number(parseCliFlag(argv, "--max-conv-pages") ?? "80"),
			maxEvents: Number(parseCliFlag(argv, "--max-events") ?? "15"),
			maxCondsPerEvent: Number(
				parseCliFlag(argv, "--max-conds-per-event") ?? "50",
			),
			maxPagesPerCond: Number(
				parseCliFlag(argv, "--max-pages-per-cond") ?? "20",
			),
			maxReceipts: Number(parseCliFlag(argv, "--max-receipts") ?? "250"),
			maxReceiptsPerEvent: Number(
				parseCliFlag(argv, "--max-receipts-per-event") ?? "80",
			),
			cacheDir,
			outPath,
			rpcUrls,
		});
		return;
	}
	throw new Error(`Unknown --mode ${mode}`);
}

const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(resolve(entryArg)).href) {
	main().catch((err) => {
		console.error("[polygon-conversion-replay] fatal:", err);
		process.exitCode = 1;
	});
}
