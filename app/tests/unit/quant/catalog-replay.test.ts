// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
// Fixtures are hand-built client responses: they prove orchestration,
// multi-arm isolation, boot-reset handling, and stats arithmetic only.
// Links: https://poly.cognidao.org/work/items/task.1791071267
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type CatalogAdvanceResponse,
	CatalogHttpError,
	type CatalogReplayClient,
	type CatalogReplayMeta,
	type CatalogStateResponse,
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
	type MarketMakerConfig,
	type MarketMakerInput,
	type MarketMakerPlan,
	marketMakerGameStateKey,
	planTwoSidedQuotes,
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
			5 * (1 - 0.45),
			9,
		);
		expect(report.arms[1]?.result.markets[0]?.netUsdc).toBeCloseTo(
			5 * (1 - 0.45),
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
		expect(d.mean).toBeCloseTo(0, 9);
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

	it("ceils sub-millisecond initial now_ns so advance() never steps backwards", async () => {
		const seenTargets: number[] = [];
		const client = new FakeCatalogClient();
		const origState = client.state.bind(client);
		const origAdvance = client.advance.bind(client);
		client.state = async () => ({
			...(await origState()),
			now_ns: BASE_MS * 1_000_000 + 80_999,
		});
		client.advance = async (untilMs: number) => {
			seenTargets.push(untilMs);
			return origAdvance(untilMs);
		};
		await runCatalogReplay(
			client,
			mkMeta(),
			[{ spec: "R", config: { ...CFG, sizeShares: 5 }, hash: "h0" }],
			stubPlannerFor(() => 0.45),
			{ cycleMs: 5_000, startingBalanceUsdc: 1_000, markoutsMs: [60_000] },
		);
		expect(seenTargets[0]).toBe(BASE_MS + 1);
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
		expect(src).not.toContain("writeFileSync");
	});
});
