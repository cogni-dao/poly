// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.wallet-rewards@1`: public Data API v2 `GET /v2/activity?type=REWARD`
 * unit tests using recorded RN1 payload shape (`234.9016` + `154.7829`). No network.
 */
import type { CalculatorContext } from "@cogni-dao/metrics";
import type { Sql } from "postgres";
import { describe, expect, it, vi } from "vitest";
import { createGoalMetrics } from "@/bootstrap/capabilities/goal-metrics";
import {
	createWalletRewardsCalculator,
	WALLET_REWARDS_BUDGET,
	WalletRewardsParamsSchema,
} from "@/bootstrap/capabilities/wallet-rewards-calculator";

vi.mock("@/shared/config", () => ({ getNodeId: () => "test-node" }));

const WALLET = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
const EMPTY_WALLET = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296";

const iso = (sec: number) => new Date(sec * 1000).toISOString();
const json = (body: unknown) =>
	new Response(JSON.stringify(body), { status: 200 });

function rewardRow(overrides: Record<string, unknown> = {}) {
	return {
		proxy_wallet: WALLET,
		timestamp: 1_798_243_207,
		condition_id: "",
		type: "REWARD",
		size: 234.9016,
		usdc_size: 234.9016,
		transaction_hash:
			"0x75a30f6b4411da8b09aeda66952d01e2c76eccb102237a5d630e4d51f3118576",
		price: 0,
		token_id: "",
		side: "",
		outcome_index: 999,
		...overrides,
	};
}

function ctxFor(
	startSec: number,
	endSec: number,
	budget = WALLET_REWARDS_BUDGET,
): CalculatorContext {
	return {
		window: { start: iso(startSec), end: iso(endSec) },
		signal: new AbortController().signal,
		budget,
		read: (source) => source(new AbortController().signal, budget),
	};
}

const params = (wallet = WALLET, days = 7) => ({
	wallet,
	days,
	output: "rewards_usdc" as const,
});

