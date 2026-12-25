// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// Fixtures are hand-built client responses: they prove orchestration,
// multi-arm isolation, boot-reset handling, and stats arithmetic only.
// Links: https://poly.cognidao.org/work/items/task.1791071267
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	buildCatalogReplayJson,
	parseArgs,
	sanitizeJsonValue,
	writeCatalogReplayJsonAtomic,
} from "../../../../scripts/quant/catalog-replay";
import {
	type CatalogAdvanceResponse,
	CatalogHttpError,
	type CatalogReplayClient,
	type CatalogReplayMeta,
	type CatalogReplayReport,
	type CatalogStateResponse,
	createHttpCatalogReplayClient,
	type PaperBalanceResponse,
	type PaperHistoryRow,
	type PaperOrderReceipt,
	type PlaceMakerRequest,
	REPLAY_CHOOSES_NEVER_JUDGES,
	runCatalogReplay,
} from "../../../../scripts/quant/catalog-replay-lib";
import {
	pairedDifference,
	pairingLine,
} from "../../../../scripts/quant/planner-replay-lib";
import {
	RN1_V2_AT_BB_REFERENCE_CONFIG,
	RN1_V2_REFERENCE_CONFIG,
	resolveReplayConfig,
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
});
