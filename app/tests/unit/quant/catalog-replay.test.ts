// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// Fixtures are hand-built client responses: they prove orchestration,
// multi-arm isolation, boot-reset handling, and stats arithmetic only.
// Links: https://poly.cognidao.org/work/items/task.1791071267
import { spawnSync } from "node:child_process";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	buildCatalogReplayJson,
	loadConditionsFile,
	parseArgs,
	sanitizeJsonValue,
	writeCatalogReplayJsonAtomic,
} from "../../../../scripts/quant/catalog-replay";
import {
	CATALOG_RSS_CONSTANTS,
	type CatalogAdvanceResponse,
	type CatalogBatchCommand,
	type CatalogBatchCommandsResponse,
	CatalogHttpError,
	type CatalogReplayClient,
	type CatalogReplayMeta,
	type CatalogReplayReport,
	type CatalogStateResponse,
	classifyCatalogMarketForRewards,
	computeShardStartingBalanceUsdc,
	computeTakerFeeUsdc,
	createHttpCatalogReplayClient,
	DEFAULT_CATALOG_REPLAY_OPTIONS,
	evaluateRewardsSelectorSnapshot,
	isMergeLotsIntegrityOk,
	mergeCatalogReplayReports,
	type PaperBalanceResponse,
	type PaperHistoryRow,
	type PaperOrderReceipt,
	type PlaceMakerRequest,
	type PlaceTakerFokRequest,
	planEventShards,
	REPLAY_CHOOSES_NEVER_JUDGES,
	runCatalogReplay,
} from "../../../../scripts/quant/catalog-replay-lib";
import {
	AWC_METAR_STREAM_KEY,
	BINANCE_SPOT_STREAM_KEY,
	type BinanceKlineTuple,
	DERIBIT_OPTIONS_STREAM_KEY,
	KALSHI_ORDERBOOK_STREAM_KEY,
} from "../../../../scripts/quant/external-signals";
import {
	pairedDifference,
	pairingLine,
	pairingStats,
} from "../../../../scripts/quant/planner-replay-lib";
import {
	POLY_MAKER_AT_BB_CONFIG,
	POLY_MAKER_CORE_CONFIG,
	POLY_MAKER_REWARDS_CONFIG,
	RN1_V2_AT_BB_REFERENCE_CONFIG,
	RN1_V2_REFERENCE_CONFIG,
	resolveMetarDailyLowReplayConfig,
	resolveMetarLockReplayConfig,
	resolveReplayConfig,
	resolveRewardsMakerReplayConfig,
} from "../../../../scripts/quant/replay-config";
import {
	type MarketMakerConfig,
	type MarketMakerInput,
	type MarketMakerPlan,
	marketMakerGameStateKey,
	planTwoSidedQuotes,
	v2LegBidTicks,
} from "../../../src/features/algorithms/market-maker/planner/plan";
import { MARKET_MAKER_REFERENCE_CONFIG } from "../../../src/features/algorithms/market-maker/presets";
import { METAR_LOCK_PLANNER_DIGEST } from "../../../src/features/algorithms/metar-lock/runtime/planner-digest";
import {
	REWARDS_RANKER_V2_CONFIG,
	REWARDS_RANKER_V3_CONFIG,
	REWARDS_RANKER_V4_CONFIG,
	REWARDS_RANKER_V5_CONFIG,
	type RewardsRankerVersion,
	resolveRewardsRankerVersion,
} from "../../../src/features/algorithms/selectors";

const COND = `0x${"ab".repeat(32)}`;
const TOK_A = "1001";
const TOK_B = "1002";
const BASE_MS = 1_766_200_000_000;
const CFG = MARKET_MAKER_REFERENCE_CONFIG as MarketMakerConfig;

function mkMeta(
	overrides?: Partial<CatalogReplayMeta["markets"][0]>,
): CatalogReplayMeta {
	return {
		startMs: BASE_MS,
		endMs: BASE_MS + 10_000,
		markets: [
			{
				conditionId: COND,
				eventSlug: "nfl-chi-buf-2026-12-20",
				marketSlug: "nfl-chi-buf-2026-12-20",
				question: "Bears vs. Bills",
				gameStartTime: new Date(BASE_MS - 60_000).toISOString(),
				endDateIso: null,
				tickSize: 0.01,
				minOrderShares: 5,
				minOrderUsdc: 1,
				winnerTokenId: null,
				tokens: [
					{ tokenId: TOK_A, outcome: "Bears" },
					{ tokenId: TOK_B, outcome: "Bills" },
				],
				feeRateBps: 0,
				negRisk: false,
				acceptingOrders: true,
				closed: false,
				endedAtMs: null,
				...overrides,
			},
		],
	};
}

class FakeCatalogClient implements CatalogReplayClient {
	nowMs = BASE_MS;
	bootId = "root-a";
	paperBootId = "111111111111";
	books: Record<
		string,
		{
			bid: number | null;
			ask: number | null;
			bid_size: number | null;
			ask_size: number | null;
			bid_depth_2c?: number | null;
			epoch: number;
		}
	> = {
		[`${COND}-${TOK_A}.POLYMARKET`]: {
			bid: 0.45,
			ask: 0.47,
			bid_size: 20,
			ask_size: 20,
			epoch: 1,
		},
		[`${COND}-${TOK_B}.POLYMARKET`]: {
			bid: 0.53,
			ask: 0.55,
			bid_size: 20,
			ask_size: 20,
			epoch: 1,
		},
	};
	tapeGaps = 0;
	readErrors = 0;
	instrumentUpdates = 2;
	bookResets = 0;
	placed: PlaceMakerRequest[] = [];
	canceled: Array<{ accountId: string; orderId: string }> = [];
	private seq = 0;
	private openByAcct = new Map<string, PaperOrderReceipt[]>();
	private histByAcct = new Map<string, PaperHistoryRow[]>();
	private onAdvance?: (targetMs: number, self: FakeCatalogClient) => void;
	private fillPriceByAcct = new Map<string, number>();

	constructor(opts?: {
		onAdvance?: (targetMs: number, self: FakeCatalogClient) => void;
		fillPriceByAcct?: Record<string, number>;
	}) {
		this.onAdvance = opts?.onAdvance;
		for (const [k, v] of Object.entries(opts?.fillPriceByAcct ?? {})) {
			this.fillPriceByAcct.set(k, v);
		}
	}

	async advance(untilMs: number): Promise<CatalogAdvanceResponse> {
		this.nowMs = untilMs;
		this.onAdvance?.(untilMs, this);
		return {
			now_ns: this.nowMs * 1_000_000,
			boot_id: this.bootId,
			paperBootId: this.paperBootId,
			exhausted: false,
			instrument_updates: this.instrumentUpdates,
			book_resets: this.bookResets,
			tape_gap_count: this.tapeGaps,
			read_error_count: this.readErrors,
		};
	}

	async state(): Promise<CatalogStateResponse> {
		return {
			now_ns: this.nowMs * 1_000_000,
			boot_id: this.bootId,
			paperBootId: this.paperBootId,
			exhausted: false,
			subscribed: Object.keys(this.books),
			books: { ...this.books },
		};
	}

	async placeMaker(req: PlaceMakerRequest): Promise<PaperOrderReceipt> {
		this.placed.push(req);
		this.seq += 1;
		const orderId = `${req.account_id}-${this.paperBootId}-${this.seq}`;
		const shares = req.size_usdc / req.limit_price;
		const receipt: PaperOrderReceipt = {
			order_id: orderId,
			client_order_id: req.client_order_id,
			status: "open",
			filled_size_usdc: 0,
			submitted_at: new Date(this.nowMs).toISOString(),
			bootId: this.paperBootId,
			attributes: {
				tokenId: req.token_id,
				price: req.limit_price,
				originalSize: shares,
				sizeMatched: 0,
				side: req.side,
				outcome: req.outcome,
			},
		};
		const list = this.openByAcct.get(req.account_id) ?? [];
		list.push(receipt);
		this.openByAcct.set(req.account_id, list);
		return receipt;
	}

	fillOrder(accountId: string, orderId: string, shares: number): void {
		const open = this.openByAcct.get(accountId) ?? [];
		const idx = open.findIndex((o) => o.order_id === orderId);
		if (idx < 0) return;
		const ord = open[idx] as PaperOrderReceipt;
		const px =
			this.fillPriceByAcct.get(accountId) ??
			Number(ord.attributes.price ?? 0.45);
		const prevMatched = Number(ord.attributes.sizeMatched ?? 0);
		const total = Number(ord.attributes.originalSize ?? shares);
		const nextMatched = Math.min(total, prevMatched + shares);
		if (nextMatched >= total - 1e-9) {
			open.splice(idx, 1);
		} else {
			open[idx] = {
				...ord,
				status: "partial",
				attributes: { ...ord.attributes, sizeMatched: nextMatched },
			};
		}
		const hist = this.histByAcct.get(accountId) ?? [];
		const existing = hist.findIndex((h) => h.order_id === orderId);
		const row: PaperHistoryRow = {
			order_id: orderId,
			client_order_id: ord.client_order_id,
			token_id: String(ord.attributes.tokenId),
			side: "BUY",
			shares: nextMatched,
			amount_usd: nextMatched * px,
			avg_price: px,
			fees_usdc: 0,
			maker_rebate_usdc: 0,
			liquidity: ["MAKER"],
		};
		if (existing >= 0) hist[existing] = row;
		else hist.push(row);
		this.histByAcct.set(accountId, hist);
	}

	resetBoot(nextPaperBootId: string, nextRootBoot?: string): void {
		this.paperBootId = nextPaperBootId;
		if (nextRootBoot) this.bootId = nextRootBoot;
		this.openByAcct.clear();
		this.histByAcct.clear();
	}

	async cancel(accountId: string, orderId: string): Promise<boolean> {
		if (!orderId.includes(`-${this.paperBootId}-`)) {
			throw new CatalogHttpError(410, { code: "simulator_state_lost" });
		}
		this.canceled.push({ accountId, orderId });
		const list = this.openByAcct.get(accountId) ?? [];
		const idx = list.findIndex((o) => o.order_id === orderId);
		if (idx < 0) return false;
		list.splice(idx, 1);
		return true;
	}

	async orders(accountId: string): Promise<PaperOrderReceipt[]> {
		return [...(this.openByAcct.get(accountId) ?? [])];
	}

	async history(accountId: string, _limit: number): Promise<PaperHistoryRow[]> {
		return [...(this.histByAcct.get(accountId) ?? [])];
	}

	async balance(accountId: string): Promise<PaperBalanceResponse | null> {
		const hist = this.histByAcct.get(accountId) ?? [];
		const spent = hist.reduce(
			(a, h) => a + h.amount_usd + h.fees_usdc - h.maker_rebate_usdc,
			0,
		);
		return {
			cash: 1000 - spent,
			free: 1000 - spent,
			locked: 0,
			starting_balance: 1000,
		};
	}
}

function stubPlannerFor(priceByCap: (input: MarketMakerInput) => number) {
	return {
		gameStateKey: marketMakerGameStateKey,
		plan(input: MarketMakerInput, config: MarketMakerConfig): MarketMakerPlan {
			const hasOwn = input.ownOrders.length > 0;
			const intents = hasOwn
				? []
				: [
						{
							tokenId: TOK_A,
							outcome: "Bears",
							level: 0,
							limitPrice: priceByCap(input),
							shares: config.sizeShares,
							sizeUsdc: config.sizeShares * priceByCap(input),
						},
					];
			return {
				status: "ready",
				reason: "quoted",
				detail: null,
				quotes: intents,
				intents,
				cancels: [],
				takes: [],
				diagnostics: { fairA: 0.46 },
			} as unknown as MarketMakerPlan;
		},
	};
}

describe("catalog replay lib", () => {
	it("drives base and challenger arms in one forward pass with isolated accountIds and exact pairing stats", async () => {
		const client = new FakeCatalogClient({
			fillPriceByAcct: { "arm-0": 0.44, "arm-1": 0.47 },
			onAdvance(t, self) {
				if (t === BASE_MS + 5_000) {
					// Fill arm-0 partially (3 of 5) then completely at next step; fill arm-1 fully.
					const a0 = self.placed.find((p) => p.account_id === "arm-0");
					const a1 = self.placed.find((p) => p.account_id === "arm-1");
					if (a0) self.fillOrder("arm-0", `arm-0-${self.paperBootId}-1`, 3);
					if (a1) self.fillOrder("arm-1", `arm-1-${self.paperBootId}-2`, 5);
				}
				if (t === BASE_MS + 10_000) {
					self.fillOrder("arm-0", `arm-0-${self.paperBootId}-1`, 2);
				}
			},
		});

		const meta = mkMeta({ winnerTokenId: TOK_A, closed: true });
		const report = await runCatalogReplay(
			client,
			meta,
			[
				{
					spec: "R,sizeShares=5",
					config: { ...CFG, sizeShares: 5 },
					hash: "h0",
				},
				{
					spec: "R,sizeShares=5,pairSum=0.98",
					config: { ...CFG, sizeShares: 5, pairSum: 0.98 },
					hash: "h1",
				},
			],
			stubPlannerFor((_i) => 0.45),
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000, 300_000],
			},
		);

		expect(report.banner).toBe(REPLAY_CHOOSES_NEVER_JUDGES);
		expect(report.arms.map((a) => a.accountId)).toEqual(["arm-0", "arm-1"]);
		expect(report.arms[0]?.result.fills).toHaveLength(2); // delta 3 + delta 2
		expect(
			report.arms[0]?.result.fills.reduce((a, f) => a + f.shares, 0),
		).toBeCloseTo(5, 9);
		expect(report.arms[0]?.result.markets[0]?.settled).toBe(true);
		expect(report.arms[0]?.result.markets[0]?.netUsdc).toBeCloseTo(
			5 * (1 - 0.44),
			9,
		);
		expect(report.arms[1]?.result.markets[0]?.netUsdc).toBeCloseTo(
			5 * (1 - 0.47),
			9,
		);
		const arm0 = report.arms[0];
		const arm1 = report.arms[1];
		expect(arm0).toBeDefined();
		expect(arm1).toBeDefined();
		expect(pairingLine("", "arm-0", arm0?.result.markets ?? [])).toContain(
			"UNREADABLE",
		);
		const d = pairedDifference(arm0?.eventNets ?? [], arm1?.eventNets ?? []);
		expect(d.n).toBe(1);
		expect(d.mean).toBeCloseTo(-0.15, 9);
	});

	it("handles same-root boot_start reset via X-Paper-Boot-Id without crashing or issuing 410 cancels", async () => {
		const client = new FakeCatalogClient({
			onAdvance(t, self) {
				if (t === BASE_MS + 5_000) {
					// Same root boot_id ("root-a"), new X-Paper-Boot-Id!
					self.resetBoot("222222222222", "root-a");
				}
			},
		});
		const report = await runCatalogReplay(
			client,
			mkMeta(),
			[{ spec: "R", config: { ...CFG, sizeShares: 5 }, hash: "h0" }],
			stubPlannerFor(() => 0.45),
			{ cycleMs: 5_000, startingBalanceUsdc: 1_000, markoutsMs: [60_000] },
		);

		expect(report.health.bootChanges).toBe(1);
		expect(report.health.stateLostEvents).toBe(0);
		expect(client.canceled).toEqual([]);
		expect(client.placed).toHaveLength(2); // placed at t=0, dropped on boot reset, re-placed at t=5s, still open at t=10s
		expect(report.warnings.some((w) => w.includes("boot boundary"))).toBe(true);
	});

	it("handles empty/reset books cleanly and never fabricates missing marks or winnerTokenId as zero", async () => {
		const client = new FakeCatalogClient({
			onAdvance(t, self) {
				if (t === BASE_MS + 5_000) {
					self.books = {};
					self.bookResets = 1;
				}
			},
		});
		const report = await runCatalogReplay(
			client,
			mkMeta({ winnerTokenId: null }),
			[{ spec: "R", config: CFG, hash: "h0" }],
			{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
			{ cycleMs: 5_000, startingBalanceUsdc: 1_000, markoutsMs: [60_000] },
		);

		expect(report.health.bookResets).toBe(1);
		expect(report.arms[0]?.result.markets[0]?.settled).toBe(false);
		expect(report.arms[0]?.result.markets[0]?.netUsdc).toBe(0);
		expect(report.arms[0]?.result.refusedByReason["missing_facts:book"]).toBe(
			2,
		);
	});

	it("is deterministic across two identical runs and reports NaN (never 0) when held shares lack both winner and mark", async () => {
		const makeClient = () =>
			new FakeCatalogClient({
				onAdvance(t, self) {
					if (t === BASE_MS) {
						// Erase books right after placing so no mid/bid is observed when we hold a fill.
						self.books = {
							[`${COND}-${TOK_A}.POLYMARKET`]: {
								bid: null,
								ask: 0.5,
								bid_size: null,
								ask_size: 10,
								epoch: 1,
							},
						};
					}
					if (t === BASE_MS + 5_000) {
						self.fillOrder("arm-0", `arm-0-${self.paperBootId}-1`, 5);
					}
				},
			});
		const r1 = await runCatalogReplay(
			makeClient(),
			mkMeta({ winnerTokenId: null }),
			[{ spec: "R", config: { ...CFG, sizeShares: 5 }, hash: "h0" }],
			stubPlannerFor(() => 0.45),
			{ cycleMs: 5_000, startingBalanceUsdc: 1_000, markoutsMs: [60_000] },
		);
		const r2 = await runCatalogReplay(
			makeClient(),
			mkMeta({ winnerTokenId: null }),
			[{ spec: "R", config: { ...CFG, sizeShares: 5 }, hash: "h0" }],
			stubPlannerFor(() => 0.45),
			{ cycleMs: 5_000, startingBalanceUsdc: 1_000, markoutsMs: [60_000] },
		);
		expect(r1.arms[0]?.unpricedMarkets).toEqual([COND]);
		expect(Number.isNaN(r1.arms[0]?.result.markets[0]?.netUsdc)).toBe(true);
		expect(r1.arms[0]?.result.fills).toEqual(r2.arms[0]?.result.fills);
		expect(r1.arms[0]?.result.refusedByReason).toEqual(
			r2.arms[0]?.result.refusedByReason,
		);
	});

	it("preserves exact +1ns now_ns from raw JSON text so advance() never steps backwards", async () => {
		const exactNs = `${BigInt(BASE_MS) * 1_000_000n + 1n}`;
		const seenBodies: string[] = [];
		const fakeFetch: typeof fetch = async (url, init) => {
			const s = String(url);
			if (s.endsWith("/replay/state-v1")) {
				return new Response(
					`{"now_ns":${exactNs},"boot_id":"r","exhausted":true,"subscribed":[],"books":{}}`,
					{ status: 200, headers: { "x-paper-boot-id": "111111111111" } },
				);
			}
			if (s.endsWith("/replay/advance-v1")) {
				seenBodies.push(String(init?.body ?? ""));
				return new Response(
					`{"now_ns":${BigInt(BASE_MS + 1) * 1_000_000n},"boot_id":"r","exhausted":true,"instrument_updates":0,"book_resets":0,"tape_gap_count":0,"read_error_count":0}`,
					{ status: 200, headers: { "x-paper-boot-id": "111111111111" } },
				);
			}
			return new Response("[]", { status: 200 });
		};
		const client = createHttpCatalogReplayClient("http://127.0.0.1:9", {
			startingBalanceUsdc: 1_000,
			fetchFn: fakeFetch,
		});
		await runCatalogReplay(
			client,
			mkMeta(),
			[{ spec: "R", config: { ...CFG, sizeShares: 5 }, hash: "h0" }],
			stubPlannerFor(() => 0.45),
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				useBatchedIpc: false,
			},
		);
		expect(seenBodies[0]).toBe(JSON.stringify({ until_ms: BASE_MS + 1 }));
		await client.advance(BASE_MS + 1, {
			untilNsStr: exactNs,
			includeState: true,
			depthSampleMs: 500,
		});
		expect(seenBodies[1]).toBe(
			`{"until_ns":${exactNs},"include_state":true,"depth_sample_ms":500}`,
		);
	});

	it("recovers from 503 feed_gap_unknown on GET /orders without pretending orders are empty or placing during the unknown cycle", async () => {
		const client = new FakeCatalogClient();
		let gapRaised = false;
		const origOrders = client.orders.bind(client);
		client.orders = async (accountId) => {
			if (!gapRaised && client.placed.length > 0) {
				gapRaised = true;
				throw new CatalogHttpError(503, "feed_gap_unknown");
			}
			return origOrders(accountId);
		};
		const meta: CatalogReplayMeta = {
			...mkMeta(),
			endMs: BASE_MS + 5_000,
		};
		const report = await runCatalogReplay(
			client,
			meta,
			[{ spec: "R", config: { ...CFG, sizeShares: 5 }, hash: "h0" }],
			stubPlannerFor(() => 0.45),
			{ cycleMs: 5_000, startingBalanceUsdc: 1_000, markoutsMs: [60_000] },
		);
		expect(report.health.feedGapUnknownEvents).toBe(1);
		expect(client.canceled).toHaveLength(1);
		// Cycle 2 hit feed_gap_unknown so no replacement placement ran on that cycle.
		expect(client.placed).toHaveLength(1);
		expect(report.warnings.some((w) => w.includes("feed_gap_unknown"))).toBe(
			true,
		);
	});

	it("skips plan.intents after 410 on cancel and sends tapeOutcome on placeMaker", async () => {
		const client = new FakeCatalogClient();
		const origCancel = client.cancel.bind(client);
		let cancelCount = 0;
		client.cancel = async (acct, oid) => {
			cancelCount += 1;
			if (cancelCount === 1) {
				throw new CatalogHttpError(410, { code: "simulator_state_lost" });
			}
			return origCancel(acct, oid);
		};
		const meta = mkMeta({
			tokens: [
				{ tokenId: TOK_A, outcome: "Chicago", tapeOutcome: "Bears" },
				{ tokenId: TOK_B, outcome: "Buffalo", tapeOutcome: "Bills" },
			],
		});
		let step = 0;
		const report = await runCatalogReplay(
			client,
			meta,
			[{ spec: "R", config: { ...CFG, sizeShares: 5 }, hash: "h0" }],
			{
				gameStateKey: marketMakerGameStateKey,
				plan(input, config) {
					step += 1;
					const cancels =
						step === 2
							? input.ownOrders.map((o) => ({
									orderId: o.orderId,
									tokenId: o.tokenId,
									level: o.level,
									reason: "test",
								}))
							: [];
					const intents =
						step === 1 || step === 2
							? [
									{
										tokenId: TOK_A,
										outcome: "Chicago",
										level: 0,
										limitPrice: 0.45,
										shares: config.sizeShares,
										sizeUsdc: config.sizeShares * 0.45,
									},
								]
							: [];
					return {
						status: "ready",
						reason: "quoted",
						detail: null,
						quotes: intents,
						intents,
						cancels,
						takes: [],
						diagnostics: { fairA: 0.46 },
					} as unknown as MarketMakerPlan;
				},
			},
			{ cycleMs: 5_000, startingBalanceUsdc: 1_000, markoutsMs: [60_000] },
		);
		expect(report.health.stateLostEvents).toBe(1);
		// Step 2's 410 on cancel must skip step 2's intent (only step 1 placed).
		expect(client.placed).toHaveLength(1);
		expect(client.placed[0]?.outcome).toBe("Bears");
	});

	it("halts a faulted arm immediately on 503 paper_account_faulted without touching remaining markets", async () => {
		const cond2 = `0x${"cd".repeat(32)}`;
		const meta: CatalogReplayMeta = {
			startMs: BASE_MS,
			endMs: BASE_MS,
			markets: [
				mkMeta().markets[0] as CatalogReplayMeta["markets"][0],
				{
					...(mkMeta().markets[0] as CatalogReplayMeta["markets"][0]),
					conditionId: cond2,
					marketSlug: "mkt-2",
					tokens: [
						{ tokenId: "2001", outcome: "X" },
						{ tokenId: "2002", outcome: "Y" },
					],
				},
			],
		};
		const client = new FakeCatalogClient();
		let placeCalls = 0;
		client.placeMaker = async () => {
			placeCalls += 1;
			throw new CatalogHttpError(503, "paper_account_faulted");
		};
		const report = await runCatalogReplay(
			client,
			meta,
			[{ spec: "R", config: { ...CFG, sizeShares: 5 }, hash: "h0" }],
			stubPlannerFor(() => 0.45),
			{ cycleMs: 5_000, startingBalanceUsdc: 1_000, markoutsMs: [60_000] },
		);
		expect(report.health.accountFaults).toBe(1);
		expect(placeCalls).toBe(1);
		expect(report.arms[0]?.result.plans).toBe(1);
	});
});

describe("catalog replay CLI", () => {
	const src = readFileSync(
		join(__dirname, "../../../../scripts/quant/catalog-replay.ts"),
		"utf8",
	);
	it("imports the real planner, prints the never-judge banner, and never touches the hub", () => {
		expect(src).toContain("planTwoSidedQuotes");
		expect(src).toContain("REPLAY_CHOOSES_NEVER_JUDGES");
		expect(src).not.toContain("COGNI_NODE_API_KEY");
		expect(src).not.toMatch(/method:\s*"(POST|PATCH|PUT|DELETE)"/);
		// writeFileSync is allowed solely inside writeCatalogReplayJsonAtomic for opt-in --json-out (task.1791071271).
		expect(src.match(/writeFileSync/g)?.length).toBe(2); // import + single atomic temp write
		expect(src).toContain('flag: "wx"');
		expect(src).toContain("randomBytes");
	});

	it("rejects empty or whitespace-only --json-out values up front", () => {
		expect(() => parseArgs(["--config", "R", "--json-out", ""])).toThrow(
			/--json-out must be a non-empty/,
		);
		expect(() => parseArgs(["--config", "R", "--json-out", "   "])).toThrow(
			/--json-out must be a non-empty/,
		);
		expect(parseArgs(["--config", "R", "--json-out", "out.json"]).jsonOut).toBe(
			"out.json",
		);
	});

	it("reports settledNetUsdc as null when any settled market has non-finite netUsdc", () => {
		const report: CatalogReplayReport = {
			banner: REPLAY_CHOOSES_NEVER_JUDGES,
			startMs: BASE_MS,
			endMs: BASE_MS + 10_000,
			cycles: 1,
			warnings: [],
			health: {
				bootChanges: 0,
				tapeGaps: 0,
				feedGapUnknownEvents: 0,
				readErrors: 0,
				instrumentUpdates: 0,
				bookResets: 0,
				stateLostEvents: 0,
				accountFaults: 0,
				placeRefused: 0,
				placeRefusedByReason: {},
				historyTruncated: false,
			},
			arms: [
				{
					accountId: "arm-0",
					spec: "R",
					hash: "h",
					feesUsdc: 0,
					makerRebateUsdc: 0,
					finalBalance: null,
					unpricedMarkets: [],
					eventNets: [],
					result: {
						fills: [],
						markets: [
							{
								conditionId: COND,
								slug: "settled-ok",
								fills: 0,
								costUsdc: 1,
								valueUsdc: 2,
								netUsdc: 1,
								settled: true,
								held: [],
							},
							{
								conditionId: `0x${"cd".repeat(32)}`,
								slug: "settled-nan",
								fills: 0,
								costUsdc: 1,
								valueUsdc: Number.NaN,
								netUsdc: Number.NaN,
								settled: true,
								held: [],
							},
						],
						cycles: 1,
						refusedByReason: {},
						postOnlyRejects: 0,
						endMs: BASE_MS + 10_000,
						plans: 1,
						hedgeCapBound: 0,
						hedgeLotsUnknown: 0,
					},
				},
			],
		};
		const payload = buildCatalogReplayJson(report, {
			queueMode: "queue_position",
			cycleMs: 5_000,
			startingBalanceUsdc: 1_000,
			plannerDigest: "digest-test",
		});
		expect(payload.arms[0]?.settledMarkets).toBe(2);
		expect(payload.arms[0]?.settledNetUsdc).toBeNull();
	});

	it("serializes --json-out schema cleanly and converts non-finite numbers to null", () => {
		expect(
			sanitizeJsonValue({
				ok: 1.5,
				badNan: Number.NaN,
				badInf: Number.POSITIVE_INFINITY,
				badNegInf: Number.NEGATIVE_INFINITY,
				nested: [{ x: Number.NaN, y: "kept" }],
			}),
		).toEqual({
			ok: 1.5,
			badNan: null,
			badInf: null,
			badNegInf: null,
			nested: [{ x: null, y: "kept" }],
		});

		const report: CatalogReplayReport = {
			banner: REPLAY_CHOOSES_NEVER_JUDGES,
			startMs: BASE_MS,
			endMs: BASE_MS + 10_000,
			cycles: 3,
			warnings: ["sample warning"],
			health: {
				bootChanges: 0,
				tapeGaps: 0,
				feedGapUnknownEvents: 0,
				readErrors: 0,
				instrumentUpdates: 2,
				bookResets: 0,
				stateLostEvents: 0,
				accountFaults: 0,
				placeRefused: 0,
				placeRefusedByReason: {},
				historyTruncated: false,
			},
			arms: [
				{
					accountId: "arm-0",
					spec: "R",
					hash: "sha256:abc",
					feesUsdc: 0.01,
					makerRebateUsdc: 0.02,
					finalBalance: {
						cash: 995.5,
						free: 990.5,
						locked: 5,
						starting_balance: 1_000,
					},
					unpricedMarkets: [COND],
					eventNets: [
						{
							eventSlug: "ev-a",
							net: Number.NaN,
							settledMarkets: 0,
							markets: 1,
							fills: 1,
						},
					],
					result: {
						fills: [
							{
								t: BASE_MS,
								conditionId: COND,
								tokenId: TOK_A,
								price: 0.45,
								shares: 5,
								queueAheadAtPlacement: Number.NaN,
								markoutCents: [2.5, null],
							},
						],
						markets: [
							{
								conditionId: COND,
								slug: "mkt-a",
								fills: 1,
								costUsdc: 2.25,
								valueUsdc: Number.NaN,
								netUsdc: Number.POSITIVE_INFINITY,
								settled: false,
								held: [
									{
										tokenId: TOK_A,
										outcome: "Bears",
										shares: 5,
										costUsdc: 2.25,
									},
								],
							},
						],
						cycles: 3,
						refusedByReason: { quoted: 2 },
						postOnlyRejects: 1,
						endMs: BASE_MS + 10_000,
						plans: 3,
						hedgeCapBound: 0,
						hedgeLotsUnknown: 0,
					},
				},
			],
		};

		const payload = buildCatalogReplayJson(report, {
			queueMode: "queue_position",
			cycleMs: 5_000,
			startingBalanceUsdc: 1_000,
			plannerDigest: "digest-test",
		});

		expect(payload.schemaVersion).toBe(1);
		expect(payload.note).toBe(REPLAY_CHOOSES_NEVER_JUDGES);
		expect(payload.plannerDigest).toBe("digest-test");
		expect(payload.queueMode).toBe("queue_position");
		expect(payload.cycleMs).toBe(5_000);
		expect(payload.startingBalanceUsdc).toBe(1_000);
		expect(payload.warnings).toEqual(["sample warning"]);
		expect(payload.health).toEqual(report.health);
		expect(payload.arms).toHaveLength(1);
		expect(payload.arms[0]).toMatchObject({
			spec: "R",
			hash: "sha256:abc",
			accountId: "arm-0",
			cycles: 3,
			fillsCount: 1,
			postOnlyRejects: 1,
			refusedByReason: { quoted: 2 },
			hedgeCapBound: 0,
			hedgeLotsUnknown: 0,
			feesUsdc: 0.01,
			makerRebateUsdc: 0.02,
			marketsWithFills: 1,
			settledMarkets: 0,
			totalMarkets: 1,
			settledNetUsdc: 0,
			unsettledMarkets: 1,
			markout60sMeanCents: 2.5,
			markout300sMeanCents: null,
		});
		expect(payload.arms[0]?.eventNets[0]?.net).toBeNull();
		expect(payload.arms[0]?.markets[0]?.valueUsdc).toBeNull();
		expect(payload.arms[0]?.markets[0]?.netUsdc).toBeNull();

		const dir = mkdtempSync(join(tmpdir(), "catalog-replay-json-"));
		try {
			const outFile = join(dir, "nested", "report.json");
			writeCatalogReplayJsonAtomic(outFile, payload);
			const parsed = JSON.parse(readFileSync(outFile, "utf8"));
			expect(parsed).toEqual(payload);
			expect(readdirSync(join(dir, "nested"))).toEqual(["report.json"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("resolveReplayConfig (task.1791071299)", () => {
	it("resolves RN1_V2 baseline and overrides cleanly without purged v1 keys", () => {
		const base = resolveReplayConfig("RN1_V2");
		expect(base.config).toEqual(RN1_V2_REFERENCE_CONFIG);
		expect(base.config.engineVersion).toBe("v2");
		expect(base.config.hedgeCapBasis).toBe("unmatched");
		expect(base.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(
			(base.config as unknown as Record<string, unknown>).velocityPauseCents,
		).toBeUndefined();

		const tuned = resolveReplayConfig(
			"RN1_V2,pairSum=0.99,maxHedgePairSum=0.99,minHalfSpreadCents=2",
		);
		expect(tuned.config.pairSum).toBe(0.99);
		expect(tuned.config.maxHedgePairSum).toBe(0.99);
		expect(tuned.config.minHalfSpreadCents).toBe(2);
		expect(tuned.hash).not.toBe(base.hash);
	});

	it("rejects purged v1 keys on RN1_V2 and preserves v1 preset V2 without collision", () => {
		expect(() => resolveReplayConfig("RN1_V2,velocityPauseCents=2")).toThrow();
		expect(() => resolveReplayConfig("UNKNOWN_PRESET_ID")).toThrow(
			/no preset "UNKNOWN_PRESET_ID"/,
		);
		const legacyV2 = resolveReplayConfig("V2");
		expect(legacyV2.config.engineVersion).toBe("v1");
		expect(legacyV2.config.velocityPauseCents).toBe(2);
	});

	it("gates catalog-replay printArm and planner-replay printRun hedge-cap output on config.hedgeCapBasis", () => {
		const catalogSrc = readFileSync(
			join(__dirname, "../../../../scripts/quant/catalog-replay.ts"),
			"utf8",
		);
		expect(catalogSrc).toContain("config.hedgeCapBasis !== undefined");
		expect(catalogSrc).toContain("resolveReplayConfig(spec)");
		const plannerSrc = readFileSync(
			join(__dirname, "../../../../scripts/quant/planner-replay.ts"),
			"utf8",
		);
		expect(plannerSrc).toContain("config.hedgeCapBasis !== undefined");
		expect(plannerSrc).toContain("resolveReplayConfig(spec)");
	});

	it("resolves RN1_V2_AT_BB and key=unset overrides for true at_bb quoting (task.1791071308)", () => {
		const base = resolveReplayConfig("RN1_V2");
		const atBb = resolveReplayConfig("RN1_V2_AT_BB");
		expect(atBb.config).toEqual(RN1_V2_AT_BB_REFERENCE_CONFIG);
		expect(atBb.config.pairSum).toBe(0.99);
		expect(atBb.config.maxHedgePairSum).toBe(0.99);
		expect(atBb.config.minHalfSpreadCents).toBeUndefined();

		const viaUnset = resolveReplayConfig(
			"RN1_V2,minHalfSpreadCents=unset,pairSum=0.99,maxHedgePairSum=0.99",
		);
		expect(viaUnset.config).toEqual(atBb.config);
		expect(viaUnset.hash).toBe(atBb.hash);

		const topA = { bid: 49, ask: 50 };
		const topB = { bid: 50, ask: 51 };
		expect(v2LegBidTicks(topA, topB, 100, atBb.config)?.bidTicks).toEqual([
			49, 50,
		]);
		expect(v2LegBidTicks(topA, topB, 100, base.config)?.bidTicks).toEqual([
			48, 49,
		]);

		expect(() => resolveReplayConfig("RN1_V2,typoKey=unset")).toThrow(
			/cannot unset "typoKey"/,
		);
		expect(() => resolveReplayConfig("RN1_V2,__proto__=unset")).toThrow(
			/forbidden/,
		);
		expect(() => resolveReplayConfig("RN1_V2,__proto__=1")).toThrow(
			/forbidden/,
		);
		expect(() => resolveReplayConfig("RN1_V2,constructor=unset")).toThrow(
			/forbidden/,
		);
		expect(() => resolveReplayConfig("RN1_V2,prototype=unset")).toThrow(
			/forbidden/,
		);
		expect(() =>
			resolveReplayConfig("RN1_V2,depthCollapsePauseMs=unset"),
		).toThrow(/cannot unset "depthCollapsePauseMs"/);
		expect(() => resolveReplayConfig("RN1_V2,pairSum=unset")).toThrow();
		expect(() => resolveReplayConfig("RN1_V2,hedgeCapBasis=unset")).toThrow();
	});
});

describe("bidDepthWithin2c catalog replay parity (task.1791071306)", () => {
	const keyA = `${COND}-${TOK_A}.POLYMARKET`;
	const keyB = `${COND}-${TOK_B}.POLYMARKET`;
	const pauseCfg = {
		...RN1_V2_REFERENCE_CONFIG,
		depthCollapsePauseMs: 2_000,
	} as MarketMakerConfig;

	function runDepthSequence(
		seq: ReadonlyArray<{
			tOffsetMs: number;
			a: { bid: number | null; ask: number | null; depth?: number | null };
			b: { bid: number | null; ask: number | null; depth?: number | null };
		}>,
		captureInputs?: MarketMakerInput[],
	) {
		const client = new FakeCatalogClient({
			onAdvance(targetMs, self) {
				const step = seq.find((s) => BASE_MS + s.tOffsetMs === targetMs);
				if (!step) return;
				self.books = {
					[keyA]: {
						bid: step.a.bid,
						ask: step.a.ask,
						bid_size: 20,
						ask_size: 20,
						...(step.a.depth !== undefined
							? { bid_depth_2c: step.a.depth }
							: {}),
						epoch: 1,
					},
					[keyB]: {
						bid: step.b.bid,
						ask: step.b.ask,
						bid_size: 20,
						ask_size: 20,
						...(step.b.depth !== undefined
							? { bid_depth_2c: step.b.depth }
							: {}),
						epoch: 1,
					},
				};
			},
		});
		const reasons: string[] = [];
		const plan: PlanFnLike = (input, cfg) => {
			captureInputs?.push(input);
			const res = planTwoSidedQuotes(input, cfg);
			reasons.push(res.reason);
			return res;
		};
		return runCatalogReplay(
			client,
			mkMeta({ endMs: BASE_MS + (seq[seq.length - 1]?.tOffsetMs ?? 0) }),
			[{ name: "dc2", config: pauseCfg, configHash: "sha256:test" }],
			{ plan, gameStateKey: marketMakerGameStateKey },
			{
				cycleMs: 1_000,
				startingBalanceUsdc: 100,
				markoutsMs: [60_000],
			},
		).then(() => reasons);
	}
	type PlanFnLike = (
		input: MarketMakerInput,
		config: MarketMakerConfig,
	) => MarketMakerPlan;

	it("forwards bid_depth_2c (including non-falsy 0) and triggers depth_collapse_pause", async () => {
		const inputs: MarketMakerInput[] = [];
		const reasons = await runDepthSequence(
			[
				{
					tOffsetMs: 0,
					a: { bid: 0.45, ask: 0.47, depth: 100 },
					b: { bid: 0.53, ask: 0.55, depth: 100 },
				},
				{
					tOffsetMs: 1_000,
					a: { bid: 0.45, ask: 0.47, depth: 0 },
					b: { bid: 0.53, ask: 0.55, depth: 20 },
				},
			],
			inputs,
		);
		expect(inputs[0]?.tokens[0]?.bookHistory?.[0]?.bidDepthWithin2c).toBe(100);
		expect(inputs[1]?.tokens[0]?.bookHistory?.[1]?.bidDepthWithin2c).toBe(0);
		expect(inputs[1]?.tokens[1]?.bookHistory?.[1]?.bidDepthWithin2c).toBe(20);
		expect(reasons).toContain("depth_collapse_pause");
	});

	it("omits bidDepthWithin2c on legacy undefined snapshots without false pauses", async () => {
		const inputs: MarketMakerInput[] = [];
		const reasons = await runDepthSequence(
			[
				{
					tOffsetMs: 0,
					a: { bid: 0.45, ask: 0.47 },
					b: { bid: 0.53, ask: 0.55 },
				},
				{
					tOffsetMs: 1_000,
					a: { bid: 0.45, ask: 0.47 },
					b: { bid: 0.53, ask: 0.55 },
				},
			],
			inputs,
		);
		for (const inp of inputs) {
			for (const tok of inp.tokens) {
				for (const frame of tok.bookHistory ?? []) {
					expect(frame.bidDepthWithin2c).toBeUndefined();
				}
			}
		}
		expect(reasons).not.toContain("depth_collapse_pause");
	});

	it("strips prior depth immutably on mixed undefined, explicit null, and crossed books", async () => {
		for (const mid of [
			{ a: { bid: 0.45, ask: 0.47 }, b: { bid: 0.53, ask: 0.55 } },
			{
				a: { bid: 0.45, ask: 0.47, depth: null },
				b: { bid: 0.53, ask: 0.55, depth: null },
			},
			{
				a: { bid: 0.48, ask: 0.47, depth: 10 },
				b: { bid: 0.53, ask: 0.55, depth: 10 },
			},
		]) {
			const inputs: MarketMakerInput[] = [];
			const reasons = await runDepthSequence(
				[
					{
						tOffsetMs: 0,
						a: { bid: 0.45, ask: 0.47, depth: 100 },
						b: { bid: 0.53, ask: 0.55, depth: 100 },
					},
					{ tOffsetMs: 1_000, ...mid },
					{
						tOffsetMs: 2_000,
						a: { bid: 0.45, ask: 0.47, depth: 20 },
						b: { bid: 0.53, ask: 0.55, depth: 20 },
					},
				],
				inputs,
			);
			// Prior snapshot frame object captured at t=0 must stay unmutated.
			expect(inputs[0]?.tokens[0]?.bookHistory?.[0]?.bidDepthWithin2c).toBe(
				100,
			);
			expect(
				inputs[2]?.tokens[0]?.bookHistory?.[0]?.bidDepthWithin2c,
			).toBeUndefined();
			expect(reasons).not.toContain("depth_collapse_pause");
		}
	});

	it("enforces --cycle-ms bounds (1000..60000) in parseArgs", () => {
		expect(parseArgs(["--cycle-ms", "1000"]).cycleMs).toBe(1000);
		expect(parseArgs(["--cycle-ms", "60000"]).cycleMs).toBe(60000);
	});

	it("coalesces same-cycle multi-fills, discards mismatched boot_id frames, and applies sticky depth_invalidated", async () => {
		const tokKeyA = `${COND}-${TOK_A}.POLYMARKET`;
		const tokKeyB = `${COND}-${TOK_B}.POLYMARKET`;
		let step = 0;
		let fillCursor = 0;
		const seenOpts: Array<Record<string, unknown> | undefined> = [];
		const batchedClient: CatalogReplayClient = {
			async advance(untilMs, opts) {
				step += 1;
				seenOpts.push(opts as Record<string, unknown> | undefined);
				if (step === 1) {
					return {
						now_ns: untilMs * 1_000_000,
						boot_id: "root-a",
						paperBootId: "111111111111",
						exhausted: false,
						instrument_updates: 2,
						book_resets: 0,
						tape_gap_count: 0,
						read_error_count: 0,
						subscribed: [tokKeyA, tokKeyB],
						books: {
							[tokKeyA]: {
								bid: 0.48,
								ask: 0.5,
								bid_size: 100,
								ask_size: 100,
								bid_depth_2c: 200,
								epoch: 1,
							},
							[tokKeyB]: {
								bid: 0.5,
								ask: 0.52,
								bid_size: 100,
								ask_size: 100,
								bid_depth_2c: 200,
								epoch: 1,
							},
						},
						depth_frames: {
							[tokKeyA]: [
								{
									t: untilMs - 1000,
									bid: 0.48,
									ask: 0.5,
									bid_depth_2c: 200,
									epoch: 1,
									boot_id: "WRONG_BOOT",
								},
								{
									t: untilMs - 500,
									bid: 0.48,
									ask: 0.5,
									bid_depth_2c: 200,
									epoch: 1,
									boot_id: "111111111111",
								},
							],
							[tokKeyB]: [
								{
									t: untilMs - 500,
									bid: 0.5,
									ask: 0.52,
									bid_depth_2c: 200,
									epoch: 1,
									boot_id: "111111111111",
								},
							],
						},
						depth_invalidated: [],
						open_orders: {},
						fills: {},
					};
				}
				fillCursor = 2;
				return {
					now_ns: untilMs * 1_000_000,
					boot_id: "root-a",
					paperBootId: "111111111111",
					exhausted: step >= 3,
					instrument_updates: 2,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					subscribed: [tokKeyA, tokKeyB],
					books: {
						[tokKeyA]: {
							bid: 0.48,
							ask: 0.5,
							bid_size: 100,
							ask_size: 100,
							bid_depth_2c: 200,
							epoch: 1,
						},
						[tokKeyB]: {
							bid: 0.5,
							ask: 0.52,
							bid_size: 100,
							ask_size: 100,
							bid_depth_2c: 200,
							epoch: 1,
						},
					},
					depth_frames: {
						[tokKeyA]: [
							{
								t: untilMs - 500,
								bid: 0.48,
								ask: 0.5,
								bid_depth_2c: 200,
								epoch: 1,
								boot_id: "111111111111",
							},
						],
					},
					// Sticky invalidation even though {invalid:true} is absent from depth_frames.
					depth_invalidated: [tokKeyA],
					open_orders: {
						"arm-0": { status: 200, orders: [] },
					},
					fills: {
						"arm-0": {
							status: 200,
							cursor: fillCursor,
							events:
								step === 2
									? [
											{
												seq: 1,
												order_id: "o-1",
												client_order_id: "c-1",
												token_id: TOK_A,
												side: "BUY",
												qty: 4.5,
												notional: 2.115,
												avg_price: 0.47,
												fee_usdc: 0,
												maker_rebate_usdc: 0.01,
												liquidity: "MAKER",
												ts_event_ns: untilMs * 1_000_000,
												status: "partial",
											},
											{
												seq: 2,
												order_id: "o-1",
												client_order_id: "c-1",
												token_id: TOK_A,
												side: "BUY",
												qty: 0.5,
												notional: 0.235,
												avg_price: 0.47,
												fee_usdc: 0,
												maker_rebate_usdc: 0.002,
												liquidity: "MAKER",
												ts_event_ns: untilMs * 1_000_000,
												status: "filled",
											},
										]
									: [],
						},
					},
				};
			},
			async state() {
				return {
					now_ns: BASE_MS * 1_000_000,
					boot_id: "root-a",
					paperBootId: "111111111111",
					exhausted: false,
					subscribed: [],
					books: {},
				};
			},
			async placeMaker() {
				throw new Error("should use commandsBatch");
			},
			async cancel() {
				throw new Error("should use commandsBatch");
			},
			async orders() {
				throw new Error("should use batched open_orders");
			},
			async history() {
				throw new Error("should use batched fills cursor");
			},
			async balance() {
				return { cash: 1000, free: 1000, locked: 0, starting_balance: 1000 };
			},
			async commandsBatch(cmds) {
				return {
					boot_id: "root-a",
					paperBootId: "111111111111",
					results: cmds.map((c, index) =>
						c.op === "cancel"
							? {
									index,
									op: "cancel" as const,
									status: 204,
									boot_id: "111111111111",
								}
							: {
									index,
									op: "place_maker" as const,
									status: 200,
									boot_id: "111111111111",
									body: {
										order_id: `o-${index + 1}`,
										client_order_id: c.request.client_order_id,
										status: "open",
										filled_size_usdc: 0,
										submitted_at: new Date(BASE_MS).toISOString(),
										bootId: "111111111111",
										attributes: {
											tokenId: c.request.token_id,
											price: c.request.limit_price,
											originalSize: 5,
											sizeMatched: 0,
										},
									},
								},
					),
				};
			},
		};
		const report = await runCatalogReplay(
			batchedClient,
			mkMeta({ winnerTokenId: TOK_A }),
			[
				{
					spec: "RN1_V2",
					config: resolveReplayConfig("RN1_V2").config,
					hash: "h1",
				},
			],
			{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
			{
				cycleMs: 5000,
				startingBalanceUsdc: 1000,
				markoutsMs: [60_000, 300_000],
				depthSampleMs: 500,
			},
		);
		const arm = report.arms[0];
		expect(arm?.result.fills.length).toBe(1);
		expect(arm?.result.fills[0]?.shares).toBeCloseTo(5.0, 9);
		expect(arm?.makerRebateUsdc).toBeCloseTo(0.012, 9);
		expect(seenOpts[0]?.includeState).toBe(true);
		expect(seenOpts[0]?.depthSampleMs).toBe(500);
	});

	it("makes depthCollapsePauseMs=2000 reachable with depthSampleMs=500 at cycleMs=5000 (last 2s) and cycleMs=1000 (all drops)", async () => {
		const tokKeyA = `${COND}-${TOK_A}.POLYMARKET`;
		const tokKeyB = `${COND}-${TOK_B}.POLYMARKET`;
		const runScenario = async (
			cycleMs: number,
			depthSampleMs: number | null,
			dropOffsetFromCycleEndMs: number,
		) => {
			let curMs = BASE_MS;
			const endMs = BASE_MS + 10_000;
			const dropMs = BASE_MS + cycleMs - dropOffsetFromCycleEndMs;
			const c: CatalogReplayClient = {
				async advance(untilMs, opts) {
					curMs = untilMs;
					const dropped = curMs >= dropMs && curMs <= dropMs + 2000;
					const books = {
						[tokKeyA]: {
							bid: 0.48,
							ask: 0.5,
							bid_size: 100,
							ask_size: 100,
							bid_depth_2c: dropped ? 20 : 200,
							epoch: 1,
						},
						[tokKeyB]: {
							bid: 0.5,
							ask: 0.52,
							bid_size: 100,
							ask_size: 100,
							bid_depth_2c: dropped ? 20 : 200,
							epoch: 1,
						},
					};
					const depth_frames =
						opts?.depthSampleMs != null
							? {
									[tokKeyA]: [
										{
											t: dropMs - 500,
											bid: 0.48,
											ask: 0.5,
											bid_depth_2c: 200,
											epoch: 1,
											boot_id: "b1",
										},
										{
											t: dropMs,
											bid: 0.48,
											ask: 0.5,
											bid_depth_2c: 20,
											epoch: 1,
											boot_id: "b1",
										},
									].filter((f) => f.t <= curMs && f.t > curMs - cycleMs),
									[tokKeyB]: [
										{
											t: dropMs - 500,
											bid: 0.5,
											ask: 0.52,
											bid_depth_2c: 200,
											epoch: 1,
											boot_id: "b1",
										},
										{
											t: dropMs,
											bid: 0.5,
											ask: 0.52,
											bid_depth_2c: 20,
											epoch: 1,
											boot_id: "b1",
										},
									].filter((f) => f.t <= curMs && f.t > curMs - cycleMs),
								}
							: undefined;
					return {
						now_ns: curMs * 1_000_000,
						boot_id: "root-a",
						paperBootId: "b1",
						exhausted: curMs >= endMs,
						instrument_updates: 2,
						book_resets: 0,
						tape_gap_count: 0,
						read_error_count: 0,
						subscribed: [tokKeyA, tokKeyB],
						books,
						...(depth_frames ? { depth_frames, depth_invalidated: [] } : {}),
						open_orders: {},
						fills: {},
					};
				},
				async state() {
					return {
						now_ns: curMs * 1_000_000,
						boot_id: "root-a",
						paperBootId: "b1",
						exhausted: curMs >= endMs,
						subscribed: [tokKeyA, tokKeyB],
						books: {
							[tokKeyA]: {
								bid: 0.48,
								ask: 0.5,
								bid_size: 100,
								ask_size: 100,
								bid_depth_2c: 200,
								epoch: 1,
							},
							[tokKeyB]: {
								bid: 0.5,
								ask: 0.52,
								bid_size: 100,
								ask_size: 100,
								bid_depth_2c: 200,
								epoch: 1,
							},
						},
					};
				},
				async placeMaker() {
					throw new Error("unexpected");
				},
				async cancel() {
					return true;
				},
				async orders() {
					return [];
				},
				async history() {
					return [];
				},
				async balance() {
					return { cash: 1000, free: 1000, locked: 0, starting_balance: 1000 };
				},
				async commandsBatch(cmds) {
					return {
						boot_id: "root-a",
						paperBootId: "b1",
						results: cmds.map((cmd, index) => ({
							index,
							op: cmd.op,
							status: cmd.op === "cancel" ? 204 : 422,
							boot_id: "b1",
							...(cmd.op === "place_maker" ? { detail: "stub" } : {}),
						})),
					};
				},
			};
			const cfg = resolveReplayConfig(
				"RN1_V2,depthCollapsePauseMs=2000",
			).config;
			const rep = await runCatalogReplay(
				c,
				mkMeta(),
				[{ spec: "dc", config: cfg, hash: "dc" }],
				{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
				{
					cycleMs,
					startingBalanceUsdc: 1000,
					markoutsMs: [60_000, 300_000],
					depthSampleMs,
				},
			);
			return (
				rep.arms[0]?.result.refusedByReason[
					"depth_collapse_pause:dual_bid_depth_collapse"
				] ?? 0
			);
		};

		expect(await runScenario(5000, null, 1000)).toBe(0);
		expect(await runScenario(5000, 500, 1000)).toBeGreaterThan(0);
		expect(await runScenario(1000, 500, 500)).toBeGreaterThan(0);
	});

	it("plans deterministic LPT event shards, never splits events, and enforces RSS pre-launch guard", () => {
		const mkM = (idx: number, eventSlug: string, bytes: number) => ({
			conditionId: `0x${idx.toString(16).padStart(64, "0")}`,
			eventSlug,
			marketSlug: `${eventSlug}-m${idx}`,
			question: null,
			gameStartTime: null,
			endDateIso: null,
			tickSize: 0.01,
			minOrderShares: 5,
			minOrderUsdc: null,
			winnerTokenId: null,
			tokens: [
				{ tokenId: `${idx}a`, outcome: "A" },
				{ tokenId: `${idx}b`, outcome: "B" },
			] as const,
			bytes,
		});
		const meta: CatalogReplayMeta = {
			startMs: BASE_MS,
			endMs: BASE_MS + 60_000,
			eventBytes: {
				"ev-heavy": 1000,
				"ev-b": 600,
				"ev-a": 600,
				"ev-small": 200,
			},
			markets: [
				mkM(1, "ev-heavy", 600),
				mkM(2, "ev-heavy", 400),
				mkM(3, "ev-b", 600),
				mkM(4, "ev-a", 600),
				mkM(5, "ev-small", 200),
			],
		};
		const plan = planEventShards(meta, 2);
		expect(plan.workers).toBe(2);
		expect(plan.throttled).toBe(false);
		expect(plan.exceedsLimit).toBe(false);
		// ev-heavy (1000) -> bin 0; ev-a (600, lex < ev-b) -> bin 1; ev-b (600) -> bin 1; ev-small (200) -> bin 0.
		expect(plan.shards[0]?.eventSlugs).toEqual(["ev-heavy", "ev-small"]);
		expect(plan.shards[1]?.eventSlugs).toEqual(["ev-a", "ev-b"]);
		// Single event never splits even when 2 workers requested.
		const single = planEventShards(
			{ ...meta, markets: [mkM(1, "ev-heavy", 600), mkM(2, "ev-heavy", 400)] },
			2,
		);
		expect(single.workers).toBe(1);
		// 92 mkts / 2 shards = 2*(300 + 276) + 350 = 1502 MiB (allowed).
		const mkts92 = Array.from({ length: 92 }, (_, i) =>
			mkM(i + 1, `ev-${i % 2}`, 100),
		);
		const p92 = planEventShards({ startMs: 0, endMs: 1, markets: mkts92 }, 2);
		expect(p92.workers).toBe(2);
		expect(p92.estimatedMb).toBe(
			2 *
				(CATALOG_RSS_CONSTANTS.BASE_SIDECAR_MB +
					46 * CATALOG_RSS_CONSTANTS.MB_PER_MARKET) +
				CATALOG_RSS_CONSTANTS.TS_CLIENT_MB,
		);
		expect(p92.estimatedMb).toBe(1502);
		// 400 mkts / 2 shards = 3350 MiB -> throttles to workers=1 (3050 MiB).
		const mkts400 = Array.from({ length: 400 }, (_, i) =>
			mkM(i + 1, `ev-${i % 2}`, 100),
		);
		const p400 = planEventShards({ startMs: 0, endMs: 1, markets: mkts400 }, 2);
		expect(p400.workers).toBe(1);
		expect(p400.throttled).toBe(true);
		expect(p400.exceedsLimit).toBe(false);
		expect(p400.estimatedMb).toBe(3050);
		// 500 mkts -> exceeds 3072 even at workers=1.
		const mkts500 = Array.from({ length: 500 }, (_, i) =>
			mkM(i + 1, `ev-${i % 2}`, 100),
		);
		const p500 = planEventShards({ startMs: 0, endMs: 1, markets: mkts500 }, 2);
		expect(p500.workers).toBe(1);
		expect(p500.exceedsLimit).toBe(true);
		expect(p500.warning).toContain("3072");

		// 500 mkts with 7 workers and 12288 MiB limit (16 GiB sandbox) -> fits cleanly.
		const mkts500TenEv = Array.from({ length: 500 }, (_, i) =>
			mkM(i + 1, `ev-${i % 10}`, 100),
		);
		const p500Big = planEventShards(
			{ startMs: 0, endMs: 1, markets: mkts500TenEv },
			7,
			12288,
		);
		expect(p500Big.workers).toBe(7);
		expect(p500Big.throttled).toBe(false);
		expect(p500Big.exceedsLimit).toBe(false);
		expect(p500Big.estimatedMb).toBe(7 * 300 + 500 * 6 + 350);

		// Graceful step-down: 310 mkts, 4 requested, limit 3072 -> steps down 4 -> 2 (not 4 -> 1).
		const mkts310 = Array.from({ length: 310 }, (_, i) =>
			mkM(i + 1, `ev-${i % 10}`, 100),
		);
		const p310Step = planEventShards(
			{ startMs: 0, endMs: 1, markets: mkts310 },
			4,
			3072,
		);
		expect(p310Step.workers).toBe(2);
		expect(p310Step.throttled).toBe(true);
		expect(p310Step.exceedsLimit).toBe(false);
		expect(p310Step.estimatedMb).toBe(2 * 300 + 310 * 6 + 350);
		expect(p310Step.warning).toContain("workers=2");

		// Rejects invalid rssPrelaunchLimitMb.
		expect(() =>
			planEventShards({ startMs: 0, endMs: 1, markets: mkts92 }, 2, 256),
		).toThrow(/rssPrelaunchLimitMb/);
	});

	it("merges sharded reports deterministically with fill-weighted markouts, health dedupe/sum, and sharded_sum warning", () => {
		const c1 = `0x${"1".repeat(64)}`;
		const c2 = `0x${"2".repeat(64)}`;
		const makeMeta = (cond: string, slug: string): CatalogReplayMeta => ({
			startMs: BASE_MS,
			endMs: BASE_MS + 60_000,
			markets: [
				{
					conditionId: cond,
					eventSlug: slug,
					marketSlug: slug,
					question: null,
					gameStartTime: null,
					endDateIso: null,
					tickSize: 0.01,
					minOrderShares: 5,
					minOrderUsdc: null,
					winnerTokenId: `${cond}-a`,
					tokens: [
						{ tokenId: `${cond}-a`, outcome: "A" },
						{ tokenId: `${cond}-b`, outcome: "B" },
					],
				},
			],
		});
		const mkShard = (
			cond: string,
			slug: string,
			fills: { t: number; m60: number | null; m300: number | null }[],
			net: number,
			freeBal: number,
			bootChanges: number,
			tapeGaps: number,
			bookResets: number,
			instrumentUpdates: number,
			readErrors: number,
			healthDetails?: CatalogReplayReport["healthDetails"],
			historyTruncated = false,
		): CatalogReplayReport => ({
			banner: REPLAY_CHOOSES_NEVER_JUDGES,
			startMs: BASE_MS,
			endMs: BASE_MS + 60_000,
			cycles: 12,
			warnings: ["shared warning"],
			health: {
				bootChanges,
				tapeGaps,
				feedGapUnknownEvents: 1,
				readErrors,
				instrumentUpdates,
				bookResets,
				stateLostEvents: 0,
				accountFaults: 0,
				placeRefused: 2,
				placeRefusedByReason: { post_only: 2 },
				historyTruncated,
			},
			healthDetails,
			arms: [
				{
					accountId: "arm-0",
					spec: "R",
					hash: "h0",
					feesUsdc: 0.5,
					makerRebateUsdc: 0.25,
					unpricedMarkets: [],
					finalBalance: {
						cash: freeBal + 10,
						free: freeBal,
						locked: 10,
						starting_balance: 1000,
					},
					eventNets: [
						{
							eventSlug: slug,
							fills: fills.length,
							markets: 1,
							settledMarkets: 1,
							net,
						},
					],
					result: {
						cycles: 12,
						endMs: BASE_MS + 60_000,
						plans: 10,
						postOnlyRejects: 1,
						hedgeCapBound: 2,
						hedgeLotsUnknown: 0,
						refusedByReason: { spread: 3 },
						fills: fills.map((f, idx) => ({
							t: f.t,
							conditionId: cond,
							tokenId: `${cond}-a`,
							price: 0.45,
							shares: 5 + idx * 0.001,
							queueAheadAtPlacement: 10,
							markoutCents: [f.m60, f.m300],
						})),
						markets: [
							{
								conditionId: cond,
								slug,
								fills: fills.length,
								costUsdc: 10,
								valueUsdc: 10 + net,
								netUsdc: net,
								settled: true,
								held: [],
							},
						],
					},
				},
			],
		});

		const shB = mkShard(
			c2,
			"ev-b",
			Array.from({ length: 9 }, (_, i) => ({
				t: BASE_MS + i * 1000,
				m60: 0,
				m300: 0,
			})),
			-2,
			400, // used 600
			1,
			2,
			3,
			4,
			1,
			{
				bootChangeKeys: ["b1"],
				tapeGapKeys: ["g1", "g2"],
				globalReadErrors: ["e-shared"],
				shardReadErrors: 1,
			},
			false,
		);
		const shA = mkShard(
			c1,
			"ev-a",
			[{ t: BASE_MS + 500, m60: 10, m300: null }],
			5,
			350, // used 650 -> totalUsed = 1250 > 1000!
			1,
			2,
			1,
			2,
			1,
			{
				bootChangeKeys: ["b1"],
				tapeGapKeys: ["g2", "g3"],
				globalReadErrors: ["e-shared"],
				shardReadErrors: 2,
			},
			true,
		);
		const merged = mergeCatalogReplayReports([shB, shA], {
			startingBalanceUsdc: 1000,
			meta: {
				startMs: BASE_MS,
				endMs: BASE_MS + 60_000,
				markets: [
					...makeMeta(c1, "ev-a").markets,
					...makeMeta(c2, "ev-b").markets,
				],
			},
		});
		expect(merged.arms[0]?.eventNets.map((e) => e.eventSlug)).toEqual([
			"ev-a",
			"ev-b",
		]);
		expect(merged.arms[0]?.result.markets.map((m) => m.conditionId)).toEqual([
			c1,
			c2,
		]);
		expect(merged.arms[0]?.feesUsdc).toBe(1.0);
		expect(merged.arms[0]?.makerRebateUsdc).toBe(0.5);
		expect(merged.arms[0]?.result.refusedByReason).toEqual({ spread: 6 });
		expect(merged.arms[0]?.finalBalance?.balanceMode).toBe("sharded_sum");
		expect(merged.arms[0]?.finalBalance?.cash).toBe(410 + 360);
		expect(merged.arms[0]?.finalBalance?.starting_balance).toBe(2000);
		expect(merged.warnings.filter((w) => w === "shared warning")).toHaveLength(
			1,
		);
		expect(merged.warnings.some((w) => w.includes("sharded_sum"))).toBe(true);
		expect(merged.warnings.some((w) => w.includes("2000.00"))).toBe(true);
		// Exact dedupe with healthDetails:
		expect(merged.health.bootChanges).toBe(1);
		expect(merged.health.tapeGaps).toBe(3);
		expect(merged.health.readErrors).toBe(4); // 1 shared + 1 + 2 shard errors
		// Summed disjoint counters:
		expect(merged.health.bookResets).toBe(4);
		expect(merged.health.instrumentUpdates).toBe(6);
		expect(merged.health.placeRefused).toBe(4);
		expect(merged.health.placeRefusedByReason).toEqual({ post_only: 4 });
		expect(merged.health.historyTruncated).toBe(true);

		// Fallback max when healthDetails absent.
		const mergedMax = mergeCatalogReplayReports(
			[
				{ ...shA, healthDetails: undefined },
				{ ...shB, healthDetails: undefined },
			],
			{ startingBalanceUsdc: 1000 },
		);
		expect(mergedMax.health.bootChanges).toBe(1);
		expect(mergedMax.health.tapeGaps).toBe(2);
		expect(mergedMax.health.readErrors).toBe(1);

		// bug.5352: gammaRefreshErrors deduplicates with Math.max (never sums); gammaRefreshOk ANDs across shards.
		const mergedGamma = mergeCatalogReplayReports(
			[
				{
					...shA,
					health: {
						...shA.health,
						gammaRefreshOk: true,
						gammaRefreshErrors: 0,
					},
				},
				{
					...shB,
					health: {
						...shB.health,
						gammaRefreshOk: false,
						gammaRefreshErrors: 2,
					},
				},
			],
			{ startingBalanceUsdc: 1000 },
		);
		expect(mergedGamma.health.gammaRefreshOk).toBe(false);
		expect(mergedGamma.health.gammaRefreshErrors).toBe(2);

		// Fill-weighted markouts: (1*10 + 9*0) / 10 = 1.0c, NOT mean-of-means 5.0c!
		const jsonOut = buildCatalogReplayJson(merged, {
			queueMode: "strict",
			cycleMs: 5000,
			startingBalanceUsdc: 1000,
		});
		expect(jsonOut.arms[0]?.markout60sMeanCents).toBeCloseTo(1.0, 12);
		expect(jsonOut.arms[0]?.markout300sMeanCents).toBeCloseTo(0.0, 12);
		expect(jsonOut.arms[0]?.settledNetUsdc).toBe(3);
		expect(jsonOut.arms[0]?.fillsCount).toBe(10);

		// Reject duplicate eventSlug across shards.
		expect(() =>
			mergeCatalogReplayReports([shA, shA], { startingBalanceUsdc: 1000 }),
		).toThrow(/split across shards/);

		// bug.5349: Hamilton largest-remainder cents, empty-shard handling, and tiny float guard.
		const a3 = [0, 1, 2].map((i) =>
			computeShardStartingBalanceUsdc({
				startingBalanceUsdc: 100,
				totalMarkets: 3,
				shardMarkets: 1,
				shardIndex: i,
				shardMarketCounts: [1, 1, 1],
			}),
		);
		expect(a3).toEqual([33.34, 33.33, 33.33]);
		expect(Math.round(a3.reduce((x, y) => x + y, 0) * 100)).toBe(10000);

		const a7 = [0, 1, 2, 3, 4, 5, 6].map((i) =>
			computeShardStartingBalanceUsdc({
				startingBalanceUsdc: 100,
				totalMarkets: 7,
				shardMarkets: 1,
				shardIndex: i,
				shardMarketCounts: [1, 1, 1, 1, 1, 1, 1],
			}),
		);
		expect(a7).toEqual([14.29, 14.29, 14.29, 14.29, 14.28, 14.28, 14.28]);
		expect(Math.round(a7.reduce((x, y) => x + y, 0) * 100)).toBe(10000);

		const skewed = [304, 1, 1, 1, 1, 1, 1];
		const aSkew = skewed.map((c, i) =>
			computeShardStartingBalanceUsdc({
				startingBalanceUsdc: null,
				totalMarkets: 310,
				shardMarkets: c,
				shardIndex: i,
				shardMarketCounts: skewed,
			}),
		);
		expect(aSkew.reduce((x, y) => x + y, 0)).toBe(310_000);
		expect(
			computeShardStartingBalanceUsdc({
				startingBalanceUsdc: null,
				totalMarkets: 0,
				shardMarkets: 0,
				shardIndex: 0,
				shardMarketCounts: [0, 0],
			}),
		).toBe(1000);
		expect(
			computeShardStartingBalanceUsdc({
				startingBalanceUsdc: null,
				totalMarkets: 0,
				shardMarkets: 0,
				shardIndex: 1,
				shardMarketCounts: [0, 0],
			}),
		).toBe(0);
		expect(() =>
			computeShardStartingBalanceUsdc({
				startingBalanceUsdc: 0.01,
				totalMarkets: 2,
				shardMarkets: 1,
				shardIndex: 0,
				shardMarketCounts: [1, 1],
			}),
		).toThrow(/\$0\.01 per active shard/);

		// bug.5349: lost finalBalance emits warning even when ALL shards lost balance (bals.length === 0).
		const shAArm0 = shA.arms[0];
		const shBArm0 = shB.arms[0];
		if (!shAArm0 || !shBArm0) throw new Error("expected arm 0");
		const allLost = mergeCatalogReplayReports(
			[
				{ ...shA, arms: [{ ...shAArm0, finalBalance: null }] },
				{ ...shB, arms: [{ ...shBArm0, finalBalance: null }] },
			],
			{ startingBalanceUsdc: 2000 },
		);
		expect(allLost.arms[0]?.finalBalance).toBeNull();
		expect(
			allLost.warnings.some((w) => w.includes("lost finalBalance on 2/2")),
		).toBe(true);

		// bug.5349: freeBalanceRejects sums across shards and warns loudly.
		const fbrMerged = mergeCatalogReplayReports(
			[
				{
					...shA,
					health: { ...shA.health, freeBalanceRejects: 12 },
				},
				{
					...shB,
					health: { ...shB.health, freeBalanceRejects: 5 },
				},
			],
			{ startingBalanceUsdc: 2000 },
		);
		expect(fbrMerged.health.freeBalanceRejects).toBe(17);
		expect(
			fbrMerged.warnings.some((w) => w.includes("17 insufficient_balance")),
		).toBe(true);
	});

	it("validates loadConditionsFile and new CLI sharding args", () => {
		const dir = mkdtempSync(join(tmpdir(), "poly-conds-"));
		try {
			const many = Array.from(
				{ length: 2500 },
				(_, i) => `0x${(i + 1).toString(16).padStart(64, "0")}`,
			);
			const jPath = join(dir, "conds.json");
			writeFileSync(
				jPath,
				`${JSON.stringify({ schemaVersion: 1, conditions: [many[0]?.toUpperCase(), ...many.slice(1)] })}\n`,
				"utf8",
			);
			expect(loadConditionsFile(jPath)).toHaveLength(2500);

			const tPath = join(dir, "conds.txt");
			writeFileSync(tPath, `# comment\n\n${many[0]}\n`, "utf8");
			expect(loadConditionsFile(tPath)).toEqual([many[0]]);

			const badVer = join(dir, "bad.json");
			writeFileSync(
				badVer,
				JSON.stringify({ schemaVersion: 2, conditions: [many[0]] }),
				"utf8",
			);
			expect(() => loadConditionsFile(badVer)).toThrow(/schemaVersion/);

			const linkPath = join(dir, "link.json");
			symlinkSync(jPath, linkPath);
			expect(() => loadConditionsFile(linkPath)).toThrow(/symlink/);

			const parsed = parseArgs([
				"--sidecar-urls",
				"http://127.0.0.1:1,http://127.0.0.1:2",
				"--shard-conditions-files",
				`${jPath},${tPath}`,
				"--conditions-file",
				tPath,
				"--workers",
				"2",
			]);
			expect(parsed.sidecarUrls).toBe("http://127.0.0.1:1,http://127.0.0.1:2");
			expect(parsed.workers).toBe(2);
			expect(parsed.conditionsFile).toBe(tPath);

			// planEventShards forces workers=1 on non-hex conditionId.
			const nonHexPlan = planEventShards(
				{
					startMs: 0,
					endMs: 1,
					markets: [
						{
							conditionId: "cond-non-hex-a",
							eventSlug: "ev-a",
							marketSlug: "m-a",
							question: null,
							gameStartTime: null,
							endDateIso: null,
							tickSize: 0.01,
							minOrderShares: 5,
							minOrderUsdc: null,
							winnerTokenId: null,
							tokens: [
								{ tokenId: "1", outcome: "A" },
								{ tokenId: "2", outcome: "B" },
							],
						},
						{
							conditionId: "cond-non-hex-b",
							eventSlug: "ev-b",
							marketSlug: "m-b",
							question: null,
							gameStartTime: null,
							endDateIso: null,
							tickSize: 0.01,
							minOrderShares: 5,
							minOrderUsdc: null,
							winnerTokenId: null,
							tokens: [
								{ tokenId: "3", outcome: "A" },
								{ tokenId: "4", outcome: "B" },
							],
						},
					],
				},
				2,
			);
			expect(nonHexPlan.workers).toBe(1);
			expect(nonHexPlan.throttled).toBe(true);
			expect(nonHexPlan.warning).toContain("non-hex");

			// CLI main() fails closed on --sidecar-url + --workers 2, --sidecar-urls + --workers 2, empty CSV segment, and duplicate URLs.
			const cliPath = join(process.cwd(), "../scripts/quant/catalog-replay.ts");
			const tsxBin = join(process.cwd(), "../node_modules/.bin/tsx");
			const metaPath = join(dir, "meta.json");
			writeFileSync(
				metaPath,
				JSON.stringify({
					startMs: BASE_MS,
					endMs: BASE_MS + 5000,
					markets: [
						{
							conditionId: many[0],
							eventSlug: "ev-1",
							marketSlug: "m-1",
							question: null,
							gameStartTime: null,
							endDateIso: null,
							tickSize: 0.01,
							minOrderShares: 5,
							minOrderUsdc: null,
							winnerTokenId: null,
							tokens: [
								{ tokenId: "10", outcome: "A" },
								{ tokenId: "11", outcome: "B" },
							],
						},
						{
							conditionId: many[1],
							eventSlug: "ev-2",
							marketSlug: "m-2",
							question: null,
							gameStartTime: null,
							endDateIso: null,
							tickSize: 0.01,
							minOrderShares: 5,
							minOrderUsdc: null,
							winnerTokenId: null,
							tokens: [
								{ tokenId: "20", outcome: "A" },
								{ tokenId: "21", outcome: "B" },
							],
						},
					],
				}),
			);
			const badCliCases: { args: string[]; match: RegExp }[] = [
				{
					args: [
						"--sidecar-url",
						"http://127.0.0.1:9",
						"--meta",
						metaPath,
						"--config",
						"R",
						"--workers",
						"2",
					],
					match: /forces workers=1/,
				},
				{
					args: [
						"--sidecar-urls",
						"http://127.0.0.1:9,http://127.0.0.1:10",
						"--shard-conditions-files",
						`${jPath},${tPath}`,
						"--meta",
						metaPath,
						"--config",
						"R",
						"--workers",
						"2",
					],
					match: /cannot be combined with --sidecar-urls/,
				},
				{
					args: [
						"--sidecar-urls",
						"http://127.0.0.1:9,",
						"--shard-conditions-files",
						`${jPath},${tPath}`,
						"--meta",
						metaPath,
						"--config",
						"R",
					],
					match: /empty entries/,
				},
				{
					args: [
						"--sidecar-urls",
						"http://127.0.0.1:9,http://127.0.0.1:9/",
						"--shard-conditions-files",
						`${jPath},${tPath}`,
						"--meta",
						metaPath,
						"--config",
						"R",
					],
					match: /duplicate URL/,
				},
				{
					args: [
						"--sidecar-urls",
						"http://127.0.0.1:9,http://127.0.0.1:10",
						"--shard-conditions-files",
						`${tPath},${join(dir, "only-two.txt")}`,
						"--meta",
						metaPath,
						"--config",
						"R",
					],
					match: /not covered/,
				},
			];
			writeFileSync(join(dir, "only-two.txt"), `${many[2]}\n`, "utf8");
			for (const c of badCliCases) {
				const res = spawnSync(tsxBin, [cliPath, ...c.args], {
					encoding: "utf8",
				});
				expect(res.status).not.toBe(0);
				expect(res.stderr).toMatch(c.match);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("matches unsharded runCatalogReplay bit-identically across 2 events, 2 arms, fills, fees, rebates, and health dedupe/sum", async () => {
		const condA = `0x${"a".repeat(64)}`;
		const condB = `0x${"b".repeat(64)}`;
		const mkEventMkt = (
			cond: string,
			slug: string,
			tok0: string,
			tok1: string,
			winner: string,
		) => ({
			conditionId: cond,
			eventSlug: slug,
			marketSlug: slug,
			question: slug,
			gameStartTime: null,
			endDateIso: null,
			tickSize: 0.01,
			minOrderShares: 5,
			minOrderUsdc: null,
			winnerTokenId: winner,
			tokens: [
				{ tokenId: tok0, outcome: "A" },
				{ tokenId: tok1, outcome: "B" },
			] as const,
		});
		const fullMeta: CatalogReplayMeta = {
			startMs: BASE_MS,
			endMs: BASE_MS + 70_000,
			markets: [
				mkEventMkt(condA, "ev-alpha", "1001", "1002", "1001"),
				mkEventMkt(condB, "ev-beta", "2001", "2002", "2002"),
			],
		};

		const makeEventClient = (
			allowedConds: readonly string[],
		): CatalogReplayClient => {
			let nowMs = BASE_MS;
			const allow = new Set(allowedConds);
			const nextSeq = new Map<string, number>();
			let orderSeq = 0;
			const liveOrders = new Map<
				string,
				{
					order_id: string;
					client_order_id: string;
					token_id: string;
					cond: string;
					limit: number;
					shares: number;
					filled: boolean;
				}[]
			>();
			const pendingFills = new Map<
				string,
				{
					seq: number;
					order_id: string;
					client_order_id: string;
					token_id: string;
					side: string;
					qty: number;
					notional: number;
					avg_price: number;
					fee_usdc: number;
					maker_rebate_usdc: number;
					liquidity: string;
					ts_event_ns: number;
					status: string;
				}[]
			>();
			const cashByAcct = new Map<string, number>();
			const activeTokens = fullMeta.markets
				.filter((m) => allow.has(m.conditionId))
				.flatMap((m) =>
					m.tokens.map((t) => ({ cond: m.conditionId, tok: t.tokenId })),
				);
			const bookMap = () => {
				const out: Record<
					string,
					{
						bid: number;
						ask: number;
						bid_size: number;
						ask_size: number;
						bid_depth_2c: number;
						epoch: number;
					}
				> = {};
				const drift = nowMs >= BASE_MS + 60_000 ? 0.04 : 0;
				for (const tk of activeTokens) {
					out[`${tk.cond}-${tk.tok}.POLYMARKET`] = {
						bid: Number((0.46 + drift).toFixed(2)),
						ask: Number((0.48 + drift).toFixed(2)),
						bid_size: 50,
						ask_size: 50,
						bid_depth_2c: 100,
						epoch: 1,
					};
				}
				return out;
			};
			const bookResets =
				(allow.has(condA) ? 1 : 0) + (allow.has(condB) ? 2 : 0);
			const instrumentUpdates = activeTokens.length;
			const shardReadErrs =
				(allow.has(condA) ? 1 : 0) + (allow.has(condB) ? 1 : 0);
			const globalErrs = ["feed_markers:0001.parquet:OSError"];
			const tapeGapKeys = ["boot-1|12345|overflow"];
			const bootChangeKeys = ["root|1|boot-0|boot-1"];

			return {
				async advance(untilMs, opts) {
					nowMs = Math.min(untilMs, BASE_MS + 70_000);
					// Fill all resting orders on step >= BASE_MS + 5_000 with fees & rebates.
					if (nowMs >= BASE_MS + 5_000) {
						for (const [acct, list] of liveOrders) {
							for (const o of list) {
								if (o.filled) continue;
								o.filled = true;
								const seq = (nextSeq.get(acct) ?? 0) + 1;
								nextSeq.set(acct, seq);
								const notional = o.shares * o.limit;
								const fee = o.cond === condA ? 0.12 : 0.08;
								const rebate = o.cond === condA ? 0.03 : 0.02;
								cashByAcct.set(
									acct,
									(cashByAcct.get(acct) ?? 1000) - notional - fee + rebate,
								);
								const evs = pendingFills.get(acct) ?? [];
								evs.push({
									seq,
									order_id: o.order_id,
									client_order_id: o.client_order_id,
									token_id: o.token_id,
									side: "BUY",
									qty: o.shares,
									notional,
									avg_price: o.limit,
									fee_usdc: fee,
									maker_rebate_usdc: rebate,
									liquidity: "MAKER",
									ts_event_ns: nowMs * 1_000_000,
									status: "FILLED",
								});
								pendingFills.set(acct, evs);
							}
						}
					}
					const books = bookMap();
					const open_orders: Record<
						string,
						{ status: number; orders: PaperOrderReceipt[] }
					> = {};
					for (const acct of opts?.openOrdersAccounts ?? []) {
						const rem = (liveOrders.get(acct) ?? [])
							.filter((o) => !o.filled)
							.map((o) => ({
								order_id: o.order_id,
								client_order_id: o.client_order_id,
								status: "open",
								filled_size_usdc: 0,
								total_shares: o.shares,
								submitted_at: new Date(nowMs).toISOString(),
								attributes: {
									token_id: o.token_id,
									originalSize: o.shares,
									sizeMatched: 0,
								},
							}));
						open_orders[acct] = { status: 200, orders: rem };
					}
					const fills: Record<
						string,
						{
							status: number;
							cursor: number;
							events: NonNullable<ReturnType<typeof pendingFills.get>>;
						}
					> = {};
					for (const [acct, cur] of Object.entries(opts?.fillCursors ?? {})) {
						const evs = (pendingFills.get(acct) ?? []).filter(
							(e) => e.seq > cur,
						);
						fills[acct] = {
							status: 200,
							cursor: nextSeq.get(acct) ?? 0,
							events: evs,
						};
					}
					return {
						now_ns: nowMs * 1_000_000,
						boot_id: "boot-1",
						paperBootId: "boot-1",
						exhausted: nowMs >= BASE_MS + 70_000,
						instrument_updates: instrumentUpdates,
						book_resets: bookResets,
						tape_gap_count: tapeGapKeys.length,
						read_error_count: globalErrs.length + shardReadErrs,
						subscribed: Object.keys(books),
						books,
						open_orders,
						fills,
					};
				},
				async state() {
					const books = bookMap();
					return {
						now_ns: nowMs * 1_000_000,
						boot_id: "boot-0",
						paperBootId: "boot-0",
						exhausted: nowMs >= BASE_MS + 70_000,
						subscribed: Object.keys(books),
						books,
					};
				},
				async commandsBatch(cmds) {
					return {
						boot_id: "boot-1",
						paperBootId: "boot-1",
						results: cmds.map((cmd, index) => {
							if (cmd.op === "cancel") {
								const list = liveOrders.get(cmd.account_id) ?? [];
								liveOrders.set(
									cmd.account_id,
									list.filter((o) => o.order_id !== cmd.order_id),
								);
								return {
									index,
									op: "cancel" as const,
									status: 204,
									boot_id: "boot-1",
								};
							}
							const req = cmd.request;
							orderSeq += 1;
							const cond = req.market_id.split(":").pop() as string;
							const oid = `${req.account_id}-${cond.slice(-4)}-${orderSeq}`;
							const shares = req.size_usdc / req.limit_price;
							const list = liveOrders.get(req.account_id) ?? [];
							list.push({
								order_id: oid,
								client_order_id: req.client_order_id,
								token_id: req.token_id,
								cond,
								limit: req.limit_price,
								shares,
								filled: false,
							});
							liveOrders.set(req.account_id, list);
							return {
								index,
								op: "place_maker" as const,
								status: 200,
								boot_id: "boot-1",
								body: {
									order_id: oid,
									client_order_id: req.client_order_id,
									status: "open",
									filled_size_usdc: 0,
									total_shares: shares,
									submitted_at: new Date(nowMs).toISOString(),
									bootId: "boot-1",
									attributes: {
										token_id: req.token_id,
										originalSize: shares,
										sizeMatched: 0,
									},
								},
							};
						}),
					};
				},
				async placeMaker() {
					throw new Error("unexpected legacy placeMaker");
				},
				async cancel() {
					throw new Error("unexpected legacy cancel");
				},
				async orders() {
					return [];
				},
				async history() {
					return [];
				},
				async balance(acct) {
					const cash = cashByAcct.get(acct) ?? 1000;
					return { cash, free: cash, locked: 0, starting_balance: 1000 };
				},
				async replayHealth() {
					return {
						boot_change_keys: bootChangeKeys,
						tape_gap_keys: tapeGapKeys,
						global_read_errors: globalErrs,
						shard_read_errors: shardReadErrs,
					};
				},
			};
		};

		// Two arms with different target bids so pairedDifference is non-trivial.
		const armSpecs = [
			{ spec: "BASE", config: CFG, hash: "h0" },
			{ spec: "CHAL", config: { ...CFG, sizeShares: 10 }, hash: "h1" },
		];
		const plannerFor = {
			plan: (
				input: Parameters<typeof planTwoSidedQuotes>[0],
				config: Parameters<typeof planTwoSidedQuotes>[1],
			): ReturnType<typeof planTwoSidedQuotes> => {
				const bid = config.sizeShares > 5 ? 0.44 : 0.45;
				const wantsFirst = input.nowMs === BASE_MS;
				return {
					reason: wantsFirst ? "quote" : "empty",
					cancels: [],
					intents: wantsFirst
						? [
								{
									tokenId: input.tokens[0].tokenId,
									outcome: "A",
									side: "BUY" as const,
									level: 0,
									limitPrice: bid,
									sizeUsdc: config.sizeShares * bid,
									shares: config.sizeShares,
								},
							]
						: [],
					diagnostics: { fairA: 0.5 } as ReturnType<
						typeof planTwoSidedQuotes
					>["diagnostics"],
				} as unknown as ReturnType<typeof planTwoSidedQuotes>;
			},
			gameStateKey: marketMakerGameStateKey,
		};
		const opts = {
			cycleMs: 5_000,
			startingBalanceUsdc: 1_000,
			markoutsMs: [60_000, 300_000],
		};

		const unsharded = await runCatalogReplay(
			makeEventClient([condA, condB]),
			fullMeta,
			armSpecs,
			plannerFor,
			opts,
		);
		const shardA = await runCatalogReplay(
			makeEventClient([condA]),
			{
				...fullMeta,
				markets: [fullMeta.markets[0] as CatalogReplayMeta["markets"][number]],
			},
			armSpecs,
			plannerFor,
			opts,
		);
		const shardB = await runCatalogReplay(
			makeEventClient([condB]),
			{
				...fullMeta,
				markets: [fullMeta.markets[1] as CatalogReplayMeta["markets"][number]],
			},
			armSpecs,
			plannerFor,
			opts,
		);
		const sharded = mergeCatalogReplayReports([shardA, shardB], {
			startingBalanceUsdc: 1_000,
			meta: fullMeta,
		});

		const j1 = buildCatalogReplayJson(unsharded, {
			queueMode: "strict",
			cycleMs: 5_000,
			startingBalanceUsdc: 1_000,
		});
		const j2 = buildCatalogReplayJson(sharded, {
			queueMode: "strict",
			cycleMs: 5_000,
			startingBalanceUsdc: 1_000,
		});

		// Exact parity across fills, fees, rebates, eventNets, pairedDifference, pairingLine, weighted markouts, health.
		for (let i = 0; i < 2; i++) {
			expect(sharded.arms[i]?.result.fills).toEqual(
				unsharded.arms[i]?.result.fills,
			);
			expect(j2.arms[i]?.feesUsdc).toBeCloseTo(j1.arms[i]?.feesUsdc ?? 0, 12);
			expect(j2.arms[i]?.makerRebateUsdc).toBeCloseTo(
				j1.arms[i]?.makerRebateUsdc ?? 0,
				12,
			);
			expect(j2.arms[i]?.eventNets).toEqual(j1.arms[i]?.eventNets);
			expect(j2.arms[i]?.markout60sMeanCents).toBeCloseTo(
				j1.arms[i]?.markout60sMeanCents ?? 0,
				12,
			);
			expect(j2.arms[i]?.markout300sMeanCents).toBe(
				j1.arms[i]?.markout300sMeanCents,
			);
			expect(
				pairingLine(
					"",
					sharded.arms[i]?.spec ?? "",
					sharded.arms[i]?.result.markets ?? [],
				),
			).toBe(
				pairingLine(
					"",
					unsharded.arms[i]?.spec ?? "",
					unsharded.arms[i]?.result.markets ?? [],
				),
			);
		}
		expect(
			pairedDifference(
				sharded.arms[0]?.eventNets ?? [],
				sharded.arms[1]?.eventNets ?? [],
			),
		).toEqual(
			pairedDifference(
				unsharded.arms[0]?.eventNets ?? [],
				unsharded.arms[1]?.eventNets ?? [],
			),
		);
		expect(j1.health.bootChanges).toBe(1);
		expect(j2.health.bootChanges).toBe(1);
		expect(j2.health.bookResets).toBe(3); // 1 + 2
		expect(j2.health.instrumentUpdates).toBe(4); // 2 + 2
		expect(j2.health.tapeGaps).toBe(1); // global deduped
		expect(j2.health.readErrors).toBe(3); // 1 global + 1 shardA + 1 shardB

		// Partial healthDetails must fall back to Math.max (shards.every, not .some).
		const partialMerged = mergeCatalogReplayReports(
			[
				shardA,
				{
					...shardB,
					health: { ...shardB.health, readErrors: 9 },
					healthDetails: undefined,
				},
			],
			{ startingBalanceUsdc: 1_000, meta: fullMeta },
		);
		expect(partialMerged.health.readErrors).toBe(9);
	});

	it("keeps fill cost, pair cost, and settled PnL strictly ex-rebate (quant-proof-checklist #5)", async () => {
		const client = new FakeCatalogClient({
			fillPriceByAcct: { "arm-0": 0.44 },
			onAdvance: (t, self) => {
				if (t === BASE_MS + 5_000) {
					const orders = self.placed.filter((p) => p.account_id === "arm-0");
					const orderA = orders.find((p) => p.token_id === TOK_A);
					const orderB = orders.find((p) => p.token_id === TOK_B);
					const open = self as unknown as {
						openByAcct: Map<string, PaperOrderReceipt[]>;
						histByAcct: Map<string, PaperHistoryRow[]>;
					};
					const openList = open.openByAcct.get("arm-0") ?? [];
					const recA = orderA
						? openList.find((o) => o.attributes.tokenId === TOK_A)
						: undefined;
					const recB = orderB
						? openList.find((o) => o.attributes.tokenId === TOK_B)
						: undefined;
					if (recA) self.fillOrder("arm-0", recA.order_id, 5);
					if (recB) self.fillOrder("arm-0", recB.order_id, 5);
					const hist = open.histByAcct.get("arm-0") ?? [];
					for (const row of hist) {
						if (row.token_id === TOK_A) {
							Object.assign(row, { fees_usdc: 0.12, maker_rebate_usdc: 0.45 });
						} else if (row.token_id === TOK_B) {
							Object.assign(row, { fees_usdc: 0.08, maker_rebate_usdc: 0.35 });
						}
					}
				}
			},
		});
		const meta: CatalogReplayMeta = mkMeta({
			winnerTokenId: TOK_A,
			sport: "nba",
			marketType: "moneyline",
			negRisk: true,
			volumeUsd: 55_000,
			liquidityUsd: 3_200,
		});
		const twoSidedPlanner = {
			gameStateKey: marketMakerGameStateKey,
			plan(
				input: MarketMakerInput,
				config: MarketMakerConfig,
			): MarketMakerPlan {
				const intents =
					input.ownOrders.length > 0
						? []
						: [
								{
									tokenId: TOK_A,
									outcome: "Bears",
									level: 0,
									limitPrice: 0.45,
									shares: config.sizeShares,
									sizeUsdc: config.sizeShares * 0.45,
								},
								{
									tokenId: TOK_B,
									outcome: "Bills",
									level: 0,
									limitPrice: 0.45,
									shares: config.sizeShares,
									sizeUsdc: config.sizeShares * 0.45,
								},
							];
				return {
					status: "ready",
					reason: "quoted",
					detail: null,
					quotes: intents,
					intents,
					cancels: [],
					takes: [],
					diagnostics: { fairA: 0.5 },
				} as unknown as MarketMakerPlan;
			},
		};
		const report = await runCatalogReplay(
			client,
			meta,
			[{ spec: "R", config: CFG, hash: "h-exrebate" }],
			twoSidedPlanner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000, 300_000],
			},
		);

		const arm = report.arms[0];
		expect(arm).toBeDefined();
		const m = arm?.result.markets[0];
		expect(m).toBeDefined();
		const rawCostA = 5 * 0.44 + 0.12;
		const rawCostB = 5 * 0.44 + 0.08;
		const expectedTotalCost = rawCostA + rawCostB;
		const expectedValue = 5 * 1.0 + 5 * 0.0;
		const expectedNet = expectedValue - expectedTotalCost;

		// Rebates (0.80 total) must NOT reduce costUsdc, held[].costUsdc, pair cost, or increase netUsdc.
		expect(m?.costUsdc).toBeCloseTo(expectedTotalCost, 9);
		expect(m?.valueUsdc).toBeCloseTo(expectedValue, 9);
		expect(m?.netUsdc).toBeCloseTo(expectedNet, 9);
		expect(m?.feesUsdc).toBeCloseTo(0.2, 9);
		expect(m?.makerRebateUsdc).toBeCloseTo(0.8, 9);
		expect(arm?.feesUsdc).toBeCloseTo(0.2, 9);
		expect(arm?.makerRebateUsdc).toBeCloseTo(0.8, 9);
		expect(arm?.eventNets[0]?.net).toBeCloseTo(expectedNet, 9);
		expect(m?.eventSlug).toBe("nfl-chi-buf-2026-12-20");
		expect(m?.sport).toBe("nba");
		expect(m?.marketType).toBe("moneyline");
		expect(m?.negRisk).toBe(true);
		expect(m?.volumeUsd).toBe(55_000);
		expect(m?.liquidityUsd).toBe(3_200);
		expect(m?.winnerTokenId).toBe(TOK_A);
		const heldA = m?.held.find((h) => h.tokenId === TOK_A);
		const heldB = m?.held.find((h) => h.tokenId === TOK_B);
		expect(heldA?.costUsdc).toBeCloseTo(rawCostA, 9);
		expect(heldB?.costUsdc).toBeCloseTo(rawCostB, 9);

		const pairStats = pairingStats(arm?.result.markets ?? []);
		expect(pairStats.medianPairCost).toBeCloseTo(
			rawCostA / 5 + rawCostB / 5,
			9,
		);

		const payload = buildCatalogReplayJson(report, {
			queueMode: "queue_position",
			cycleMs: 5_000,
			startingBalanceUsdc: 1_000,
			plannerDigest: "d-test",
		});
		expect(payload.arms[0]?.settledNetUsdc).toBeCloseTo(expectedNet, 9);
		expect(payload.arms[0]?.fills).toHaveLength(
			payload.arms[0]?.fillsCount ?? -1,
		);
		expect(payload.arms[0]?.markets[0]).toMatchObject({
			sport: "nba",
			marketType: "moneyline",
			negRisk: true,
			winnerTokenId: TOK_A,
		});
		expect(payload.arms[0]?.modeledRewardsUsdc).toBeUndefined();
		expect(payload.arms[0]?.scoringMinutes).toBeUndefined();
	});

	it("runs poly.rewards-maker with minute-gated L2 band export and plannerDigest=null", async () => {
		const { resolveRewardsMakerReplayConfig } = await import(
			"../../../../scripts/quant/replay-config"
		);
		expect(() => resolveRewardsMakerReplayConfig("RN1_V2")).toThrow(
			/unknown rewards-maker preset/,
		);
		const rmCfg = resolveRewardsMakerReplayConfig(
			"DEFAULT,quoteOffsetFraction=0.25",
		);
		const t0 = Date.UTC(2026, 11, 26, 12, 0, 0);
		const tEnd = t0 + 120_000;
		const advanceL2Opts: (number | null | undefined)[] = [];
		let curMs = t0;
		let seq = 0;
		const open: PaperOrderReceipt[] = [];
		const yesKey = `${COND}-${TOK_A}.POLYMARKET`;
		const noKey = `${COND}-${TOK_B}.POLYMARKET`;

		const mockClient: CatalogReplayClient = {
			async advance(untilMs, opts) {
				advanceL2Opts.push(opts?.includeL2BandCents);
				curMs = untilMs;
				const includeL2 = opts?.includeL2BandCents !== undefined;
				return {
					now_ns: curMs * 1_000_000,
					now_ns_str: `${curMs}000000`,
					boot_id: "boot-rm",
					exhausted: curMs >= tEnd,
					instrument_updates: 0,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					subscribed: [yesKey, noKey],
					books: {
						[yesKey]: {
							bid: 0.49,
							ask: 0.51,
							bid_size: 20,
							ask_size: 20,
							epoch: 0,
							...(includeL2
								? {
										l2_bids: [{ price: 0.49, size: 20 }],
										l2_asks: [{ price: 0.51, size: 20 }],
									}
								: {}),
						},
						[noKey]: {
							bid: 0.49,
							ask: 0.51,
							bid_size: 20,
							ask_size: 20,
							epoch: 0,
						},
					},
					open_orders: {
						"arm-0": { status: 200, orders: [...open] },
					},
					fills: {
						"arm-0": { status: 200, cursor: 0, events: [] },
					},
				};
			},
			async state() {
				return {
					now_ns: curMs * 1_000_000,
					now_ns_str: `${curMs}000000`,
					boot_id: "boot-rm",
					exhausted: false,
					subscribed: [yesKey, noKey],
					books: {},
				};
			},
			async commandsBatch(cmds) {
				const results = cmds.map((c, index) => {
					if (c.op === "place_maker") {
						seq += 1;
						const shares = c.request.size_usdc / c.request.limit_price;
						const receipt: PaperOrderReceipt = {
							order_id: `ord-${seq}`,
							client_order_id: c.request.client_order_id,
							status: "open",
							filled_size_usdc: 0,
							submitted_at: new Date(curMs).toISOString(),
							bootId: "boot-rm",
							attributes: {
								tokenId: c.request.token_id,
								price: c.request.limit_price,
								originalSize: shares,
								sizeMatched: 0,
								side: "BUY",
								outcome: c.request.outcome,
							},
						};
						open.push(receipt);
						return {
							index,
							op: "place_maker" as const,
							status: 200,
							boot_id: "boot-rm",
							body: receipt,
						};
					}
					return {
						index,
						op: "cancel" as const,
						status: 204,
						boot_id: "boot-rm",
					};
				});
				return { boot_id: "boot-rm", results };
			},
			async placeMaker() {
				throw new Error("unexpected single placeMaker");
			},
			async cancel() {
				return true;
			},
			async orders() {
				return [...open];
			},
			async history() {
				return [];
			},
			async balance() {
				return {
					cash: 1000,
					free: 975,
					locked: 25,
					starting_balance: 1000,
				};
			},
		};

		const meta: CatalogReplayMeta = {
			startMs: t0,
			endMs: tEnd,
			markets: [
				{
					conditionId: COND,
					eventSlug: "weather-nyc-2026-12-27",
					marketSlug: "weather-nyc-2026-12-27-50f",
					question: "NYC high 50F?",
					gameStartTime: null,
					endDateIso: new Date(t0 + 24 * 3_600_000).toISOString(),
					tickSize: 0.01,
					minOrderShares: 5,
					minOrderUsdc: 1,
					winnerTokenId: null,
					tokens: [
						{ tokenId: TOK_A, outcome: "Yes", tapeOutcome: "Yes" },
						{ tokenId: TOK_B, outcome: "No", tapeOutcome: "No" },
					],
					acceptingOrders: true,
					closed: false,
					rewardsParamSource: "marker",
					rewardsParamChanges: [
						{
							atMs: t0 - 1_000,
							dailyRateUsd: 2_880,
							maxSpreadCents: 4,
							minSizeShares: 10,
							acceptingOrders: true,
							closed: false,
							takerFeeRate: null,
						},
					],
				},
			],
		};

		const report = await runCatalogReplay(
			mockClient,
			meta,
			[
				{
					spec: "DEFAULT,quoteOffsetFraction=0.25",
					config: rmCfg.config,
					hash: rmCfg.hash,
				},
			],
			{
				plan: () => {
					throw new Error("sports planner must not run");
				},
				gameStateKey: () => "",
			},
			{
				cycleMs: 30_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000, 300_000],
				depthSampleMs: null,
				algorithmId: "poly.rewards-maker",
			},
		);

		expect(report.health.accountFaults).toBe(0);
		// 5 cycles across t0, t0+30s, t0+60s, t0+90s, t0+120s -> L2 requested only at 3 minute buckets.
		expect(advanceL2Opts.filter((x) => x === 25)).toHaveLength(3);
		expect(report.arms[0]?.quotedMinutes).toBe(2);
		expect(report.arms[0]?.scoringMinutes).toBe(2);
		expect(report.arms[0]?.modeledGrossRewardsUsdc ?? 0).toBeGreaterThan(0);

		const jsonOut = buildCatalogReplayJson(report, {
			queueMode: "queue_position",
			cycleMs: 30_000,
			startingBalanceUsdc: 1_000,
			plannerDigest: null,
		});
		expect(jsonOut.plannerDigest).toBeNull();
		expect(jsonOut.arms[0]?.scoringMinutes).toBe(2);
		expect("dailyGrossRewardsByUtcDay" in (jsonOut.arms[0] ?? {})).toBe(false);
	});

	it("wires converged rewardsBand arms into planRewardsOverlay, weatherFloor ablation, WEATHER_FIRST, level=1, roundUsdc, and mixed-arm isolation (task.1791071368)", async () => {
		const { resolveReplayConfig: resolveMmConfig } = await import(
			"../../../../scripts/quant/replay-config"
		);
		const { MARKET_MAKER_REWARDS_PLANNER_DIGEST } = await import(
			"../../../src/features/algorithms/market-maker/runtime/planner-digest"
		);
		const COND = `0x${"d".repeat(64)}`;
		const TOK_A = "tok-wx-yes";
		const TOK_B = "tok-wx-no";
		const t0 = Date.parse("2026-12-27T12:00:00Z");
		const tEnd = t0 + 120_000;
		const placedByAccount = new Map<
			string,
			Array<{
				client_order_id: string;
				token_id: string;
				limit_price: number;
				size_usdc: number;
			}>
		>();
		const openByAccount = new Map<string, PaperOrderReceipt[]>();
		const advanceL2Opts: Array<number | null | undefined> = [];
		let curMs = t0;
		let seq = 0;

		const mkClient = (): CatalogReplayClient => ({
			async advance(untilMs, opts) {
				curMs = untilMs;
				advanceL2Opts.push(opts?.includeL2BandCents);
				return {
					now_ns: curMs * 1_000_000,
					now_ns_str: `${curMs}000000`,
					boot_id: "boot-wx",
					exhausted: false,
					instrument_updates: 0,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					subscribed: [
						`${COND}-${TOK_A}.POLYMARKET`,
						`${COND}-${TOK_B}.POLYMARKET`,
					],
					books: {
						[`${COND}-${TOK_A}.POLYMARKET`]: {
							bid: 0.451,
							ask: 0.491,
							bid_size: 50,
							ask_size: 50,
							epoch: 1,
							l2_bids: [{ price: 0.451, size: 50 }],
							l2_asks: [{ price: 0.491, size: 50 }],
						},
						[`${COND}-${TOK_B}.POLYMARKET`]: {
							bid: 0.509,
							ask: 0.549,
							bid_size: 50,
							ask_size: 50,
							epoch: 1,
							l2_bids: [{ price: 0.509, size: 50 }],
							l2_asks: [{ price: 0.549, size: 50 }],
						},
					},
					open_orders: Object.fromEntries(
						(opts?.openOrdersAccounts ?? []).map((acct) => [
							acct,
							{ status: 200, orders: [...(openByAccount.get(acct) ?? [])] },
						]),
					),
					fills: Object.fromEntries(
						(opts?.openOrdersAccounts ?? []).map((acct) => [
							acct,
							{ status: 200, cursor: 0, events: [] },
						]),
					),
				};
			},
			async state() {
				return {
					now_ns: curMs * 1_000_000,
					now_ns_str: `${curMs}000000`,
					boot_id: "boot-wx",
					exhausted: false,
					subscribed: [
						`${COND}-${TOK_A}.POLYMARKET`,
						`${COND}-${TOK_B}.POLYMARKET`,
					],
					books: {},
				};
			},
			async commandsBatch(cmds) {
				const results = cmds.map((c, index) => {
					if (c.op === "place_maker") {
						seq += 1;
						const acct = c.request.account_id;
						const list = placedByAccount.get(acct) ?? [];
						list.push({
							client_order_id: c.request.client_order_id,
							token_id: c.request.token_id,
							limit_price: c.request.limit_price,
							size_usdc: c.request.size_usdc,
						});
						placedByAccount.set(acct, list);
						const shares = c.request.size_usdc / c.request.limit_price;
						const receipt: PaperOrderReceipt = {
							order_id: `ord-${seq}`,
							client_order_id: c.request.client_order_id,
							status: "open",
							filled_size_usdc: 0,
							submitted_at: new Date(curMs).toISOString(),
							bootId: "boot-wx",
							attributes: {
								tokenId: c.request.token_id,
								price: c.request.limit_price,
								originalSize: shares,
								sizeMatched: 0,
								side: "BUY",
								outcome: c.request.outcome,
							},
						};
						const opens = openByAccount.get(acct) ?? [];
						opens.push(receipt);
						openByAccount.set(acct, opens);
						return {
							index,
							op: "place_maker" as const,
							status: 200,
							boot_id: "boot-wx",
							body: receipt,
						};
					}
					const opens = (openByAccount.get(c.account_id) ?? []).filter(
						(o) => o.order_id !== c.order_id,
					);
					openByAccount.set(c.account_id, opens);
					return {
						index,
						op: "cancel" as const,
						status: 204,
						boot_id: "boot-wx",
					};
				});
				return { boot_id: "boot-wx", results };
			},
			async placeMaker() {
				throw new Error("unexpected single placeMaker");
			},
			async cancel() {
				return true;
			},
			async orders(acct) {
				return [...(openByAccount.get(acct) ?? [])];
			},
			async history() {
				return [];
			},
			async balance() {
				return {
					cash: 1000,
					free: 975,
					locked: 25,
					starting_balance: 1000,
				};
			},
		});

		const meta: CatalogReplayMeta = {
			startMs: t0,
			endMs: tEnd,
			externalSignals: {
				"awc_metar:metar_obs": {
					KLGA: [
						{
							atMs: t0 - 1_000,
							obsTimeMs: t0 - 3_660_000,
							payload: {
								icao_id: "KLGA",
								metar_type: "METAR",
								temp_c: 11.1,
								raw_ob: "KLGA 271051Z 11/00 RMK AO2 T01110000",
							},
						},
						{
							atMs: t0 - 1_000,
							obsTimeMs: t0 - 60_000,
							payload: {
								icao_id: "KLGA",
								metar_type: "METAR",
								temp_c: 12.2,
								raw_ob: "KLGA 271151Z 12/00 RMK AO2 T01220000",
							},
						},
					],
				},
			},
			markets: [
				{
					conditionId: COND,
					eventSlug: "highest-temperature-in-nyc-on-december-27-2026",
					marketSlug: "highest-temperature-in-nyc-on-december-27-2026-50-51f",
					question:
						"Will the highest temperature in New York City be between 50-51°F?",
					groupItemTitle: "50-51°F",
					resolutionSource:
						"https://aviationweather.gov/api/data/metar?ids=KLGA&date=2026-12-27T18:00:00Z",
					gameStartTime: null,
					endDateIso: new Date(t0 + 24 * 3_600_000).toISOString(),
					tickSize: 0.001,
					minOrderShares: 5,
					minOrderUsdc: 1,
					winnerTokenId: null,
					tokens: [
						{ tokenId: TOK_A, outcome: "Yes", tapeOutcome: "Yes" },
						{ tokenId: TOK_B, outcome: "No", tapeOutcome: "No" },
					],
					acceptingOrders: true,
					closed: false,
					rewardsParamSource: "marker",
					rewardsParamChanges: [
						{
							atMs: t0 - 1_000,
							dailyRateUsd: 2_880,
							maxSpreadCents: 4,
							minSizeShares: 10,
							acceptingOrders: true,
							closed: false,
							takerFeeRate: null,
						},
					],
				},
			],
		};

		const sportsArm = resolveMmConfig("RN1_V2");
		const wfOnArm = resolveMmConfig("RN1_V2_REWARDS,sizeShares=11");
		const wfOffArm = resolveMmConfig(
			"RN1_V2_REWARDS,sizeShares=11,weatherFloor=false",
		);
		let sportsPlanCalls = 0;

		const report = await runCatalogReplay(
			mkClient(),
			meta,
			[
				{ spec: "RN1_V2", config: sportsArm.config, hash: sportsArm.hash },
				{
					spec: "RN1_V2_REWARDS,sizeShares=11",
					config: wfOnArm.config,
					hash: wfOnArm.hash,
				},
				{
					spec: "RN1_V2_REWARDS,sizeShares=11,weatherFloor=false",
					config: wfOffArm.config,
					hash: wfOffArm.hash,
				},
			],
			{
				plan: () => {
					sportsPlanCalls += 1;
					return {
						status: "refused",
						reason: "no_game",
						detail: null,
						intents: [],
						quotes: [],
						takes: [],
						cancels: [],
						diagnostics: {
							fairA: null,
							hedgeCapBound: false,
							hedgeLotsUnknown: false,
						},
					} as unknown as ReturnType<
						Parameters<typeof runCatalogReplay>[3]["plan"]
					>;
				},
				gameStateKey: () => "sports",
			},
			{
				cycleMs: 30_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000, 300_000],
				depthSampleMs: null,
				algorithmId: "poly.market-maker.two-sided",
			},
		);

		expect(sportsPlanCalls).toBeGreaterThan(0);
		expect(advanceL2Opts.filter((x) => x === 25)).toHaveLength(3);
		// Sports arm has zero rewards fields; rewardsBand arms isolate rewards telemetry cleanly.
		expect(report.arms[0]?.modeledRewardsUsdc).toBeUndefined();
		expect(
			report.arms[1]?.result.refusedByReason[
				"weather_floor_eliminated:metar_tmax_exceeded"
			],
		).toBeGreaterThan(0);
		expect(placedByAccount.get("arm-1") ?? []).toHaveLength(0);
		expect(report.arms[2]?.result.refusedByReason.quoted).toBeGreaterThan(0);
		const wfOffPlaces = placedByAccount.get("arm-2") ?? [];
		// Preserving level=1 keeps resting orders matched across cycles (2 legs placed once, zero churn).
		expect(wfOffPlaces).toHaveLength(2);
		// planRewardsOverlay rounds sizeUsdc to 2 decimals (distinguished from poly.rewards-maker raw float).
		for (const p of wfOffPlaces) {
			expect(p.size_usdc).toBe(Number(p.size_usdc.toFixed(2)));
		}
		expect(report.arms[2]?.modeledRewardsUsdc).toBeDefined();
		expect(report.arms[2]?.modeledGrossRewardsUsdc).toBeGreaterThan(0);
		expect(report.arms[2]?.result.markets[0]?.netUsdc).toBe(0);

		const jsonOut = buildCatalogReplayJson(report, {
			queueMode: "queue_position",
			cycleMs: 30_000,
			startingBalanceUsdc: 1_000,
			plannerDigest: MARKET_MAKER_REWARDS_PLANNER_DIGEST,
		});
		expect(jsonOut.plannerDigest).toBe(MARKET_MAKER_REWARDS_PLANNER_DIGEST);

		// WEATHER_FIRST even when PIT rewards params are absent.
		const baseMarket = meta.markets[0];
		if (!baseMarket) throw new Error("expected base market");
		const noParamsMeta: CatalogReplayMeta = {
			...meta,
			markets: [
				{
					...baseMarket,
					rewardsParamSource: "unavailable",
					rewardsParamChanges: [],
				},
			],
		};
		const noParamsReport = await runCatalogReplay(
			mkClient(),
			noParamsMeta,
			[
				{
					spec: "RN1_V2_REWARDS",
					config: wfOnArm.config,
					hash: wfOnArm.hash,
				},
				{
					spec: "RN1_V2_REWARDS,weatherFloor=false",
					config: wfOffArm.config,
					hash: wfOffArm.hash,
				},
			],
			{
				plan: () => {
					throw new Error("sports planner must not run for rewardsBand");
				},
				gameStateKey: () => "sports",
			},
			{
				cycleMs: 30_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000, 300_000],
				depthSampleMs: null,
				algorithmId: "poly.market-maker.two-sided",
			},
		);
		expect(
			noParamsReport.arms[0]?.result.refusedByReason[
				"weather_floor_eliminated:metar_tmax_exceeded"
			],
		).toBeGreaterThan(0);
		expect(
			Object.keys(noParamsReport.arms[1]?.result.refusedByReason ?? {}).some(
				(k) => k.includes("rewards_params"),
			),
		).toBe(true);

		// PIT tokenAccepting hygiene: never fall back to end-of-window m.acceptingOrders.
		const baseChanges = baseMarket.rewardsParamChanges ?? [];
		const pitBaseChange = baseChanges[0];
		if (!pitBaseChange) throw new Error("expected base PIT rewards change");
		const noWeatherOpts = {
			cycleMs: 30_000,
			startingBalanceUsdc: 1_000,
			markoutsMs: [60_000, 300_000],
			depthSampleMs: null,
			algorithmId: "poly.market-maker.two-sided" as const,
		};
		const neverSportsPlanner = {
			plan: () => {
				throw new Error("sports planner must not run for rewardsBand");
			},
			gameStateKey: () => "sports",
		};
		const wfOffOnly = [
			{
				spec: "RN1_V2_REWARDS,sizeShares=11,weatherFloor=false",
				config: wfOffArm.config,
				hash: wfOffArm.hash,
			},
		];

		// 1) m.acceptingOrders=false + PIT acceptingOrders=true, closed=false still quotes.
		const pitOpenReport = await runCatalogReplay(
			mkClient(),
			{
				...meta,
				markets: [{ ...baseMarket, acceptingOrders: false }],
			},
			wfOffOnly,
			neverSportsPlanner,
			noWeatherOpts,
		);
		expect(
			pitOpenReport.arms[0]?.result.refusedByReason.quoted,
		).toBeGreaterThan(0);
		expect(
			pitOpenReport.arms[0]?.result.refusedByReason[
				"game_over:not_accepting_orders"
			],
		).toBeUndefined();

		// 2) m.acceptingOrders=false + unavailable params reports missing_facts:rewards_params.
		const pitMissingReport = await runCatalogReplay(
			mkClient(),
			{
				...meta,
				markets: [
					{
						...baseMarket,
						acceptingOrders: false,
						rewardsParamSource: "unavailable",
						rewardsParamChanges: [],
					},
				],
			},
			wfOffOnly,
			neverSportsPlanner,
			noWeatherOpts,
		);
		expect(
			pitMissingReport.arms[0]?.result.refusedByReason[
				"missing_facts:rewards_params"
			],
		).toBeGreaterThan(0);
		expect(
			pitMissingReport.arms[0]?.result.refusedByReason[
				"game_over:not_accepting_orders"
			],
		).toBeUndefined();

		// 3a) PIT closed=true refuses with game_over:not_accepting_orders.
		const pitClosedReport = await runCatalogReplay(
			mkClient(),
			{
				...meta,
				markets: [
					{
						...baseMarket,
						acceptingOrders: true,
						rewardsParamChanges: [{ ...pitBaseChange, closed: true }],
					},
				],
			},
			wfOffOnly,
			neverSportsPlanner,
			noWeatherOpts,
		);
		expect(
			pitClosedReport.arms[0]?.result.refusedByReason[
				"game_over:not_accepting_orders"
			],
		).toBeGreaterThan(0);

		// 3b) PIT acceptingOrders=false refuses with game_over:not_accepting_orders.
		const pitPausedReport = await runCatalogReplay(
			mkClient(),
			{
				...meta,
				markets: [
					{
						...baseMarket,
						acceptingOrders: true,
						rewardsParamChanges: [{ ...pitBaseChange, acceptingOrders: false }],
					},
				],
			},
			wfOffOnly,
			neverSportsPlanner,
			noWeatherOpts,
		);
		expect(
			pitPausedReport.arms[0]?.result.refusedByReason[
				"game_over:not_accepting_orders"
			],
		).toBeGreaterThan(0);
	});

	it("simulates Arm 3 merges, retains feesUsdc on full merge, reconciles eventNets, skips faulted/gapUnknown, and keeps disabled arms untouched (task.1791071372)", async () => {
		const COND = `0x${"e".repeat(64)}`;
		const TOK_Y = "tok-sim-y";
		const TOK_N = "tok-sim-n";
		const t0 = Date.parse("2026-12-27T12:00:00Z");
		const tEnd = t0 + 90_000;

		const mkMeta = (): CatalogReplayMeta => ({
			startMs: t0,
			endMs: tEnd,
			markets: [
				{
					conditionId: COND,
					eventSlug: "evt-sim-merge",
					marketSlug: "mkt-sim-merge",
					question: "Sim merge?",
					gameStartTime: new Date(t0 - 60_000).toISOString(),
					endDateIso: new Date(t0 + 3_600_000).toISOString(),
					tickSize: 0.01,
					minOrderShares: 5,
					minOrderUsdc: 1,
					winnerTokenId: null,
					tokens: [
						{ tokenId: TOK_Y, outcome: "Yes", tapeOutcome: "Yes" },
						{ tokenId: TOK_N, outcome: "No", tapeOutcome: "No" },
					],
					acceptingOrders: true,
					closed: false,
				},
			],
		});

		const mkSimClient = (opts: {
			gapOnSecond?: boolean;
			faultOnSecond?: boolean;
			feePerLeg?: number;
		}): CatalogReplayClient => {
			let curMs = t0;
			let step = 0;
			const fee = opts.feePerLeg ?? 0.25;
			return {
				async state() {
					return {
						now_ns: curMs * 1_000_000,
						now_ns_str: `${curMs}000000`,
						boot_id: "boot-sim",
						exhausted: false,
						subscribed: [
							`${COND}-${TOK_Y}.POLYMARKET`,
							`${COND}-${TOK_N}.POLYMARKET`,
						],
						books: {},
					};
				},
				async advance(untilMs, advOpts) {
					curMs = untilMs;
					step += 1;
					const gap = opts.gapOnSecond && step >= 2;
					const fault = opts.faultOnSecond && step >= 2;
					const fills =
						step === 2
							? [
									{
										order_id: "o-y",
										client_order_id: "c-y",
										token_id: TOK_Y,
										outcome: "Yes",
										side: "BUY",
										qty: 20,
										notional: 9.0,
										avg_price: 0.45,
										fee_usdc: fee,
										maker_rebate_usdc: 0,
									},
									{
										order_id: "o-n",
										client_order_id: "c-n",
										token_id: TOK_N,
										outcome: "No",
										side: "BUY",
										qty: 20,
										notional: 10.4,
										avg_price: 0.52,
										fee_usdc: fee,
										maker_rebate_usdc: 0,
									},
								]
							: [];
					return {
						now_ns: curMs * 1_000_000,
						now_ns_str: `${curMs}000000`,
						boot_id: "boot-sim",
						exhausted: false,
						instrument_updates: 0,
						book_resets: 0,
						tape_gap_count: 0,
						read_error_count: 0,
						subscribed: [
							`${COND}-${TOK_Y}.POLYMARKET`,
							`${COND}-${TOK_N}.POLYMARKET`,
						],
						books: {
							[`${COND}-${TOK_Y}.POLYMARKET`]: {
								bid: 0.45,
								ask: 0.47,
								bid_size: 50,
								ask_size: 50,
								epoch: 1,
							},
							[`${COND}-${TOK_N}.POLYMARKET`]: {
								bid: 0.53,
								ask: 0.55,
								bid_size: 50,
								ask_size: 50,
								epoch: 1,
							},
						},
						open_orders: Object.fromEntries(
							(advOpts?.openOrdersAccounts ?? []).map((acct) => [
								acct,
								fault
									? { status: 503, detail: "paper_account_faulted", orders: [] }
									: gap
										? { status: 503, detail: "feed_gap_unknown", orders: [] }
										: { status: 200, orders: [] },
							]),
						),
						fills: Object.fromEntries(
							(advOpts?.openOrdersAccounts ?? []).map((acct) => [
								acct,
								{ status: 200, cursor: step >= 2 ? 2 : 0, events: fills },
							]),
						),
					};
				},
				async commandsBatch(cmds) {
					return {
						boot_id: "boot-sim",
						results: cmds.map((c, index) => ({
							index,
							op: c.op,
							status: 200,
							boot_id: "boot-sim",
							body: {
								order_id: `o-${index}`,
								client_order_id:
									c.op === "place_maker" ? c.request.client_order_id : "",
								status: "open",
								filled_size_usdc: 0,
								submitted_at: new Date(curMs).toISOString(),
								bootId: "boot-sim",
								attributes:
									c.op === "place_maker"
										? {
												tokenId: c.request.token_id,
												price: c.request.limit_price,
												originalSize:
													c.request.size_usdc / c.request.limit_price,
												sizeMatched: 0,
												side: "BUY",
												outcome: c.request.outcome,
											}
										: {},
							},
						})),
					};
				},
				async placeMaker() {
					throw new Error("unused");
				},
				async cancel() {
					return true;
				},
				async orders() {
					return [];
				},
				async history() {
					return [];
				},
				async balance() {
					return {
						cash: 1_000,
						free: 1_000,
						locked: 0,
						starting_balance: 1_000,
					};
				},
			};
		};

		const arm = resolveReplayConfig("RN1_V2");
		let emittedSeedOrder = false;
		const seedOncePlanner = {
			plan: () => {
				if (!emittedSeedOrder) {
					emittedSeedOrder = true;
					return {
						status: "quoted" as const,
						reason: "quoted" as const,
						detail: null,
						intents: [
							{
								tokenId: TOK_Y,
								outcome: "Yes",
								level: 0,
								limitPrice: 0.45,
								shares: 20,
								sizeUsdc: 9.0,
							},
						],
						quotes: [],
						takes: [],
						cancels: [],
						diagnostics: {
							fairA: 0.46,
							hedgeCapBound: false,
							hedgeLotsUnknown: false,
						},
					};
				}
				return {
					status: "refused" as const,
					reason: "no_game" as const,
					detail: null,
					intents: [],
					quotes: [],
					takes: [],
					cancels: [],
					diagnostics: {
						fairA: null,
						hedgeCapBound: false,
						hedgeLotsUnknown: false,
					},
				};
			},
			gameStateKey: () => "sports",
		};

		// Baseline (disabled) omits simulated* fields completely.
		const baseReport = await runCatalogReplay(
			mkSimClient({ feePerLeg: 0.25 }),
			mkMeta(),
			[{ spec: "RN1_V2", config: arm.config, hash: arm.hash }],
			seedOncePlanner,
			{
				cycleMs: 30_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000, 300_000],
				depthSampleMs: null,
			},
		);
		expect(baseReport.arms[0]?.simulatedMergesCount).toBeUndefined();
		expect(baseReport.arms[0]?.simulatedRecycledUsdc).toBeUndefined();

		// Enabled full merge with buffer=0, min=20, gas=$0.01:
		// 20 pairs retired: proceeds=$20.00, costRetired=$19.40, fees=$0.50, gas=$0.01 -> net=$0.09, recycled=$19.99.
		emittedSeedOrder = false;
		const simReport = await runCatalogReplay(
			mkSimClient({ feePerLeg: 0.25 }),
			mkMeta(),
			[{ spec: "RN1_V2", config: arm.config, hash: arm.hash }],
			seedOncePlanner,
			{
				cycleMs: 30_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000, 300_000],
				depthSampleMs: null,
				mergeSim: {
					enabled: true,
					minMergeShares: 20,
					safetyBufferShares: 0,
					gasUsdPerMerge: 0.01,
				},
			},
		);
		const sa = simReport.arms[0];
		expect(sa?.simulatedMergesCount).toBe(1);
		expect(sa?.simulatedMergedPairs).toBeCloseTo(20, 6);
		expect(sa?.simulatedMergeCostRetiredUsdc).toBeCloseTo(19.4, 6);
		expect(sa?.simulatedMergeGasUsdc).toBeCloseTo(0.01, 6);
		expect(sa?.simulatedRecycledUsdc).toBeCloseTo(19.99, 6);
		expect(sa?.result.markets[0]?.feesUsdc).toBeCloseTo(0.5, 6);
		expect(sa?.result.markets[0]?.costUsdc).toBeCloseTo(19.91, 6);
		expect(sa?.result.markets[0]?.netUsdc).toBeCloseTo(0.09, 6);
		expect(sa?.eventNets[0]?.net).toBeCloseTo(0.09, 6);

		// gapUnknown cycle skips merge (0 merges when step 2 fails with 503 feed_gap_unknown).
		emittedSeedOrder = false;
		const gapReport = await runCatalogReplay(
			mkSimClient({ gapOnSecond: true, feePerLeg: 0.25 }),
			{ ...mkMeta(), endMs: t0 + 60_000 },
			[{ spec: "RN1_V2", config: arm.config, hash: arm.hash }],
			seedOncePlanner,
			{
				cycleMs: 30_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000, 300_000],
				depthSampleMs: null,
				mergeSim: {
					enabled: true,
					minMergeShares: 20,
					safetyBufferShares: 0,
					gasUsdPerMerge: 0.01,
				},
			},
		);
		expect(gapReport.arms[0]?.simulatedMergesCount).toBe(0);

		// arm.faulted skips merge (0 merges when step 2 fails with 503 paper_account_faulted).
		emittedSeedOrder = false;
		const faultReport = await runCatalogReplay(
			mkSimClient({ faultOnSecond: true, feePerLeg: 0.25 }),
			{ ...mkMeta(), endMs: t0 + 60_000 },
			[{ spec: "RN1_V2", config: arm.config, hash: arm.hash }],
			seedOncePlanner,
			{
				cycleMs: 30_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000, 300_000],
				depthSampleMs: null,
				mergeSim: {
					enabled: true,
					minMergeShares: 20,
					safetyBufferShares: 0,
					gasUsdPerMerge: 0.01,
				},
			},
		);
		expect(faultReport.arms[0]?.simulatedMergesCount).toBe(0);

		// Lot-sum tolerance guard rejects mismatched lots vs shares or negative cost.
		expect(
			isMergeLotsIntegrityOk({
				shares: 20,
				lots: [{ shares: 20, costUsdc: 9 }],
			}),
		).toBe(true);
		expect(
			isMergeLotsIntegrityOk({
				shares: 20,
				lots: [{ shares: 19.99, costUsdc: 9 }],
			}),
		).toBe(false);
		expect(
			isMergeLotsIntegrityOk({
				shares: 20,
				lots: [{ shares: 20, costUsdc: -0.01 }],
			}),
		).toBe(false);

		// CLI validation rejects invalid --sim-merge bounds.
		expect(() =>
			parseArgs([
				"--config",
				"RN1_V2",
				"--sim-merge",
				"--sim-merge-min-shares",
				"0",
			]),
		).toThrow();
		expect(() =>
			parseArgs([
				"--config",
				"RN1_V2",
				"--sim-merge",
				"--sim-merge-buffer-shares",
				"-0.1",
			]),
		).toThrow();

		const jsonOut = buildCatalogReplayJson(simReport, {
			queueMode: "queue_position",
			cycleMs: 30_000,
			startingBalanceUsdc: 1_000,
			plannerDigest: "test-digest",
		});
		expect(jsonOut.arms[0]?.simulatedRecycledUsdc).toBeCloseTo(19.99, 6);
	});
});

describe("sidecar-synced MERGE parity (task.1791071433)", () => {
	const COND = `0x${"55".repeat(32)}`;
	const TOK_Y = "5501";
	const TOK_N = "5502";
	const t0 = Date.parse("2026-12-27T14:00:00Z");

	const mkMeta = (endedAtMs: number | null = null): CatalogReplayMeta => ({
		startMs: t0,
		endMs: t0 + 90_000,
		markets: [
			{
				conditionId: COND,
				eventSlug: "evt-sidecar-merge",
				marketSlug: "mkt-sidecar-merge",
				question: "Sidecar merge?",
				gameStartTime: new Date(t0 - 60_000).toISOString(),
				endDateIso: new Date(t0 + 3_600_000).toISOString(),
				endedAtMs,
				tickSize: 0.01,
				minOrderShares: 5,
				minOrderUsdc: 1,
				winnerTokenId: null,
				tokens: [
					{ tokenId: TOK_Y, outcome: "Yes", tapeOutcome: "Yes" },
					{ tokenId: TOK_N, outcome: "No", tapeOutcome: "No" },
				],
				acceptingOrders: true,
				closed: false,
			},
		],
	});

	const mkSidecarClient = (opts: {
		openSellShares?: number;
		mergeStatus?: number;
		mergeDetail?: unknown;
		startingBalance?: number;
		useBatch?: boolean;
	}) => {
		const startBal = opts.startingBalance ?? 1_000;
		let cash = startBal;
		let step = 0;
		let curMs = t0;
		const directMerges: unknown[] = [];
		const batchMerges: unknown[] = [];
		const plannedCalls: number[] = [];

		const handleMerge = (req: {
			market_id: string;
			shares?: number;
			gas_usd?: number;
		}) => {
			const status = opts.mergeStatus ?? 200;
			if (status !== 200) {
				return { status, detail: opts.mergeDetail ?? "refused" };
			}
			const shares = req.shares ?? 0;
			const gas = req.gas_usd ?? 0;
			cash += shares - gas;
			return {
				status: 200,
				body: {
					merge_id: "merge-1",
					bootId: "boot-m",
					condition_id: COND,
					token_ids: [TOK_Y, TOK_N],
					merged_shares: shares,
					proceeds_usdc: shares,
					gas_usd: gas,
					recycled_usdc: shares - gas,
					remaining_yes_shares: 0,
					remaining_no_shares: 0,
					balance: {
						cash,
						free: cash,
						locked: 0,
						starting_balance: startBal,
					},
				},
			};
		};

		const client: CatalogReplayClient = {
			async state() {
				return {
					now_ns: curMs * 1_000_000,
					now_ns_str: `${curMs}000000`,
					boot_id: "boot-m",
					exhausted: false,
					subscribed: [
						`${COND}-${TOK_Y}.POLYMARKET`,
						`${COND}-${TOK_N}.POLYMARKET`,
					],
					books: {},
				};
			},
			async advance(untilMs, advOpts) {
				curMs = untilMs;
				step += 1;
				const fills =
					step === 2
						? [
								{
									seq: 1,
									order_id: "o-y",
									client_order_id: "c-y",
									token_id: TOK_Y,
									side: "BUY",
									qty: 20,
									notional: 9.0,
									avg_price: 0.45,
									fee_usdc: 0,
									maker_rebate_usdc: 0,
									liquidity: "MAKER",
									ts_event_ns: curMs * 1_000_000,
									status: "filled",
								},
								{
									seq: 2,
									order_id: "o-n",
									client_order_id: "c-n",
									token_id: TOK_N,
									side: "BUY",
									qty: 20,
									notional: 10.4,
									avg_price: 0.52,
									fee_usdc: 0,
									maker_rebate_usdc: 0,
									liquidity: "MAKER",
									ts_event_ns: curMs * 1_000_000,
									status: "filled",
								},
							]
						: [];
				if (step === 2) cash -= 19.4;
				const openOrders =
					opts.openSellShares && opts.openSellShares > 0 && step >= 2
						? [
								{
									order_id: "o-sell-open",
									client_order_id: "c-sell-open",
									status: "open",
									filled_size_usdc: 0,
									submitted_at: new Date(curMs).toISOString(),
									bootId: "boot-m",
									attributes: {
										tokenId: TOK_Y,
										price: 0.9,
										originalSize: opts.openSellShares,
										sizeMatched: 0,
										side: "SELL",
										outcome: "Yes",
									},
								},
							]
						: [];
				return {
					now_ns: curMs * 1_000_000,
					now_ns_str: `${curMs}000000`,
					boot_id: "boot-m",
					exhausted: false,
					instrument_updates: 0,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					subscribed: [
						`${COND}-${TOK_Y}.POLYMARKET`,
						`${COND}-${TOK_N}.POLYMARKET`,
					],
					books: {
						[`${COND}-${TOK_Y}.POLYMARKET`]: {
							bid: 0.45,
							ask: 0.47,
							bid_size: 50,
							ask_size: 50,
							epoch: 1,
						},
						[`${COND}-${TOK_N}.POLYMARKET`]: {
							bid: 0.53,
							ask: 0.55,
							bid_size: 50,
							ask_size: 50,
							epoch: 1,
						},
					},
					open_orders: Object.fromEntries(
						(advOpts?.openOrdersAccounts ?? []).map((acct) => [
							acct,
							{ status: 200, orders: openOrders },
						]),
					),
					fills: Object.fromEntries(
						(advOpts?.openOrdersAccounts ?? []).map((acct) => [
							acct,
							{ status: 200, cursor: step >= 2 ? 2 : 0, events: fills },
						]),
					),
				};
			},
			async mergePositions(req) {
				directMerges.push(req);
				const out = handleMerge(req);
				if (out.status !== 200 || !out.body) {
					throw new CatalogHttpError(out.status, out.detail);
				}
				return out.body;
			},
			...(opts.useBatch !== false
				? {
						async commandsBatch(cmds) {
							return {
								boot_id: "boot-m",
								results: cmds.map((c, index) => {
									if (c.op === "merge_positions") {
										batchMerges.push(c.request);
										const out = handleMerge(c.request);
										return out.status === 200
											? {
													index,
													op: c.op,
													status: 200,
													boot_id: "boot-m",
													body: out.body,
												}
											: {
													index,
													op: c.op,
													status: out.status,
													boot_id: "boot-m",
													detail: out.detail,
												};
									}
									return {
										index,
										op: c.op,
										status: 200,
										boot_id: "boot-m",
										body: {
											order_id: `o-${index}`,
											client_order_id:
												c.op === "place_maker" ? c.request.client_order_id : "",
											status: "open",
											filled_size_usdc: 0,
											submitted_at: new Date(curMs).toISOString(),
											bootId: "boot-m",
											attributes:
												c.op === "place_maker"
													? {
															tokenId: c.request.token_id,
															price: c.request.limit_price,
															originalSize:
																c.request.size_usdc / c.request.limit_price,
															sizeMatched: 0,
															side: "BUY",
															outcome: c.request.outcome,
														}
													: {},
										},
									};
								}),
							};
						},
					}
				: {}),
			async placeMaker(req) {
				return {
					order_id: "o-pm",
					client_order_id: req.client_order_id,
					status: "open",
					filled_size_usdc: 0,
					submitted_at: new Date(curMs).toISOString(),
					bootId: "boot-m",
					attributes: {
						tokenId: req.token_id,
						price: req.limit_price,
						originalSize: req.size_usdc / req.limit_price,
						sizeMatched: 0,
						side: "BUY",
						outcome: req.outcome,
					},
				};
			},
			async cancel() {
				return true;
			},
			async orders() {
				return [];
			},
			async history() {
				if (step < 2) return [];
				return [
					{
						order_id: "o-y",
						client_order_id: "c-y",
						token_id: TOK_Y,
						side: "BUY",
						shares: 20,
						amount_usd: 9.0,
						avg_price: 0.45,
						fees_usdc: 0,
						maker_rebate_usdc: 0,
						liquidity: ["MAKER"],
					},
					{
						order_id: "o-n",
						client_order_id: "c-n",
						token_id: TOK_N,
						side: "BUY",
						shares: 20,
						amount_usd: 10.4,
						avg_price: 0.52,
						fees_usdc: 0,
						maker_rebate_usdc: 0,
						liquidity: ["MAKER"],
					},
				];
			},
			async balance() {
				return {
					cash,
					free: cash,
					locked: 0,
					starting_balance: startBal,
				};
			},
		};
		return {
			client,
			directMerges,
			batchMerges,
			plannedCalls,
			getCash: () => cash,
		};
	};

	const mkSeedPlanner = (plannedCalls: number[]) => {
		let call = 0;
		return {
			plan: () => {
				call += 1;
				plannedCalls.push(call);
				if (call === 1) {
					return {
						status: "quoted" as const,
						reason: "quoted" as const,
						detail: null,
						intents: [
							{
								tokenId: TOK_Y,
								outcome: "Yes",
								level: 0,
								limitPrice: 0.45,
								shares: 20,
								sizeUsdc: 9.0,
							},
						],
						quotes: [],
						takes: [],
						cancels: [],
						diagnostics: {
							fairA: 0.46,
							hedgeCapBound: false,
							hedgeLotsUnknown: false,
						},
					};
				}
				return {
					status: "refused" as const,
					reason: "no_game" as const,
					detail: null,
					intents: [],
					quotes: [],
					takes: [],
					cancels: [],
					diagnostics: {
						fairA: null,
						hedgeCapBound: false,
						hedgeLotsUnknown: false,
					},
				};
			},
			gameStateKey: () => "sports",
		};
	};

	const arm = resolveReplayConfig("RN1_V2");

	it("dispatches direct and batched mergePositions and updates bankroll balance", async () => {
		const direct = mkSidecarClient({ startingBalance: 25 });
		const directRep = await runCatalogReplay(
			direct.client,
			mkMeta(),
			[{ spec: "RN1_V2", config: arm.config, hash: arm.hash }],
			mkSeedPlanner(direct.plannedCalls),
			{
				cycleMs: 30_000,
				startingBalanceUsdc: 25,
				markoutsMs: [60_000],
				depthSampleMs: null,
				useBatchedIpc: false,
				mergeSim: {
					enabled: true,
					minMergeShares: 5,
					safetyBufferShares: 0,
					gasUsdPerMerge: 0.01,
				},
			},
		);
		expect(direct.directMerges).toHaveLength(1);
		expect(direct.batchMerges).toHaveLength(0);
		expect(directRep.arms[0]?.simulatedMergesCount).toBe(1);
		expect(directRep.arms[0]?.simulatedMergedPairs).toBeCloseTo(20, 6);
		expect(direct.getCash()).toBeCloseTo(25 - 19.4 + 20 - 0.01, 6);

		const batched = mkSidecarClient({ startingBalance: 25 });
		const batchedRep = await runCatalogReplay(
			batched.client,
			mkMeta(),
			[{ spec: "RN1_V2", config: arm.config, hash: arm.hash }],
			mkSeedPlanner(batched.plannedCalls),
			{
				cycleMs: 30_000,
				startingBalanceUsdc: 25,
				markoutsMs: [60_000],
				depthSampleMs: null,
				useBatchedIpc: true,
				mergeSim: {
					enabled: true,
					minMergeShares: 5,
					safetyBufferShares: 0,
					gasUsdPerMerge: 0.01,
				},
			},
		);
		expect(batched.directMerges).toHaveLength(0);
		expect(batched.batchMerges).toHaveLength(1);
		expect(batchedRep.arms[0]?.simulatedMergesCount).toBe(1);
		expect(batched.getCash()).toBeCloseTo(25 - 19.4 + 20 - 0.01, 6);
	});

	it("caps mergeable shares by open SELL reservations and skips ended markets", async () => {
		const reserved = mkSidecarClient({ openSellShares: 12 });
		const reservedRep = await runCatalogReplay(
			reserved.client,
			mkMeta(),
			[{ spec: "RN1_V2", config: arm.config, hash: arm.hash }],
			mkSeedPlanner(reserved.plannedCalls),
			{
				cycleMs: 30_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				depthSampleMs: null,
				mergeSim: {
					enabled: true,
					minMergeShares: 5,
					safetyBufferShares: 0,
					gasUsdPerMerge: 0.01,
				},
			},
		);
		expect(reserved.batchMerges).toHaveLength(1);
		expect((reserved.batchMerges[0] as { shares: number }).shares).toBeCloseTo(
			8,
			6,
		);
		expect(reservedRep.arms[0]?.simulatedMergedPairs).toBeCloseTo(8, 6);

		const ended = mkSidecarClient({});
		const endedRep = await runCatalogReplay(
			ended.client,
			mkMeta(t0 + 10_000),
			[{ spec: "RN1_V2", config: arm.config, hash: arm.hash }],
			mkSeedPlanner(ended.plannedCalls),
			{
				cycleMs: 30_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				depthSampleMs: null,
				mergeSim: {
					enabled: true,
					minMergeShares: 5,
					safetyBufferShares: 0,
					gasUsdPerMerge: 0.01,
				},
			},
		);
		expect(ended.batchMerges).toHaveLength(0);
		expect(endedRep.arms[0]?.simulatedMergesCount).toBe(0);
	});

	it("handles 422 without retiring lots, 410 resets cursor/orders and skips planning, 503 faults arm", async () => {
		const r422 = mkSidecarClient({
			mergeStatus: 422,
			mergeDetail: "insufficient_matched_shares",
		});
		const rep422 = await runCatalogReplay(
			r422.client,
			mkMeta(),
			[{ spec: "RN1_V2", config: arm.config, hash: arm.hash }],
			mkSeedPlanner(r422.plannedCalls),
			{
				cycleMs: 30_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				depthSampleMs: null,
				mergeSim: {
					enabled: true,
					minMergeShares: 5,
					safetyBufferShares: 0,
					gasUsdPerMerge: 0.01,
				},
			},
		);
		expect(rep422.arms[0]?.simulatedMergesCount).toBe(0);
		expect(
			rep422.arms[0]?.result.markets[0]?.held.reduce((s, h) => s + h.shares, 0),
		).toBeCloseTo(40, 6);

		const r410 = mkSidecarClient({
			mergeStatus: 410,
			mergeDetail: "simulator_state_lost",
		});
		const rep410 = await runCatalogReplay(
			r410.client,
			mkMeta(),
			[{ spec: "RN1_V2", config: arm.config, hash: arm.hash }],
			mkSeedPlanner(r410.plannedCalls),
			{
				cycleMs: 30_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				depthSampleMs: null,
				mergeSim: {
					enabled: true,
					minMergeShares: 5,
					safetyBufferShares: 0,
					gasUsdPerMerge: 0.01,
				},
			},
		);
		expect(rep410.health.stateLostEvents).toBeGreaterThanOrEqual(1);
		expect(rep410.arms[0]?.simulatedMergesCount).toBe(0);
		// Cycle 1 planned once; cycle 2 hit 410 and skipped planning.
		expect(r410.plannedCalls.length).toBeLessThanOrEqual(2);

		const r503 = mkSidecarClient({
			mergeStatus: 503,
			mergeDetail: "paper_account_faulted",
		});
		const rep503 = await runCatalogReplay(
			r503.client,
			mkMeta(),
			[{ spec: "RN1_V2", config: arm.config, hash: arm.hash }],
			mkSeedPlanner(r503.plannedCalls),
			{
				cycleMs: 30_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				depthSampleMs: null,
				mergeSim: {
					enabled: true,
					minMergeShares: 5,
					safetyBufferShares: 0,
					gasUsdPerMerge: 0.01,
				},
			},
		);
		expect(rep503.health.accountFaults).toBe(1);
		expect(rep503.arms[0]?.simulatedMergesCount).toBe(0);
		expect(r503.plannedCalls).toEqual([1]);
	});
});

describe("poly-maker semver profiles & rewards-ranker selector replay (task.1791071398)", () => {
	it("resolves canonical poly-maker-* profiles identically to deprecated RN1_V2* aliases and validates rewardsSelector in both resolvers", () => {
		const pairs: Array<[string, string, string, unknown]> = [
			["poly-maker-core", "RN1_V2", "0.2.0", POLY_MAKER_CORE_CONFIG],
			["poly-maker-at-bb", "RN1_V2_AT_BB", "0.2.1", POLY_MAKER_AT_BB_CONFIG],
			[
				"poly-maker-rewards",
				"RN1_V2_REWARDS",
				"0.3.0",
				POLY_MAKER_REWARDS_CONFIG,
			],
		];
		for (const [canonical, alias, semver, expectedCfg] of pairs) {
			const c = resolveReplayConfig(canonical);
			const a = resolveReplayConfig(alias);
			expect(c.config).toEqual(expectedCfg);
			expect(a.config).toEqual(c.config);
			expect(a.hash).toBe(c.hash);
			expect(c.profileName).toBe(canonical);
			expect(a.profileName).toBe(canonical);
			expect(c.semver).toBe(semver);
			expect(a.semver).toBe(semver);
			expect(c.deprecatedAlias).toBeUndefined();
			expect(a.deprecatedAlias).toBe(alias);
		}

		// rewardsSelector* strips before .strict() schema and hashCanonical in BOTH resolvers.
		const mmBase = resolveReplayConfig("poly-maker-rewards");
		for (const ver of [
			"v2",
			"v3",
			"v4",
			"v5",
			"v6",
			"rewards-ranker-v5",
			"rewards-ranker/v5",
			"rewards-ranker-v6",
			"rewards-ranker/v6",
		]) {
			const mmSel = resolveReplayConfig(
				`poly-maker-rewards,rewardsSelector=${ver},rewardsSelectorSlotCapUsd=60,rewardsSelectorMaxMarkets=5`,
			);
			const expectedId =
				ver.includes("v") && !ver.startsWith("rewards-ranker")
					? `rewards-ranker/${ver}`
					: ver.replace("rewards-ranker-v", "rewards-ranker/v");
			expect(mmSel.hash).toBe(mmBase.hash);
			expect(mmSel.config).toEqual(mmBase.config);
			expect(mmSel.rewardsSelector).toEqual({
				versionId: expectedId,
				scoringSlotCapUsd: 60,
				maxMarkets: 5,
			});
		}
		const rmBase = resolveRewardsMakerReplayConfig("DEFAULT");
		const rmSel = resolveRewardsMakerReplayConfig(
			"DEFAULT,rewardsSelector=v5,rewardsSelectorSlotCapUsd=50,rewardsSelectorMaxMarkets=3",
		);
		expect(rmSel.hash).toBe(rmBase.hash);
		expect(rmSel.config).toEqual(rmBase.config);
		expect(rmSel.rewardsSelector).toEqual({
			versionId: "rewards-ranker/v5",
			scoringSlotCapUsd: 50,
			maxMarkets: 3,
		});

		const rmSelV6 = resolveRewardsMakerReplayConfig(
			"DEFAULT,rewardsSelector=v6",
		);
		expect(rmSelV6.hash).toBe(rmBase.hash);
		expect(rmSelV6.config).toEqual(rmBase.config);
		expect(rmSelV6.rewardsSelector).toEqual({
			versionId: "rewards-ranker/v6",
		});

		for (const bad of [
			"poly-maker-rewards,rewardsSelector=5",
			"poly-maker-rewards,rewardsSelector=unset",
			"poly-maker-rewards,rewardsSelector=v99",
			"poly-maker-rewards,rewardsSelector=__proto__",
			"poly-maker-rewards,rewardsSelector=constructor",
			"poly-maker-rewards,rewardsSelector=toString",
			"poly-maker-rewards,rewardsSelectorSlotCapUsd=50",
			"poly-maker-rewards,rewardsSelectorMaxMarkets=5",
			"poly-maker-rewards,rewardsSelector=v5,rewardsSelectorMaxMarkets=0",
			"poly-maker-rewards,rewardsSelector=v5,rewardsSelectorMaxMarkets=201",
			"poly-maker-rewards,rewardsSelector=v5,rewardsSelectorMaxMarkets=1.5",
			"poly-maker-rewards,rewardsSelector=v5,rewardsSelectorSlotCapUsd=0",
			"poly-maker-rewards,rewardsSelector=v5,rewardsSelectorSlotCapUsd=1000001",
			"poly-maker-core,rewardsSelector=v5",
		]) {
			expect(() => resolveReplayConfig(bad), bad).toThrow();
		}
		for (const badRm of [
			"DEFAULT,rewardsSelector=5",
			"DEFAULT,rewardsSelector=unset",
			"DEFAULT,rewardsSelector=v99",
			"DEFAULT,rewardsSelectorSlotCapUsd=50",
			"DEFAULT,rewardsSelectorMaxMarkets=201",
		]) {
			expect(() => resolveRewardsMakerReplayConfig(badRm), badRm).toThrow();
		}
		expect(
			parseArgs(["--config", "poly-maker-rewards", "--rewards-selector", "v5"])
				.rewardsSelector,
		).toBe("v5");
	});

	it("guards classifyCatalogMarketForRewards, feesEnabled, volume24hUsd refusal, and preselectFiltered against catalog_replay_meta.py traps", () => {
		const weatherTrap = mkMeta({
			eventSlug: "highest-temperature-in-nyc-on-december-28-2026",
			marketSlug: "highest-temperature-in-nyc-on-december-28-2026",
			question: "Will the highest temperature in NYC be 40-41F on Dec 28?",
			sport: "highest",
			marketType: "moneyline",
			resolutionSource: "https://wunderground.com/history/daily/us/ny/KLGA",
			groupItemTitle: "40-41°F",
		}).markets[0] as CatalogReplayMeta["markets"][0];
		expect(classifyCatalogMarketForRewards(weatherTrap)).toEqual({
			isSports: false,
			category: "weather_daily",
		});

		const weatherViaSource = mkMeta({
			eventSlug: "nyc-daily-bracket-2026-12-28",
			marketSlug: "nyc-daily-bracket-2026-12-28",
			question: "NYC daily bracket 40-41?",
			sport: null,
			marketType: null,
			resolutionSource:
				"https://aviationweather.gov/api/data/metar?ids=KLGA&date=2026-12-29T00:00:00Z",
			groupItemTitle: "40-41°F",
		}).markets[0] as CatalogReplayMeta["markets"][0];
		expect(classifyCatalogMarketForRewards(weatherViaSource)).toEqual({
			isSports: false,
			category: "weather_daily",
		});

		const sportsMkt = mkMeta({
			eventSlug: "nba-lal-bos-2026-12-20",
			marketSlug: "nba-lal-bos-2026-12-20",
			question: "Lakers vs. Celtics",
		}).markets[0] as CatalogReplayMeta["markets"][0];
		expect(classifyCatalogMarketForRewards(sportsMkt)).toEqual({
			isSports: true,
			category: "other",
		});

		const nowMs = Date.parse("2026-12-27T12:00:00Z");
		const endDateIso = new Date(nowMs + 48 * 3_600_000).toISOString();
		const calmHistory = [
			{ tsMs: nowMs - 3_600_000, price: 0.5 },
			{ tsMs: nowMs - 1_800_000, price: 0.5 },
			{ tsMs: nowMs, price: 0.5 },
		];
		const baseBook = {
			bid: 0.49,
			ask: 0.51,
			bid_size: 100,
			ask_size: 100,
			l2_bids: [{ price: 0.49, size: 100 }],
			l2_asks: [{ price: 0.51, size: 100 }],
			epoch: 1,
		};
		const makeCandidate = (
			id: string,
			slug: string,
			overrides: Partial<CatalogReplayMeta["markets"][0]>,
		) =>
			mkMeta({
				conditionId: id,
				eventSlug: slug,
				marketSlug: slug,
				question: "Will event occur?",
				endDateIso,
				rewardsParamSource: "gamma_fallback_non_pit",
				rewardsDailyRateUsd: 100,
				rewardsMaxSpreadCents: 4,
				rewardsMinSizeShares: 5,
				liquidityUsd: 5_000,
				tokens: [
					{ tokenId: `${id}-y`, outcome: "Yes" },
					{ tokenId: `${id}-n`, outcome: "No" },
				],
				...overrides,
			}).markets[0] as CatalogReplayMeta["markets"][0];
		const cNullFee = makeCandidate(`0x${"1".repeat(64)}`, "evt-null-fee", {
			feeRateBps: 0,
			takerFeeRate: null,
			volume24hUsd: 100,
		});
		const cZeroTaker = makeCandidate(`0x${"2".repeat(64)}`, "evt-zero-taker", {
			feeRateBps: 0,
			takerFeeRate: 0,
			volume24hUsd: 100,
		});
		const cPosBps = makeCandidate(`0x${"3".repeat(64)}`, "evt-pos-bps", {
			feeRateBps: 100,
			takerFeeRate: null,
			volume24hUsd: 100,
		});
		const cNoVol24h = makeCandidate(`0x${"4".repeat(64)}`, "evt-no-vol24h", {
			feeRateBps: 0,
			takerFeeRate: 0,
			volumeUsd: 50_000,
			volume24hUsd: undefined,
		});
		const cMarkerNoLeak = makeCandidate(
			`0x${"5".repeat(64)}`,
			"evt-marker-noleak",
			{
				rewardsParamSource: "marker",
				feeRateBps: 0,
				// Top-level takerFeeRate simulates rm_rows[0] copied onto marker market metadata;
				// active marker row at nowMs has takerFeeRate: null so feesEnabled must remain null.
				takerFeeRate: 0,
				volume24hUsd: 100,
				rewardsParamChanges: [
					{
						atMs: nowMs - 60_000,
						dailyRateUsd: 100,
						maxSpreadCents: 4,
						minSizeShares: 5,
						acceptingOrders: true,
						closed: false,
						takerFeeRate: null,
					},
				],
			},
		);
		const allMkts = [cNullFee, cZeroTaker, cPosBps, cNoVol24h, cMarkerNoLeak];
		const books: Record<string, typeof baseBook> = {};
		const booksLower = new Map<string, typeof baseBook>();
		const histMap = new Map<string, typeof calmHistory>();
		for (const m of allMkts) {
			const key = `${m.conditionId}-${m.tokens[0].tokenId}.POLYMARKET`;
			books[key] = baseBook;
			booksLower.set(key.toLowerCase(), baseBook);
			histMap.set(m.conditionId, calmHistory);
		}
		const v5 = resolveRewardsRankerVersion("rewards-ranker/v5");
		if (!v5) throw new Error("v5 missing");
		const evalV5 = evaluateRewardsSelectorSnapshot({
			selectorVersion: v5,
			markets: allMkts,
			nowMs,
			books,
			booksLower,
			priceHistoryByCond: histMap,
			scoringSlotCapUsd: 50,
			maxMarkets: null,
		});
		const byId = new Map(
			evalV5.rankResult.ranked.map((r) => [r.conditionId, r]),
		);
		// feeRateBps=0 without takerFeeRate stays null (never mapped to false); takerFeeRate=0 -> false; feeRateBps>0 -> true.
		expect(byId.get(cNullFee.conditionId)?.feesEnabled).toBeNull();
		expect(byId.get(cMarkerNoLeak.conditionId)?.feesEnabled).toBeNull();
		expect(byId.get(cZeroTaker.conditionId)?.feesEnabled).toBe(false);
		expect(byId.get(cPosBps.conditionId)?.feesEnabled).toBe(true);
		// Lifetime volumeUsd MUST NOT satisfy v5 volume24hUsd requirement.
		expect(byId.has(cNoVol24h.conditionId)).toBe(false);
		expect(evalV5.rankResult.excludedByReason.missing_field).toBe(1);

		// Preselect filtering runs on v3+ (maxEnrich=2 drops 3 of 5 valid seeds) and is skipped on v2.
		const v2 = resolveRewardsRankerVersion("rewards-ranker/v2");
		const v3 = resolveRewardsRankerVersion("rewards-ranker/v3");
		if (!v2 || !v3) throw new Error("v2 or v3 missing");
		expect(
			evaluateRewardsSelectorSnapshot({
				selectorVersion: v2,
				markets: allMkts,
				nowMs,
				books,
				booksLower,
				priceHistoryByCond: histMap,
				scoringSlotCapUsd: 50,
				maxMarkets: null,
				maxEnrich: 2,
			}).preselectFiltered,
		).toBe(0);
		expect(
			evaluateRewardsSelectorSnapshot({
				selectorVersion: v3,
				markets: allMkts,
				nowMs,
				books,
				booksLower,
				priceHistoryByCond: histMap,
				scoringSlotCapUsd: 50,
				maxMarkets: null,
				maxEnrich: 2,
			}).preselectFiltered,
		).toBe(3);
	});

	it("replays v2-v5 plus synthetic v6 multi-arm, enforces HELD_PRESERVATION, fetches L2 on clock drift, and merges/serializes safely", async () => {
		const t0 = Date.parse("2026-12-27T12:00:00Z");
		const endDateIso = new Date(t0 + 48 * 3_600_000).toISOString();
		const condCalm = `0x${"a1".repeat(32)}`;
		const condSkew = `0x${"b2".repeat(32)}`;
		const condHighVol = `0x${"c3".repeat(32)}`;
		const condHeld = `0x${"d4".repeat(32)}`;
		const calmHistory = [
			{ tsMs: t0 - 3_600_000, price: 0.5 },
			{ tsMs: t0 - 1_800_000, price: 0.5 },
			{ tsMs: t0, price: 0.5 },
		];
		const mkRewMkt = (
			conditionId: string,
			slug: string,
			volume24hUsd: number,
			extra?: Partial<CatalogReplayMeta["markets"][0]>,
		) =>
			mkMeta({
				conditionId,
				eventSlug: slug,
				marketSlug: slug,
				question: `Event ${slug}?`,
				endDateIso,
				gameStartTime: null,
				rewardsParamSource: "gamma_fallback_non_pit",
				rewardsDailyRateUsd: 100,
				rewardsMaxSpreadCents: 4,
				rewardsMinSizeShares: 5,
				liquidityUsd: 5_000,
				takerFeeRate: 0,
				volume24hUsd,
				initialPriceHistory: calmHistory,
				tokens: [
					{ tokenId: `${conditionId}-y`, outcome: "Yes" },
					{ tokenId: `${conditionId}-n`, outcome: "No" },
				],
				...extra,
			}).markets[0] as CatalogReplayMeta["markets"][0];
		const meta: CatalogReplayMeta = {
			startMs: t0,
			endMs: t0 + 60_000,
			markets: [
				mkRewMkt(condCalm, "evt-calm", 100),
				mkRewMkt(condSkew, "evt-skew", 100),
				mkRewMkt(condHighVol, "evt-high-vol", 500_000),
				mkRewMkt(condHeld, "evt-held", 100),
			],
		};

		const stateDepthCalls: Array<number | undefined> = [];
		const canceledOrderIds: string[] = [];
		const makeClient = (
			driftClockOnSecond: boolean,
			clientMarkets: CatalogReplayMeta["markets"] = meta.markets,
		): CatalogReplayClient => {
			let nowMs = t0;
			let step = 0;
			const openByAcct = new Map<string, PaperOrderReceipt[]>();
			const histByAcct = new Map<string, PaperHistoryRow[]>();
			const buildBooks = (includeL2: boolean) => {
				const out: Record<
					string,
					{
						bid: number;
						ask: number;
						bid_size: number;
						ask_size: number;
						l2_bids?: { price: number; size: number }[];
						l2_asks?: { price: number; size: number }[];
						epoch: number;
					}
				> = {};
				for (const m of clientMarkets) {
					const isSkew = m.conditionId === condSkew;
					const bSize = isSkew ? 600 : 100;
					const aSize = isSkew ? 10 : 100;
					out[`${m.conditionId}-${m.tokens[0].tokenId}.POLYMARKET`] = {
						bid: 0.49,
						ask: 0.51,
						bid_size: bSize,
						ask_size: aSize,
						...(includeL2
							? {
									l2_bids: [{ price: 0.49, size: bSize }],
									l2_asks: [{ price: 0.51, size: aSize }],
								}
							: {}),
						epoch: 1,
					};
					out[`${m.conditionId}-${m.tokens[1].tokenId}.POLYMARKET`] = {
						bid: 0.49,
						ask: 0.51,
						bid_size: 100,
						ask_size: 100,
						epoch: 1,
					};
				}
				return out;
			};
			return {
				async advance(untilMs, advOpts) {
					step += 1;
					nowMs = driftClockOnSecond && step === 2 ? untilMs + 1_000 : untilMs;
					// Fill arm-held on condHeld after step 1 so it holds inventory at step 2 when unselected.
					if (step === 2) {
						const heldOrd = (openByAcct.get("arm-held") ?? []).find(
							(o) => o.attributes.tokenId === `${condHeld}-y`,
						);
						if (heldOrd) {
							histByAcct.set("arm-held", [
								{
									order_id: heldOrd.order_id,
									client_order_id: heldOrd.client_order_id,
									token_id: `${condHeld}-y`,
									side: "BUY",
									shares: 10,
									amount_usd: 4.9,
									avg_price: 0.49,
									fees_usdc: 0,
									maker_rebate_usdc: 0,
									liquidity: ["MAKER"],
								},
							]);
							openByAcct.set(
								"arm-held",
								(openByAcct.get("arm-held") ?? []).filter(
									(o) => o.order_id !== heldOrd.order_id,
								),
							);
						}
					}
					return {
						now_ns: nowMs * 1_000_000,
						now_ns_str: `${nowMs}000000`,
						boot_id: "boot-sel",
						exhausted: false,
						instrument_updates: 0,
						book_resets: 0,
						tape_gap_count: 0,
						read_error_count: 0,
						...(advOpts?.includeState
							? {
									subscribed: Object.keys(buildBooks(false)),
									books: buildBooks(Boolean(advOpts.includeL2BandCents)),
								}
							: {}),
					};
				},
				async state(l2Depth) {
					stateDepthCalls.push(l2Depth);
					const books = buildBooks(l2Depth !== undefined);
					return {
						now_ns: nowMs * 1_000_000,
						now_ns_str: `${nowMs}000000`,
						boot_id: "boot-sel",
						exhausted: false,
						subscribed: Object.keys(books),
						books,
					};
				},
				async placeMaker(req) {
					const rec: PaperOrderReceipt = {
						order_id: `${req.account_id}-${req.token_id}-${step}`,
						client_order_id: req.client_order_id,
						status: "open",
						filled_size_usdc: 0,
						submitted_at: new Date(nowMs).toISOString(),
						bootId: "boot-sel",
						attributes: {
							tokenId: req.token_id,
							price: req.limit_price,
							originalSize: req.size_usdc / req.limit_price,
							sizeMatched: 0,
							side: req.side,
							outcome: req.outcome,
						},
					};
					openByAcct.set(req.account_id, [
						...(openByAcct.get(req.account_id) ?? []),
						rec,
					]);
					return rec;
				},
				async cancel(accountId, orderId) {
					canceledOrderIds.push(orderId);
					openByAcct.set(
						accountId,
						(openByAcct.get(accountId) ?? []).filter(
							(o) => o.order_id !== orderId,
						),
					);
					return true;
				},
				async orders(accountId) {
					return [...(openByAcct.get(accountId) ?? [])];
				},
				async history(accountId) {
					return [...(histByAcct.get(accountId) ?? [])];
				},
				async balance() {
					return {
						cash: 1_000,
						free: 1_000,
						locked: 0,
						starting_balance: 1_000,
					};
				},
			};
		};

		const v6Synthetic: RewardsRankerVersion = {
			id: "rewards-ranker/v6",
			config: { ...REWARDS_RANKER_V5_CONFIG },
		};
		const dynamicV6: RewardsRankerVersion = {
			id: "rewards-ranker/v6-held-test",
			config: { ...REWARDS_RANKER_V5_CONFIG },
		};
		// Note: runCatalogReplay invokes rankRewardsAtVersion; verify custom v6 exclusion via synthetic rankResult in merge/eval and real version config injection.
		const resolveSynthetic = (v: string | undefined) => {
			if (v === "rewards-ranker/v6") return v6Synthetic;
			if (v === "rewards-ranker/v6-held-test") return dynamicV6;
			return resolveRewardsRankerVersion(v);
		};
		expect(REWARDS_RANKER_V2_CONFIG.adverseWeight).toBe(0.25);
		expect(REWARDS_RANKER_V3_CONFIG.preselect).toBeDefined();
		expect(REWARDS_RANKER_V4_CONFIG.maxBookImbalanceRatio).toBe(5);

		const rewCfg = resolveReplayConfig("poly-maker-rewards");
		const report = await runCatalogReplay(
			makeClient(false),
			meta,
			[
				{
					accountId: "arm-none",
					spec: "poly-maker-rewards",
					config: rewCfg.config,
					hash: rewCfg.hash,
				},
				{
					accountId: "arm-v2",
					spec: "poly-maker-rewards,rewardsSelector=v2",
					config: rewCfg.config,
					hash: rewCfg.hash,
					rewardsSelector: { versionId: "rewards-ranker/v2" },
				},
				{
					accountId: "arm-v3",
					spec: "poly-maker-rewards,rewardsSelector=v3",
					config: rewCfg.config,
					hash: rewCfg.hash,
					rewardsSelector: { versionId: "rewards-ranker/v3" },
				},
				{
					accountId: "arm-v4",
					spec: "poly-maker-rewards,rewardsSelector=v4",
					config: rewCfg.config,
					hash: rewCfg.hash,
					rewardsSelector: { versionId: "rewards-ranker/v4" },
				},
				{
					accountId: "arm-v5",
					spec: "poly-maker-rewards,rewardsSelector=v5",
					config: rewCfg.config,
					hash: rewCfg.hash,
					rewardsSelector: { versionId: "rewards-ranker/v5" },
				},
				{
					accountId: "arm-v6",
					spec: "poly-maker-rewards,rewardsSelector=v6",
					config: rewCfg.config,
					hash: rewCfg.hash,
					rewardsSelector: {
						versionId: "rewards-ranker/v6",
						maxMarkets: 1,
					},
				},
			],
			{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
			{
				cycleMs: 60_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				resolveRewardsSelector: resolveSynthetic,
			},
		);
		const byAcct = new Map(report.arms.map((a) => [a.accountId, a]));
		// ABSENT_IS_OLD: unselected arm omits rewardsSelector completely.
		expect(byAcct.get("arm-none")?.rewardsSelector).toBeUndefined();
		expect(byAcct.get("arm-v2")?.rewardsSelector?.version).toBe(
			"rewards-ranker/v2",
		);
		expect(
			byAcct.get("arm-v2")?.rewardsSelector?.excludedByReason.book_imbalanced,
		).toBeUndefined();
		expect(byAcct.get("arm-v3")?.rewardsSelector?.version).toBe(
			"rewards-ranker/v3",
		);
		expect(
			byAcct.get("arm-v4")?.rewardsSelector?.excludedByReason.book_imbalanced,
		).toBe(2);
		expect(
			byAcct.get("arm-v4")?.rewardsSelector?.excludedByReason
				.turnover_ev_negative,
		).toBeUndefined();
		expect(
			byAcct.get("arm-v5")?.rewardsSelector?.excludedByReason
				.turnover_ev_negative,
		).toBe(2);
		expect(byAcct.get("arm-v5")?.result.refusedByReason.selector_excluded).toBe(
			4,
		);
		expect(byAcct.get("arm-v6")?.rewardsSelector?.version).toBe(
			"rewards-ranker/v6",
		);
		expect(byAcct.get("arm-v6")?.rewardsSelector?.uniqueAdmittedMarkets).toBe(
			1,
		);

		// HELD_PRESERVATION: when a held market drops out of selector admission, planner still runs on it while flat markets get selector_excluded + canceled.
		const condDropFlat = `0x${"e5".repeat(32)}`;
		const heldMeta: CatalogReplayMeta = {
			startMs: t0,
			endMs: t0 + 60_000,
			markets: [
				mkRewMkt(condCalm, "evt-calm", 100),
				mkRewMkt(condHeld, "evt-held", 100, {
					rewardsParamSource: "marker",
					rewardsParamChanges: [
						{
							atMs: t0,
							dailyRateUsd: 100,
							maxSpreadCents: 4,
							minSizeShares: 5,
							acceptingOrders: true,
							closed: false,
						},
						{
							// At t0 + 60s, condHeld's daily rate drops to 0 so selector excludes it.
							atMs: t0 + 60_000,
							dailyRateUsd: 0,
							maxSpreadCents: 4,
							minSizeShares: 5,
							acceptingOrders: true,
							closed: false,
						},
					],
				}),
				mkRewMkt(condDropFlat, "evt-drop-flat", 100, {
					rewardsParamSource: "marker",
					rewardsParamChanges: [
						{
							atMs: t0,
							dailyRateUsd: 100,
							maxSpreadCents: 4,
							minSizeShares: 5,
							acceptingOrders: true,
							closed: false,
						},
						{
							// At t0 + 60s, condDropFlat drops to 0 with no fills -> must cancel resting order and record selector_excluded.
							atMs: t0 + 60_000,
							dailyRateUsd: 0,
							maxSpreadCents: 4,
							minSizeShares: 5,
							acceptingOrders: true,
							closed: false,
						},
					],
				}),
			],
		};
		canceledOrderIds.length = 0;
		const heldReport = await runCatalogReplay(
			makeClient(false, heldMeta.markets),
			heldMeta,
			[
				{
					accountId: "arm-held",
					spec: "poly-maker-rewards,rewardsSelector=v5",
					config: rewCfg.config,
					hash: rewCfg.hash,
					rewardsSelector: { versionId: "rewards-ranker/v5" },
				},
			],
			{
				gameStateKey: marketMakerGameStateKey,
				plan(input) {
					if (input.conditionId === condHeld && input.ownOrders.length === 0) {
						return {
							status: "quoted",
							reason: "quoted",
							detail: null,
							quotes: [],
							intents: [
								{
									tokenId: `${condHeld}-y`,
									outcome: "Yes",
									level: 0,
									limitPrice: 0.49,
									shares: 10,
									sizeUsdc: 4.9,
								},
							],
							cancels: [],
							takes: [],
							diagnostics: { fairA: 0.5 },
						} as unknown as MarketMakerPlan;
					}
					return {
						status: "refused",
						reason: "no_game",
						detail: null,
						quotes: [],
						intents: [],
						cancels: [],
						takes: [],
						diagnostics: { fairA: null },
					} as unknown as MarketMakerPlan;
				},
			},
			{
				cycleMs: 60_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				useBatchedIpc: false,
			},
		);
		// At step 2, condHeld holds 10 filled shares (preserved, not excluded),
		// while flat condDropFlat has its resting open order canceled and records selector_excluded === 1.
		expect(
			heldReport.arms[0]?.result.fills.some(
				(f) => f.tokenId === `${condHeld}-y` && f.shares === 10,
			),
		).toBe(true);
		expect(canceledOrderIds.some((id) => id.includes(`${condDropFlat}-`))).toBe(
			true,
		);
		expect(
			heldReport.arms[0]?.result.refusedByReason.selector_excluded ?? 0,
		).toBe(1);
		expect(
			heldReport.arms[0]?.rewardsSelector?.totalAdmittedMarketMinutes,
		).toBe(4); // t0: calm + held + dropFlat (3); t0+60s: calm only (1)

		// Verify scoreThisCycle && !wantL2Band fetches client.state(25) when advance() drifts across a minute boundary.
		stateDepthCalls.length = 0;
		const firstMarket = meta.markets[0];
		if (!firstMarket) throw new Error("firstMarket missing");
		await runCatalogReplay(
			makeClient(true),
			{
				...meta,
				startMs: t0,
				endMs: t0 + 60_000,
				markets: [firstMarket],
			},
			[
				{
					accountId: "arm-drift",
					spec: "poly-maker-rewards,rewardsSelector=v5",
					config: rewCfg.config,
					hash: rewCfg.hash,
					rewardsSelector: { versionId: "rewards-ranker/v5" },
				},
			],
			{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
			{
				cycleMs: 59_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				useBatchedIpc: true,
			},
		);
		expect(stateDepthCalls).toContain(25);

		// Verify mergeCatalogReplayReports sums counts, takes max evaluations, emits maxMarkets warning, preserves custom v6 keys, skips prototype keys.
		const protoMap = JSON.parse(
			'{"custom_v6_gate":2,"__proto__":99,"constructor":5,"prototype":3}',
		) as Record<string, number>;
		const armV6 = byAcct.get("arm-v6");
		const armNone = byAcct.get("arm-none");
		if (!armV6 || !armNone) throw new Error("missing arms");
		const s0: CatalogReplayReport = {
			...report,
			arms: [
				{
					...armV6,
					eventNets: [],
					result: { ...armV6.result, markets: [] },
					rewardsSelector: {
						version: "rewards-ranker/v6",
						scoringSlotCapUsd: 50,
						maxMarkets: 1,
						evaluations: 4,
						uniqueAdmittedMarkets: 1,
						totalAdmittedMarketMinutes: 4,
						preselectFiltered: 2,
						excludedByReason: protoMap,
					},
				},
				{
					...armNone,
					eventNets: [],
					result: { ...armNone.result, markets: [] },
				},
			],
		};
		const s1: CatalogReplayReport = {
			...report,
			arms: [
				{
					...armV6,
					eventNets: [],
					result: { ...armV6.result, markets: [] },
					rewardsSelector: {
						version: "rewards-ranker/v6",
						scoringSlotCapUsd: 50,
						maxMarkets: 1,
						evaluations: 6,
						uniqueAdmittedMarkets: 2,
						totalAdmittedMarketMinutes: 5,
						preselectFiltered: 1,
						excludedByReason: { custom_v6_gate: 3, non_positive_net_ev: 1 },
					},
				},
				{
					...armNone,
					eventNets: [],
					result: { ...armNone.result, markets: [] },
				},
			],
		};
		const merged = mergeCatalogReplayReports([s0, s1], {
			startingBalanceUsdc: 2_000,
		});
		expect(
			merged.warnings.some((w) =>
				w.includes("rewardsSelectorMaxMarkets=1 per shard across 2 shards"),
			),
		).toBe(true);
		const mv6 = merged.arms[0]?.rewardsSelector;
		expect(mv6).toEqual({
			version: "rewards-ranker/v6",
			scoringSlotCapUsd: 50,
			maxMarkets: 1,
			evaluations: 6,
			uniqueAdmittedMarkets: 3,
			totalAdmittedMarketMinutes: 9,
			preselectFiltered: 3,
			excludedByReason: { custom_v6_gate: 5, non_positive_net_ev: 1 },
		});
		expect(Object.hasOwn(mv6?.excludedByReason ?? {}, "__proto__")).toBe(false);
		expect(Object.hasOwn(mv6?.excludedByReason ?? {}, "constructor")).toBe(
			false,
		);
		expect(Object.hasOwn(mv6?.excludedByReason ?? {}, "prototype")).toBe(false);
		expect(merged.arms[1]?.rewardsSelector).toBeUndefined();

		const jsonOut = buildCatalogReplayJson(merged, {
			queueMode: "queue_position",
			cycleMs: 60_000,
			startingBalanceUsdc: 1_000,
			plannerDigest: "test-digest",
		});
		expect(jsonOut.arms[0]?.rewardsSelector).toEqual(mv6);
		expect(jsonOut.arms[1]?.rewardsSelector).toBeUndefined();
	});
});

describe("task.1791071404 Kalshi externalFair, plan.takes CANCEL_THEN_TAKE, and post-only SELL replay", () => {
	it("computes exact Polymarket fd taker fee round5(shares * r * p * (1 - p))", () => {
		expect(computeTakerFeeUsdc(10, 0.05, 0.5)).toBe(0.125);
		expect(computeTakerFeeUsdc(10, 0.05, 0.56)).toBe(0.1232);
		expect(computeTakerFeeUsdc(10, 0.0, 0.5)).toBe(0);
		expect(computeTakerFeeUsdc(0, 0.05, 0.5)).toBe(0);
		expect(computeTakerFeeUsdc(10, Number.NaN, 0.5)).toBe(0);
		expect(computeTakerFeeUsdc(10, 0.05, 1)).toBe(0);
	});

	it("executes CANCEL_THEN_TAKE in strict order, patches zero-fee receipts monotonically without double counting, refuses unknown takerFeeRate, and skips 404 cancel races", async () => {
		const calls: string[] = [];
		let openOrders: PaperOrderReceipt[] = [];
		const histRows: PaperHistoryRow[] = [];
		let seq = 0;
		let cancelStatus: 204 | 404 = 204;
		let takerMode: "zero_fee" | "real_fee" | "fok_no_match" | "reject_422" =
			"zero_fee";
		let fireTakeAtMs = BASE_MS + 5_000;
		const seenAccounts: MarketMakerInput["account"][] = [];

		const client: CatalogReplayClient = {
			async advance(untilMs: number): Promise<CatalogAdvanceResponse> {
				return {
					now_ns: untilMs * 1_000_000,
					boot_id: "root-a",
					paperBootId: "111111111111",
					exhausted: false,
					instrument_updates: 2,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
				};
			},
			async state(): Promise<CatalogStateResponse> {
				return {
					now_ns: BASE_MS * 1_000_000,
					boot_id: "root-a",
					paperBootId: "111111111111",
					exhausted: false,
					subscribed: [
						`${COND}-${TOK_A}.POLYMARKET`,
						`${COND}-${TOK_B}.POLYMARKET`,
					],
					books: {
						[`${COND}-${TOK_A}.POLYMARKET`]: {
							bid: 0.48,
							ask: 0.5,
							bid_size: 20,
							ask_size: 30,
							epoch: 1,
						},
						[`${COND}-${TOK_B}.POLYMARKET`]: {
							bid: 0.5,
							ask: 0.52,
							bid_size: 20,
							ask_size: 30,
							epoch: 1,
						},
					},
				};
			},
			async placeMaker(req: PlaceMakerRequest): Promise<PaperOrderReceipt> {
				calls.push(`place_maker:${req.side}:${req.token_id}`);
				seq += 1;
				const rec: PaperOrderReceipt = {
					order_id: `m-${seq}`,
					client_order_id: req.client_order_id,
					status: "open",
					filled_size_usdc: 0,
					submitted_at: new Date(BASE_MS).toISOString(),
					bootId: "111111111111",
					attributes: {
						tokenId: req.token_id,
						price: req.limit_price,
						originalSize: req.size_usdc / req.limit_price,
						sizeMatched: 0,
						side: req.side,
					},
				};
				openOrders.push(rec);
				return rec;
			},
			async placeTakerFok(
				req: PlaceTakerFokRequest,
			): Promise<PaperOrderReceipt> {
				calls.push(`place_taker:${req.token_id}`);
				expect(req.side).toBe("BUY");
				expect(req.maker_post_only).toBe(false);
				expect(req.attributes.orderType).toBe("FOK");
				expect(req.attributes.placement).toBe("market_fok");
				if (takerMode === "fok_no_match") {
					throw new CatalogHttpError(409, "fok_no_match");
				}
				if (takerMode === "reject_422") {
					throw new CatalogHttpError(422, "insufficient_balance");
				}
				seq += 1;
				const orderId = `t-${seq}`;
				const fee = takerMode === "real_fee" ? 0.125 : 0;
				const receipt: PaperOrderReceipt = {
					order_id: orderId,
					client_order_id: req.client_order_id,
					status: "filled",
					filled_size_usdc: 5.0,
					fill_price: 0.5,
					total_shares: 10,
					fees_usdc: fee,
					submitted_at: new Date(BASE_MS).toISOString(),
					bootId: "111111111111",
					attributes: {
						tokenId: req.token_id,
						side: "BUY",
						taker: true,
						placement: "market_fok",
						liquidity: ["TAKER"],
					},
				};
				histRows.push({
					order_id: orderId,
					client_order_id: req.client_order_id,
					token_id: req.token_id,
					side: "BUY",
					shares: 10,
					amount_usd: 5.0,
					avg_price: 0.5,
					fees_usdc: fee,
					maker_rebate_usdc: 0,
					liquidity: ["TAKER"],
				});
				return receipt;
			},
			async cancel(_accountId: string, orderId: string): Promise<boolean> {
				calls.push(`cancel:${orderId}`);
				openOrders = openOrders.filter((o) => o.order_id !== orderId);
				return cancelStatus === 204;
			},
			async orders(): Promise<PaperOrderReceipt[]> {
				return [...openOrders];
			},
			async history(): Promise<PaperHistoryRow[]> {
				return [...histRows];
			},
			async balance(): Promise<PaperBalanceResponse> {
				return {
					cash: 1_000,
					free: 1_000,
					locked: 0,
					starting_balance: 1_000,
				};
			},
		};

		const planner = {
			gameStateKey: marketMakerGameStateKey,
			plan(input: MarketMakerInput): MarketMakerPlan {
				seenAccounts.push(input.account);
				if (input.nowMs === fireTakeAtMs) {
					return {
						status: "ready",
						reason: "light_leg_take",
						detail: "unmatched_above_band",
						quotes: [],
						intents: [],
						cancels: input.ownOrders.map((o) => ({
							orderId: o.orderId,
							tokenId: o.tokenId,
							level: o.level,
							reason: "light_leg_take",
						})),
						takes: [
							{
								tokenId: TOK_A,
								outcome: "Bears",
								limitPrice: 0.5,
								shares: 10,
								sizeUsdc: 5.0,
								unmatchedBefore: 10,
							},
						],
						diagnostics: { fairA: 0.49 },
					} as unknown as MarketMakerPlan;
				}
				const intents =
					input.ownOrders.length === 0 && input.nowMs === BASE_MS
						? [
								{
									tokenId: TOK_A,
									outcome: "Bears",
									level: 0,
									limitPrice: 0.48,
									shares: 10,
									sizeUsdc: 4.8,
								},
							]
						: [];
				return {
					status: "ready",
					reason: "quoted",
					detail: null,
					quotes: intents,
					intents,
					cancels: [],
					takes: [],
					diagnostics: { fairA: 0.49 },
				} as unknown as MarketMakerPlan;
			},
		};

		// 1. Happy path with zero-fee sidecar receipt -> patched once to 0.125 and never reversed across sync cycles.
		const reportPatched = await runCatalogReplay(
			client,
			{
				...mkMeta({
					winnerTokenId: TOK_A,
					closed: true,
					feeRateBps: 1000,
					takerFeeRate: 0.05,
				}),
				endMs: BASE_MS + 15_000,
			},
			[{ spec: "V1", config: { ...CFG, engineVersion: "v1" }, hash: "h0" }],
			planner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				useBatchedIpc: false,
			},
		);
		expect(calls.slice(0, 3)).toEqual([
			`place_maker:BUY:${TOK_A}`,
			"cancel:m-1",
			`place_taker:${TOK_A}`,
		]);
		const armP = reportPatched.arms[0];
		expect(armP?.takerFillsCount).toBe(1);
		expect(armP?.takerFeesUsdc).toBeCloseTo(0.125, 9);
		expect(armP?.takerFeePatchedCount).toBe(1);
		expect(armP?.feesUsdc).toBeCloseTo(0.125, 9);
		expect(armP?.result.fills).toHaveLength(1); // single-home: not double-counted
		expect(armP?.result.markets[0]?.netUsdc).toBeCloseTo(10 - 5.0 - 0.125, 9);
		expect(
			reportPatched.warnings.some((w) => w.includes("patched taker fees")),
		).toBe(true);
		expect(seenAccounts[0]?.lastTakeNoFillAtMs).toBeUndefined();

		// 2. Real-fee receipt does NOT patch.
		calls.length = 0;
		openOrders = [];
		histRows.length = 0;
		seq = 0;
		takerMode = "real_fee";
		const reportRealFee = await runCatalogReplay(
			client,
			{
				...mkMeta({ winnerTokenId: TOK_A, takerFeeRate: 0.05 }),
				endMs: BASE_MS + 10_000,
			},
			[{ spec: "V1", config: { ...CFG, engineVersion: "v1" }, hash: "h0" }],
			planner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				useBatchedIpc: false,
			},
		);
		expect(reportRealFee.arms[0]?.takerFeePatchedCount).toBeUndefined();
		expect(reportRealFee.arms[0]?.takerFeesUsdc).toBeCloseTo(0.125, 9);

		// 3. Unknown takerFeeRate (even when feeRateBps = 1000) refuses take; marker source before first marker also refuses.
		calls.length = 0;
		openOrders = [];
		histRows.length = 0;
		seq = 0;
		const reportUnknownFee = await runCatalogReplay(
			client,
			{
				...mkMeta({
					feeRateBps: 1000,
					takerFeeRate: null,
					rewardsParamSource: "unavailable",
				}),
				endMs: BASE_MS + 5_000,
			},
			[{ spec: "V1", config: { ...CFG, engineVersion: "v1" }, hash: "h0" }],
			planner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				useBatchedIpc: false,
			},
		);
		expect(calls).not.toContain(`place_taker:${TOK_A}`);
		expect(reportUnknownFee.arms[0]?.takesRefusedByReason).toEqual({
			taker_fee_unknown: 1,
		});

		calls.length = 0;
		openOrders = [];
		histRows.length = 0;
		seq = 0;
		const reportMarkerBeforeFirst = await runCatalogReplay(
			client,
			{
				...mkMeta({
					takerFeeRate: 0.05,
					rewardsParamSource: "marker",
					rewardsParamChanges: [
						{
							atMs: BASE_MS + 60_000,
							dailyRateUsd: null,
							maxSpreadCents: null,
							minSizeShares: null,
							acceptingOrders: true,
							closed: false,
							takerFeeRate: 0.05,
						},
					],
				}),
				endMs: BASE_MS + 5_000,
			},
			[{ spec: "V1", config: { ...CFG, engineVersion: "v1" }, hash: "h0" }],
			planner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				useBatchedIpc: false,
			},
		);
		expect(reportMarkerBeforeFirst.arms[0]?.takesRefusedByReason).toEqual({
			taker_fee_unknown: 1,
		});

		// 4. Cancel 404 race skips take.
		calls.length = 0;
		openOrders = [];
		histRows.length = 0;
		seq = 0;
		cancelStatus = 404;
		const reportRace = await runCatalogReplay(
			client,
			{ ...mkMeta({ takerFeeRate: 0.05 }), endMs: BASE_MS + 5_000 },
			[{ spec: "V1", config: { ...CFG, engineVersion: "v1" }, hash: "h0" }],
			planner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				useBatchedIpc: false,
			},
		);
		expect(calls).not.toContain(`place_taker:${TOK_A}`);
		expect(reportRace.arms[0]?.takesSkippedCancelRace).toBe(1);

		// 5. Batched 409 fok_no_match records takesNoMatch and propagates lastTakeNoFillAtMs.
		cancelStatus = 204;
		takerMode = "fok_no_match";
		openOrders = [];
		histRows.length = 0;
		seq = 0;
		seenAccounts.length = 0;
		fireTakeAtMs = BASE_MS + 5_000;
		const batchOps: string[] = [];
		const batchedClient: CatalogReplayClient = {
			...client,
			async commandsBatch(
				cmds: readonly CatalogBatchCommand[],
			): Promise<CatalogBatchCommandsResponse> {
				const results: CatalogBatchCommandsResponse["results"][number][] = [];
				for (let i = 0; i < cmds.length; i += 1) {
					const cmd = cmds[i] as CatalogBatchCommand;
					batchOps.push(cmd.op);
					if (cmd.op === "cancel") {
						openOrders = openOrders.filter((o) => o.order_id !== cmd.order_id);
						results.push({
							index: i,
							op: "cancel",
							status: 204,
							boot_id: "111111111111",
						});
					} else if (cmd.op === "place_maker") {
						const rec = await client.placeMaker(cmd.request);
						results.push({
							index: i,
							op: "place_maker",
							status: 200,
							boot_id: "111111111111",
							body: rec,
						});
					} else {
						try {
							const rec = await client.placeTakerFok?.(cmd.request);
							results.push({
								index: i,
								op: "place_taker_fok",
								status: 200,
								boot_id: "111111111111",
								body: rec,
							});
						} catch (err) {
							if (err instanceof CatalogHttpError) {
								results.push({
									index: i,
									op: "place_taker_fok",
									status: err.status,
									boot_id: "111111111111",
									detail: err.detail,
								});
							} else {
								throw err;
							}
						}
					}
				}
				return {
					boot_id: "111111111111",
					paperBootId: "111111111111",
					results,
				};
			},
		};
		const reportNoMatch = await runCatalogReplay(
			batchedClient,
			{ ...mkMeta({ takerFeeRate: 0.05 }), endMs: BASE_MS + 10_000 },
			[{ spec: "V1", config: { ...CFG, engineVersion: "v1" }, hash: "h0" }],
			planner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				useBatchedIpc: true,
			},
		);
		expect(batchOps).toEqual(["place_maker", "cancel", "place_taker_fok"]);
		expect(reportNoMatch.arms[0]?.takesNoMatch).toBe(1);
		expect(seenAccounts[2]?.lastTakeNoFillAtMs).toBe(BASE_MS + 5_000);
	});

	it("wires real planV3Intelligent end-to-end with poly-maker-intelligent overrides, adverse_freeze, sell_unwind_post_only, external_fair_missing/stale, mapOpenOrders side preservation, FIFO settlement, markout flip, and v2 ABSENT_IS_OLD", async () => {
		const v3Resolved = resolveReplayConfig(
			"poly-maker-intelligent,gamma=0.5,skewMaxLogit=0.45,maxFeedAgeMs=2000,queueCostCents=0,adverseFreezeCents=5,sellUnwindEnabled=true",
		);
		expect(v3Resolved.profileName).toBe("poly-maker-intelligent");
		expect(v3Resolved.config.engineVersion).toBe("v3");
		expect((v3Resolved.config as unknown as { gamma?: number }).gamma).toBe(
			0.5,
		);
		expect(
			(v3Resolved.config as unknown as { skewMaxLogit?: number }).skewMaxLogit,
		).toBe(0.45);
		expect(
			(v3Resolved.config as unknown as { maxFeedAgeMs?: number }).maxFeedAgeMs,
		).toBe(2_000);
		expect(
			(v3Resolved.config as unknown as { queueCostCents?: number })
				.queueCostCents,
		).toBe(0);
		expect(
			(v3Resolved.config as unknown as { adverseFreezeCents?: number })
				.adverseFreezeCents,
		).toBe(5);
		expect(
			(v3Resolved.config as unknown as { sellUnwindEnabled?: boolean })
				.sellUnwindEnabled,
		).toBe(true);

		const v2Resolved = resolveReplayConfig("poly-maker-core");
		const placedReqs: PlaceMakerRequest[] = [];
		const openByAcct = new Map<string, PaperOrderReceipt[]>();
		const fillsByAcct = new Map<
			string,
			NonNullable<CatalogAdvanceResponse["fills"]>[string]["events"]
		>();
		const v2SeenInputs: Record<string, unknown>[] = [];
		let curMs = BASE_MS;
		let seq = 0;
		let soldOrder: PaperOrderReceipt | null = null;
		let filledBuy = false;
		let filledSell = false;
		const bookFor = (tMs: number) =>
			tMs <= BASE_MS + 5_000
				? { bid: 0.48, ask: 0.52, askSize: 77 }
				: tMs <= BASE_MS + 15_000
					? { bid: 0.4, ask: 0.42, askSize: 77 }
					: { bid: 0.63, ask: 0.65, askSize: 77 };

		const client: CatalogReplayClient = {
			async advance(untilMs: number): Promise<CatalogAdvanceResponse> {
				curMs = untilMs;
				if (curMs === BASE_MS + 10_000 && !filledBuy) {
					filledBuy = true;
					const v3Open = openByAcct.get("arm-1") ?? [];
					const buyTokA = v3Open.find((o) => o.attributes.tokenId === TOK_A);
					openByAcct.set("arm-1", []);
					if (buyTokA) {
						fillsByAcct.set("arm-1", [
							{
								seq: 10,
								order_id: buyTokA.order_id,
								client_order_id: buyTokA.client_order_id,
								token_id: TOK_A,
								side: "BUY",
								qty: 5,
								notional: 2.4,
								avg_price: 0.48,
								fee_usdc: 0,
								maker_rebate_usdc: 0,
								liquidity: "MAKER",
								ts_event_ns: curMs * 1_000_000,
								status: "filled",
							},
						]);
					}
				}
				if (curMs === BASE_MS + 20_000 && !filledSell && soldOrder) {
					filledSell = true;
					const sellPx = Number(soldOrder.attributes.price);
					openByAcct.set("arm-1", []);
					fillsByAcct.set("arm-1", [
						{
							seq: 20,
							order_id: soldOrder.order_id,
							client_order_id: soldOrder.client_order_id,
							token_id: TOK_A,
							side: "SELL",
							qty: 3,
							notional: 3 * sellPx,
							avg_price: sellPx,
							fee_usdc: 0,
							maker_rebate_usdc: 0,
							liquidity: "MAKER",
							ts_event_ns: curMs * 1_000_000,
							status: "filled",
						},
					]);
				}
				const b = bookFor(curMs);
				const ooMap: NonNullable<CatalogAdvanceResponse["open_orders"]> = {};
				const fMap: NonNullable<CatalogAdvanceResponse["fills"]> = {};
				for (const acct of ["arm-0", "arm-1"]) {
					ooMap[acct] = {
						status: 200,
						orders: (openByAcct.get(acct) ?? []).map((o) =>
							// Intentionally omit attributes.side on open sync to prove mapOpenOrders falls back to prev.side.
							acct === "arm-1" && o.attributes.side === "SELL"
								? {
										...o,
										attributes: {
											tokenId: o.attributes.tokenId,
											price: o.attributes.price,
											originalSize: o.attributes.originalSize,
											sizeMatched: o.attributes.sizeMatched,
										},
									}
								: o,
						),
					};
					const evs = fillsByAcct.get(acct) ?? [];
					fMap[acct] = { status: 200, cursor: evs.length, events: evs };
					fillsByAcct.set(acct, []);
				}
				return {
					now_ns: curMs * 1_000_000,
					boot_id: "root-a",
					paperBootId: "111111111111",
					exhausted: false,
					instrument_updates: 2,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					subscribed: [
						`${COND}-${TOK_A}.POLYMARKET`,
						`${COND}-${TOK_B}.POLYMARKET`,
					],
					books: {
						[`${COND}-${TOK_A}.POLYMARKET`]: {
							bid: b.bid,
							ask: b.ask,
							bid_size: 40,
							ask_size: b.askSize,
							epoch: 1,
						},
						[`${COND}-${TOK_B}.POLYMARKET`]: {
							bid: Number((1 - b.ask).toFixed(4)),
							ask: Number((1 - b.bid).toFixed(4)),
							bid_size: 40,
							ask_size: 40,
							epoch: 1,
						},
					},
					open_orders: ooMap,
					fills: fMap,
				};
			},
			async state(): Promise<CatalogStateResponse> {
				return {
					now_ns: curMs * 1_000_000,
					boot_id: "root-a",
					paperBootId: "111111111111",
					exhausted: false,
					subscribed: [],
					books: {},
				};
			},
			async commandsBatch(
				cmds: readonly CatalogBatchCommand[],
			): Promise<CatalogBatchCommandsResponse> {
				const results: CatalogBatchCommandsResponse["results"][number][] = [];
				for (let i = 0; i < cmds.length; i += 1) {
					const cmd = cmds[i] as CatalogBatchCommand;
					if (cmd.op === "cancel") {
						for (const [acct, list] of openByAcct) {
							openByAcct.set(
								acct,
								list.filter((o) => o.order_id !== cmd.order_id),
							);
						}
						results.push({
							index: i,
							op: "cancel",
							status: 204,
							boot_id: "111111111111",
						});
						continue;
					}
					if (cmd.op !== "place_maker") continue;
					const req = cmd.request;
					placedReqs.push(req);
					seq += 1;
					const oid = `${req.account_id}-${seq}`;
					const shares = req.size_usdc / req.limit_price;
					const rec: PaperOrderReceipt = {
						order_id: oid,
						client_order_id: req.client_order_id,
						status: "open",
						filled_size_usdc: 0,
						submitted_at: new Date(curMs).toISOString(),
						bootId: "111111111111",
						attributes: {
							tokenId: req.token_id,
							price: req.limit_price,
							originalSize: shares,
							sizeMatched: 0,
							side: req.side,
						},
					};
					const list = openByAcct.get(req.account_id) ?? [];
					list.push(rec);
					openByAcct.set(req.account_id, list);
					if (req.side === "SELL") soldOrder = rec;
					results.push({
						index: i,
						op: "place_maker",
						status: 200,
						boot_id: "111111111111",
						body: rec,
					});
				}
				return {
					boot_id: "111111111111",
					paperBootId: "111111111111",
					results,
				};
			},
			async placeMaker(req: PlaceMakerRequest): Promise<PaperOrderReceipt> {
				throw new Error(`unexpected unbatched placeMaker ${req.side}`);
			},
			async cancel(): Promise<boolean> {
				return true;
			},
			async orders(acct: string): Promise<PaperOrderReceipt[]> {
				return [...(openByAcct.get(acct) ?? [])];
			},
			async history(): Promise<PaperHistoryRow[]> {
				return [];
			},
			async balance(): Promise<PaperBalanceResponse> {
				return {
					cash: 1_000,
					free: 1_000,
					locked: 0,
					starting_balance: 1_000,
				};
			},
		};

		const v2SpyPlanner = {
			gameStateKey: marketMakerGameStateKey,
			plan(input: MarketMakerInput): MarketMakerPlan {
				v2SeenInputs.push({ ...(input as unknown as Record<string, unknown>) });
				return {
					status: "ready",
					reason: "quoted",
					detail: null,
					quotes: [],
					intents: [],
					cancels: [],
					takes: [],
					diagnostics: { fairA: null },
				} as unknown as MarketMakerPlan;
			},
		};

		const report = await runCatalogReplay(
			client,
			{
				...mkMeta({
					winnerTokenId: TOK_A,
					closed: true,
					endDateIso: "2026-12-29T00:00:00Z",
				}),
				endMs: BASE_MS + 80_000,
				externalSignals: {
					[KALSHI_ORDERBOOK_STREAM_KEY]: {
						[COND.toUpperCase().replace("0X", "0x")]: [
							{
								atMs: BASE_MS + 5_000,
								obsTimeMs: BASE_MS + 4_900,
								payload: {
									micro_price: 0.5,
									best_bid: 0.49,
									best_ask: 0.51,
									inverted: true,
									kalshi_ticker: "KX-EXTRA-IGNORED",
								},
							},
							{
								atMs: BASE_MS + 10_000,
								obsTimeMs: BASE_MS + 9_900,
								payload: {
									// Drops 7c below 0.48 entry -> triggers adverse_freeze + sell_unwind_post_only.
									micro_price: 0.41,
									best_bid: 0.4,
									best_ask: 0.42,
									inverted: true,
								},
							},
							{
								atMs: BASE_MS + 15_000,
								obsTimeMs: BASE_MS + 14_900,
								payload: {
									micro_price: 0.41,
									best_bid: 0.4,
									best_ask: 0.42,
									inverted: true,
								},
							},
						],
					},
				},
			},
			[
				{
					spec: "poly-maker-core",
					config: v2Resolved.config,
					hash: v2Resolved.hash,
				},
				{
					spec: "poly-maker-intelligent",
					config: v3Resolved.config,
					hash: v3Resolved.hash,
				},
			],
			v2SpyPlanner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				useBatchedIpc: true,
			},
		);

		// ABSENT_IS_OLD: v2 receives NO externalFair and NO endDateMs and emits ZERO new sell*/take* keys.
		for (const inp of v2SeenInputs) {
			expect("externalFair" in inp).toBe(false);
			expect("endDateMs" in inp).toBe(false);
		}
		const armV2 = report.arms[0];
		expect(armV2?.sellProceedsUsdc).toBeUndefined();
		expect(armV2?.realizedSellPnlUsdc).toBeUndefined();
		expect(armV2?.sellFillsCount).toBeUndefined();
		expect(armV2?.takerFillsCount).toBeUndefined();
		expect(armV2?.takesRefusedByReason).toBeUndefined();
		expect(armV2?.result.markets[0]?.sellProceedsUsdc).toBeUndefined();

		// Real planV3Intelligent lifecycle: missing -> quoted_v3_normal -> adverse_freeze (with sellIntents dispatched!) -> external_fair_stale!
		const armV3 = report.arms[1];
		expect(
			armV3?.result.refusedByReason["external_fair_missing:external_fair"],
		).toBe(1);
		expect(
			Object.keys(armV3?.result.refusedByReason ?? {}).some((k) =>
				k.startsWith("quoted_v3_normal"),
			),
		).toBe(true);
		expect(
			Object.keys(armV3?.result.refusedByReason ?? {}).some((k) =>
				k.startsWith("adverse_freeze"),
			),
		).toBe(true);
		expect(
			armV3?.result.refusedByReason.external_fair_stale,
		).toBeGreaterThanOrEqual(1);
		expect(
			Object.keys(armV3?.result.refusedByReason ?? {}).some((k) =>
				k.startsWith("external_fair_stale:"),
			),
		).toBe(false);

		const sellPlaced = placedReqs.filter((r) => r.side === "SELL");
		expect(sellPlaced).toHaveLength(1);
		const sellPx = sellPlaced[0]?.limit_price as number;
		expect(sellPx).toBeGreaterThanOrEqual(0.42);
		expect(sellPlaced[0]?.token_id).toBe(TOK_A);
		// BUY 5 @ 0.48 (cost 2.40), SELL 3 @ sellPx (retired cost 1.44), remaining 2 @ 0.48 (cost 0.96) settles at $1 -> net = 2 + 3*sellPx - 2.40.
		expect(armV3?.sellFillsCount).toBe(1);
		expect(armV3?.sellProceedsUsdc).toBeCloseTo(3 * sellPx, 9);
		expect(armV3?.realizedSellPnlUsdc).toBeCloseTo(3 * (sellPx - 0.48), 9);
		expect(armV3?.feesUsdc).toBe(0);
		expect(armV3?.result.markets[0]?.netUsdc).toBeCloseTo(
			2 + 3 * sellPx - 2.4,
			9,
		);
		expect(armV3?.result.markets[0]?.held[0]?.shares).toBeCloseTo(2, 9);
		expect(armV3?.result.markets[0]?.held[0]?.costUsdc).toBeCloseTo(0.96, 9);

		// SELL fill used ask_size (77) at sellPx (0.42 -> exact match) and flipped markout sign: 100 * (sellPx - 0.64).
		const buyFill = armV3?.result.fills[0];
		const sellFill = armV3?.result.fills[1];
		expect(buyFill?.markoutCents[0]).toBeCloseTo(100 * (0.64 - 0.48), 6);
		if (sellPx === 0.42) {
			expect(sellFill?.queueAheadAtPlacement).toBe(77);
		}
		expect(sellFill?.markoutCents[0]).toBeCloseTo(100 * (sellPx - 0.64), 6);

		// mergeCatalogReplayReports sums new optional sell*/take* counters and omits them when absent.
		const protoRefused = JSON.parse(
			'{"taker_fee_unknown":1,"__proto__":9}',
		) as Record<string, number>;
		const s0: CatalogReplayReport = {
			...report,
			arms: [
				{
					...(armV2 as NonNullable<typeof armV2>),
					eventNets: [],
					result: {
						...(armV2 as NonNullable<typeof armV2>).result,
						markets: [],
					},
				},
				{
					...(armV3 as NonNullable<typeof armV3>),
					eventNets: [],
					result: {
						...(armV3 as NonNullable<typeof armV3>).result,
						markets: [],
					},
					takerFillsCount: 1,
					takerFeesUsdc: 0.125,
					takerFeePatchedCount: 1,
					takesSkippedCancelRace: 2,
					takesNoMatch: 1,
					sellOverfillAnomalies: 1,
					takesRefusedByReason: protoRefused,
				},
			],
		};
		const s1: CatalogReplayReport = {
			...report,
			arms: [
				{
					...(armV2 as NonNullable<typeof armV2>),
					eventNets: [],
					result: {
						...(armV2 as NonNullable<typeof armV2>).result,
						markets: [],
					},
				},
				{
					...(armV3 as NonNullable<typeof armV3>),
					eventNets: [],
					result: {
						...(armV3 as NonNullable<typeof armV3>).result,
						markets: [],
					},
					sellProceedsUsdc: 2.0,
					realizedSellPnlUsdc: -1.4,
					sellFillsCount: 1,
					sellsRefusedInsufficientInventory: 1,
					takerFillsCount: 2,
					takerFeesUsdc: 0.25,
					takesNoMatch: 3,
					takesRefusedByReason: {
						taker_fee_unknown: 2,
						insufficient_balance: 1,
					},
				},
			],
		};
		const merged = mergeCatalogReplayReports([s0, s1], {
			startingBalanceUsdc: 2_000,
		});
		expect(merged.arms[0]?.sellProceedsUsdc).toBeUndefined();
		expect(merged.arms[0]?.takesRefusedByReason).toBeUndefined();
		expect(merged.arms[1]?.sellProceedsUsdc).toBeCloseTo(3 * sellPx + 2.0, 9);
		expect(merged.arms[1]?.realizedSellPnlUsdc).toBeCloseTo(
			3 * (sellPx - 0.48) - 1.4,
			9,
		);
		// When sigmaB shifted on BASE_MS + 15_000, the conservative reservedSellShares guard refused the replacement SELL (zero short risk).
		expect(armV3?.sellsRefusedInsufficientInventory).toBe(1);
		expect(merged.arms[1]?.sellFillsCount).toBe(2);
		expect(merged.arms[1]?.sellsRefusedInsufficientInventory).toBe(2);
		expect(merged.arms[1]?.sellOverfillAnomalies).toBe(1);
		expect(merged.arms[1]?.takerFillsCount).toBe(3);
		expect(merged.arms[1]?.takerFeesUsdc).toBeCloseTo(0.375, 9);
		expect(merged.arms[1]?.takerFeePatchedCount).toBe(1);
		expect(merged.arms[1]?.takesSkippedCancelRace).toBe(2);
		expect(merged.arms[1]?.takesNoMatch).toBe(4);
		expect(merged.arms[1]?.takesRefusedByReason).toEqual({
			insufficient_balance: 1,
			taker_fee_unknown: 3,
		});
		expect(
			Object.hasOwn(merged.arms[1]?.takesRefusedByReason ?? {}, "__proto__"),
		).toBe(false);
	});

	it("collapses multi-tick v3 external_fair_stale reasons with distinct age_ms into one key (bug.5380)", async () => {
		const v3Resolved = resolveReplayConfig(
			"poly-maker-intelligent,maxFeedAgeMs=5000",
		);
		let curMs = BASE_MS;
		const client: CatalogReplayClient = {
			async advance(untilMs: number): Promise<CatalogAdvanceResponse> {
				curMs = untilMs;
				return {
					now_ns: curMs * 1_000_000,
					boot_id: "root-a",
					paperBootId: "111111111111",
					exhausted: false,
					instrument_updates: 2,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					subscribed: [
						`${COND}-${TOK_A}.POLYMARKET`,
						`${COND}-${TOK_B}.POLYMARKET`,
					],
					books: {
						[`${COND}-${TOK_A}.POLYMARKET`]: {
							bid: 0.48,
							ask: 0.52,
							bid_size: 40,
							ask_size: 77,
							epoch: 1,
						},
						[`${COND}-${TOK_B}.POLYMARKET`]: {
							bid: 0.48,
							ask: 0.52,
							bid_size: 40,
							ask_size: 40,
							epoch: 1,
						},
					},
					open_orders: { "arm-0": { status: 200, orders: [] } },
					fills: { "arm-0": { status: 200, cursor: 0, events: [] } },
				};
			},
			async state(): Promise<CatalogStateResponse> {
				return {
					now_ns: curMs * 1_000_000,
					boot_id: "root-a",
					paperBootId: "111111111111",
					exhausted: false,
					subscribed: [],
					books: {},
				};
			},
			async commandsBatch(
				cmds: readonly CatalogBatchCommand[],
			): Promise<CatalogBatchCommandsResponse> {
				return {
					boot_id: "root-a",
					paperBootId: "111111111111",
					results: cmds.map((cmd, i) => ({
						index: i,
						op: cmd.op,
						status: cmd.op === "cancel" ? 204 : 200,
						boot_id: "111111111111",
						...(cmd.op === "place_maker"
							? {
									body: {
										order_id: `arm-0-${i}`,
										client_order_id: cmd.request.client_order_id,
										status: "open",
										filled_size_usdc: 0,
										submitted_at: new Date(curMs).toISOString(),
										bootId: "111111111111",
										attributes: {
											tokenId: cmd.request.token_id,
											price: cmd.request.limit_price,
											originalSize:
												cmd.request.size_usdc / cmd.request.limit_price,
											sizeMatched: 0,
											side: cmd.request.side,
										},
									},
								}
							: {}),
					})),
				};
			},
			async placeMaker(req: PlaceMakerRequest): Promise<PaperOrderReceipt> {
				throw new Error(`unexpected unbatched placeMaker ${req.side}`);
			},
			async cancel(): Promise<boolean> {
				return true;
			},
			async orders(): Promise<PaperOrderReceipt[]> {
				return [];
			},
			async history(): Promise<PaperHistoryRow[]> {
				return [];
			},
			async balance(): Promise<PaperBalanceResponse> {
				return {
					cash: 1_000,
					free: 1_000,
					locked: 0,
					starting_balance: 1_000,
				};
			},
		};
		const dummyPlanner = {
			gameStateKey: marketMakerGameStateKey,
			plan(_input: MarketMakerInput): MarketMakerPlan {
				throw new Error("v3 arm should not invoke v2 planner");
			},
		};
		const report = await runCatalogReplay(
			client,
			{
				...mkMeta({
					winnerTokenId: TOK_A,
					closed: true,
					endDateIso: "2026-12-29T00:00:00Z",
				}),
				endMs: BASE_MS + 25_000,
				externalSignals: {
					[KALSHI_ORDERBOOK_STREAM_KEY]: {
						[COND]: [
							{
								atMs: BASE_MS + 5_000,
								obsTimeMs: BASE_MS + 4_900,
								payload: {
									micro_price: 0.5,
									best_bid: 0.49,
									best_ask: 0.51,
									inverted: true,
								},
							},
						],
					},
				},
			},
			[
				{
					spec: "poly-maker-intelligent,maxFeedAgeMs=5000",
					config: v3Resolved.config,
					hash: v3Resolved.hash,
				},
			],
			dummyPlanner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				useBatchedIpc: true,
			},
		);
		const arm = report.arms[0];
		expect(arm?.result.refusedByReason.external_fair_stale).toBe(4);
		expect(
			Object.keys(arm?.result.refusedByReason ?? {}).filter(
				(k) => k.startsWith("external_fair_stale:") || k.includes("age_ms="),
			),
		).toEqual([]);
	});

	it("keeps HoldingState on full SELL to zero shares, records sellOverfillAnomalies without negative shares/cost, and skips SELL orders in rewards scoring", async () => {
		const startMinuteMs = Math.floor(BASE_MS / 60_000) * 60_000;
		const v3Unwind = resolveReplayConfig(
			"poly-maker-intelligent,maxFeedAgeMs=5000,sellUnwindEnabled=true",
		);
		const rewCfg = resolveReplayConfig("poly-maker-rewards");
		const makeUnwindTest = async (sellFillQty: number) => {
			let curMs = startMinuteMs;
			const histRows: PaperHistoryRow[] = [];
			const openOrders: PaperOrderReceipt[] = [];
			let sellPx = 0;
			let filledBuy = false;
			const client: CatalogReplayClient = {
				async advance(untilMs: number): Promise<CatalogAdvanceResponse> {
					curMs = untilMs;
					return {
						now_ns: curMs * 1_000_000,
						boot_id: "root-a",
						paperBootId: "111111111111",
						exhausted: false,
						instrument_updates: 2,
						book_resets: 0,
						tape_gap_count: 0,
						read_error_count: 0,
					};
				},
				async state(): Promise<CatalogStateResponse> {
					return {
						now_ns: curMs * 1_000_000,
						boot_id: "root-a",
						paperBootId: "111111111111",
						exhausted: false,
						subscribed: [],
						books: {
							[`${COND}-${TOK_A}.POLYMARKET`]: {
								bid: 0.48,
								ask: 0.52,
								bid_size: 20,
								ask_size: 20,
								l2_bids: [{ price: 0.48, size: 20 }],
								l2_asks: [{ price: 0.52, size: 20 }],
								epoch: 1,
							},
							[`${COND}-${TOK_B}.POLYMARKET`]: {
								bid: 0.48,
								ask: 0.52,
								bid_size: 20,
								ask_size: 20,
								l2_bids: [{ price: 0.48, size: 20 }],
								l2_asks: [{ price: 0.52, size: 20 }],
								epoch: 1,
							},
						},
					};
				},
				async placeMaker(req: PlaceMakerRequest): Promise<PaperOrderReceipt> {
					const oid = `ord-${req.side}-${req.token_id}-${curMs}`;
					const shares = req.size_usdc / req.limit_price;
					if (req.side === "BUY" && req.token_id === TOK_A && !filledBuy) {
						filledBuy = true;
						histRows.push({
							order_id: oid,
							client_order_id: req.client_order_id,
							token_id: req.token_id,
							side: "BUY",
							shares: 5,
							amount_usd: 2.4,
							avg_price: 0.48,
							fees_usdc: 0,
							maker_rebate_usdc: 0,
							liquidity: ["MAKER"],
						});
					} else if (req.side === "SELL") {
						sellPx = req.limit_price;
						histRows.push({
							order_id: oid,
							client_order_id: req.client_order_id,
							token_id: req.token_id,
							side: "SELL",
							shares: sellFillQty,
							amount_usd: sellFillQty * sellPx,
							avg_price: sellPx,
							fees_usdc: 0,
							maker_rebate_usdc: 0,
							liquidity: ["MAKER"],
						});
					}
					return {
						order_id: oid,
						client_order_id: req.client_order_id,
						status: "filled",
						filled_size_usdc: shares * req.limit_price,
						fill_price: req.limit_price,
						total_shares: shares,
						fees_usdc: 0,
						submitted_at: new Date(curMs).toISOString(),
						bootId: "111111111111",
						attributes: { tokenId: req.token_id, side: req.side },
					};
				},
				async cancel(): Promise<boolean> {
					return true;
				},
				async orders(): Promise<PaperOrderReceipt[]> {
					return [...openOrders];
				},
				async history(): Promise<PaperHistoryRow[]> {
					return [...histRows];
				},
				async balance(): Promise<PaperBalanceResponse> {
					return {
						cash: 1_000,
						free: 1_000,
						locked: 0,
						starting_balance: 1_000,
					};
				},
			};

			const report = await runCatalogReplay(
				client,
				{
					...mkMeta({ winnerTokenId: null, closed: false }),
					startMs: startMinuteMs,
					endMs: startMinuteMs + 10_000,
					externalSignals: {
						[KALSHI_ORDERBOOK_STREAM_KEY]: {
							[COND]: [
								{
									atMs: startMinuteMs,
									obsTimeMs: startMinuteMs,
									payload: { micro_price: 0.5, best_bid: 0.49, best_ask: 0.51 },
								},
								{
									atMs: startMinuteMs + 5_000,
									obsTimeMs: startMinuteMs + 5_000,
									payload: { micro_price: 0.5, best_bid: 0.49, best_ask: 0.51 },
								},
							],
						},
					},
				},
				[
					{
						spec: "poly-maker-intelligent",
						config: v3Unwind.config,
						hash: v3Unwind.hash,
					},
				],
				{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
				{
					cycleMs: 5_000,
					startingBalanceUsdc: 1_000,
					markoutsMs: [60_000],
					useBatchedIpc: false,
				},
			);
			return { report, sellPx };
		};

		const fullSell = await makeUnwindTest(5);
		expect(fullSell.report.arms[0]?.unpricedMarkets).toEqual([]);
		expect(fullSell.report.arms[0]?.sellFillsCount).toBe(1);
		expect(fullSell.report.arms[0]?.sellOverfillAnomalies).toBeUndefined();
		expect(fullSell.report.arms[0]?.sellProceedsUsdc).toBeCloseTo(
			5 * fullSell.sellPx,
			9,
		);
		expect(fullSell.report.arms[0]?.realizedSellPnlUsdc).toBeCloseTo(
			5 * (fullSell.sellPx - 0.48),
			9,
		);
		expect(fullSell.report.arms[0]?.result.markets[0]?.held).toEqual([]);
		expect(fullSell.report.arms[0]?.result.markets[0]?.netUsdc).toBeCloseTo(
			5 * (fullSell.sellPx - 0.48),
			9,
		);

		const overfill = await makeUnwindTest(8);
		expect(overfill.report.arms[0]?.sellOverfillAnomalies).toBe(1);
		expect(overfill.report.arms[0]?.sellFillsCount).toBe(1);
		expect(overfill.report.arms[0]?.result.markets[0]?.held).toEqual([]);
		expect(overfill.report.arms[0]?.result.markets[0]?.costUsdc).toBeCloseTo(
			2.4,
			9,
		);
		expect(overfill.report.arms[0]?.result.markets[0]?.netUsdc).toBeCloseTo(
			8 * overfill.sellPx - 2.4,
			9,
		);

		// Verify rewards scorer never counts a resting SELL order as a BUY bid.
		let rMs = startMinuteMs;
		const rewardsClient: CatalogReplayClient = {
			async advance(untilMs: number): Promise<CatalogAdvanceResponse> {
				rMs = untilMs;
				return {
					now_ns: rMs * 1_000_000,
					boot_id: "root-a",
					paperBootId: "111111111111",
					exhausted: false,
					instrument_updates: 2,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
				};
			},
			async state(): Promise<CatalogStateResponse> {
				return {
					now_ns: rMs * 1_000_000,
					boot_id: "root-a",
					paperBootId: "111111111111",
					exhausted: false,
					subscribed: [],
					books: {
						[`${COND}-${TOK_A}.POLYMARKET`]: {
							bid: 0.48,
							ask: 0.52,
							bid_size: 20,
							ask_size: 20,
							l2_bids: [{ price: 0.48, size: 20 }],
							l2_asks: [{ price: 0.52, size: 20 }],
							epoch: 1,
						},
						[`${COND}-${TOK_B}.POLYMARKET`]: {
							bid: 0.48,
							ask: 0.52,
							bid_size: 20,
							ask_size: 20,
							l2_bids: [{ price: 0.48, size: 20 }],
							l2_asks: [{ price: 0.52, size: 20 }],
							epoch: 1,
						},
					},
				};
			},
			async placeMaker(req: PlaceMakerRequest): Promise<PaperOrderReceipt> {
				return {
					order_id: `noop-${rMs}`,
					client_order_id: req.client_order_id,
					status: "open",
					filled_size_usdc: 0,
					submitted_at: new Date(rMs).toISOString(),
					bootId: "111111111111",
					attributes: {
						tokenId: req.token_id,
						price: req.limit_price,
						originalSize: req.size_usdc / req.limit_price,
						sizeMatched: 0,
						side: req.side,
					},
				};
			},
			async cancel(): Promise<boolean> {
				return true;
			},
			async orders(): Promise<PaperOrderReceipt[]> {
				return [
					{
						order_id: "resting-sell-1",
						client_order_id: "rs-1",
						status: "open",
						filled_size_usdc: 0,
						submitted_at: new Date(startMinuteMs).toISOString(),
						bootId: "111111111111",
						attributes: {
							tokenId: TOK_A,
							price: 0.51,
							originalSize: 10,
							sizeMatched: 0,
							side: "SELL",
						},
					},
				];
			},
			async history(): Promise<PaperHistoryRow[]> {
				return [];
			},
			async balance(): Promise<PaperBalanceResponse> {
				return {
					cash: 1_000,
					free: 1_000,
					locked: 0,
					starting_balance: 1_000,
				};
			},
		};
		const metaRewards: CatalogReplayMeta = {
			...mkMeta({
				winnerTokenId: null,
				closed: false,
				rewardsParamSource: "marker",
				rewardsDailyRateUsd: 25,
				rewardsMaxSpreadCents: 4,
				rewardsMinSizeShares: 5,
				rewardsParamChanges: [
					{
						atMs: startMinuteMs,
						dailyRateUsd: 25,
						maxSpreadCents: 4,
						minSizeShares: 5,
						acceptingOrders: true,
						closed: false,
						takerFeeRate: null,
					},
				],
			}),
			startMs: startMinuteMs,
			endMs: startMinuteMs + 60_000,
		};
		const rewardsSellReport = await runCatalogReplay(
			rewardsClient,
			metaRewards,
			[
				{
					spec: "poly-maker-rewards",
					config: rewCfg.config,
					hash: rewCfg.hash,
				},
			],
			{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
			{
				cycleMs: 60_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				useBatchedIpc: false,
			},
		);
		expect(rewardsSellReport.arms[0]?.quotedMinutes ?? 0).toBe(0);
		expect(rewardsSellReport.arms[0]?.scoringMinutes ?? 0).toBe(0);
	});

	it("drives 170ms place / 40ms cancel sub-step ordering, cancel_pending_fill (404), and arrival-time 422", async () => {
		const events: string[] = [];
		let nowMs = BASE_MS;
		const orderSeq = { n: 0 };
		const open = new Map<string, PaperOrderReceipt>();
		let cancelReturns404 = false;
		let placeReturns422 = false;
		const client: CatalogReplayClient = {
			async advance(untilMs, opts) {
				nowMs = untilMs;
				events.push(
					opts?.untilNsStr
						? `final:${untilMs - BASE_MS}`
						: `adv:${untilMs - BASE_MS}:ds=${opts?.depthSampleMs ?? "none"}`,
				);
				return {
					now_ns: nowMs * 1_000_000,
					boot_id: "root-a",
					paperBootId: "boot-1",
					exhausted: false,
					instrument_updates: 2,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					books: {
						[`${COND}-${TOK_A}.POLYMARKET`]: {
							bid: 0.45,
							ask: 0.47,
							bid_size: 20,
							ask_size: 20,
							epoch: 1,
						},
						[`${COND}-${TOK_B}.POLYMARKET`]: {
							bid: 0.53,
							ask: 0.55,
							bid_size: 20,
							ask_size: 20,
							epoch: 1,
						},
					},
					open_orders: {
						"arm-0": { status: 200, orders: [...open.values()] },
					},
					fills: { "arm-0": { status: 200, cursor: 0, events: [] } },
				};
			},
			async state() {
				return {
					now_ns: nowMs * 1_000_000,
					boot_id: "root-a",
					paperBootId: "boot-1",
					exhausted: false,
					subscribed: [],
					books: {},
				};
			},
			async placeMaker(req) {
				throw new Error(
					`unexpected non-batched placeMaker ${req.client_order_id}`,
				);
			},
			async cancel() {
				throw new Error("unexpected non-batched cancel");
			},
			async orders() {
				return [...open.values()];
			},
			async history() {
				return [];
			},
			async balance() {
				return { cash: 1_000, free: 1_000, locked: 0, starting_balance: 1_000 };
			},
			async commandsBatch(commands) {
				return {
					results: commands.map((cmd, index) => {
						if (cmd.op === "cancel") {
							events.push(`cancel:${nowMs - BASE_MS}:${cmd.order_id}`);
							if (cancelReturns404) {
								open.delete(cmd.order_id);
								return {
									index,
									op: "cancel" as const,
									status: 404,
									detail: "not_found",
								};
							}
							open.delete(cmd.order_id);
							return { index, op: "cancel" as const, status: 204 };
						}
						if (cmd.op === "place_maker") {
							events.push(`place:${nowMs - BASE_MS}:${cmd.request.token_id}`);
							if (placeReturns422) {
								return {
									index,
									op: "place_maker" as const,
									status: 422,
									detail: "insufficient_balance",
								};
							}
							orderSeq.n += 1;
							const oid = `ord-${orderSeq.n}`;
							const rec: PaperOrderReceipt = {
								order_id: oid,
								client_order_id: cmd.request.client_order_id,
								status: "open",
								filled_size_usdc: 0,
								submitted_at: new Date(nowMs).toISOString(),
								bootId: "boot-1",
								attributes: {
									tokenId: cmd.request.token_id,
									price: cmd.request.limit_price,
									originalSize: cmd.request.size_usdc / cmd.request.limit_price,
									sizeMatched: 0,
									side: cmd.request.side,
								},
							};
							open.set(oid, rec);
							return {
								index,
								op: "place_maker" as const,
								status: 200,
								body: rec,
							};
						}
						return { index, op: cmd.op, status: 422, detail: "unsupported" };
					}),
				};
			},
		};
		let cycleCount = 0;
		const testPlanner = {
			gameStateKey: () => "live",
			plan(input: MarketMakerInput): MarketMakerPlan {
				if (input.nowMs === BASE_MS) {
					cycleCount += 1;
					return {
						status: "quoted",
						reason: "quoted",
						cancels: [],
						intents: [
							{
								tokenId: TOK_A,
								outcome: "Bears",
								level: 0,
								limitPrice: 0.45,
								shares: 10,
								sizeUsdc: 4.5,
							},
						],
						diagnostics: {
							fairA: 0.46,
							fairB: 0.54,
							midA: 0.46,
							midB: 0.54,
							spreadA: 0.02,
							spreadB: 0.02,
							unmatchedShares: 0,
							hedgeCapBound: false,
							hedgeLotsUnknown: false,
						},
					} as unknown as MarketMakerPlan;
				}
				cycleCount += 1;
				cancelReturns404 = true;
				placeReturns422 = true;
				return {
					status: "quoted",
					reason: "requote",
					cancels: input.ownOrders.map((o) => ({
						orderId: o.orderId,
						tokenId: o.tokenId,
						level: o.level,
						reason: "stale_bid",
					})),
					intents: [
						{
							tokenId: TOK_A,
							outcome: "Bears",
							level: 0,
							limitPrice: 0.44,
							shares: 10,
							sizeUsdc: 4.4,
						},
					],
					diagnostics: {
						fairA: 0.45,
						fairB: 0.55,
						midA: 0.45,
						midB: 0.55,
						spreadA: 0.02,
						spreadB: 0.02,
						unmatchedShares: 0,
						hedgeCapBound: false,
						hedgeLotsUnknown: false,
					},
				} as unknown as MarketMakerPlan;
			},
		};
		const report = await runCatalogReplay(
			client,
			{ ...mkMeta(), endMs: BASE_MS + 5_000 },
			[{ spec: "R", hash: "h0", config: CFG }],
			testPlanner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				depthSampleMs: 500,
				placeLatencyMs: 170,
				cancelLatencyMs: 40,
				frameCheckMs: 0,
			},
		);
		expect(report.executionModel).toEqual({
			placeLatencyMs: 170,
			cancelLatencyMs: 40,
			frameCheckMs: 0,
		});
		expect(report.cycles).toBe(2);
		expect(cycleCount).toBe(2);
		expect(report.health.freeBalanceRejects).toBe(1);
		expect(report.arms[0]?.result.postOnlyRejects).toBe(1);
		expect(events).toContain("adv:0:ds=500");
		expect(events).toContain("adv:170:ds=500");
		expect(events).toContain("place:170:1001");
		expect(events).toContain("adv:5000:ds=500");
		expect(events.filter((e) => e.startsWith("adv:5000")).length).toBe(1);
	});

	it("fires sub-cycle frameCancels (v1/v3/rewards), skips idle & rewards-maker, preserves depthSampleMs, and handles meta.endMs===null", async () => {
		const seenDepthSamples: (number | null | undefined)[] = [];
		const advTargets: number[] = [];
		let nowMs = BASE_MS;
		const open = new Map<string, PaperOrderReceipt>();
		let placedOnce = false;
		const client: CatalogReplayClient = {
			async advance(untilMs, opts) {
				nowMs = untilMs;
				advTargets.push(untilMs - BASE_MS);
				if (!opts?.untilNsStr) {
					seenDepthSamples.push(opts?.depthSampleMs);
				}
				const sharpMove = untilMs - BASE_MS >= 500;
				return {
					now_ns: nowMs * 1_000_000,
					boot_id: "root-a",
					paperBootId: "boot-1",
					exhausted: untilMs - BASE_MS >= 1_500,
					instrument_updates: 2,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					books: {
						[`${COND}-${TOK_A}.POLYMARKET`]: {
							bid: sharpMove ? 0.35 : 0.48,
							ask: sharpMove ? 0.37 : 0.5,
							bid_size: 20,
							ask_size: 20,
							epoch: 1,
						},
						[`${COND}-${TOK_B}.POLYMARKET`]: {
							bid: sharpMove ? 0.63 : 0.5,
							ask: sharpMove ? 0.65 : 0.52,
							bid_size: 20,
							ask_size: 20,
							epoch: 1,
						},
					},
					open_orders: {
						"arm-0": { status: 200, orders: [...open.values()] },
					},
					fills: { "arm-0": { status: 200, cursor: 0, events: [] } },
				};
			},
			async state() {
				return {
					now_ns: nowMs * 1_000_000,
					boot_id: "root-a",
					paperBootId: "boot-1",
					exhausted: false,
					subscribed: [],
					books: {},
				};
			},
			async placeMaker() {
				throw new Error("unexpected non-batched placeMaker");
			},
			async cancel() {
				throw new Error("unexpected non-batched cancel");
			},
			async orders() {
				return [...open.values()];
			},
			async history() {
				return [];
			},
			async balance() {
				return { cash: 1_000, free: 1_000, locked: 0, starting_balance: 1_000 };
			},
			async commandsBatch(commands) {
				return {
					results: commands.map((cmd, index) => {
						if (cmd.op === "place_maker") {
							const rec: PaperOrderReceipt = {
								order_id: "fc-1",
								client_order_id: cmd.request.client_order_id,
								status: "open",
								filled_size_usdc: 0,
								submitted_at: new Date(nowMs).toISOString(),
								bootId: "boot-1",
								attributes: {
									tokenId: cmd.request.token_id,
									price: cmd.request.limit_price,
									originalSize: cmd.request.size_usdc / cmd.request.limit_price,
									sizeMatched: 0,
									side: cmd.request.side,
								},
							};
							open.set("fc-1", rec);
							return {
								index,
								op: "place_maker" as const,
								status: 200,
								body: rec,
							};
						}
						if (cmd.op === "cancel") {
							open.delete(cmd.order_id);
							return { index, op: "cancel" as const, status: 204 };
						}
						return { index, op: cmd.op, status: 422, detail: "unsupported" };
					}),
				};
			},
		};
		const framePlanner = {
			gameStateKey: () => "live",
			plan(input: MarketMakerInput): MarketMakerPlan {
				if (!placedOnce) {
					placedOnce = true;
					return {
						status: "quoted",
						reason: "quoted",
						cancels: [],
						intents: [
							{
								tokenId: TOK_A,
								outcome: "Bears",
								level: 0,
								limitPrice: 0.48,
								shares: 10,
								sizeUsdc: 4.8,
							},
						],
						diagnostics: {
							fairA: 0.49,
							fairB: 0.51,
							midA: 0.49,
							midB: 0.51,
							spreadA: 0.02,
							spreadB: 0.02,
							unmatchedShares: 0,
							hedgeCapBound: false,
							hedgeLotsUnknown: false,
						},
					} as unknown as MarketMakerPlan;
				}
				return {
					status: "blocked",
					reason: "stale",
					cancels: input.ownOrders.map((o) => ({
						orderId: o.orderId,
						tokenId: o.tokenId,
						level: o.level,
						reason: "stale_bid",
					})),
					intents: [],
					diagnostics: {
						fairA: 0.36,
						fairB: 0.64,
						midA: 0.36,
						midB: 0.64,
						spreadA: 0.02,
						spreadB: 0.02,
						unmatchedShares: 0,
						hedgeCapBound: false,
						hedgeLotsUnknown: false,
					},
				} as unknown as MarketMakerPlan;
			},
		};
		const report = await runCatalogReplay(
			client,
			{ ...mkMeta(), endMs: null },
			[{ spec: "R", hash: "h0", config: { ...CFG, engineVersion: "v1" } }],
			framePlanner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				depthSampleMs: 500,
				placeLatencyMs: 170,
				cancelLatencyMs: 40,
				frameCheckMs: 500,
			},
		);
		expect(advTargets).toEqual([0, 170, 500, 540, 5000, 5000]);
		expect(seenDepthSamples.every((d) => d === 500)).toBe(true);
		expect(report.cycles).toBe(2);
		expect(report.arms[0]?.frameCancelsSent).toBe(1);
		expect(report.arms[0]?.frameCancelsRaced ?? 0).toBe(0);
		expect(report.arms[0]?.result.plans).toBe(2);
		expect(report.executionModel).toEqual({
			placeLatencyMs: 170,
			cancelLatencyMs: 40,
			frameCheckMs: 500,
		});
	});

	it("tracks frameCancelsRaced, fires staleOwnedV3Bids & staleOwnedRewardsBids, skips rewards-maker, and isolates per-arm 410", async () => {
		const mkSimpleClient = (opts: {
			onCancel?: (oid: string) => { status: number; detail?: string };
			onPlace?: (
				accountId: string,
				tokenId: string,
				limitPrice: number,
				sizeUsdc: number,
				clientOrderId: string,
			) => { status: number; detail?: string; body?: PaperOrderReceipt };
			sharpMoveAt500?: boolean;
			advLog?: number[];
			onArm0Place410?: boolean;
		}): CatalogReplayClient => {
			let cur = BASE_MS;
			let seq = 0;
			const openByAcct = new Map<string, Map<string, PaperOrderReceipt>>();
			const ensure = (acct: string) => {
				let m = openByAcct.get(acct);
				if (!m) {
					m = new Map();
					openByAcct.set(acct, m);
				}
				return m;
			};
			return {
				async advance(untilMs) {
					cur = untilMs;
					opts.advLog?.push(untilMs - BASE_MS);
					const moved =
						opts.sharpMoveAt500 !== false && untilMs - BASE_MS >= 500;
					const open_orders: Record<
						string,
						{ status: number; orders: PaperOrderReceipt[] }
					> = {};
					const fills: Record<
						string,
						{ status: number; cursor: number; events: [] }
					> = {};
					for (const acct of ["arm-0", "arm-1"]) {
						open_orders[acct] = {
							status: 200,
							orders: [...ensure(acct).values()],
						};
						fills[acct] = { status: 200, cursor: 0, events: [] };
					}
					return {
						now_ns: cur * 1_000_000,
						boot_id: "root-a",
						paperBootId: "boot-1",
						exhausted: false,
						instrument_updates: 2,
						book_resets: 0,
						tape_gap_count: 0,
						read_error_count: 0,
						books: {
							[`${COND}-${TOK_A}.POLYMARKET`]: {
								bid: moved ? 0.3 : 0.48,
								ask: moved ? 0.32 : 0.5,
								bid_size: 20,
								ask_size: 20,
								epoch: 1,
							},
							[`${COND}-${TOK_B}.POLYMARKET`]: {
								bid: moved ? 0.68 : 0.5,
								ask: moved ? 0.7 : 0.52,
								bid_size: 20,
								ask_size: 20,
								epoch: 1,
							},
						},
						open_orders,
						fills,
					};
				},
				async state() {
					return {
						now_ns: cur * 1_000_000,
						boot_id: "root-a",
						paperBootId: "boot-1",
						exhausted: false,
						subscribed: [],
						books: {},
					};
				},
				async placeMaker() {
					throw new Error("unused");
				},
				async cancel() {
					throw new Error("unused");
				},
				async orders() {
					return [];
				},
				async history() {
					return [];
				},
				async balance() {
					return {
						cash: 1_000,
						free: 1_000,
						locked: 0,
						starting_balance: 1_000,
					};
				},
				async commandsBatch(cmds) {
					return {
						results: cmds.map((c, index) => {
							if (c.op === "cancel") {
								ensure(c.account_id).delete(c.order_id);
								const custom = opts.onCancel?.(c.order_id);
								return custom
									? { index, op: "cancel" as const, ...custom }
									: { index, op: "cancel" as const, status: 204 };
							}
							if (c.op === "place_maker") {
								if (opts.onArm0Place410 && c.request.account_id === "arm-0") {
									return {
										index,
										op: "place_maker" as const,
										status: 410,
										detail: "state_lost",
									};
								}
								seq += 1;
								const oid = `${c.request.account_id}-o${seq}`;
								const rec: PaperOrderReceipt = {
									order_id: oid,
									client_order_id: c.request.client_order_id,
									status: "open",
									filled_size_usdc: 0,
									submitted_at: new Date(cur).toISOString(),
									bootId: "boot-1",
									attributes: {
										tokenId: c.request.token_id,
										price: c.request.limit_price,
										originalSize: c.request.size_usdc / c.request.limit_price,
										sizeMatched: 0,
										side: c.request.side,
									},
								};
								const custom = opts.onPlace?.(
									c.request.account_id,
									c.request.token_id,
									c.request.limit_price,
									c.request.size_usdc,
									c.request.client_order_id,
								);
								if (custom) {
									return { index, op: "place_maker" as const, ...custom };
								}
								ensure(c.request.account_id).set(oid, rec);
								return {
									index,
									op: "place_maker" as const,
									status: 200,
									body: rec,
								};
							}
							return { index, op: c.op, status: 422, detail: "unsupported" };
						}),
					};
				},
			};
		};

		// 1) frameCancelsRaced on 404.
		let placedOnce = false;
		const racedRep = await runCatalogReplay(
			mkSimpleClient({ onCancel: () => ({ status: 404, detail: "gone" }) }),
			{ ...mkMeta(), endMs: BASE_MS + 4_999 },
			[{ spec: "R", hash: "h0", config: { ...CFG, engineVersion: "v1" } }],
			{
				gameStateKey: () => "live",
				plan: (input) => {
					if (!placedOnce) {
						placedOnce = true;
						return {
							status: "quoted",
							reason: "quoted",
							cancels: [],
							intents: [
								{
									tokenId: TOK_A,
									outcome: "Bears",
									level: 0,
									limitPrice: 0.48,
									shares: 10,
									sizeUsdc: 4.8,
								},
							],
							diagnostics: {
								fairA: 0.49,
								fairB: 0.51,
								midA: 0.49,
								midB: 0.51,
								spreadA: 0.02,
								spreadB: 0.02,
								unmatchedShares: 0,
								hedgeCapBound: false,
								hedgeLotsUnknown: false,
							},
						} as unknown as MarketMakerPlan;
					}
					return {
						status: "blocked",
						reason: "stale",
						cancels: input.ownOrders.map((o) => ({
							orderId: o.orderId,
							tokenId: o.tokenId,
							level: o.level,
							reason: "stale_bid",
						})),
						intents: [],
						diagnostics: {
							fairA: 0.31,
							fairB: 0.69,
							midA: 0.31,
							midB: 0.69,
							spreadA: 0.02,
							spreadB: 0.02,
							unmatchedShares: 0,
							hedgeCapBound: false,
							hedgeLotsUnknown: false,
						},
					} as unknown as MarketMakerPlan;
				},
			},
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				placeLatencyMs: 170,
				cancelLatencyMs: 40,
				frameCheckMs: 500,
			},
		);
		expect(racedRep.arms[0]?.frameCancelsRaced).toBe(1);
		expect(racedRep.arms[0]?.frameCancelsSent ?? 0).toBe(0);

		// 2) v3 arm (with Kalshi externalSignals) fires staleOwnedV3Bids in Step 3.
		const v3Cfg = resolveReplayConfig("poly-maker-intelligent").config;
		const v3Meta: CatalogReplayMeta = {
			...mkMeta(),
			endMs: BASE_MS + 4_999,
			externalSignals: {
				[KALSHI_ORDERBOOK_STREAM_KEY]: {
					[COND]: [
						{
							atMs: BASE_MS,
							obsTimeMs: BASE_MS,
							payload: {
								micro_price: 0.49,
								best_bid: 0.48,
								best_ask: 0.5,
								inverted: false,
							},
						},
						{
							atMs: BASE_MS + 500,
							obsTimeMs: BASE_MS + 500,
							payload: {
								micro_price: 0.25,
								best_bid: 0.24,
								best_ask: 0.26,
								inverted: false,
							},
						},
					],
				},
			},
		};
		const v3Rep = await runCatalogReplay(
			mkSimpleClient({}),
			v3Meta,
			[{ spec: "poly-maker-intelligent", hash: "hv3", config: v3Cfg }],
			{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				placeLatencyMs: 170,
				cancelLatencyMs: 40,
				frameCheckMs: 500,
			},
		);
		expect(v3Rep.arms[0]?.frameCancelsSent ?? 0).toBeGreaterThan(0);

		// 3) rewardsBand arm fires staleOwnedRewardsBids in Step 3.
		const rewBandCfg = resolveReplayConfig("poly-maker-rewards").config;
		const rewMeta: CatalogReplayMeta = {
			...mkMeta({
				winnerTokenId: null,
				closed: false,
				rewardsParamSource: "marker",
				rewardsDailyRateUsd: 25,
				rewardsMaxSpreadCents: 4,
				rewardsMinSizeShares: 5,
				rewardsParamChanges: [
					{
						atMs: BASE_MS,
						dailyRateUsd: 25,
						maxSpreadCents: 4,
						minSizeShares: 5,
						acceptingOrders: true,
						closed: false,
						takerFeeRate: null,
					},
				],
			}),
			endMs: BASE_MS + 4_999,
		};
		const rewBandRep = await runCatalogReplay(
			mkSimpleClient({}),
			rewMeta,
			[{ spec: "poly-maker-rewards", hash: "hrb", config: rewBandCfg }],
			{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				placeLatencyMs: 170,
				cancelLatencyMs: 40,
				frameCheckMs: 500,
			},
		);
		expect(rewBandRep.arms[0]?.frameCancelsSent ?? 0).toBeGreaterThan(0);

		// 4) poly.rewards-maker skips Step 3 frameCancels even with open orders.
		const rmAdvLog: number[] = [];
		const rmCfg = resolveRewardsMakerReplayConfig("DEFAULT");
		const rmRep = await runCatalogReplay(
			mkSimpleClient({ advLog: rmAdvLog }),
			rewMeta,
			[{ spec: "DEFAULT", hash: rmCfg.hash, config: rmCfg.config }],
			{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
			{
				algorithmId: "poly.rewards-maker",
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				placeLatencyMs: 170,
				cancelLatencyMs: 40,
				frameCheckMs: 500,
			},
		);
		expect(rmAdvLog.some((t) => t === 500)).toBe(false);
		expect(rmRep.arms[0]?.frameCancelsSent ?? 0).toBe(0);

		// 5) Per-arm 410 on place does NOT abort sibling arm-1.
		let arm1Placed = 0;
		const isoRep = await runCatalogReplay(
			mkSimpleClient({
				onArm0Place410: true,
				onPlace: (acct) => {
					if (acct === "arm-1") arm1Placed += 1;
					return undefined as never;
				},
			}),
			{ ...mkMeta(), endMs: BASE_MS },
			[
				{ spec: "A", hash: "h0", config: CFG },
				{ spec: "B", hash: "h1", config: CFG },
			],
			{
				gameStateKey: () => "live",
				plan: () =>
					({
						status: "quoted",
						reason: "quoted",
						cancels: [],
						intents: [
							{
								tokenId: TOK_A,
								outcome: "Bears",
								level: 0,
								limitPrice: 0.48,
								shares: 10,
								sizeUsdc: 4.8,
							},
						],
						diagnostics: {
							fairA: 0.49,
							fairB: 0.51,
							midA: 0.49,
							midB: 0.51,
							spreadA: 0.02,
							spreadB: 0.02,
							unmatchedShares: 0,
							hedgeCapBound: false,
							hedgeLotsUnknown: false,
						},
					}) as unknown as MarketMakerPlan,
			},
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				placeLatencyMs: 170,
				cancelLatencyMs: 40,
				frameCheckMs: 0,
			},
		);
		expect(isoRep.health.stateLostEvents).toBe(1);
		expect(arm1Placed).toBe(1);
	});

	it("aborts queued sub-step commands on boot transition and validates place < cancel CANCEL_THEN_TAKE order", async () => {
		const ops: string[] = [];
		let nowMs = BASE_MS;
		let boot = "boot-1";
		const client: CatalogReplayClient = {
			async advance(untilMs) {
				nowMs = untilMs;
				ops.push(`adv:${untilMs - BASE_MS}`);
				if (untilMs - BASE_MS === 170) boot = "boot-2";
				return {
					now_ns: nowMs * 1_000_000,
					boot_id: "root-a",
					paperBootId: boot,
					exhausted: false,
					instrument_updates: 2,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					books: {
						[`${COND}-${TOK_A}.POLYMARKET`]: {
							bid: 0.45,
							ask: 0.47,
							bid_size: 20,
							ask_size: 20,
							epoch: 1,
						},
						[`${COND}-${TOK_B}.POLYMARKET`]: {
							bid: 0.53,
							ask: 0.55,
							bid_size: 20,
							ask_size: 20,
							epoch: 1,
						},
					},
					open_orders: { "arm-0": { status: 200, orders: [] } },
					fills: { "arm-0": { status: 200, cursor: 0, events: [] } },
				};
			},
			async state() {
				return {
					now_ns: nowMs * 1_000_000,
					boot_id: "root-a",
					paperBootId: boot,
					exhausted: false,
					subscribed: [],
					books: {},
				};
			},
			async placeMaker() {
				ops.push("place");
				throw new Error("must not place after boot change");
			},
			async cancel() {
				ops.push("cancel");
				return true;
			},
			async orders() {
				return [];
			},
			async history() {
				return [];
			},
			async balance() {
				return { cash: 1_000, free: 1_000, locked: 0, starting_balance: 1_000 };
			},
			async commandsBatch() {
				ops.push("batch");
				throw new Error("must not send commands after boot change");
			},
		};
		const rep = await runCatalogReplay(
			client,
			{ ...mkMeta(), endMs: BASE_MS + 5_000 },
			[{ spec: "R", hash: "h0", config: CFG }],
			{
				gameStateKey: () => "live",
				plan: (input) =>
					(input.nowMs === BASE_MS
						? {
								status: "quoted",
								reason: "quoted",
								cancels: [],
								intents: [
									{
										tokenId: TOK_A,
										outcome: "Bears",
										level: 0,
										limitPrice: 0.45,
										shares: 10,
										sizeUsdc: 4.5,
									},
								],
								diagnostics: {
									fairA: 0.46,
									fairB: 0.54,
									midA: 0.46,
									midB: 0.54,
									spreadA: 0.02,
									spreadB: 0.02,
									unmatchedShares: 0,
									hedgeCapBound: false,
									hedgeLotsUnknown: false,
								},
							}
						: {
								status: "idle",
								reason: "idle",
								cancels: [],
								intents: [],
								diagnostics: {
									fairA: 0.46,
									fairB: 0.54,
									midA: 0.46,
									midB: 0.54,
									spreadA: 0.02,
									spreadB: 0.02,
									unmatchedShares: 0,
									hedgeCapBound: false,
									hedgeLotsUnknown: false,
								},
							}) as unknown as MarketMakerPlan,
			},
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				placeLatencyMs: 170,
				cancelLatencyMs: 40,
				frameCheckMs: 500,
			},
		);
		expect(ops).toEqual(["adv:0", "adv:170", "adv:5000"]);
		expect(rep.health.bootChanges).toBe(1);

		const seqOps: string[] = [];
		let sNow = BASE_MS;
		let placed = false;
		const pBelowOpen = new Map<string, PaperOrderReceipt>();
		const clientPBelowC: CatalogReplayClient = {
			async advance(untilMs, opts) {
				sNow = untilMs;
				seqOps.push(
					opts?.untilNsStr
						? `final:${untilMs - BASE_MS}`
						: `adv:${untilMs - BASE_MS}`,
				);
				return {
					now_ns: sNow * 1_000_000,
					boot_id: "root-a",
					paperBootId: "boot-1",
					exhausted: sNow >= BASE_MS + 5_120,
					instrument_updates: 2,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					books: {
						[`${COND}-${TOK_A}.POLYMARKET`]: {
							bid: 0.45,
							ask: 0.47,
							bid_size: 20,
							ask_size: 20,
							epoch: 1,
						},
						[`${COND}-${TOK_B}.POLYMARKET`]: {
							bid: 0.53,
							ask: 0.55,
							bid_size: 20,
							ask_size: 20,
							epoch: 1,
						},
					},
					open_orders: {
						"arm-0": { status: 200, orders: [...pBelowOpen.values()] },
					},
					fills: { "arm-0": { status: 200, cursor: 0, events: [] } },
				};
			},
			async state() {
				return {
					now_ns: sNow * 1_000_000,
					boot_id: "root-a",
					paperBootId: "boot-1",
					exhausted: false,
					subscribed: [],
					books: {},
				};
			},
			async placeMaker() {
				throw new Error("unused");
			},
			async cancel() {
				throw new Error("unused");
			},
			async orders() {
				return [];
			},
			async history() {
				return [];
			},
			async balance() {
				return { cash: 1_000, free: 1_000, locked: 0, starting_balance: 1_000 };
			},
			async commandsBatch(cmds) {
				for (const c of cmds) seqOps.push(`${c.op}:${sNow - BASE_MS}`);
				return {
					results: cmds.map((c, idx) => {
						if (c.op === "cancel") {
							pBelowOpen.delete(c.order_id);
							return {
								index: idx,
								op: "cancel" as const,
								status: 404,
								detail: "gone",
							};
						}
						if (c.op === "place_maker") {
							const body: PaperOrderReceipt = {
								order_id: "o1",
								client_order_id: c.request.client_order_id,
								status: "open",
								filled_size_usdc: 0,
								submitted_at: new Date(sNow).toISOString(),
								bootId: "boot-1",
								attributes: {
									tokenId: c.request.token_id,
									price: c.request.limit_price,
									originalSize: 10,
									sizeMatched: 0,
									side: "BUY",
								},
							};
							pBelowOpen.set("o1", body);
							return {
								index: idx,
								op: "place_maker" as const,
								status: 200,
								body,
							};
						}
						return { index: idx, op: c.op, status: 409, detail: "no_match" };
					}),
				};
			},
		};
		const rep2 = await runCatalogReplay(
			clientPBelowC,
			{ ...mkMeta({ takerFeeRate: 0.05 }), endMs: BASE_MS + 5_120 },
			[{ spec: "R", hash: "h0", config: CFG }],
			{
				gameStateKey: () => "live",
				plan: (input) => {
					if (!placed) {
						placed = true;
						return {
							status: "quoted",
							reason: "quoted",
							cancels: [],
							intents: [
								{
									tokenId: TOK_A,
									outcome: "Bears",
									level: 0,
									limitPrice: 0.45,
									shares: 10,
									sizeUsdc: 4.5,
								},
							],
							diagnostics: {
								fairA: 0.46,
								fairB: 0.54,
								midA: 0.46,
								midB: 0.54,
								spreadA: 0.02,
								spreadB: 0.02,
								unmatchedShares: 0,
								hedgeCapBound: false,
								hedgeLotsUnknown: false,
							},
						} as unknown as MarketMakerPlan;
					}
					return {
						status: "quoted",
						reason: "take",
						cancels: input.ownOrders.map((o) => ({
							orderId: o.orderId,
							tokenId: o.tokenId,
							level: o.level,
							reason: "take_cancel",
						})),
						intents: [],
						takes: [
							{
								tokenId: TOK_B,
								outcome: "Bills",
								limitPrice: 0.55,
								shares: 5,
								sizeUsdc: 2.75,
							},
						],
						diagnostics: {
							fairA: 0.46,
							fairB: 0.54,
							midA: 0.46,
							midB: 0.54,
							spreadA: 0.02,
							spreadB: 0.02,
							unmatchedShares: 0,
							hedgeCapBound: false,
							hedgeLotsUnknown: false,
						},
					} as unknown as MarketMakerPlan;
				},
			},
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				placeLatencyMs: 50,
				cancelLatencyMs: 120,
				frameCheckMs: 0,
			},
		);
		expect(seqOps).toEqual([
			"adv:0",
			"adv:50",
			"place_maker:50",
			"adv:5000",
			"adv:5120",
			"cancel:5120",
			"final:5120",
		]);
		expect(rep2.arms[0]?.takesSkippedCancelRace).toBe(1);
	});

	it("validates mergeCatalogReplayReports executionModel equality, sums frameCancels*, and validates parseArgs latency flags", () => {
		expect(parseArgs(["--config", "R"]).placeLatencyMs).toBe(170);
		expect(parseArgs(["--config", "R"]).cancelLatencyMs).toBe(40);
		expect(parseArgs(["--config", "R"]).frameCheckMs).toBe(500);
		expect(() =>
			parseArgs(["--config", "R", "--place-latency-ms", "5001"]),
		).toThrow(/--place-latency-ms/);
		expect(() =>
			parseArgs(["--config", "R", "--cancel-latency-ms", "-1"]),
		).toThrow(/--cancel-latency-ms/);
		expect(() =>
			parseArgs([
				"--config",
				"R",
				"--frame-check-ms",
				"600",
				"--cycle-ms",
				"500",
			]),
		).toThrow(/--frame-check-ms/);

		const mkShard = (
			em: {
				placeLatencyMs: number;
				cancelLatencyMs: number;
				frameCheckMs: number;
			},
			sent: number,
			raced: number,
		): CatalogReplayReport => ({
			banner: REPLAY_CHOOSES_NEVER_JUDGES,
			startMs: BASE_MS,
			endMs: BASE_MS + 5_000,
			cycles: 1,
			warnings: [],
			executionModel: em,
			health: {
				bootChanges: 0,
				tapeGaps: 0,
				feedGapUnknownEvents: 0,
				readErrors: 0,
				instrumentUpdates: 0,
				bookResets: 0,
				stateLostEvents: 0,
				accountFaults: 0,
				placeRefused: 0,
				placeRefusedByReason: {},
				historyTruncated: false,
			},
			shardStartingBalanceUsdc: 500,
			arms: [
				{
					accountId: "arm-0",
					spec: "R",
					hash: "h0",
					result: {
						fills: [],
						markets: [],
						cycles: 1,
						refusedByReason: {},
						postOnlyRejects: 0,
						endMs: BASE_MS + 5_000,
						plans: 0,
						hedgeCapBound: 0,
						hedgeLotsUnknown: 0,
					},
					feesUsdc: 0,
					makerRebateUsdc: 0,
					finalBalance: {
						cash: 500,
						free: 500,
						locked: 0,
						starting_balance: 500,
					},
					unpricedMarkets: [],
					eventNets: [],
					...(sent > 0 ? { frameCancelsSent: sent } : {}),
					...(raced > 0 ? { frameCancelsRaced: raced } : {}),
				},
			],
		});

		const em = { placeLatencyMs: 170, cancelLatencyMs: 40, frameCheckMs: 500 };
		const merged = mergeCatalogReplayReports(
			[mkShard(em, 3, 1), mkShard(em, 2, 4)],
			{ startingBalanceUsdc: 1_000 },
		);
		expect(merged.executionModel).toEqual(em);
		expect(merged.arms[0]?.frameCancelsSent).toBe(5);
		expect(merged.arms[0]?.frameCancelsRaced).toBe(5);
		expect(() =>
			mergeCatalogReplayReports(
				[mkShard(em, 1, 0), mkShard({ ...em, cancelLatencyMs: 0 }, 0, 0)],
				{ startingBalanceUsdc: 1_000 },
			),
		).toThrow(/executionModel/);

		const wire = buildCatalogReplayJson(merged, {
			queueMode: "queue_position",
			cycleMs: 5_000,
			startingBalanceUsdc: 1_000,
		});
		expect(wire.executionModel).toEqual(em);
		expect(wire.arms[0]?.frameCancelsSent).toBe(5);
		expect(wire.arms[0]?.frameCancelsRaced).toBe(5);
	});
});

describe("poly.metar-lock catalog replay & config (task.1791071430)", () => {
	const WEATHER_COND = `0x${"1".repeat(64)}`;
	const ABOVE_COND = `0x${"2".repeat(64)}`;
	const MMMX_COND = `0x${"3".repeat(64)}`;
	const NON_WEATHER_COND = `0x${"4".repeat(64)}`;
	const YES_1 = "1001";
	const NO_1 = "1002";
	const YES_2 = "2001";
	const NO_2 = "2002";
	const YES_3 = "3001";
	const NO_3 = "3002";
	const YES_4 = "4001";
	const NO_4 = "4002";
	const OBS1_MS = Date.parse("2026-12-26T18:51:00Z"); // 13:51 EST
	const START_MS = Date.parse("2026-12-26T18:56:00Z"); // 13:56 EST (5m after obs1)

	function makeWeatherMeta(opts: {
		conditionId: string;
		yesTok: string;
		noTok: string;
		icao?: string;
		question?: string;
		groupItemTitle?: string;
		eventSlug?: string;
		takerFeeRate?: number | null;
		rewardsParamSource?: string;
	}) {
		const icao = opts.icao ?? "KLGA";
		return {
			conditionId: opts.conditionId,
			eventSlug:
				opts.eventSlug ?? `highest-temp-${icao.toLowerCase()}-2026-12-26`,
			marketSlug: `${icao.toLowerCase()}-${opts.conditionId.slice(2, 8)}`,
			question:
				opts.question ??
				`Will the highest temperature at ${icao} be ${opts.groupItemTitle ?? "40-41°F"}?`,
			groupItemTitle: opts.groupItemTitle ?? "40-41°F",
			resolutionSource: `https://aviationweather.gov/api/data/metar?ids=${icao}&date=2026-12-27T08:00:00Z`,
			gameStartTime: null,
			endDateIso: "2026-12-27T05:00:00Z",
			tickSize: 0.01,
			minOrderShares: 5,
			minOrderUsdc: 1,
			winnerTokenId: opts.noTok,
			tokens: [
				{ tokenId: opts.yesTok, outcome: "Yes", tapeOutcome: "Yes" },
				{ tokenId: opts.noTok, outcome: "No", tapeOutcome: "No" },
			] as const,
			acceptingOrders: true,
			closed: false,
			rewardsParamSource: opts.rewardsParamSource ?? "marker",
			rewardsParamChanges: [
				{
					atMs: START_MS - 60_000,
					dailyRateUsd: null,
					maxSpreadCents: null,
					minSizeShares: null,
					acceptingOrders: true,
					closed: false,
					takerFeeRate: opts.takerFeeRate ?? null,
				},
			],
		};
	}

	function makeFakeMetarClient(opts: {
		startMs: number;
		endMs: number;
		books: Record<
			string,
			{
				bid: number | null;
				ask: number | null;
				bid_size: number | null;
				ask_size: number | null;
				epoch: number;
			}
		>;
		fillFirstPlace?: boolean;
		fillTaker?: boolean;
		takerFeeOnWire?: number;
	}) {
		let curMs = opts.startMs;
		const placedMaker: PlaceMakerRequest[] = [];
		const placedTaker: PlaceTakerFokRequest[] = [];
		const canceled: string[] = [];
		let open: PaperOrderReceipt[] = [];
		const history: PaperHistoryRow[] = [];
		const unusedPlanner: ReplayPlanner = {
			plan() {
				throw new Error(
					"sports planner must not be called for poly.metar-lock",
				);
			},
			gameStateKey() {
				return "unused";
			},
		};
		const client: CatalogReplayClient = {
			async state(): Promise<CatalogStateResponse> {
				return {
					now_ns: Number(BigInt(curMs) * 1_000_000n),
					now_ns_str: String(BigInt(curMs) * 1_000_000n),
					boot_id: "metar-boot",
					exhausted: false,
					subscribed: Object.keys(opts.books),
					books: opts.books,
				};
			},
			async advance(untilMs: number): Promise<CatalogAdvanceResponse> {
				curMs = untilMs;
				return {
					now_ns: Number(BigInt(curMs) * 1_000_000n),
					now_ns_str: String(BigInt(curMs) * 1_000_000n),
					boot_id: "metar-boot",
					exhausted: curMs >= opts.endMs,
					instrument_updates: 0,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					books: opts.books,
				};
			},
			async orders() {
				return open;
			},
			async history() {
				return history;
			},
			async balance(): Promise<PaperBalanceResponse> {
				return { cash: 1000, free: 1000, locked: 0, starting_balance: 1000 };
			},
			async cancel(_accountId: string, orderId: string) {
				canceled.push(orderId);
				open = open.filter((o) => o.order_id !== orderId);
			},
			async placeMaker(req: PlaceMakerRequest): Promise<PaperOrderReceipt> {
				placedMaker.push(req);
				const oid = `m-${placedMaker.length}`;
				if (opts.fillFirstPlace && placedMaker.length === 1) {
					const shares = req.size_usdc / req.limit_price;
					history.push({
						order_id: oid,
						token_id: req.token_id,
						side: req.side,
						shares,
						amount_usd: req.size_usdc,
						avg_price: req.limit_price,
						fees_usdc: 0,
						maker_rebate_usdc: 0,
						liquidity: ["MAKER"],
					});
					return {
						order_id: oid,
						client_order_id: req.client_order_id,
						status: "filled",
						filled_size_usdc: req.size_usdc,
						fill_price: req.limit_price,
						total_shares: shares,
						fees_usdc: 0,
						submitted_at: new Date(curMs).toISOString(),
						attributes: {
							tokenId: req.token_id,
							price: req.limit_price,
							originalSize: shares,
							sizeMatched: shares,
							side: req.side,
						},
					};
				}
				const shares = req.size_usdc / req.limit_price;
				const rec: PaperOrderReceipt = {
					order_id: oid,
					client_order_id: req.client_order_id,
					status: "open",
					filled_size_usdc: 0,
					submitted_at: new Date(curMs).toISOString(),
					attributes: {
						tokenId: req.token_id,
						price: req.limit_price,
						originalSize: shares,
						sizeMatched: 0,
						side: req.side,
					},
				};
				open.push(rec);
				return rec;
			},
			async placeTakerFok(
				req: PlaceTakerFokRequest,
			): Promise<PaperOrderReceipt> {
				placedTaker.push(req);
				const oid = `t-${placedTaker.length}`;
				const shares = req.size_usdc / req.limit_price;
				const fee = opts.takerFeeOnWire ?? 0;
				if (opts.fillTaker !== false) {
					history.push({
						order_id: oid,
						token_id: req.token_id,
						side: "BUY",
						shares,
						amount_usd: req.size_usdc,
						avg_price: req.limit_price,
						fees_usdc: fee,
						maker_rebate_usdc: 0,
						liquidity: ["TAKER"],
					});
				}
				return {
					order_id: oid,
					client_order_id: req.client_order_id,
					status: "filled",
					filled_size_usdc: req.size_usdc,
					fill_price: req.limit_price,
					total_shares: shares,
					fees_usdc: fee,
					submitted_at: new Date(curMs).toISOString(),
					attributes: {
						tokenId: req.token_id,
						price: req.limit_price,
						originalSize: shares,
						sizeMatched: shares,
						side: "BUY",
					},
				};
			},
		};
		return { client, unusedPlanner, placedMaker, placedTaker, canceled };
	}

	it("resolveMetarLockReplayConfig strips selector keys from hash and fails closed on invalid inputs", () => {
		const a = resolveMetarLockReplayConfig("DEFAULT");
		const b = resolveMetarLockReplayConfig(
			"DEFAULT,metarSelector=v1,metarSelectorMaxMarkets=5",
		);
		const c = resolveMetarLockReplayConfig("DEFAULT,metarSelector=none");
		expect(a.metarSelector).toEqual({ versionId: "metar-weather-ranker/v1" });
		expect(b.metarSelector).toEqual({
			versionId: "metar-weather-ranker/v1",
			maxMarkets: 5,
		});
		expect(c.metarSelector).toBeNull();
		expect(a.hash).toBe(b.hash);
		expect(a.hash).toBe(c.hash);

		const off = resolveMetarLockReplayConfig("DEFAULT,metarSelector=off");
		expect(off.metarSelector).toBeNull();

		expect(() => resolveMetarLockReplayConfig("OTHER")).toThrow(/DEFAULT/);
		expect(() =>
			resolveMetarLockReplayConfig("DEFAULT,metarSelector=unset"),
		).toThrow(/unset/);
		expect(() =>
			resolveMetarLockReplayConfig("DEFAULT,metarSelector=false"),
		).toThrow(/version string/);
		expect(() =>
			resolveMetarLockReplayConfig(
				"DEFAULT,metarSelector=none,metarSelectorMaxMarkets=2",
			),
		).toThrow(/active metarSelector/);
		expect(() =>
			resolveMetarLockReplayConfig("DEFAULT,metarSelector=v99"),
		).toThrow(/unknown/);
		expect(() =>
			resolveMetarLockReplayConfig("DEFAULT,maxEntryPrice=0.97"),
		).toThrow();
		expect(() => resolveMetarLockReplayConfig("DEFAULT,bogus=1")).toThrow();

		expect(() =>
			parseArgs([
				"--algorithm-id",
				"poly.metar-lock",
				"--config",
				"DEFAULT",
				"--roots",
				"/tmp/r",
			]),
		).not.toThrow();
		expect(
			parseArgs(["--algorithm-id", "poly.metar-lock", "--metar-selector", "v1"])
				.metarSelector,
		).toBe("v1");
	});

	it("places maker_only eliminated_no BUY, prevents duplicate entry, omits rewards fields, and skips non-weather markets", async () => {
		const endMs = START_MS + 10_000;
		const meta: CatalogReplayMeta = {
			startMs: START_MS,
			endMs,
			externalSignals: {
				[AWC_METAR_STREAM_KEY]: {
					KLGA: [
						{
							atMs: OBS1_MS + 30_000,
							obsTimeMs: OBS1_MS,
							payload: {
								icao_id: "KLGA",
								metar_type: "METAR",
								temp_c: 6.1,
								raw_ob: "KLGA 261851Z 06/00 RMK T00610000",
							},
						},
					],
				},
			},
			markets: [
				makeWeatherMeta({
					conditionId: WEATHER_COND,
					yesTok: YES_1,
					noTok: NO_1,
					groupItemTitle: "40-41°F",
				}),
				{
					conditionId: NON_WEATHER_COND,
					eventSlug: "nba-lal-bos-2026-12-26",
					marketSlug: "nba-lal-bos",
					question: "Lakers vs Celtics",
					gameStartTime: null,
					endDateIso: "2026-12-27T05:00:00Z",
					tickSize: 0.01,
					minOrderShares: 5,
					minOrderUsdc: 1,
					winnerTokenId: null,
					tokens: [
						{ tokenId: YES_4, outcome: "Lakers", tapeOutcome: "Lakers" },
						{ tokenId: NO_4, outcome: "Celtics", tapeOutcome: "Celtics" },
					],
				},
			],
		};
		const { client, unusedPlanner, placedMaker, placedTaker } =
			makeFakeMetarClient({
				startMs: START_MS,
				endMs,
				fillFirstPlace: true,
				books: {
					[`${WEATHER_COND}-${YES_1}.POLYMARKET`]: {
						bid: 0.07,
						ask: 0.09,
						bid_size: 100,
						ask_size: 100,
						epoch: 1,
					},
					[`${WEATHER_COND}-${NO_1}.POLYMARKET`]: {
						bid: 0.91,
						ask: 0.93,
						bid_size: 100,
						ask_size: 100,
						epoch: 1,
					},
				},
			});
		const cfg = resolveMetarLockReplayConfig("DEFAULT");
		const report = await runCatalogReplay(
			client,
			meta,
			[
				{
					spec: "DEFAULT",
					hash: cfg.hash,
					config: cfg.config,
					metarSelector: cfg.metarSelector,
				},
			],
			unusedPlanner,
			{
				...DEFAULT_CATALOG_REPLAY_OPTIONS,
				algorithmId: "poly.metar-lock",
				cycleMs: 5_000,
				placeLatencyMs: 0,
				cancelLatencyMs: 0,
				frameCheckMs: 0,
			},
		);
		expect(placedTaker).toHaveLength(0);
		expect(placedMaker).toHaveLength(1);
		expect(placedMaker[0]?.token_id).toBe(NO_1);
		expect(placedMaker[0]?.limit_price).toBe(0.91);
		expect(placedMaker[0]?.size_usdc).toBeCloseTo(20 * 0.91, 6);
		const arm = report.arms[0] as NonNullable<(typeof report.arms)[number]>;
		expect(arm.feesUsdc).toBe(0);
		expect(arm.modeledRewardsUsdc).toBeUndefined();
		expect(arm.result.refusedByReason.already_placed).toBeGreaterThanOrEqual(1);
		expect(
			arm.result.refusedByReason.non_metar_weather_market,
		).toBeGreaterThanOrEqual(1);
		expect(arm.metarSelector?.version).toBe("metar-weather-ranker/v1");
		const wire = buildCatalogReplayJson(report, {
			queueMode: "queue_position",
			cycleMs: 5_000,
			startingBalanceUsdc: 1_000,
			plannerDigest: METAR_LOCK_PLANNER_DIGEST,
		});
		expect(wire.plannerDigest).toBe(METAR_LOCK_PLANNER_DIGEST);
	});

	it("routes diagnostic_cross to placeTakerFok with exact PIT fd taker fee and refuses when fee rate is unknown", async () => {
		const endMs = START_MS + 5_000;
		const makeMeta = (takerFeeRate: number | null): CatalogReplayMeta => ({
			startMs: START_MS,
			endMs,
			externalSignals: {
				[AWC_METAR_STREAM_KEY]: {
					KLGA: [
						{
							atMs: OBS1_MS + 30_000,
							obsTimeMs: OBS1_MS,
							payload: {
								icao_id: "KLGA",
								metar_type: "METAR",
								temp_c: 6.1,
								raw_ob: "KLGA 261851Z 06/00 RMK T00610000",
							},
						},
					],
				},
			},
			markets: [
				makeWeatherMeta({
					conditionId: WEATHER_COND,
					yesTok: YES_1,
					noTok: NO_1,
					takerFeeRate,
				}),
			],
		});
		const books = {
			[`${WEATHER_COND}-${YES_1}.POLYMARKET`]: {
				bid: 0.07,
				ask: 0.09,
				bid_size: 100,
				ask_size: 100,
				epoch: 1,
			},
			[`${WEATHER_COND}-${NO_1}.POLYMARKET`]: {
				bid: 0.91,
				ask: 0.93,
				bid_size: 100,
				ask_size: 100,
				epoch: 1,
			},
		};
		const crossCfg = resolveMetarLockReplayConfig(
			"DEFAULT,executionMode=diagnostic_cross",
		);

		// Known takerFeeRate=0.05 -> FOK placed & exact fd fee patched.
		const known = makeFakeMetarClient({
			startMs: START_MS,
			endMs,
			books,
			fillTaker: true,
			takerFeeOnWire: 0,
		});
		const repKnown = await runCatalogReplay(
			known.client,
			makeMeta(0.05),
			[
				{
					spec: "DEFAULT,executionMode=diagnostic_cross",
					hash: crossCfg.hash,
					config: crossCfg.config,
					metarSelector: crossCfg.metarSelector,
				},
			],
			known.unusedPlanner,
			{
				...DEFAULT_CATALOG_REPLAY_OPTIONS,
				algorithmId: "poly.metar-lock",
				cycleMs: 5_000,
				placeLatencyMs: 0,
				cancelLatencyMs: 0,
				frameCheckMs: 0,
			},
		);
		expect(known.placedMaker).toHaveLength(0);
		expect(known.placedTaker).toHaveLength(1);
		expect(known.placedTaker[0]?.limit_price).toBe(0.95);
		expect(repKnown.arms[0]?.takerFillsCount).toBe(1);
		expect(repKnown.arms[0]?.takerFeesUsdc).toBeCloseTo(
			computeTakerFeeUsdc(20, 0.05, 0.95),
			5,
		);

		// Unknown takerFeeRate=null -> fails closed as taker_fee_unknown.
		const unknown = makeFakeMetarClient({
			startMs: START_MS,
			endMs,
			books,
			fillTaker: true,
		});
		const repUnknown = await runCatalogReplay(
			unknown.client,
			makeMeta(null),
			[
				{
					spec: "DEFAULT,executionMode=diagnostic_cross",
					hash: crossCfg.hash,
					config: crossCfg.config,
					metarSelector: crossCfg.metarSelector,
				},
			],
			unknown.unusedPlanner,
			{
				...DEFAULT_CATALOG_REPLAY_OPTIONS,
				algorithmId: "poly.metar-lock",
				cycleMs: 5_000,
				placeLatencyMs: 0,
				cancelLatencyMs: 0,
				frameCheckMs: 0,
			},
		);
		expect(unknown.placedTaker).toHaveLength(0);
		expect(
			repUnknown.arms[0]?.takesRefusedByReason?.taker_fee_unknown,
		).toBeGreaterThanOrEqual(1);
	});

	it("supports SPECI pause, top-tail above post-peak rewarm_cancel, and lock_expired_cancel", async () => {
		// 1) SPECI pauses entry.
		const speciMs = START_MS - 30_000;
		const speciMeta: CatalogReplayMeta = {
			startMs: START_MS,
			endMs: START_MS + 5_000,
			externalSignals: {
				[AWC_METAR_STREAM_KEY]: {
					KLGA: [
						{
							atMs: OBS1_MS + 30_000,
							obsTimeMs: OBS1_MS,
							payload: {
								icao_id: "KLGA",
								metar_type: "METAR",
								temp_c: 6.1,
								raw_ob: "KLGA 261851Z 06/00 RMK T00610000",
							},
						},
						{
							atMs: speciMs + 5_000,
							obsTimeMs: speciMs,
							payload: {
								icao_id: "KLGA",
								metar_type: "SPECI",
								temp_c: 5.0,
								raw_ob: "SPECI KLGA 261855Z 05/00 RMK T00500000",
							},
						},
					],
				},
			},
			markets: [
				makeWeatherMeta({
					conditionId: WEATHER_COND,
					yesTok: YES_1,
					noTok: NO_1,
				}),
			],
		};
		const books = {
			[`${WEATHER_COND}-${YES_1}.POLYMARKET`]: {
				bid: 0.07,
				ask: 0.09,
				bid_size: 100,
				ask_size: 100,
				epoch: 1,
			},
			[`${WEATHER_COND}-${NO_1}.POLYMARKET`]: {
				bid: 0.91,
				ask: 0.93,
				bid_size: 100,
				ask_size: 100,
				epoch: 1,
			},
		};
		const speciClient = makeFakeMetarClient({
			startMs: START_MS,
			endMs: START_MS + 5_000,
			books,
		});
		const defCfg = resolveMetarLockReplayConfig("DEFAULT");
		await runCatalogReplay(
			speciClient.client,
			speciMeta,
			[
				{
					spec: "DEFAULT",
					hash: defCfg.hash,
					config: defCfg.config,
					metarSelector: defCfg.metarSelector,
				},
			],
			speciClient.unusedPlanner,
			{
				...DEFAULT_CATALOG_REPLAY_OPTIONS,
				algorithmId: "poly.metar-lock",
				cycleMs: 5_000,
				placeLatencyMs: 0,
				cancelLatencyMs: 0,
				frameCheckMs: 0,
			},
		);
		expect(speciClient.placedMaker).toHaveLength(0);

		// 2) Top-tail `above` post_peak_above_no order placed, then canceled on warmer obs (`rewarm_cancel`).
		const peakObs = Date.parse("2026-12-26T19:51:00Z"); // 14:51 EST, 42°F (5.6C)
		const coolObs = Date.parse("2026-12-26T21:51:00Z"); // 16:51 EST (2h after peak >= 1.5h), 39°F (3.9C -> drop 3F >= 2F)
		const rwStart = coolObs + 60_000;
		const warmObs = rwStart + 60_000;
		const rwEnd = warmObs + 60_000;
		const rwMeta: CatalogReplayMeta = {
			startMs: rwStart,
			endMs: rwEnd,
			externalSignals: {
				[AWC_METAR_STREAM_KEY]: {
					KLGA: [
						{
							atMs: peakObs + 10_000,
							obsTimeMs: peakObs,
							payload: {
								icao_id: "KLGA",
								metar_type: "METAR",
								temp_c: 5.6,
								raw_ob: "KLGA 261951Z 06/00 RMK T00560000",
							},
						},
						{
							atMs: coolObs + 10_000,
							obsTimeMs: coolObs,
							payload: {
								icao_id: "KLGA",
								metar_type: "METAR",
								temp_c: 3.9,
								raw_ob: "KLGA 262151Z 04/00 RMK T00390000",
							},
						},
						{
							atMs: warmObs + 10_000,
							obsTimeMs: warmObs,
							payload: {
								icao_id: "KLGA",
								metar_type: "METAR",
								temp_c: 6.7,
								raw_ob: "KLGA 262153Z 07/00 RMK T00670000",
							},
						},
					],
				},
			},
			markets: [
				makeWeatherMeta({
					conditionId: ABOVE_COND,
					yesTok: YES_2,
					noTok: NO_2,
					groupItemTitle: "44°F or higher",
				}),
			],
		};
		const rwBooks = {
			[`${ABOVE_COND}-${YES_2}.POLYMARKET`]: {
				bid: 0.07,
				ask: 0.09,
				bid_size: 100,
				ask_size: 100,
				epoch: 1,
			},
			[`${ABOVE_COND}-${NO_2}.POLYMARKET`]: {
				bid: 0.91,
				ask: 0.93,
				bid_size: 100,
				ask_size: 100,
				epoch: 1,
			},
		};
		const rwClient = makeFakeMetarClient({
			startMs: rwStart,
			endMs: rwEnd,
			books: rwBooks,
		});
		const rwRep = await runCatalogReplay(
			rwClient.client,
			rwMeta,
			[
				{
					spec: "DEFAULT",
					hash: defCfg.hash,
					config: defCfg.config,
					metarSelector: defCfg.metarSelector,
				},
			],
			rwClient.unusedPlanner,
			{
				...DEFAULT_CATALOG_REPLAY_OPTIONS,
				algorithmId: "poly.metar-lock",
				cycleMs: 30_000,
				placeLatencyMs: 0,
				cancelLatencyMs: 0,
				frameCheckMs: 0,
			},
		);
		expect(rwClient.placedMaker).toHaveLength(1);
		expect(rwClient.canceled).toContain("m-1");
		expect(
			rwRep.arms[0]?.result.refusedByReason.rewarm_cancel,
		).toBeGreaterThanOrEqual(1);

		// 3) lock_expired_cancel fires when nowMs - placedAtMs > maxQuoteHoldSec * 1000.
		const expCfg = resolveMetarLockReplayConfig("DEFAULT,maxQuoteHoldSec=10");
		const expEnd = START_MS + 15_000;
		const expClient = makeFakeMetarClient({
			startMs: START_MS,
			endMs: expEnd,
			books,
		});
		const expRep = await runCatalogReplay(
			expClient.client,
			{
				startMs: START_MS,
				endMs: expEnd,
				externalSignals: {
					[AWC_METAR_STREAM_KEY]: {
						KLGA: [
							{
								atMs: OBS1_MS + 30_000,
								obsTimeMs: OBS1_MS,
								payload: {
									icao_id: "KLGA",
									metar_type: "METAR",
									temp_c: 6.1,
									raw_ob: "KLGA 261851Z 06/00 RMK T00610000",
								},
							},
						],
					},
				},
				markets: [
					makeWeatherMeta({
						conditionId: WEATHER_COND,
						yesTok: YES_1,
						noTok: NO_1,
					}),
				],
			},
			[
				{
					spec: "DEFAULT,maxQuoteHoldSec=10",
					hash: expCfg.hash,
					config: expCfg.config,
					metarSelector: expCfg.metarSelector,
				},
			],
			expClient.unusedPlanner,
			{
				...DEFAULT_CATALOG_REPLAY_OPTIONS,
				algorithmId: "poly.metar-lock",
				cycleMs: 5_000,
				placeLatencyMs: 0,
				cancelLatencyMs: 0,
				frameCheckMs: 0,
			},
		);
		expect(expClient.placedMaker).toHaveLength(1);
		expect(expClient.canceled).toContain("m-1");
		expect(
			expRep.arms[0]?.result.refusedByReason.lock_expired_cancel,
		).toBeGreaterThanOrEqual(1);
	});

	it("gates MMMX by default via metar-weather-ranker/v1 and bypasses when metarSelector=none", async () => {
		const endMs = START_MS + 5_000;
		const mmmxMeta: CatalogReplayMeta = {
			startMs: START_MS,
			endMs,
			externalSignals: {
				[AWC_METAR_STREAM_KEY]: {
					MMMX: [
						{
							atMs: OBS1_MS + 30_000,
							obsTimeMs: OBS1_MS,
							payload: {
								icao_id: "MMMX",
								metar_type: "METAR",
								temp_c: 24.0,
								raw_ob: "MMMX 261851Z 24/05 A3010",
							},
						},
					],
				},
			},
			markets: [
				makeWeatherMeta({
					conditionId: MMMX_COND,
					yesTok: YES_3,
					noTok: NO_3,
					icao: "MMMX",
					groupItemTitle: "20°C",
				}),
			],
		};
		const books = {
			[`${MMMX_COND}-${YES_3}.POLYMARKET`]: {
				bid: 0.07,
				ask: 0.09,
				bid_size: 100,
				ask_size: 100,
				epoch: 1,
			},
			[`${MMMX_COND}-${NO_3}.POLYMARKET`]: {
				bid: 0.91,
				ask: 0.93,
				bid_size: 100,
				ask_size: 100,
				epoch: 1,
			},
		};

		const gatedClient = makeFakeMetarClient({
			startMs: START_MS,
			endMs,
			books,
		});
		const gatedCfg = resolveMetarLockReplayConfig("DEFAULT");
		const gatedRep = await runCatalogReplay(
			gatedClient.client,
			mmmxMeta,
			[
				{
					spec: "DEFAULT",
					hash: gatedCfg.hash,
					config: gatedCfg.config,
					metarSelector: gatedCfg.metarSelector,
				},
			],
			gatedClient.unusedPlanner,
			{
				...DEFAULT_CATALOG_REPLAY_OPTIONS,
				algorithmId: "poly.metar-lock",
				cycleMs: 5_000,
				placeLatencyMs: 0,
				cancelLatencyMs: 0,
				frameCheckMs: 0,
			},
		);
		expect(gatedClient.placedMaker).toHaveLength(0);
		expect(
			gatedRep.arms[0]?.metarSelector?.excludedByReason.gated_icao,
		).toBeGreaterThanOrEqual(1);

		const openClient = makeFakeMetarClient({ startMs: START_MS, endMs, books });
		const openCfg = resolveMetarLockReplayConfig("DEFAULT,metarSelector=none");
		await runCatalogReplay(
			openClient.client,
			mmmxMeta,
			[
				{
					spec: "DEFAULT,metarSelector=none",
					hash: openCfg.hash,
					config: openCfg.config,
					metarSelector: openCfg.metarSelector,
				},
			],
			openClient.unusedPlanner,
			{
				...DEFAULT_CATALOG_REPLAY_OPTIONS,
				algorithmId: "poly.metar-lock",
				cycleMs: 5_000,
				placeLatencyMs: 0,
				cancelLatencyMs: 0,
				frameCheckMs: 0,
			},
		);
		expect(openClient.placedMaker).toHaveLength(1);
	});

	it("excludes lowest-temperature and ambiguous METAR markets from replay and selector (bug.5373)", async () => {
		const endMs = START_MS + 5_000;
		const lowCond = `0x${"a".repeat(64)}`;
		const ambigCond = `0x${"b".repeat(64)}`;
		const meta: CatalogReplayMeta = {
			startMs: START_MS,
			endMs,
			externalSignals: {
				[AWC_METAR_STREAM_KEY]: {
					SBGR: [
						{
							atMs: OBS1_MS + 30_000,
							obsTimeMs: OBS1_MS,
							payload: {
								icao_id: "SBGR",
								metar_type: "METAR",
								temp_c: 26.0,
								raw_ob: "SBGR 261851Z 26/15 Q1015",
							},
						},
					],
				},
			},
			markets: [
				makeWeatherMeta({
					conditionId: lowCond,
					yesTok: "7001",
					noTok: "7002",
					icao: "SBGR",
					eventSlug: "lowest-temperature-in-sao-paulo-on-december-29-2026",
					groupItemTitle: "18°C",
					question:
						"Will the lowest temperature in Sao Paulo be 18°C on December 29?",
				}),
				makeWeatherMeta({
					conditionId: ambigCond,
					yesTok: "7003",
					noTok: "7004",
					icao: "SBGR",
					eventSlug: "temperature-in-sao-paulo-on-december-29-2026",
					groupItemTitle: "20°C",
					question: "Will the temperature in Sao Paulo be 20°C on December 29?",
				}),
			],
		};
		const { client, unusedPlanner, placedMaker, placedTaker } =
			makeFakeMetarClient({
				startMs: START_MS,
				endMs,
				books: {
					[`${lowCond}-7001.POLYMARKET`]: {
						bid: 0.07,
						ask: 0.09,
						bid_size: 100,
						ask_size: 100,
						epoch: 1,
					},
					[`${lowCond}-7002.POLYMARKET`]: {
						bid: 0.91,
						ask: 0.93,
						bid_size: 100,
						ask_size: 100,
						epoch: 1,
					},
					[`${ambigCond}-7003.POLYMARKET`]: {
						bid: 0.07,
						ask: 0.09,
						bid_size: 100,
						ask_size: 100,
						epoch: 1,
					},
					[`${ambigCond}-7004.POLYMARKET`]: {
						bid: 0.91,
						ask: 0.93,
						bid_size: 100,
						ask_size: 100,
						epoch: 1,
					},
				},
			});
		const cfg = resolveMetarLockReplayConfig("DEFAULT");
		const rep = await runCatalogReplay(
			client,
			meta,
			[
				{
					spec: "DEFAULT",
					hash: cfg.hash,
					config: cfg.config,
					metarSelector: cfg.metarSelector,
				},
			],
			unusedPlanner,
			{
				...DEFAULT_CATALOG_REPLAY_OPTIONS,
				algorithmId: "poly.metar-lock",
				cycleMs: 5_000,
				placeLatencyMs: 0,
				cancelLatencyMs: 0,
				frameCheckMs: 0,
			},
		);
		expect(placedMaker).toHaveLength(0);
		expect(placedTaker).toHaveLength(0);
		const arm = rep.arms[0] as NonNullable<(typeof rep.arms)[number]>;
		expect(arm.metarSelector?.uniqueAdmittedMarkets).toBe(0);
		expect(
			arm.result.refusedByReason["non_daily_high_weather_market:daily_low"],
		).toBeGreaterThanOrEqual(1);
		expect(
			arm.result.refusedByReason["non_daily_high_weather_market:ambiguous"],
		).toBeGreaterThanOrEqual(1);
	});

	it("replays DAILY_LOW with max duplicate dedup, gates ZGSZ/MMMX, excludes daily_high, stays maker_only, and rejects mismatched selector (story.5076 B2a)", async () => {
		const lowTroughMs = Date.parse("2026-12-26T08:50:00Z"); // 09:50 CET
		const lowWarmMs = Date.parse("2026-12-26T10:50:00Z"); // 11:50 CET (2h later, >= 9 local)
		const morningStartMs = Date.parse("2026-12-26T10:55:00Z");
		const morningEndMs = morningStartMs + 5_000;
		const lowLimcCond = `0x${"c".repeat(64)}`;
		const highLimcCond = `0x${"d".repeat(64)}`;
		const lowZgszCond = `0x${"e".repeat(64)}`;
		const lowMmmxCond = `0x${"f".repeat(64)}`;

		const makeMorningMeta = (opts: Parameters<typeof makeWeatherMeta>[0]) => {
			const base = makeWeatherMeta(opts);
			return {
				...base,
				rewardsParamChanges: base.rewardsParamChanges.map((ch) => ({
					...ch,
					atMs: morningStartMs - 60_000,
				})),
			};
		};

		const meta: CatalogReplayMeta = {
			startMs: morningStartMs,
			endMs: morningEndMs,
			externalSignals: {
				[AWC_METAR_STREAM_KEY]: {
					LIMC: [
						{
							atMs: lowTroughMs + 30_000,
							obsTimeMs: lowTroughMs,
							payload: {
								icao_id: "LIMC",
								metar_type: "METAR",
								temp_c: 0,
								raw_ob: "LIMC 260850Z 00/M01 Q1020",
							},
						},
						{
							// Duplicate same-obsAtMs routine obs: daily_low max dedup must keep 1°C (not 0°C),
							// otherwise the 1°C bracket would falsely trigger low_eliminated_no.
							atMs: lowTroughMs + 35_000,
							obsTimeMs: lowTroughMs,
							payload: {
								icao_id: "LIMC",
								metar_type: "METAR",
								temp_c: 1,
								raw_ob: "LIMC 260850Z 01/M01 Q1020",
							},
						},
						{
							atMs: lowWarmMs + 30_000,
							obsTimeMs: lowWarmMs,
							payload: {
								icao_id: "LIMC",
								metar_type: "METAR",
								temp_c: 2.5,
								raw_ob: "LIMC 261050Z 03/M01 RMK T00251010",
							},
						},
					],
					ZGSZ: [
						{
							atMs: lowTroughMs + 30_000,
							obsTimeMs: lowTroughMs,
							payload: {
								icao_id: "ZGSZ",
								metar_type: "METAR",
								temp_c: 10,
								raw_ob: "ZGSZ 260850Z 10/06 Q1020",
							},
						},
						{
							atMs: lowWarmMs + 30_000,
							obsTimeMs: lowWarmMs,
							payload: {
								icao_id: "ZGSZ",
								metar_type: "METAR",
								temp_c: 12,
								raw_ob: "ZGSZ 261050Z 12/06 Q1020",
							},
						},
					],
					MMMX: [
						{
							atMs: lowTroughMs + 30_000,
							obsTimeMs: lowTroughMs,
							payload: {
								icao_id: "MMMX",
								metar_type: "METAR",
								temp_c: 10,
								raw_ob: "MMMX 260850Z 10/06 A3020",
							},
						},
						{
							atMs: lowWarmMs + 30_000,
							obsTimeMs: lowWarmMs,
							payload: {
								icao_id: "MMMX",
								metar_type: "METAR",
								temp_c: 12,
								raw_ob: "MMMX 261050Z 12/06 A3020",
							},
						},
					],
				},
			},
			markets: [
				makeMorningMeta({
					conditionId: lowLimcCond,
					yesTok: "8001",
					noTok: "8002",
					icao: "LIMC",
					eventSlug: "lowest-temperature-in-milan-on-december-26-2026",
					groupItemTitle: "1°C",
					question: "Will the lowest temperature in Milan be 1°C?",
				}),
				makeMorningMeta({
					conditionId: highLimcCond,
					yesTok: "8003",
					noTok: "8004",
					icao: "LIMC",
					eventSlug: "highest-temperature-in-milan-on-december-26-2026",
					groupItemTitle: "6°C",
					question: "Will the highest temperature in Milan be 6°C?",
				}),
				makeMorningMeta({
					conditionId: lowZgszCond,
					yesTok: "8005",
					noTok: "8006",
					icao: "ZGSZ",
					eventSlug: "lowest-temperature-in-shenzhen-on-december-26-2026",
					groupItemTitle: "10°C",
					question: "Will the lowest temperature in Shenzhen be 10°C?",
				}),
				makeMorningMeta({
					conditionId: lowMmmxCond,
					yesTok: "8007",
					noTok: "8008",
					icao: "MMMX",
					eventSlug: "lowest-temperature-in-mexico-city-on-december-26-2026",
					groupItemTitle: "10°C",
					question: "Will the lowest temperature in Mexico City be 10°C?",
				}),
			],
		};

		const books = {
			[`${lowLimcCond}-8001.POLYMARKET`]: {
				bid: 0.9,
				ask: 0.94,
				bid_size: 50,
				ask_size: 50,
				epoch: 1,
			},
			[`${lowLimcCond}-8002.POLYMARKET`]: {
				bid: 0.06,
				ask: 0.1,
				bid_size: 50,
				ask_size: 50,
				epoch: 1,
			},
			[`${highLimcCond}-8003.POLYMARKET`]: {
				bid: 0.9,
				ask: 0.94,
				bid_size: 50,
				ask_size: 50,
				epoch: 1,
			},
			[`${highLimcCond}-8004.POLYMARKET`]: {
				bid: 0.06,
				ask: 0.1,
				bid_size: 50,
				ask_size: 50,
				epoch: 1,
			},
			[`${lowZgszCond}-8005.POLYMARKET`]: {
				bid: 0.9,
				ask: 0.94,
				bid_size: 50,
				ask_size: 50,
				epoch: 1,
			},
			[`${lowZgszCond}-8006.POLYMARKET`]: {
				bid: 0.06,
				ask: 0.1,
				bid_size: 50,
				ask_size: 50,
				epoch: 1,
			},
			[`${lowMmmxCond}-8007.POLYMARKET`]: {
				bid: 0.9,
				ask: 0.94,
				bid_size: 50,
				ask_size: 50,
				epoch: 1,
			},
			[`${lowMmmxCond}-8008.POLYMARKET`]: {
				bid: 0.06,
				ask: 0.1,
				bid_size: 50,
				ask_size: 50,
				epoch: 1,
			},
		};

		const dlCfg = resolveMetarDailyLowReplayConfig("DAILY_LOW");
		const { client, unusedPlanner, placedMaker, placedTaker } =
			makeFakeMetarClient({
				startMs: morningStartMs,
				endMs: morningEndMs,
				books,
			});
		const rep = await runCatalogReplay(
			client,
			meta,
			[
				{
					spec: "DAILY_LOW",
					hash: dlCfg.hash,
					config: dlCfg.config,
					metarSelector: dlCfg.metarSelector,
				},
			],
			unusedPlanner,
			{
				...DEFAULT_CATALOG_REPLAY_OPTIONS,
				algorithmId: "poly.metar-lock",
				cycleMs: 5_000,
				placeLatencyMs: 0,
				cancelLatencyMs: 0,
				frameCheckMs: 0,
			},
		);

		expect(placedTaker).toHaveLength(0);
		expect(placedMaker).toHaveLength(1);
		// Proves max dedup kept 1°C (triggering winner YES on token 8001), not 0°C (eliminated NO on 8002).
		expect(placedMaker[0]?.token_id).toBe("8001");
		const arm = rep.arms[0] as NonNullable<(typeof rep.arms)[number]>;
		expect(arm.metarSelector?.version).toBe("metar-weather-ranker/daily-low");
		expect(arm.metarSelector?.uniqueAdmittedMarkets).toBe(1);
		expect(
			arm.metarSelector?.excludedByReason.gated_icao,
		).toBeGreaterThanOrEqual(2);
		expect(
			arm.result.refusedByReason["non_daily_low_weather_market:daily_high"],
		).toBeGreaterThanOrEqual(1);

		const badClient = makeFakeMetarClient({
			startMs: morningStartMs,
			endMs: morningEndMs,
			books,
		});
		await expect(
			runCatalogReplay(
				badClient.client,
				meta,
				[
					{
						spec: "DAILY_LOW",
						hash: dlCfg.hash,
						config: dlCfg.config,
						metarSelector: { versionId: "metar-weather-ranker/v1" },
					},
				],
				badClient.unusedPlanner,
				{
					...DEFAULT_CATALOG_REPLAY_OPTIONS,
					algorithmId: "poly.metar-lock",
					cycleMs: 5_000,
					placeLatencyMs: 0,
					cancelLatencyMs: 0,
					frameCheckMs: 0,
				},
			),
		).rejects.toThrow(
			/requires metarSelector="metar-weather-ranker\/daily-low"/,
		);
	});

	it("enforces yesBook && noBook parity, keeps cancel-first working, and splits book/obs invalid_input sub-reasons (bug.5373)", async () => {
		const validObs = [
			{
				atMs: OBS1_MS + 30_000,
				obsTimeMs: OBS1_MS,
				payload: {
					icao_id: "KLGA",
					metar_type: "METAR",
					temp_c: 6.1,
					raw_ob: "KLGA 261851Z 06/00 RMK T00610000",
				},
			},
		];
		const baseCfg = resolveMetarLockReplayConfig("DEFAULT");
		const runBookCase = async (
			books: Parameters<typeof makeFakeMetarClient>[0]["books"],
			metarEvents: typeof validObs = validObs,
		) => {
			const endMs = START_MS + 5_000;
			const meta: CatalogReplayMeta = {
				startMs: START_MS,
				endMs,
				externalSignals: {
					[AWC_METAR_STREAM_KEY]: { KLGA: metarEvents },
				},
				markets: [
					makeWeatherMeta({
						conditionId: WEATHER_COND,
						yesTok: YES_1,
						noTok: NO_1,
						groupItemTitle: "40-41°F",
					}),
				],
			};
			const fake = makeFakeMetarClient({ startMs: START_MS, endMs, books });
			const rep = await runCatalogReplay(
				fake.client,
				meta,
				[
					{
						spec: "DEFAULT",
						hash: baseCfg.hash,
						config: baseCfg.config,
						metarSelector: baseCfg.metarSelector,
					},
				],
				fake.unusedPlanner,
				{
					...DEFAULT_CATALOG_REPLAY_OPTIONS,
					algorithmId: "poly.metar-lock",
					cycleMs: 5_000,
					placeLatencyMs: 0,
					cancelLatencyMs: 0,
					frameCheckMs: 0,
				},
			);
			return {
				placedMaker: fake.placedMaker,
				refusedByReason: rep.arms[0]?.result.refusedByReason ?? {},
			};
		};

		// 1) YES valid + NO absent -> fails closed with && parity (invalid_input:absent_book).
		const absentRes = await runBookCase({
			[`${WEATHER_COND}-${YES_1}.POLYMARKET`]: {
				bid: 0.07,
				ask: 0.09,
				bid_size: 100,
				ask_size: 100,
				epoch: 1,
			},
		});
		expect(absentRes.placedMaker).toHaveLength(0);
		expect(
			absentRes.refusedByReason["invalid_input:absent_book"],
		).toBeGreaterThanOrEqual(1);

		// 2) One-sided NO book -> invalid_input:one_sided_book.
		const oneSidedRes = await runBookCase({
			[`${WEATHER_COND}-${YES_1}.POLYMARKET`]: {
				bid: 0.07,
				ask: 0.09,
				bid_size: 100,
				ask_size: 100,
				epoch: 1,
			},
			[`${WEATHER_COND}-${NO_1}.POLYMARKET`]: {
				bid: 0.91,
				ask: null,
				bid_size: 100,
				ask_size: null,
				epoch: 1,
			},
		});
		expect(oneSidedRes.placedMaker).toHaveLength(0);
		expect(
			oneSidedRes.refusedByReason["invalid_input:one_sided_book"],
		).toBeGreaterThanOrEqual(1);

		// 3) Locked/crossed book -> invalid_input:crossed_book.
		const crossedRes = await runBookCase({
			[`${WEATHER_COND}-${YES_1}.POLYMARKET`]: {
				bid: 0.07,
				ask: 0.09,
				bid_size: 100,
				ask_size: 100,
				epoch: 1,
			},
			[`${WEATHER_COND}-${NO_1}.POLYMARKET`]: {
				bid: 0.92,
				ask: 0.92,
				bid_size: 100,
				ask_size: 100,
				epoch: 1,
			},
		});
		expect(crossedRes.placedMaker).toHaveLength(0);
		expect(
			crossedRes.refusedByReason["invalid_input:crossed_book"],
		).toBeGreaterThanOrEqual(1);

		// 4) Empty METAR obs (with only prior-day unparseable obs) -> invalid_input:empty_metar_obs.
		const priorDayMs = Date.parse("2026-12-25T20:00:00Z");
		const fullBooks = {
			[`${WEATHER_COND}-${YES_1}.POLYMARKET`]: {
				bid: 0.07,
				ask: 0.09,
				bid_size: 100,
				ask_size: 100,
				epoch: 1,
			},
			[`${WEATHER_COND}-${NO_1}.POLYMARKET`]: {
				bid: 0.91,
				ask: 0.93,
				bid_size: 100,
				ask_size: 100,
				epoch: 1,
			},
		};
		const emptyObsRes = await runBookCase(fullBooks, [
			{
				atMs: priorDayMs + 10_000,
				obsTimeMs: priorDayMs,
				payload: {
					icao_id: "KLGA",
					metar_type: "METAR",
					temp_c: null as unknown as number,
					raw_ob: "KLGA 252000Z ///",
				},
			},
		]);
		expect(emptyObsRes.placedMaker).toHaveLength(0);
		expect(
			emptyObsRes.refusedByReason["invalid_input:empty_metar_obs"],
		).toBeGreaterThanOrEqual(1);

		// 5) In-window unparseable temp_c -> invalid_input:unparseable_temp_c.
		const unparseableRes = await runBookCase(fullBooks, [
			{
				atMs: OBS1_MS + 30_000,
				obsTimeMs: OBS1_MS,
				payload: {
					icao_id: "KLGA",
					metar_type: "METAR",
					temp_c: null as unknown as number,
					raw_ob: "KLGA 261851Z ///",
				},
			},
		]);
		expect(unparseableRes.placedMaker).toHaveLength(0);
		expect(
			unparseableRes.refusedByReason["invalid_input:unparseable_temp_c"],
		).toBeGreaterThanOrEqual(1);

		// 6) Cancel-first pre-book handling still cancels resting orders when NO book drops out.
		const dropBooks: Parameters<typeof makeFakeMetarClient>[0]["books"] = {
			...fullBooks,
		};
		const cancelCfg = resolveMetarLockReplayConfig("DEFAULT,maxQuoteHoldSec=4");
		let curMs = START_MS;
		const placedMaker: PlaceMakerRequest[] = [];
		const canceled: string[] = [];
		let open: PaperOrderReceipt[] = [];
		const cancelClient: CatalogReplayClient = {
			async state(): Promise<CatalogStateResponse> {
				return {
					now_ns: Number(BigInt(curMs) * 1_000_000n),
					now_ns_str: String(BigInt(curMs) * 1_000_000n),
					boot_id: "metar-boot",
					exhausted: false,
					subscribed: Object.keys(dropBooks),
					books: dropBooks,
				};
			},
			async advance(untilMs: number): Promise<CatalogAdvanceResponse> {
				curMs = untilMs;
				if (placedMaker.length >= 1) {
					delete dropBooks[`${WEATHER_COND}-${NO_1}.POLYMARKET`];
				}
				return {
					now_ns: Number(BigInt(curMs) * 1_000_000n),
					now_ns_str: String(BigInt(curMs) * 1_000_000n),
					boot_id: "metar-boot",
					exhausted: curMs >= START_MS + 10_000,
					instrument_updates: 0,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					books: dropBooks,
				};
			},
			async orders() {
				return open;
			},
			async history() {
				return [];
			},
			async balance() {
				return { cash: 1000, free: 1000, locked: 0, starting_balance: 1000 };
			},
			async cancel(_accountId: string, orderId: string) {
				canceled.push(orderId);
				open = open.filter((o) => o.order_id !== orderId);
			},
			async placeMaker(req: PlaceMakerRequest): Promise<PaperOrderReceipt> {
				placedMaker.push(req);
				const rec: PaperOrderReceipt = {
					order_id: `m-${placedMaker.length}`,
					client_order_id: req.client_order_id,
					status: "open",
					filled_size_usdc: 0,
					submitted_at: new Date(curMs).toISOString(),
					attributes: {
						tokenId: req.token_id,
						price: req.limit_price,
						originalSize: req.size_usdc / req.limit_price,
						sizeMatched: 0,
						side: req.side,
					},
				};
				open.push(rec);
				return rec;
			},
		};
		const cancelRep = await runCatalogReplay(
			cancelClient,
			{
				startMs: START_MS,
				endMs: START_MS + 10_000,
				externalSignals: { [AWC_METAR_STREAM_KEY]: { KLGA: validObs } },
				markets: [
					makeWeatherMeta({
						conditionId: WEATHER_COND,
						yesTok: YES_1,
						noTok: NO_1,
						groupItemTitle: "40-41°F",
					}),
				],
			},
			[
				{
					spec: "DEFAULT,maxQuoteHoldSec=4",
					hash: cancelCfg.hash,
					config: cancelCfg.config,
					metarSelector: cancelCfg.metarSelector,
				},
			],
			{
				plan() {
					throw new Error("unused");
				},
				gameStateKey() {
					return "unused";
				},
			},
			{
				...DEFAULT_CATALOG_REPLAY_OPTIONS,
				algorithmId: "poly.metar-lock",
				cycleMs: 5_000,
				placeLatencyMs: 0,
				cancelLatencyMs: 0,
				frameCheckMs: 0,
			},
		);
		expect(placedMaker).toHaveLength(1);
		expect(canceled).toContain("m-1");
		expect(
			cancelRep.arms[0]?.result.refusedByReason.lock_expired_cancel,
		).toBeGreaterThanOrEqual(1);
	});

	it("wires includeFeatures, R2-B1 unchanged-book dedup, and R2-B2 v3 regime_freeze frameCancels (task.1791071432)", async () => {
		const START = BASE_MS;
		const END = BASE_MS + 10_000;
		const advanceCalls: Array<Record<string, unknown>> = [];
		const cancelCalls: string[] = [];
		let curMs = START;
		let seq = 0;
		const orders = new Map<string, PaperOrderReceipt>();
		const client: CatalogReplayClient = {
			async advance(untilMs, opts) {
				advanceCalls.push({ ...(opts ?? {}) });
				curMs = Math.min(END, untilMs);
				const books: Record<string, CatalogBookSnapshot> = {
					[`${COND}-${TOK_A}.POLYMARKET`]: {
						bid: 0.48,
						ask: 0.52,
						bid_size: 100,
						ask_size: 100,
						bid_depth_2c: 200,
						ask_depth_2c: 180,
						top_bids: [{ price: 0.48, size: 100 }],
						top_asks: [{ price: 0.52, size: 100 }],
						epoch: 1,
					},
					[`${COND}-${TOK_B}.POLYMARKET`]: {
						bid: 0.48,
						ask: 0.52,
						bid_size: 100,
						ask_size: 100,
						bid_depth_2c: 200,
						ask_depth_2c: 180,
						top_bids: [{ price: 0.48, size: 100 }],
						top_asks: [{ price: 0.52, size: 100 }],
						epoch: 1,
					},
				};
				// Emit 16 toxic rapid depth frames on second advance so v3 regimeFreeze triggers.
				const depthFrames =
					advanceCalls.length === 1
						? {
								[`${COND}-${TOK_A}.POLYMARKET`]: Array.from(
									{ length: 16 },
									(_, i) => ({
										t: START + i * 250,
										bid: i % 2 === 0 ? 0.44 : 0.5,
										ask: i % 2 === 0 ? 0.46 : 0.52,
										bid_size: 100,
										ask_size: 100,
										bid_depth_2c: 100,
										ask_depth_2c: 100,
										top_bids: [{ price: i % 2 === 0 ? 0.44 : 0.5, size: 100 }],
										top_asks: [{ price: i % 2 === 0 ? 0.46 : 0.52, size: 100 }],
										epoch: 1,
										boot_id: "boot-1",
									}),
								),
							}
						: {};
				return {
					now_ns: curMs * 1_000_000,
					boot_id: "boot-1",
					exhausted: curMs >= END,
					instrument_updates: 0,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					subscribed: [
						`${COND}-${TOK_A}.POLYMARKET`,
						`${COND}-${TOK_B}.POLYMARKET`,
					],
					books,
					depth_frames: depthFrames,
					trade_frames: {},
					open_orders: {
						"arm-0": { status: 200, orders: [...orders.values()] },
					},
					fills: { "arm-0": { status: 200, cursor: 0, events: [] } },
				};
			},
			async state() {
				return {
					now_ns: curMs * 1_000_000,
					boot_id: "boot-1",
					exhausted: false,
					subscribed: [
						`${COND}-${TOK_A}.POLYMARKET`,
						`${COND}-${TOK_B}.POLYMARKET`,
					],
					books: {
						[`${COND}-${TOK_A}.POLYMARKET`]: {
							bid: 0.48,
							ask: 0.52,
							bid_size: 100,
							ask_size: 100,
							bid_depth_2c: 200,
							ask_depth_2c: 180,
							top_bids: [{ price: 0.48, size: 100 }],
							top_asks: [{ price: 0.52, size: 100 }],
							epoch: 1,
						},
						[`${COND}-${TOK_B}.POLYMARKET`]: {
							bid: 0.48,
							ask: 0.52,
							bid_size: 100,
							ask_size: 100,
							bid_depth_2c: 200,
							ask_depth_2c: 180,
							top_bids: [{ price: 0.48, size: 100 }],
							top_asks: [{ price: 0.52, size: 100 }],
							epoch: 1,
						},
					},
				};
			},
			async placeMaker(req) {
				const oid = `o-${++seq}`;
				const rec: PaperOrderReceipt = {
					order_id: oid,
					client_order_id: req.client_order_id,
					market_id: req.market_id,
					token_id: req.token_id,
					status: "accepted",
					avg_price: null,
					filled_shares: 0,
					total_shares: req.size_usdc / req.limit_price,
					fees_usdc: 0,
					bootId: "boot-1",
					attributes: {
						tokenId: req.token_id,
						price: String(req.limit_price),
						originalSize: String(req.size_usdc / req.limit_price),
						sizeMatched: "0",
						side: req.side,
					},
				};
				orders.set(oid, rec);
				return rec;
			},
			async cancel(_acct, oid) {
				cancelCalls.push(oid);
				orders.delete(oid);
				return true;
			},
			async orders() {
				return [...orders.values()];
			},
			async history() {
				return [];
			},
			async balance() {
				return null;
			},
			async commandsBatch(cmds) {
				return {
					boot_id: "boot-1",
					results: cmds.map((c, index) => {
						if (c.op === "cancel") {
							cancelCalls.push(c.order_id);
							orders.delete(c.order_id);
							return {
								index,
								op: "cancel" as const,
								status: 200,
								boot_id: "boot-1",
							};
						}
						if (c.op === "place_maker") {
							const oid = `o-${++seq}`;
							const rec: PaperOrderReceipt = {
								order_id: oid,
								client_order_id: c.request.client_order_id,
								market_id: c.request.market_id,
								token_id: c.request.token_id,
								status: "accepted",
								avg_price: null,
								filled_shares: 0,
								total_shares: c.request.size_usdc / c.request.limit_price,
								fees_usdc: 0,
								bootId: "boot-1",
								attributes: {
									tokenId: c.request.token_id,
									price: String(c.request.limit_price),
									originalSize: String(
										c.request.size_usdc / c.request.limit_price,
									),
									sizeMatched: "0",
									side: c.request.side,
								},
							};
							orders.set(oid, rec);
							return {
								index,
								op: "place_maker" as const,
								status: 200,
								boot_id: "boot-1",
								body: rec,
							};
						}
						return {
							index,
							op: c.op,
							status: 422,
							boot_id: "boot-1",
							detail: "unsupported",
						};
					}),
				};
			},
		};
		const v3Cfg = {
			...resolveReplayConfig("poly-maker-intelligent").config,
			regimeFreezeEnabled: true,
		};
		const meta: CatalogReplayMeta = {
			...mkMeta(),
			startMs: START,
			endMs: END,
			externalSignals: {
				[KALSHI_ORDERBOOK_STREAM_KEY]: {
					[COND]: [START, START + 5_000, START + 10_000].map((t) => ({
						atMs: t,
						obsTimeMs: t,
						payload: {
							micro_price: 0.49,
							best_bid: 0.48,
							best_ask: 0.5,
							inverted: false,
						},
					})),
				},
			},
		};
		const rep = await runCatalogReplay(
			client,
			meta,
			[{ spec: "v3-rf", hash: "hv3rf", config: v3Cfg }],
			{ plan: planTwoSidedQuotes, gameStateKey: marketMakerGameStateKey },
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				placeLatencyMs: 0,
				cancelLatencyMs: 0,
				frameCheckMs: 500,
			},
		);
		expect(advanceCalls.length).toBeGreaterThan(0);
		expect(advanceCalls[0]?.includeFeatures).toBe(true);
		expect(advanceCalls[0]?.depthSampleMs).toBe(500);
		expect(
			Object.keys(rep.arms[0]?.result.refusedByReason ?? {}).some((k) =>
				k.startsWith("regime_freeze"),
			),
		).toBe(true);
	});
});

describe("checkpoint fast-forward & inter-boot dead-zone parity (task.1791071434)", () => {
	const realPlanner = {
		gameStateKey: marketMakerGameStateKey,
		plan: planTwoSidedQuotes,
	};

	function makeScenarioClient(opts: {
		supportsCheckpoint: boolean;
		endOffsetMs: number;
		bookAt: (ms: number) => {
			a: { bid: number; ask: number };
			b: { bid: number; ask: number };
		} | null;
		fillAtMs?: number;
		nextBootStartMsAt?: (ms: number) => number | null;
	}) {
		let curMs = BASE_MS;
		let orderSeq = 0;
		let fillSeq = 0;
		const open = new Map<
			string,
			{
				order_id: string;
				client_order_id: string;
				token_id: string;
				price: number;
				shares: number;
			}
		>();
		const fills: {
			seq: number;
			order_id: string;
			client_order_id: string;
			token_id: string;
			side: string;
			qty: number;
			notional: number;
			avg_price: number;
			fee_usdc: number;
			maker_rebate_usdc: number;
			liquidity: string;
			ts_event_ns: number;
			status: string;
		}[] = [];
		const advanceCalls: {
			untilMs: number;
			checkpointStartNsStr?: string;
			checkpointStepMs?: number;
			watchFillAccounts?: readonly string[];
			includeBidDepth2c?: boolean;
		}[] = [];
		let filledTriggered = false;

		const snapBooks = (ms: number) => {
			const b = opts.bookAt(ms);
			if (!b) return {};
			return {
				[`${COND}-${TOK_A}.POLYMARKET`]: {
					bid: b.a.bid,
					ask: b.a.ask,
					bid_size: 20,
					ask_size: 20,
					bid_depth_2c: null,
					epoch: 1,
				},
				[`${COND}-${TOK_B}.POLYMARKET`]: {
					bid: b.b.bid,
					ask: b.b.ask,
					bid_size: 20,
					ask_size: 20,
					bid_depth_2c: null,
					epoch: 1,
				},
			};
		};

		const maybeTriggerFill = (ms: number): boolean => {
			if (
				!filledTriggered &&
				opts.fillAtMs !== undefined &&
				ms >= opts.fillAtMs &&
				open.size > 0
			) {
				const first = [...open.values()][0];
				if (first) {
					filledTriggered = true;
					open.delete(first.order_id);
					fillSeq += 1;
					fills.push({
						seq: fillSeq,
						order_id: first.order_id,
						client_order_id: first.client_order_id,
						token_id: first.token_id,
						side: "BUY",
						qty: first.shares,
						notional: first.shares * first.price,
						avg_price: first.price,
						fee_usdc: 0,
						maker_rebate_usdc: 0,
						liquidity: "MAKER",
						ts_event_ns: ms * 1_000_000,
						status: "FILLED",
					});
					return true;
				}
			}
			return false;
		};

		const topSig = (ms: number) => JSON.stringify(opts.bookAt(ms));

		const client: CatalogReplayClient = {
			supportsCheckpointAdvance: opts.supportsCheckpoint,
			async state() {
				const books = snapBooks(curMs);
				return {
					now_ns: curMs * 1_000_000,
					now_ns_str: (BigInt(curMs) * 1_000_000n).toString(),
					boot_id: "root-a",
					paperBootId: "boot-1",
					exhausted: false,
					subscribed: Object.keys(books),
					books,
				};
			},
			async advance(untilMs, advOpts) {
				advanceCalls.push({
					untilMs,
					...(advOpts?.checkpointStartNsStr
						? { checkpointStartNsStr: advOpts.checkpointStartNsStr }
						: {}),
					...(advOpts?.checkpointStepMs !== undefined
						? { checkpointStepMs: advOpts.checkpointStepMs }
						: {}),
					...(advOpts?.watchFillAccounts
						? { watchFillAccounts: advOpts.watchFillAccounts }
						: {}),
					...(advOpts?.includeBidDepth2c !== undefined
						? { includeBidDepth2c: advOpts.includeBidDepth2c }
						: {}),
				});
				const endMs = BASE_MS + opts.endOffsetMs;
				const cappedUntil = Math.min(untilMs, endMs);
				let checkpointScanned = false;
				let checkpointStopped = false;
				const skippedMs: number[] = [];
				if (
					opts.supportsCheckpoint &&
					advOpts?.watchAllSubscribed &&
					advOpts.checkpointStartNsStr &&
					advOpts.checkpointStepMs
				) {
					checkpointScanned = true;
					const baseSig = topSig(curMs);
					let cpMs = Number(BigInt(advOpts.checkpointStartNsStr) / 1_000_000n);
					while (cpMs < cappedUntil) {
						curMs = cpMs;
						const sigChanged = topSig(cpMs) !== baseSig;
						const fillChanged =
							(advOpts.watchFillAccounts?.length ?? 0) > 0 &&
							maybeTriggerFill(cpMs);
						if (sigChanged || fillChanged) {
							checkpointStopped = true;
							break;
						}
						skippedMs.push(cpMs);
						cpMs += advOpts.checkpointStepMs;
					}
					if (!checkpointStopped) {
						curMs = cappedUntil;
						maybeTriggerFill(curMs);
					}
				} else {
					curMs = cappedUntil;
					maybeTriggerFill(curMs);
				}
				const books = snapBooks(curMs);
				const nextBootMs = opts.nextBootStartMsAt?.(curMs) ?? null;
				const sentCursor = advOpts?.fillCursors?.["arm-0"] ?? 0;
				const res: CatalogAdvanceResponse = {
					now_ns: curMs * 1_000_000,
					now_ns_str: (BigInt(curMs) * 1_000_000n).toString(),
					boot_id: "root-a",
					paperBootId: "boot-1",
					exhausted: curMs >= endMs,
					instrument_updates: 0,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					subscribed: Object.keys(books),
					books,
					...(checkpointScanned
						? {
								checkpoint_scanned: true,
								checkpoint_stopped: checkpointStopped,
								skipped_checkpoint_ms: skippedMs,
							}
						: {}),
					...(nextBootMs !== null
						? {
								next_boot_start_ns: nextBootMs * 1_000_000,
								next_boot_start_ns_str: (
									BigInt(nextBootMs) * 1_000_000n
								).toString(),
							}
						: {}),
					open_orders: {
						"arm-0": {
							status: 200,
							orders: [...open.values()].map((o) => ({
								order_id: o.order_id,
								client_order_id: o.client_order_id,
								status: "open",
								filled_size_usdc: 0,
								submitted_at: new Date(curMs).toISOString(),
								bootId: "boot-1",
								attributes: {
									tokenId: o.token_id,
									price: o.price,
									originalSize: o.shares,
									sizeMatched: 0,
									side: "BUY",
								},
							})),
						},
					},
					fills: {
						"arm-0": {
							status: 200,
							cursor: fillSeq,
							events: fills.filter((e) => e.seq > sentCursor),
						},
					},
				};
				return res;
			},
			async commandsBatch(cmds) {
				return {
					boot_id: "root-a",
					paperBootId: "boot-1",
					results: cmds.map((cmd, index) => {
						if (cmd.op === "cancel") {
							const existed = open.delete(cmd.order_id);
							return {
								index,
								op: "cancel" as const,
								status: existed ? 204 : 404,
								boot_id: "root-a",
							};
						}
						if (cmd.op === "place_maker") {
							orderSeq += 1;
							const oid = `ord-${orderSeq}`;
							const shares = cmd.request.size_usdc / cmd.request.limit_price;
							open.set(oid, {
								order_id: oid,
								client_order_id: cmd.request.client_order_id,
								token_id: cmd.request.token_id,
								price: cmd.request.limit_price,
								shares,
							});
							return {
								index,
								op: "place_maker" as const,
								status: 200,
								boot_id: "root-a",
								body: {
									order_id: oid,
									client_order_id: cmd.request.client_order_id,
									status: "open",
									filled_size_usdc: 0,
									submitted_at: new Date(curMs).toISOString(),
									bootId: "boot-1",
									attributes: {
										tokenId: cmd.request.token_id,
										price: cmd.request.limit_price,
										originalSize: shares,
										sizeMatched: 0,
										side: "BUY",
									},
								},
							};
						}
						return {
							index,
							op: cmd.op,
							status: 409,
							boot_id: "root-a",
							detail: "unused",
						};
					}),
				};
			},
			async placeMaker() {
				throw new Error("unused");
			},
			async cancel() {
				throw new Error("unused");
			},
			async orders() {
				return [];
			},
			async history() {
				return [];
			},
			async balance() {
				return {
					cash: 1_000,
					free: 1_000,
					locked: 0,
					starting_balance: 1_000,
				};
			},
		};
		return { client, advanceCalls };
	}

	it("matches bit-identically on quiet 5s cycle with exhausted prefetchedStep and cuts advance calls", async () => {
		const bookAt = () => ({
			a: { bid: 0.48, ask: 0.5 },
			b: { bid: 0.5, ask: 0.52 },
		});
		const meta: CatalogReplayMeta = {
			...mkMeta(),
			endMs: BASE_MS + 5_000,
		};
		const opts = {
			cycleMs: 5_000,
			startingBalanceUsdc: 1_000,
			markoutsMs: [60_000],
			placeLatencyMs: 170,
			cancelLatencyMs: 40,
			frameCheckMs: 500,
			depthSampleMs: null,
		};
		const arms = [
			{
				spec: "RN1_V2",
				hash: "h0",
				config: {
					...RN1_V2_REFERENCE_CONFIG,
					sizeShares: 5,
				} as MarketMakerConfig,
			},
		];
		const base = makeScenarioClient({
			supportsCheckpoint: false,
			endOffsetMs: 5_000,
			bookAt,
		});
		const fast = makeScenarioClient({
			supportsCheckpoint: true,
			endOffsetMs: 5_000,
			bookAt,
		});
		const repBase = await runCatalogReplay(
			base.client,
			meta,
			arms,
			realPlanner,
			opts,
		);
		const repFast = await runCatalogReplay(
			fast.client,
			meta,
			arms,
			realPlanner,
			opts,
		);
		expect(repFast).toEqual(repBase);
		expect(repFast.cycles).toBe(2);
		expect(base.advanceCalls.length).toBe(13);
		expect(fast.advanceCalls.length).toBeLessThanOrEqual(4);
		expect(
			fast.advanceCalls
				.slice(0, -1)
				.every((c) => c.includeBidDepth2c === false),
		).toBe(true);
	});

	it("stops early on mid-cycle price drop (frameCancel at T+1500+40) and synthesizes pre-drop frames", async () => {
		const bookAt = (ms: number) =>
			ms >= BASE_MS + 1_500
				? { a: { bid: 0.4, ask: 0.42 }, b: { bid: 0.58, ask: 0.6 } }
				: { a: { bid: 0.48, ask: 0.5 }, b: { bid: 0.5, ask: 0.52 } };
		const meta: CatalogReplayMeta = {
			...mkMeta(),
			endMs: BASE_MS + 5_000,
		};
		const opts = {
			cycleMs: 5_000,
			startingBalanceUsdc: 1_000,
			markoutsMs: [60_000],
			placeLatencyMs: 170,
			cancelLatencyMs: 40,
			frameCheckMs: 500,
			depthSampleMs: null,
		};
		const arms = [
			{
				spec: "RN1_V2",
				hash: "h0",
				config: {
					...RN1_V2_REFERENCE_CONFIG,
					sizeShares: 5,
				} as MarketMakerConfig,
			},
		];
		const base = makeScenarioClient({
			supportsCheckpoint: false,
			endOffsetMs: 5_000,
			bookAt,
		});
		const fast = makeScenarioClient({
			supportsCheckpoint: true,
			endOffsetMs: 5_000,
			bookAt,
		});
		const repBase = await runCatalogReplay(
			base.client,
			meta,
			arms,
			realPlanner,
			opts,
		);
		const repFast = await runCatalogReplay(
			fast.client,
			meta,
			arms,
			realPlanner,
			opts,
		);
		expect(repFast).toEqual(repBase);
		expect(repFast.arms[0]?.frameCancelsSent).toBeGreaterThanOrEqual(1);
		expect(fast.advanceCalls.some((c) => c.untilMs === BASE_MS + 1_540)).toBe(
			true,
		);
	});

	it("stops early on mid-cycle fill on watched account with unchanged top-of-book", async () => {
		const bookAt = () => ({
			a: { bid: 0.48, ask: 0.5 },
			b: { bid: 0.5, ask: 0.52 },
		});
		const meta: CatalogReplayMeta = {
			...mkMeta(),
			endMs: BASE_MS + 5_000,
		};
		const opts = {
			cycleMs: 5_000,
			startingBalanceUsdc: 1_000,
			markoutsMs: [60_000],
			placeLatencyMs: 170,
			cancelLatencyMs: 40,
			frameCheckMs: 500,
			depthSampleMs: null,
		};
		const arms = [
			{
				spec: "RN1_V2",
				hash: "h0",
				config: {
					...RN1_V2_REFERENCE_CONFIG,
					sizeShares: 5,
				} as MarketMakerConfig,
			},
		];
		const base = makeScenarioClient({
			supportsCheckpoint: false,
			endOffsetMs: 5_000,
			bookAt,
			fillAtMs: BASE_MS + 1_500,
		});
		const fast = makeScenarioClient({
			supportsCheckpoint: true,
			endOffsetMs: 5_000,
			bookAt,
			fillAtMs: BASE_MS + 1_500,
		});
		const repBase = await runCatalogReplay(
			base.client,
			meta,
			arms,
			realPlanner,
			opts,
		);
		const repFast = await runCatalogReplay(
			fast.client,
			meta,
			arms,
			realPlanner,
			opts,
		);
		expect(repFast).toEqual(repBase);
		expect(repFast.arms[0]?.result.fills.length).toBe(1);
		expect(
			fast.advanceCalls.some((c) => c.watchFillAccounts?.includes("arm-0")),
		).toBe(true);
	});

	it("refuses checkpoint skip for v1 arm with non-constant bookHistory until steady state", async () => {
		const bookAt = (ms: number) =>
			ms < BASE_MS + 5_000
				? { a: { bid: 0.48, ask: 0.5 }, b: { bid: 0.5, ask: 0.52 } }
				: { a: { bid: 0.46, ask: 0.48 }, b: { bid: 0.52, ask: 0.54 } };
		const meta: CatalogReplayMeta = {
			...mkMeta(),
			endMs: BASE_MS + 15_000,
		};
		const opts = {
			cycleMs: 5_000,
			startingBalanceUsdc: 1_000,
			markoutsMs: [60_000],
			placeLatencyMs: 170,
			cancelLatencyMs: 40,
			frameCheckMs: 500,
			depthSampleMs: null,
		};
		const arms = [
			{
				spec: "V1",
				hash: "h0",
				config: {
					...CFG,
					engineVersion: "v1",
					sizeShares: 5,
				} as MarketMakerConfig,
			},
		];
		const base = makeScenarioClient({
			supportsCheckpoint: false,
			endOffsetMs: 15_000,
			bookAt,
		});
		const fast = makeScenarioClient({
			supportsCheckpoint: true,
			endOffsetMs: 15_000,
			bookAt,
		});
		const repBase = await runCatalogReplay(
			base.client,
			meta,
			arms,
			realPlanner,
			opts,
		);
		const repFast = await runCatalogReplay(
			fast.client,
			meta,
			arms,
			realPlanner,
			opts,
		);
		expect(repFast).toEqual(repBase);
		// Cycle at T=5000..10000 sees non-constant history (0.48 vs 0.46), so no skip during 5000..10000.
		const cpCallsDuring5to10 = fast.advanceCalls.filter(
			(c) =>
				c.checkpointStartNsStr !== undefined && c.untilMs === BASE_MS + 10_000,
		);
		expect(cpCallsDuring5to10.length).toBe(0);
		// Cycle at T=10000..15000 has steady 0.46 history for >5s, so checkpoint skip engages.
		const cpCallsDuring10to15 = fast.advanceCalls.filter(
			(c) =>
				c.checkpointStartNsStr !== undefined && c.untilMs === BASE_MS + 15_000,
		);
		expect(cpCallsDuring10to15.length).toBe(1);
	});

	it("skips a 24h inter-boot dead zone in 2 cycles via next_boot_start_ns", async () => {
		const DAY_MS = 86_400_000;
		const bookAt = (ms: number) =>
			ms < BASE_MS + DAY_MS
				? null
				: { a: { bid: 0.48, ask: 0.5 }, b: { bid: 0.5, ask: 0.52 } };
		const meta: CatalogReplayMeta = {
			...mkMeta(),
			endMs: BASE_MS + DAY_MS,
		};
		const fast = makeScenarioClient({
			supportsCheckpoint: true,
			endOffsetMs: DAY_MS,
			bookAt,
			nextBootStartMsAt: (ms) =>
				ms < BASE_MS + DAY_MS ? BASE_MS + DAY_MS : null,
		});
		let capturedSkips = -1;
		const rep = await runCatalogReplay(
			fast.client,
			meta,
			[
				{
					spec: "RN1_V2",
					hash: "h0",
					config: {
						...RN1_V2_REFERENCE_CONFIG,
						sizeShares: 5,
					} as MarketMakerConfig,
				},
			],
			realPlanner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				placeLatencyMs: 170,
				cancelLatencyMs: 40,
				frameCheckMs: 500,
				depthSampleMs: null,
				onProfile: (p) => {
					capturedSkips = p.interBootSkips;
				},
			},
		);
		expect(rep.cycles).toBe(2);
		expect(capturedSkips).toBe(17_279);
	});

	it("injects exact decimal checkpoint_start_ns and omits include_bid_depth_2c unless false", async () => {
		const seenBodies: string[] = [];
		const exactStartNs = "1766200000500000123";
		const exactUntilNs = "1766200005000000456";
		const fakeFetch: typeof fetch = async (url, init) => {
			if (String(url).endsWith("/replay/advance-v1")) {
				seenBodies.push(String(init?.body ?? ""));
				return new Response(
					`{"now_ns":${exactUntilNs},"next_boot_start_ns":1766286400000000789,"boot_id":"r","exhausted":false,"instrument_updates":0,"book_resets":0,"tape_gap_count":0,"read_error_count":0}`,
					{ status: 200, headers: { "x-paper-boot-id": "111111111111" } },
				);
			}
			return new Response(
				'{"boot_change_keys":[],"tape_gap_keys":[],"global_read_errors":[],"shard_read_errors":0,"profile":{"query_s":0.1}}',
				{ status: 200 },
			);
		};
		const client = createHttpCatalogReplayClient("http://127.0.0.1:9", {
			startingBalanceUsdc: 1_000,
			fetchFn: fakeFetch,
		});
		const adv = await client.advance(BASE_MS + 5_000, {
			untilNsStr: exactUntilNs,
			includeState: true,
			includeBidDepth2c: false,
			watchAllSubscribed: true,
			checkpointStartNsStr: exactStartNs,
			checkpointStepMs: 500,
			watchFillAccounts: ["arm-0"],
		});
		expect(seenBodies[0]).toBe(
			`{"until_ns":${exactUntilNs},"checkpoint_start_ns":${exactStartNs},"include_state":true,"include_bid_depth_2c":false,"watch_all_subscribed":true,"checkpoint_step_ns":500000000,"watch_fill_accounts":["arm-0"]}`,
		);
		expect(adv.next_boot_start_ns_str).toBe("1766286400000000789");
		const prof = await client.replayProfile?.();
		expect(prof).toEqual({ query_s: 0.1 });
	});

	it("wires opt-in cryptoFairMode (bs_iv & rv_svi_total_var_ensemble) with ABSENT_IS_OLD control and scheduledEndDateIso", async () => {
		const cliParsed = parseArgs([
			"--roots",
			"/tmp/r",
			"--config",
			"poly-maker-intelligent",
			"--crypto-fair-mode",
			"rv_svi_total_var_ensemble",
		]);
		expect(cliParsed.cryptoFairMode).toBe("rv_svi_total_var_ensemble");

		const startMs = Date.parse("2026-12-30T04:00:00Z");
		const endMs = startMs + 5_000;
		const scheduledExpiryIso = "2026-12-31T17:00:00Z";
		const laggedClosedIso = "2026-12-31T20:15:00Z";
		const barMs = 5 * 60_000;
		const klineCount = 48 * 12;
		const klineStart = Math.floor(startMs / barMs) * barMs - klineCount * barMs;
		const btcKlines: BinanceKlineTuple[] = Array.from(
			{ length: klineCount },
			(_, i) => {
				const openMs = klineStart + i * barMs;
				const close = 90_000 + (i % 2 === 0 ? 180 : -180);
				return [openMs, openMs + barMs - 1, close] as const;
			},
		);
		const makeStrikes = (baseIv: number) =>
			[80_000, 84_000, 87_000, 90_000, 93_000, 96_000, 100_000].map(
				(strike) => [
					strike,
					strike < 90_000 ? "P" : "C",
					(baseIv + Math.abs(Math.log(strike / 90_000)) * 60) / 100,
					0.05,
					0.06,
					0.055,
					100,
				],
			);

		const btcMeta: CatalogReplayMeta = {
			startMs,
			endMs,
			externalSignals: {
				[BINANCE_SPOT_STREAM_KEY]: {
					BTCUSDT: [
						{
							atMs: startMs,
							obsTimeMs: startMs,
							payload: {
								bid_price: 89_995,
								ask_price: 90_005,
								bid_qty: 1,
								ask_qty: 1,
								mid_price: 90_000,
							},
						},
					],
				},
				[DERIBIT_OPTIONS_STREAM_KEY]: {
					"BTC:31DEC26": [
						{
							atMs: startMs,
							obsTimeMs: startMs,
							payload: {
								currency: "BTC",
								expiry: "31DEC26",
								expiry_ms: Date.parse("2026-12-31T08:00:00Z"),
								underlying_price: 90_000,
								strikes: makeStrikes(56),
							},
						},
					],
					"BTC:2JAN27": [
						{
							atMs: startMs,
							obsTimeMs: startMs,
							payload: {
								currency: "BTC",
								expiry: "2JAN27",
								expiry_ms: Date.parse("2027-01-02T08:00:00Z"),
								underlying_price: 90_000,
								strikes: makeStrikes(60),
							},
						},
					],
				},
			},
			binanceKlines: { BTCUSDT: btcKlines },
			markets: [
				{
					conditionId: COND,
					eventSlug: "bitcoin-above-on-december-31",
					marketSlug: "bitcoin-above-90000-on-december-31",
					question:
						"Will the price of Bitcoin be above $90,000 on December 31, 2026?",
					sport: "bitcoin", // Mirrors _infer_sport() pitfall — must NOT block crypto parsing.
					marketType: "moneyline",
					gameStartTime: null,
					endDateIso: laggedClosedIso,
					scheduledEndDateIso: scheduledExpiryIso,
					tickSize: 0.01,
					minOrderShares: 5,
					minOrderUsdc: 1,
					winnerTokenId: null,
					tokens: [
						{ tokenId: TOK_A, outcome: "Yes" },
						{ tokenId: TOK_B, outcome: "No" },
					],
					feeRateBps: 0,
					negRisk: false,
					acceptingOrders: true,
				},
			],
		};

		const ctrl = resolveReplayConfig(
			"poly-maker-intelligent,entryPhase=always_open_until_expiry,maxFeedAgeMs=5000",
		);
		const bsArm = resolveReplayConfig(
			"poly-maker-intelligent,entryPhase=always_open_until_expiry,maxFeedAgeMs=5000,cryptoFairMode=bs_iv",
		);
		const ensArm = resolveReplayConfig(
			"poly-maker-intelligent,entryPhase=always_open_until_expiry,maxFeedAgeMs=5000,cryptoFairMode=rv_svi_total_var_ensemble",
		);
		expect(bsArm.hash).toBe(ctrl.hash);
		expect(ensArm.hash).toBe(ctrl.hash);

		let curMs = startMs;
		let seq = 0;
		const placedByArm = new Map<string, number>();
		const fillsByArm = new Map<string, CatalogBatchCommand["op"][]>();
		const ordersByArm = new Map<string, PaperOrderReceipt[]>();
		const pendingFills = new Map<string, PaperOrderReceipt[]>();
		const books = {
			[`${COND}-${TOK_A}.POLYMARKET`]: {
				bid: 0.44,
				ask: 0.46,
				bid_size: 50,
				ask_size: 50,
				epoch: 1,
			},
			[`${COND}-${TOK_B}.POLYMARKET`]: {
				bid: 0.54,
				ask: 0.56,
				bid_size: 50,
				ask_size: 50,
				epoch: 1,
			},
		};
		const fillsCursorByArm = new Map<string, number>();
		const mockClient: CatalogReplayClient = {
			async advance(untilMs) {
				curMs = untilMs;
				const fillsResp: Record<
					string,
					{
						status: number;
						cursor: number;
						events: {
							seq: number;
							order_id: string;
							client_order_id: string;
							token_id: string;
							side: string;
							qty: number;
							notional: number;
							avg_price: number;
							fee_usdc: number;
							maker_rebate_usdc: number;
							liquidity: string;
							ts_event_ns: number;
							status: string;
						}[];
					}
				> = {};
				const openResp: Record<
					string,
					{ status: number; orders: PaperOrderReceipt[] }
				> = {};
				for (const aid of ["arm-0", "arm-1", "arm-2"]) {
					const pf = pendingFills.get(aid) ?? [];
					let cursor = fillsCursorByArm.get(aid) ?? 0;
					const events = pf.map((rec) => {
						cursor += 1;
						const px = rec.fill_price ?? rec.attributes.price ?? 0;
						const qty = rec.total_shares ?? 5;
						return {
							seq: cursor,
							order_id: rec.order_id,
							client_order_id: rec.client_order_id,
							token_id: String(rec.attributes.tokenId ?? TOK_A),
							side: String(rec.attributes.side ?? "BUY"),
							qty,
							notional: qty * px,
							avg_price: px,
							fee_usdc: 0,
							maker_rebate_usdc: 0,
							liquidity: "MAKER",
							ts_event_ns: curMs * 1_000_000,
							status: "filled",
						};
					});
					fillsCursorByArm.set(aid, cursor);
					pendingFills.set(aid, []);
					openResp[aid] = { status: 200, orders: ordersByArm.get(aid) ?? [] };
					fillsResp[aid] = { status: 200, cursor, events };
				}
				return {
					now_ns: curMs * 1_000_000,
					boot_id: "crypto-root",
					paperBootId: "crypto-boot-1",
					exhausted: curMs >= endMs,
					instrument_updates: 2,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					books,
					open_orders: openResp,
					fills: fillsResp,
				};
			},
			async state() {
				return {
					now_ns: curMs * 1_000_000,
					boot_id: "crypto-root",
					paperBootId: "crypto-boot-1",
					exhausted: false,
					subscribed: [],
					books,
				};
			},
			async commandsBatch(cmds) {
				return {
					boot_id: "crypto-root",
					results: cmds.map((c, idx) => {
						if (c.op === "place_maker") {
							seq += 1;
							const aid = c.request.account_id;
							placedByArm.set(aid, (placedByArm.get(aid) ?? 0) + 1);
							const rec: PaperOrderReceipt = {
								order_id: `o-${seq}`,
								client_order_id: c.request.client_order_id,
								status: "filled",
								filled_size_usdc: c.request.limit_price * 5,
								fill_price: c.request.limit_price,
								total_shares: 5,
								submitted_at: new Date(curMs).toISOString(),
								bootId: "crypto-boot-1",
								attributes: {
									tokenId: c.request.token_id,
									price: c.request.limit_price,
									originalSize: 5,
									sizeMatched: 5,
									side: c.request.side ?? "BUY",
								},
							};
							const arr = ordersByArm.get(aid) ?? [];
							arr.push(rec);
							ordersByArm.set(aid, arr);
							const pf = pendingFills.get(aid) ?? [];
							pf.push(rec);
							pendingFills.set(aid, pf);
							const ops = fillsByArm.get(aid) ?? [];
							ops.push("place_maker");
							fillsByArm.set(aid, ops);
							return {
								index: idx,
								op: "place_maker" as const,
								status: 200,
								boot_id: "crypto-root",
								body: rec,
							};
						}
						return {
							index: idx,
							op: c.op,
							status: 404,
							boot_id: "crypto-root",
							detail: "noop",
						};
					}),
				};
			},
			async placeMaker() {
				throw new Error("unused");
			},
			async cancel() {
				return true;
			},
			async orders() {
				return [];
			},
			async history() {
				return [];
			},
			async balance() {
				return { cash: 1_000, free: 1_000, locked: 0, starting_balance: 1_000 };
			},
		};

		const report = await runCatalogReplay(
			mockClient,
			btcMeta,
			[
				{ spec: "ctrl", hash: ctrl.hash, config: ctrl.config },
				{
					spec: "bs_iv",
					hash: bsArm.hash,
					config: bsArm.config,
					cryptoFairMode: bsArm.cryptoFairMode,
				},
				{
					spec: "rv_svi_total_var_ensemble",
					hash: ensArm.hash,
					config: ensArm.config,
					cryptoFairMode: ensArm.cryptoFairMode,
				},
			],
			realPlanner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				placeLatencyMs: 0,
				cancelLatencyMs: 0,
				frameCheckMs: 0,
			},
		);

		expect(report.health.accountFaults).toBe(0);
		expect(placedByArm.get("arm-0") ?? 0).toBe(0);
		expect(report.arms[0]?.result.fills.length).toBe(0);
		expect(placedByArm.get("arm-1") ?? 0).toBeGreaterThan(0);
		expect(report.arms[1]?.result.fills.length).toBeGreaterThan(0);
		expect(placedByArm.get("arm-2") ?? 0).toBeGreaterThan(0);
		expect(report.arms[2]?.result.fills.length).toBeGreaterThan(0);
	});

	it("wires v3 sellStrictTpCapGuard parity (no adverse dump, flat-state cooldown, cumulative cap preservation) vs rawSELL churn", async () => {
		const rawResolved = resolveReplayConfig(
			"poly-maker-intelligent,maxFeedAgeMs=5000,adverseFreezeCents=3,sellUnwindEnabled=true,inventoryCapShares=5,marketCapUsd=60,sizeShares=5",
		);
		const guardResolved = resolveReplayConfig(
			"poly-maker-intelligent,maxFeedAgeMs=5000,adverseFreezeCents=3,sellUnwindEnabled=true,sellStrictTpCapGuard=true,sellMinTpCents=2,postSellCooldownMs=120000,inventoryCapShares=5,marketCapUsd=60,sizeShares=5",
		);
		const guardCooldownResolved = resolveReplayConfig(
			"poly-maker-intelligent,maxFeedAgeMs=5000,adverseFreezeCents=3,sellUnwindEnabled=true,sellStrictTpCapGuard=true,sellMinTpCents=2,postSellCooldownMs=120000,inventoryCapShares=15,marketCapUsd=60,sizeShares=5",
		);

		const openByAcct = new Map<string, PaperOrderReceipt[]>();
		const fillsByAcct = new Map<
			string,
			NonNullable<CatalogAdvanceResponse["fills"]>[string]["events"]
		>();
		const placedWithTs: Array<PlaceMakerRequest & { placedAtMs: number }> = [];
		let curMs = BASE_MS;
		let seq = 0;
		const filledBuyOnce = new Set<string>();
		const filledSellOnce = new Set<string>();

		// Timeline:
		// +5s: pStar=0.50, A 0.48/0.52, B 0.48/0.52 -> all arms place opening BUYs.
		// +10s: fill BUY A (5 @ 0.48) on all arms. pStar drops to 0.41 (adverse_freeze!).
		//       rawSELL places SELL A at 0.42; strict guards withhold SELL (adverse_freeze_hold).
		// +15s: fill rawSELL A (5 @ 0.42). rawSELL is flat with reset cap -> re-enters BUYs!
		// +20s: pStar rebounds to 0.51, A 0.48/0.51, B 0.51/0.52 -> lightLegBestBid(0.51)+basis(0.48)=0.99 > pairSum(0.98) -> strict guards emit TP SELL A >= 0.51.
		// +25s: fill strict guards' TP SELL A (5 @ >=0.51). arm-1 hits cumulative inventory_cap; arm-2 hits flat-state post_sell_cooldown.
		// +30s..+40s: steady books pStar=0.50 -> rawSELL keeps quoting; strict guards stay flat/blocked.
		const bookFor = (tMs: number) => {
			if (tMs === BASE_MS + 10_000 || tMs === BASE_MS + 15_000) {
				return { aBid: 0.4, aAsk: 0.42, bBid: 0.58, bAsk: 0.6 };
			}
			if (tMs === BASE_MS + 20_000 || tMs === BASE_MS + 25_000) {
				return { aBid: 0.48, aAsk: 0.51, bBid: 0.51, bAsk: 0.52 };
			}
			return { aBid: 0.48, aAsk: 0.52, bBid: 0.48, bAsk: 0.52 };
		};

		const client: CatalogReplayClient = {
			async advance(untilMs: number): Promise<CatalogAdvanceResponse> {
				curMs = untilMs;
				if (curMs === BASE_MS + 10_000) {
					for (const acct of ["arm-0", "arm-1", "arm-2"]) {
						if (filledBuyOnce.has(acct)) continue;
						const buyA = (openByAcct.get(acct) ?? []).find(
							(o) =>
								o.attributes.tokenId === TOK_A && o.attributes.side === "BUY",
						);
						if (!buyA) continue;
						filledBuyOnce.add(acct);
						openByAcct.set(
							acct,
							(openByAcct.get(acct) ?? []).filter(
								(o) => o.order_id !== buyA.order_id,
							),
						);
						fillsByAcct.set(acct, [
							{
								seq: 1,
								order_id: buyA.order_id,
								client_order_id: buyA.client_order_id,
								token_id: TOK_A,
								side: "BUY",
								qty: 5,
								notional: 2.4,
								avg_price: 0.48,
								fee_usdc: 0,
								maker_rebate_usdc: 0,
								liquidity: "MAKER",
								ts_event_ns: curMs * 1_000_000,
								status: "filled",
							},
						]);
					}
				}
				if (curMs === BASE_MS + 15_000 && !filledSellOnce.has("arm-0")) {
					const sellA = (openByAcct.get("arm-0") ?? []).find(
						(o) =>
							o.attributes.tokenId === TOK_A && o.attributes.side === "SELL",
					);
					if (sellA) {
						filledSellOnce.add("arm-0");
						const px = Number(sellA.attributes.price);
						openByAcct.set(
							"arm-0",
							(openByAcct.get("arm-0") ?? []).filter(
								(o) => o.order_id !== sellA.order_id,
							),
						);
						fillsByAcct.set("arm-0", [
							{
								seq: 2,
								order_id: sellA.order_id,
								client_order_id: sellA.client_order_id,
								token_id: TOK_A,
								side: "SELL",
								qty: 5,
								notional: 5 * px,
								avg_price: px,
								fee_usdc: 0,
								maker_rebate_usdc: 0,
								liquidity: "MAKER",
								ts_event_ns: curMs * 1_000_000,
								status: "filled",
							},
						]);
					}
				}
				if (curMs === BASE_MS + 25_000) {
					for (const acct of ["arm-1", "arm-2"]) {
						if (filledSellOnce.has(acct)) continue;
						const sellA = (openByAcct.get(acct) ?? []).find(
							(o) =>
								o.attributes.tokenId === TOK_A && o.attributes.side === "SELL",
						);
						if (!sellA) continue;
						filledSellOnce.add(acct);
						const px = Number(sellA.attributes.price);
						openByAcct.set(
							acct,
							(openByAcct.get(acct) ?? []).filter(
								(o) => o.order_id !== sellA.order_id,
							),
						);
						fillsByAcct.set(acct, [
							{
								seq: 3,
								order_id: sellA.order_id,
								client_order_id: sellA.client_order_id,
								token_id: TOK_A,
								side: "SELL",
								qty: 5,
								notional: 5 * px,
								avg_price: px,
								fee_usdc: 0,
								maker_rebate_usdc: 0,
								liquidity: "MAKER",
								ts_event_ns: curMs * 1_000_000,
								status: "filled",
							},
						]);
					}
				}
				const b = bookFor(curMs);
				const ooMap: NonNullable<CatalogAdvanceResponse["open_orders"]> = {};
				const fMap: NonNullable<CatalogAdvanceResponse["fills"]> = {};
				for (const acct of ["arm-0", "arm-1", "arm-2"]) {
					ooMap[acct] = { status: 200, orders: openByAcct.get(acct) ?? [] };
					const evs = fillsByAcct.get(acct) ?? [];
					fMap[acct] = { status: 200, cursor: evs.length, events: evs };
					fillsByAcct.set(acct, []);
				}
				return {
					now_ns: curMs * 1_000_000,
					boot_id: "strict-guard-boot",
					paperBootId: "222222222222",
					exhausted: false,
					instrument_updates: 2,
					book_resets: 0,
					tape_gap_count: 0,
					read_error_count: 0,
					subscribed: [
						`${COND}-${TOK_A}.POLYMARKET`,
						`${COND}-${TOK_B}.POLYMARKET`,
					],
					books: {
						[`${COND}-${TOK_A}.POLYMARKET`]: {
							bid: b.aBid,
							ask: b.aAsk,
							bid_size: 40,
							ask_size: 40,
							epoch: 1,
						},
						[`${COND}-${TOK_B}.POLYMARKET`]: {
							bid: b.bBid,
							ask: b.bAsk,
							bid_size: 40,
							ask_size: 40,
							epoch: 1,
						},
					},
					open_orders: ooMap,
					fills: fMap,
				};
			},
			async state(): Promise<CatalogStateResponse> {
				return {
					now_ns: curMs * 1_000_000,
					boot_id: "strict-guard-boot",
					paperBootId: "222222222222",
					exhausted: false,
					subscribed: [],
					books: {},
				};
			},
			async commandsBatch(
				cmds: readonly CatalogBatchCommand[],
			): Promise<CatalogBatchCommandsResponse> {
				const results: CatalogBatchCommandsResponse["results"][number][] = [];
				for (let i = 0; i < cmds.length; i += 1) {
					const cmd = cmds[i] as CatalogBatchCommand;
					if (cmd.op === "cancel") {
						for (const [acct, list] of openByAcct) {
							openByAcct.set(
								acct,
								list.filter((o) => o.order_id !== cmd.order_id),
							);
						}
						results.push({
							index: i,
							op: "cancel",
							status: 204,
							boot_id: "222222222222",
						});
						continue;
					}
					if (cmd.op !== "place_maker") continue;
					const req = cmd.request;
					placedWithTs.push({ ...req, placedAtMs: curMs });
					seq += 1;
					const rec: PaperOrderReceipt = {
						order_id: `${req.account_id}-${seq}`,
						client_order_id: req.client_order_id,
						status: "open",
						filled_size_usdc: 0,
						submitted_at: new Date(curMs).toISOString(),
						bootId: "222222222222",
						attributes: {
							tokenId: req.token_id,
							price: req.limit_price,
							originalSize: req.size_usdc / req.limit_price,
							sizeMatched: 0,
							side: req.side,
						},
					};
					const list = openByAcct.get(req.account_id) ?? [];
					list.push(rec);
					openByAcct.set(req.account_id, list);
					results.push({
						index: i,
						op: "place_maker",
						status: 200,
						boot_id: "222222222222",
						body: rec,
					});
				}
				return {
					boot_id: "strict-guard-boot",
					paperBootId: "222222222222",
					results,
				};
			},
			async placeMaker() {
				throw new Error("unused");
			},
			async cancel() {
				return true;
			},
			async orders(acct: string) {
				return [...(openByAcct.get(acct) ?? [])];
			},
			async history() {
				return [];
			},
			async balance() {
				return { cash: 1_000, free: 1_000, locked: 0, starting_balance: 1_000 };
			},
		};

		const noopPlanner = {
			gameStateKey: marketMakerGameStateKey,
			plan(): MarketMakerPlan {
				throw new Error("unused for v3 arms");
			},
		};

		const report = await runCatalogReplay(
			client,
			{
				...mkMeta({
					winnerTokenId: TOK_A,
					closed: true,
					endDateIso: "2026-12-29T00:00:00Z",
				}),
				endMs: BASE_MS + 40_000,
				externalSignals: {
					[KALSHI_ORDERBOOK_STREAM_KEY]: {
						[COND]: [
							{
								atMs: BASE_MS + 5_000,
								obsTimeMs: BASE_MS + 4_900,
								payload: { micro_price: 0.5, best_bid: 0.49, best_ask: 0.51 },
							},
							{
								atMs: BASE_MS + 10_000,
								obsTimeMs: BASE_MS + 9_900,
								payload: { micro_price: 0.41, best_bid: 0.4, best_ask: 0.42 },
							},
							{
								atMs: BASE_MS + 15_000,
								obsTimeMs: BASE_MS + 14_900,
								payload: { micro_price: 0.41, best_bid: 0.4, best_ask: 0.42 },
							},
							{
								atMs: BASE_MS + 20_000,
								obsTimeMs: BASE_MS + 19_900,
								payload: { micro_price: 0.51, best_bid: 0.5, best_ask: 0.52 },
							},
							{
								atMs: BASE_MS + 25_000,
								obsTimeMs: BASE_MS + 24_900,
								payload: { micro_price: 0.51, best_bid: 0.5, best_ask: 0.52 },
							},
							{
								atMs: BASE_MS + 30_000,
								obsTimeMs: BASE_MS + 29_900,
								payload: { micro_price: 0.5, best_bid: 0.49, best_ask: 0.51 },
							},
							{
								atMs: BASE_MS + 35_000,
								obsTimeMs: BASE_MS + 34_900,
								payload: { micro_price: 0.5, best_bid: 0.49, best_ask: 0.51 },
							},
							{
								atMs: BASE_MS + 40_000,
								obsTimeMs: BASE_MS + 39_900,
								payload: { micro_price: 0.5, best_bid: 0.49, best_ask: 0.51 },
							},
						],
					},
				},
			},
			[
				{ spec: "raw", config: rawResolved.config, hash: rawResolved.hash },
				{
					spec: "strict_guard",
					config: guardResolved.config,
					hash: guardResolved.hash,
				},
				{
					spec: "strict_guard_cd",
					config: guardCooldownResolved.config,
					hash: guardCooldownResolved.hash,
				},
			],
			noopPlanner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				useBatchedIpc: true,
			},
		);

		expect(report.health.accountFaults).toBe(0);
		const rawSells = placedWithTs.filter(
			(r) => r.account_id === "arm-0" && r.side === "SELL",
		);
		const guardSells = placedWithTs.filter(
			(r) => r.account_id === "arm-1" && r.side === "SELL",
		);
		const cdSells = placedWithTs.filter(
			(r) => r.account_id === "arm-2" && r.side === "SELL",
		);
		// rawSELL dumped at 0.42 (6c below 0.48 basis) and re-entered BUYs after resetting flat.
		expect(rawSells.length).toBeGreaterThanOrEqual(1);
		expect(rawSells[0]?.limit_price).toBeLessThan(0.48);
		const rawRefused = report.arms[0]?.result.refusedByReason ?? {};
		expect(
			Object.keys(rawRefused).some((k) => k.startsWith("quoted_v3_normal")),
		).toBe(true);
		expect(report.arms[0]?.sellFillsCount).toBe(1);
		expect(report.arms[0]?.realizedSellPnlUsdc).toBeLessThan(0);

		// strict guard refused adverse dump, waited for TP >= 0.48 + 0.02 = 0.50, then stayed flat/blocked via cumulative inventory_cap.
		expect(guardSells).toHaveLength(1);
		expect(guardSells[0]?.limit_price).toBeGreaterThanOrEqual(0.5);
		expect(report.arms[1]?.sellFillsCount).toBe(1);
		expect(report.arms[1]?.realizedSellPnlUsdc).toBeGreaterThan(0);
		const guardRefused = report.arms[1]?.result.refusedByReason ?? {};
		expect(guardRefused["inventory_cap:inventory_cap"] ?? 0).toBeGreaterThan(0);

		// strict guard with larger cap hits flat-state post_sell_cooldown after TP SELL fill.
		expect(cdSells).toHaveLength(1);
		expect(cdSells[0]?.limit_price).toBeGreaterThanOrEqual(0.5);
		expect(report.arms[2]?.sellFillsCount).toBe(1);
		const cdRefused = report.arms[2]?.result.refusedByReason ?? {};
		expect(
			cdRefused["post_sell_cooldown:post_sell_cooldown"] ?? 0,
		).toBeGreaterThan(0);

		// rawSELL re-entered BUYs after +15s dump; strict guards placed ZERO BUYs after +25s TP SELL fill.
		const rawBuysAfterDump = placedWithTs.filter(
			(r) =>
				r.account_id === "arm-0" &&
				r.side === "BUY" &&
				r.placedAtMs > BASE_MS + 15_000,
		);
		const guardBuysAfterSell = placedWithTs.filter(
			(r) =>
				r.account_id === "arm-1" &&
				r.side === "BUY" &&
				r.placedAtMs > BASE_MS + 25_000,
		);
		const cdBuysAfterSell = placedWithTs.filter(
			(r) =>
				r.account_id === "arm-2" &&
				r.side === "BUY" &&
				r.placedAtMs > BASE_MS + 25_000,
		);
		expect(rawBuysAfterDump.length).toBeGreaterThan(0);
		expect(guardBuysAfterSell).toHaveLength(0);
		expect(cdBuysAfterSell).toHaveLength(0);
	});

	it("handles stitched seamless continuity, gapped token resets, shard merge, and CLI args (story.5075 Slice 1A)", async () => {
		const COND_B = `0x${"cd".repeat(32)}`;
		const TOK_C = "2001";
		const TOK_D = "2002";
		const twoMarketMeta: CatalogReplayMeta = {
			startMs: BASE_MS,
			endMs: BASE_MS + 15_000,
			markets: [
				mkMeta().markets[0] as CatalogReplayMeta["markets"][0],
				{
					...(mkMeta().markets[0] as CatalogReplayMeta["markets"][0]),
					conditionId: COND_B,
					eventSlug: "second-event-2026-12-20",
					marketSlug: "second-event-2026-12-20",
					tokens: [
						{ tokenId: TOK_C, outcome: "Yes" },
						{ tokenId: TOK_D, outcome: "No" },
					],
				},
			],
		};

		// 1) Seamless stitched run: constant paperBootId, preserved order & lots, 0 bootChanges, no "open orders were dropped" warning.
		const seamlessClient = new FakeCatalogClient({
			onAdvance(ms, self) {
				if (ms >= BASE_MS + 5_000) {
					self.bootId = "root-b";
				}
			},
		});
		seamlessClient.books[`${COND_B}-${TOK_C}.POLYMARKET`] = {
			bid: 0.45,
			ask: 0.47,
			bid_size: 20,
			ask_size: 20,
			epoch: 1,
		};
		seamlessClient.books[`${COND_B}-${TOK_D}.POLYMARKET`] = {
			bid: 0.53,
			ask: 0.55,
			bid_size: 20,
			ask_size: 20,
			epoch: 1,
		};
		const seamlessWithHealth: CatalogReplayClient = {
			advance: (u) => seamlessClient.advance(u),
			state: () => seamlessClient.state(),
			placeMaker: (r) => seamlessClient.placeMaker(r),
			cancel: (a, o) => seamlessClient.cancel(a, o),
			orders: (a) => seamlessClient.orders(a),
			history: (a, l) => seamlessClient.history(a, l),
			balance: (a) => seamlessClient.balance(a),
			async replayHealth() {
				return {
					boot_mode: "stitched",
					boot_change_keys: [],
					boot_handoff_seamless_keys: ["root|1|root-a|root-b"],
					boot_handoff_gapped_keys: [],
					boot_gap_canceled_orders: 0,
					tape_gap_keys: [],
					global_read_errors: [],
					shard_read_errors: 0,
				};
			},
		};
		const singleArm = [{ spec: "R", config: CFG, hash: "h0" }];
		const seamlessPlanner = {
			plan: (
				input: MarketMakerInput,
				_cfg: MarketMakerConfig,
			): MarketMakerPlan => {
				if (input.nowMs === BASE_MS && input.conditionId === COND) {
					return {
						status: "ok",
						cancels: [],
						intents: [
							{
								tokenId: TOK_A,
								outcome: "Bears",
								side: "BUY",
								level: 0,
								limitPrice: 0.45,
								shares: 5,
								sizeUsdc: 2.25,
							},
						],
						refusedByReason: {},
						reason: "quote",
						diagnostics: {
							fairA: 0.46,
							hedgeCapBound: false,
							hedgeLotsUnknown: false,
						},
					} as unknown as MarketMakerPlan;
				}
				return {
					status: "ok",
					cancels: [],
					intents: [],
					refusedByReason: {},
					reason: "idle",
					diagnostics: {
						fairA: 0.46,
						hedgeCapBound: false,
						hedgeLotsUnknown: false,
					},
				} as unknown as MarketMakerPlan;
			},
			gameStateKey: marketMakerGameStateKey,
		};
		const seamlessReport = await runCatalogReplay(
			seamlessWithHealth,
			twoMarketMeta,
			singleArm,
			seamlessPlanner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				bootMode: "stitched",
			},
		);
		expect(seamlessReport.health.bootChanges).toBe(0);
		expect(seamlessReport.health.bootHandoffsSeamless).toBe(1);
		expect(seamlessReport.health.bootHandoffsGapped).toBe(0);
		expect(seamlessReport.health.bootGapCanceledOrders).toBe(0);
		expect(
			seamlessReport.warnings.some((w) =>
				w.includes("open orders were dropped"),
			),
		).toBe(false);
		expect((await seamlessClient.orders("arm-0")).length).toBe(1);

		// 2) Partial gapped stitched run: gapped_iids drops only COND_B's queued pre-gap intent & resets COND_B history while keeping COND.
		const gappedClient = new FakeCatalogClient();
		gappedClient.books[`${COND_B}-${TOK_C}.POLYMARKET`] = {
			bid: 0.45,
			ask: 0.47,
			bid_size: 20,
			ask_size: 20,
			epoch: 1,
		};
		gappedClient.books[`${COND_B}-${TOK_D}.POLYMARKET`] = {
			bid: 0.53,
			ask: 0.55,
			bid_size: 20,
			ask_size: 20,
			epoch: 1,
		};
		let gapSent = false;
		const gappedWithBatch: CatalogReplayClient = {
			supportsCheckpointAdvance: true,
			async advance(untilMs) {
				const base = await gappedClient.advance(untilMs);
				const gapped =
					!gapSent && untilMs > BASE_MS + 10_000
						? [`${COND_B}-${TOK_C}.POLYMARKET`]
						: undefined;
				if (gapped) gapSent = true;
				return {
					...base,
					subscribed: Object.keys(gappedClient.books),
					books: { ...gappedClient.books },
					...(gapped ? { gapped_iids: gapped } : {}),
				};
			},
			state: () => gappedClient.state(),
			placeMaker: (r) => gappedClient.placeMaker(r),
			cancel: (a, o) => gappedClient.cancel(a, o),
			orders: (a) => gappedClient.orders(a),
			history: (a, l) => gappedClient.history(a, l),
			balance: (a) => gappedClient.balance(a),
			async replayHealth() {
				return {
					boot_mode: "stitched",
					boot_change_keys: ["root|1|root-a|root-b"],
					boot_handoff_seamless_keys: [],
					boot_handoff_gapped_keys: ["root|1|root-a|root-b"],
					boot_gap_canceled_orders: 1,
					tape_gap_keys: ["root-b|1|boot_gap"],
					global_read_errors: [],
					shard_read_errors: 0,
				};
			},
		};
		const gapPlanner = {
			plan: (
				input: MarketMakerInput,
				_cfg: MarketMakerConfig,
			): MarketMakerPlan => {
				if (input.nowMs === BASE_MS + 10_000) {
					return {
						status: "ok",
						cancels: [],
						intents: [
							{
								tokenId: input.tokens[0].tokenId,
								outcome: input.tokens[0].outcome,
								side: "BUY",
								level: 0,
								limitPrice: 0.45,
								shares: 5,
								sizeUsdc: 2.25,
							},
						],
						refusedByReason: {},
						reason: "quote",
						diagnostics: {
							fairA: 0.46,
							hedgeCapBound: false,
							hedgeLotsUnknown: false,
						},
					} as unknown as MarketMakerPlan;
				}
				return {
					status: "ok",
					cancels: [],
					intents: [],
					refusedByReason: {},
					reason: "idle",
					diagnostics: {
						fairA: 0.46,
						hedgeCapBound: false,
						hedgeLotsUnknown: false,
					},
				} as unknown as MarketMakerPlan;
			},
			gameStateKey: marketMakerGameStateKey,
		};
		const gappedReport = await runCatalogReplay(
			gappedWithBatch,
			twoMarketMeta,
			singleArm,
			gapPlanner,
			{
				cycleMs: 5_000,
				startingBalanceUsdc: 1_000,
				markoutsMs: [60_000],
				placeLatencyMs: 200,
				cancelLatencyMs: 0,
				frameCheckMs: 0,
				bootMode: "stitched",
			},
		);
		expect(gappedReport.health.bootChanges).toBe(1);
		expect(gappedReport.health.bootHandoffsGapped).toBe(1);
		expect(gappedReport.health.bootGapCanceledOrders).toBe(1);
		// Pre-gap intent on COND (TOK_A) still sent; pre-gap intent on gapped COND_B (TOK_C) was aborted.
		expect(gappedClient.placed.some((p) => p.token_id === TOK_A)).toBe(true);
		expect(gappedClient.placed.some((p) => p.token_id === TOK_C)).toBe(false);
		expect(
			gappedReport.warnings.some((w) => w.includes("catalog stitched replay")),
		).toBe(true);
		expect(
			gappedReport.warnings.some((w) => w.includes("open orders were dropped")),
		).toBe(false);

		// 3) mergeCatalogReplayReports dedupes seamless/gapped keys (gapped wins on conflict) and sums canceled orders.
		const mkShard = (
			condId: string,
			eventSlug: string,
			seamlessKeys: string[],
			gappedKeys: string[],
			canceledOrders: number,
		): CatalogReplayReport => ({
			banner: REPLAY_CHOOSES_NEVER_JUDGES,
			startMs: BASE_MS,
			endMs: BASE_MS + 10_000,
			cycles: 2,
			warnings: [],
			health: {
				bootChanges: gappedKeys.length,
				tapeGaps: 0,
				feedGapUnknownEvents: 0,
				readErrors: 0,
				instrumentUpdates: 0,
				bookResets: 0,
				stateLostEvents: 0,
				accountFaults: 0,
				placeRefused: 0,
				bootHandoffsSeamless: seamlessKeys.length,
				bootHandoffsGapped: gappedKeys.length,
				bootGapCanceledOrders: canceledOrders,
				placeRefusedByReason: {},
				historyTruncated: false,
			},
			healthDetails: {
				bootMode: "stitched",
				bootChangeKeys: gappedKeys,
				bootHandoffSeamlessKeys: seamlessKeys,
				bootHandoffGappedKeys: gappedKeys,
				bootGapCanceledOrders: canceledOrders,
				tapeGapKeys: [],
				globalReadErrors: [],
				shardReadErrors: 0,
			},
			arms: [
				{
					accountId: "arm-0",
					spec: "R",
					hash: "h0",
					result: {
						fills: [],
						markets: [
							{
								conditionId: condId,
								eventSlug,
								slug: eventSlug,
								sport: null,
								marketType: null,
								negRisk: false,
								volumeUsd: null,
								liquidityUsd: null,
								fills: 0,
								costUsdc: 0,
								valueUsdc: 0,
								netUsdc: 0,
								settled: true,
								winnerTokenId: null,
								feesUsdc: 0,
								makerRebateUsdc: 0,
								markout60sMeanCents: null,
								markout300sMeanCents: null,
								held: [],
							},
						],
						cycles: 2,
						refusedByReason: {},
						postOnlyRejects: 0,
						endMs: BASE_MS + 10_000,
						plans: 0,
						hedgeCapBound: 0,
						hedgeLotsUnknown: 0,
					},
					feesUsdc: 0,
					makerRebateUsdc: 0,
					finalBalance: {
						cash: 500,
						free: 500,
						locked: 0,
						starting_balance: 500,
					},
					unpricedMarkets: [],
					eventNets: [
						{ eventSlug, net: 0, settledMarkets: 1, markets: 1, fills: 0 },
					],
				},
			],
		});
		const merged = mergeCatalogReplayReports(
			[
				mkShard(COND, "ev-1", ["root|1|a|b", "root|2|b|c"], [], 0),
				mkShard(COND_B, "ev-2", ["root|1|a|b"], ["root|2|b|c"], 3),
			],
			{ startingBalanceUsdc: 1_000, meta: twoMarketMeta },
		);
		expect(merged.health.bootChanges).toBe(1);
		expect(merged.health.bootHandoffsSeamless).toBe(1);
		expect(merged.health.bootHandoffsGapped).toBe(1);
		expect(merged.health.bootGapCanceledOrders).toBe(3);

		// 4) parseArgs validates --boot-mode and --skipped-over-budget-roots (rejects "stitch" and negative ints).
		expect(parseArgs(["--boot-mode", "stitched"]).bootMode).toBe("stitched");
		expect(parseArgs([]).bootMode).toBe("reset");
		expect(() => parseArgs(["--boot-mode", "stitch"])).toThrow(
			/invalid catalog boot mode/,
		);
		expect(
			parseArgs(["--skipped-over-budget-roots", "3"]).skippedOverBudgetRoots,
		).toBe(3);
		expect(() => parseArgs(["--skipped-over-budget-roots", "-1"])).toThrow(
			/non-negative integer/,
		);
	});

	it("recomputes per-arm quantMetrics and run-level cscvPbo post-shard-merge and serializes both", () => {
		const mkEventArm = (
			accountId: string,
			spec: string,
			hash: string,
			events: readonly {
				slug: string;
				net: number;
				cost: number;
				endMs: number;
			}[],
			completeFill: boolean,
		) => ({
			accountId,
			spec,
			hash,
			result: {
				fills: events.map((ev, idx) => ({
					t: BASE_MS + idx * 1_000,
					conditionId: `0x${ev.slug}`,
					tokenId: `tok-yes-${ev.slug}`,
					price: 0.49,
					shares: 10,
					queueAheadAtPlacement: 0,
					markoutCents: [2, null],
					side: "BUY" as const,
					midAtDecision: completeFill ? 0.5 : null,
					midAt60s: 0.51,
					feePerShare: 0.002,
				})),
				markets: events.map((ev) => ({
					conditionId: `0x${ev.slug}`,
					eventSlug: ev.slug,
					slug: ev.slug,
					sport: null,
					marketType: null,
					negRisk: false,
					volumeUsd: null,
					liquidityUsd: null,
					fills: 1,
					costUsdc: ev.cost,
					valueUsdc: ev.cost + ev.net,
					netUsdc: ev.net,
					settled: true,
					winnerTokenId: `tok-yes-${ev.slug}`,
					feesUsdc: 0.02,
					makerRebateUsdc: 0,
					markout60sMeanCents: 2,
					markout300sMeanCents: null,
					held: [],
				})),
				cycles: 2,
				refusedByReason: {},
				postOnlyRejects: 0,
				endMs: BASE_MS + 100_000,
				plans: 0,
				hedgeCapBound: 0,
				hedgeLotsUnknown: 0,
			},
			feesUsdc: 0.02 * events.length,
			makerRebateUsdc: 0,
			finalBalance: { cash: 500, free: 500, locked: 0, starting_balance: 500 },
			unpricedMarkets: [],
			eventNets: events.map((ev) => ({
				eventSlug: ev.slug,
				net: ev.net,
				settledMarkets: 1,
				markets: 1,
				fills: 1,
				costUsdc: ev.cost,
				endedAtMs: ev.endMs,
			})),
		});
		const mkShard = (
			arm0Evs: readonly {
				slug: string;
				net: number;
				cost: number;
				endMs: number;
			}[],
			arm1Evs: readonly {
				slug: string;
				net: number;
				cost: number;
				endMs: number;
			}[],
		) => ({
			banner:
				"A replay may choose an experiment; it never judges a preset." as const,
			startMs: BASE_MS,
			endMs: BASE_MS + 100_000,
			cycles: 2,
			warnings: [],
			health: {
				bootChanges: 0,
				tapeGaps: 0,
				feedGapUnknownEvents: 0,
				readErrors: 0,
				instrumentUpdates: 0,
				bookResets: 0,
				stateLostEvents: 0,
				accountFaults: 0,
				placeRefused: 0,
				placeRefusedByReason: {},
				historyTruncated: false,
			},
			arms: [
				mkEventArm("arm-0", "R", "h0", arm0Evs, true),
				mkEventArm("arm-1", "C", "h1", arm1Evs, false),
			],
		});
		const evs0 = Array.from({ length: 8 }, (_, i) => ({
			slug: `ev-${i}`,
			net: i % 3 === 0 ? -1 : 2,
			cost: 10,
			endMs: BASE_MS + (8 - i) * 10_000,
		}));
		const evs1 = evs0.map((e) => ({ ...e, net: e.net - 3 }));
		const merged = mergeCatalogReplayReports(
			[
				mkShard(evs0.slice(0, 4), evs1.slice(0, 4)),
				mkShard(evs0.slice(4), evs1.slice(4)),
			],
			{ startingBalanceUsdc: 1_000 },
		);
		expect(merged.cscvPbo).toMatchObject({
			pbo: 0,
			nBlocks: 8,
			nCombos: 70,
			nStrategies: 2,
		});
		expect(merged.arms[0]?.quantMetrics?.eventCount).toBe(8);
		expect(merged.arms[0]?.quantMetrics?.orderUsed).toBe("settled_at_ms");
		expect(merged.arms[0]?.quantMetrics?.quarterKellyFraction).not.toBeNull();
		expect(merged.arms[0]?.quantMetrics?.fiveTermMarkoutCents?.n).toBe(8);
		expect(
			merged.arms[0]?.quantMetrics?.fiveTermMarkoutCents?.maxIdentityErrorCents,
		).toBeLessThanOrEqual(1e-7);
		// Missing book midAtDecision on arm-1 fails closed to null (never fairAtPlacement).
		expect(merged.arms[1]?.quantMetrics?.fiveTermMarkoutCents).toBeNull();

		const wire = buildCatalogReplayJson(merged, {
			queueMode: "queue_position",
			cycleMs: 5_000,
			startingBalanceUsdc: 1_000,
		});
		expect(wire.cscvPbo?.nCombos).toBe(70);
		expect(wire.arms[0]?.quantMetrics?.eventCount).toBe(8);
		expect(wire.arms[1]?.quantMetrics?.fiveTermMarkoutCents).toBeNull();
	});
});