describe("poly.wallet-rewards@1 compute", () => {
	it("sums absolute REWARD payouts across days with cursor-only query params", async () => {
		const urls: string[] = [];
		const fn = vi.fn(async (input: RequestInfo | URL) => {
			urls.push(String(input));
			return json({
				data: [
					rewardRow(),
					rewardRow({
						timestamp: 1_798_156_808,
						size: 154.7829,
						usdc_size: 154.7829,
						transaction_hash:
							"0x7d22c1bfef5e77a8a114f8754f171abe6df7a90fb867b3db32e6a673e2dc2996",
					}),
				],
				pagination: {
					limit: 500,
					offset: 0,
					has_more: false,
					next_cursor: null,
				},
			});
		});

		const start = 1_798_100_000;
		const end = 1_798_300_000;
		const sample = await createWalletRewardsCalculator({
			fetch: fn as unknown as typeof fetch,
		}).compute(params(), ctxFor(start, end));

		expect(sample).toMatchObject({
			value: 389.6845,
			unit: "usdc",
			complete: true,
		});
		expect(sample.sourceWatermarks).toEqual([
			{ source: "polymarket.data-api.v2", asOf: iso(end) },
		]);
		expect(sample.evidenceRefs).toEqual([
			`polymarket:v2:activity:REWARD:${WALLET}:${iso(start)}..${iso(end)}`,
			"payouts=2",
			"days_paid=2",
			"scanned=2",
			"tx=0x75a30f6b4411:234.9016",
			"tx=0x7d22c1bfef5e:154.7829",
		]);
		expect(urls).toHaveLength(1);
		const parsedUrl = new URL(urls[0] ?? "");
		expect(parsedUrl.pathname).toBe("/v2/activity");
		expect(parsedUrl.searchParams.get("user")).toBe(WALLET);
		expect(parsedUrl.searchParams.get("type")).toBe("REWARD");
		expect(parsedUrl.searchParams.get("limit")).toBe("500");
		expect(parsedUrl.searchParams.has("offset")).toBe(false);
		expect(parsedUrl.searchParams.get("start")).toBe(String(start));
		expect(parsedUrl.searchParams.get("end")).toBe(String(end));
	});

	it("returns exact 0 usdc on validated empty data with has_more=false and next_cursor=null", async () => {
		const fn = vi.fn(async () =>
			json({
				data: [],
				pagination: {
					limit: 500,
					offset: 0,
					has_more: false,
					next_cursor: null,
				},
			}),
		);
		const start = 1_798_100_000;
		const end = 1_798_300_000;
		const sample = await createWalletRewardsCalculator({
			fetch: fn as unknown as typeof fetch,
		}).compute(params(EMPTY_WALLET), ctxFor(start, end));

		expect(sample).toMatchObject({
			value: 0,
			unit: "usdc",
			complete: true,
		});
		expect(sample.evidenceRefs).toContain("payouts=0");
	});

	it("applies half-open [startSec, endSec) filtering and preserves distinct same-page records", async () => {
		const start = 1_798_200_000;
		const end = 1_798_300_000;
		const fn = vi.fn(async () =>
			json({
				data: [
					rewardRow({ timestamp: start - 1, usdc_size: 99 }), // excluded (< start)
					rewardRow({
						timestamp: start,
						usdc_size: 2.5,
						transaction_hash: "0xaa",
					}),
					rewardRow({
						timestamp: start,
						usdc_size: 2.5,
						transaction_hash: "0xaa",
						log_index: 2,
					}), // distinct record same tx/ts/amount
					rewardRow({ timestamp: end, usdc_size: 77 }), // excluded (=== end)
				],
				pagination: {
					limit: 500,
					offset: 0,
					has_more: false,
					next_cursor: null,
				},
			}),
		);

		const sample = await createWalletRewardsCalculator({
			fetch: fn as unknown as typeof fetch,
		}).compute(params(), ctxFor(start, end));

		expect(sample.complete).toBe(true);
		expect(sample.value).toBe(5);
		expect(sample.evidenceRefs).toContain("payouts=2");
		expect(sample.evidenceRefs).toContain("scanned=4");
	});

	it("paginates with cursor and returns rounded sum across multiple pages", async () => {
		const seenCursors: Array<string | null> = [];
		const fn = vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input));
			const cur = url.searchParams.get("cursor");
			seenCursors.push(cur);
			if (cur === null) {
				return json({
					data: [rewardRow({ timestamp: 1_798_243_207, usdc_size: 1.111111 })],
					pagination: {
						limit: 500,
						offset: 0,
						has_more: true,
						next_cursor: "cur-2",
					},
				});
			}
			return json({
				data: [
					rewardRow({
						timestamp: 1_798_156_808,
						usdc_size: 2.222222,
						transaction_hash: "0xbbbb",
					}),
				],
				pagination: {
					limit: 500,
					offset: 0,
					has_more: false,
					next_cursor: null,
				},
			});
		});

		const sample = await createWalletRewardsCalculator({
			fetch: fn as unknown as typeof fetch,
		}).compute(params(), ctxFor(1_798_100_000, 1_798_300_000));

		expect(seenCursors).toEqual([null, "cur-2"]);
		expect(sample.complete).toBe(true);
		expect(sample.value).toBe(3.333333);
	});

	it("fails closed with incomplete_or_invalid_source when maxSourceCalls or maxRows is exceeded", async () => {
		let idx = 0;
		const fn = vi.fn(async () => {
			idx += 1;
			return json({
				data: [
					rewardRow({
						timestamp: 1_798_243_207,
						transaction_hash: `0xpage${idx}`,
					}),
				],
				pagination: {
					limit: 500,
					offset: 0,
					has_more: true,
					next_cursor: `cur-${idx + 1}`,
				},
			});
		});

		const sample = await createWalletRewardsCalculator({
			fetch: fn as unknown as typeof fetch,
		}).compute(
			params(),
			ctxFor(1_798_100_000, 1_798_300_000, {
				...WALLET_REWARDS_BUDGET,
				maxSourceCalls: 2,
			}),
		);
		expect(sample.complete).toBe(false);
		expect(sample.reason).toBe("incomplete_or_invalid_source");

		const rowBudgetSample = await createWalletRewardsCalculator({
			fetch: vi.fn(async () =>
				json({
					data: [
						rewardRow({ transaction_hash: "0x1" }),
						rewardRow({ transaction_hash: "0x2" }),
					],
					pagination: {
						limit: 500,
						offset: 0,
						has_more: false,
						next_cursor: null,
					},
				}),
			) as unknown as typeof fetch,
		}).compute(
			params(),
			ctxFor(1_798_100_000, 1_798_300_000, {
				...WALLET_REWARDS_BUDGET,
				maxRows: 1,
			}),
		);
		expect(rowBudgetSample.complete).toBe(false);
		expect(rowBudgetSample.reason).toBe("incomplete_or_invalid_source");
	});

	it("throws on wallet mismatch, non-REWARD type, cursor cycle, overlapping pages, or HTTP 503", async () => {
		const wrongWallet = vi.fn(async () =>
			json({
				data: [rewardRow({ proxy_wallet: EMPTY_WALLET })],
				pagination: {
					limit: 500,
					offset: 0,
					has_more: false,
					next_cursor: null,
				},
			}),
		);
		await expect(
			createWalletRewardsCalculator({
				fetch: wrongWallet as unknown as typeof fetch,
			}).compute(params(), ctxFor(1_798_100_000, 1_798_300_000)),
		).rejects.toThrow(/wallet_mismatch/);

		const wrongType = vi.fn(async () =>
			json({
				data: [rewardRow({ type: "MAKER_REBATE" })],
				pagination: {
					limit: 500,
					offset: 0,
					has_more: false,
					next_cursor: null,
				},
			}),
		);
		await expect(
			createWalletRewardsCalculator({
				fetch: wrongType as unknown as typeof fetch,
			}).compute(params(), ctxFor(1_798_100_000, 1_798_300_000)),
		).rejects.toThrow(/unexpected_type/);

		const cursorCycle = vi.fn(async () =>
			json({
				data: [rewardRow()],
				pagination: {
					limit: 500,
					offset: 0,
					has_more: true,
					next_cursor: "loop",
				},
			}),
		);
		await expect(
			createWalletRewardsCalculator({
				fetch: cursorCycle as unknown as typeof fetch,
			}).compute(params(), ctxFor(1_798_100_000, 1_798_300_000)),
		).rejects.toThrow(/cursor_cycle|overlapping_pages/);

		let page = 0;
		const overlap = vi.fn(async () => {
			page += 1;
			return json({
				data: [rewardRow()],
				pagination: {
					limit: 500,
					offset: 0,
					has_more: page === 1,
					next_cursor: page === 1 ? "p2" : null,
				},
			});
		});
		await expect(
			createWalletRewardsCalculator({
				fetch: overlap as unknown as typeof fetch,
			}).compute(params(), ctxFor(1_798_100_000, 1_798_300_000)),
		).rejects.toThrow(/overlapping_pages/);

		const down = vi.fn(async () => new Response("busy", { status: 503 }));
		await expect(
			createWalletRewardsCalculator({
				fetch: down as unknown as typeof fetch,
			}).compute(params(), ctxFor(1_798_100_000, 1_798_300_000)),
		).rejects.toThrow(/503/);
	});

	it("floors fractional start and ceils fractional end for integer upstream query params", async () => {
		let seenUrl = "";
		const fn = vi.fn(async (input: RequestInfo | URL) => {
			seenUrl = String(input);
			return json({
				data: [],
				pagination: {
					limit: 500,
					offset: 0,
					has_more: false,
					next_cursor: null,
				},
			});
		});
		await createWalletRewardsCalculator({
			fetch: fn as unknown as typeof fetch,
		}).compute(params(), ctxFor(1_798_100_000.4, 1_798_300_000.2));

		const parsed = new URL(seenUrl);
		expect(parsed.searchParams.get("start")).toBe("1798100000");
		expect(parsed.searchParams.get("end")).toBe("1798300001");
	});
});

describe("poly.wallet-rewards@1 contract", () => {
	it("validates strict params schema", () => {
		expect(WalletRewardsParamsSchema.safeParse(params()).success).toBe(true);
		for (const bad of [
			{ ...params(), wallet: WALLET.toUpperCase().replace("0X", "0x") },
			{ ...params(), wallet: "0x123" },
			{ ...params(), days: 0 },
			{ ...params(), days: 91 },
			{ ...params(), days: 1.5 },
			{ ...params(), output: "net_pnl" },
			{ ...params(), extra: true },
		]) {
			expect(WalletRewardsParamsSchema.safeParse(bad).success).toBe(false);
		}
	});

	it("registers through createGoalMetrics with bounded budget and usdc unit", () => {
		const empty = Object.assign(async () => [], {
			unsafe: async () => [],
		}) as unknown as Sql;
		const service = createGoalMetrics({
			knowledgeSql: empty,
			observationsSql: empty,
			environment: "test",
			log: () => undefined,
		});
		const calc = service.registry.get("poly.wallet-rewards@1");
		expect(calc.unit).toBe("usdc");
		expect(calc.unitFor?.(params())).toBe("usdc");
		expect(calc.windowSeconds?.(params(WALLET, 7))).toBe(7 * 86_400);
		expect(WALLET_REWARDS_BUDGET.timeoutMs).toBeLessThanOrEqual(10_000);
		expect(WALLET_REWARDS_BUDGET.maxSourceCalls).toBe(4);
	});
});
