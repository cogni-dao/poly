// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";
import { getActiveMarketTraceForAccount } from "@/features/wallet-analysis/server/active-market-trace-read";

const ACCOUNT_ID = "2aa53f4c-65bd-40af-8b53-b41722e39d4f";
const CONDITION_ID = `0x${"ab".repeat(32)}`;
const TOKEN_A = "2001";
const TOKEN_B = "2002";

const dialect = new PgDialect();

function makeMockTx(
	handler: (sqlText: string, callIndex: number) => unknown[],
) {
	const seen: string[] = [];
	let idx = 0;
	const tx = {
		execute: async (query: unknown) => {
			const rendered = dialect.sqlToQuery(query as never).sql;
			seen.push(rendered);
			return handler(rendered, idx++);
		},
	} as unknown as AgentGrantTransaction;
	return { tx, seen };
}

describe("getActiveMarketTraceForAccount", () => {
	it("returns null when no active wallet exists and mode is omitted", async () => {
		const { tx, seen } = makeMockTx((q) => {
			if (q.includes("clock_timestamp")) {
				return [{ captured_at: "2026-12-26T06:00:00.000Z" }];
			}
			if (q.includes("poly_wallet_connections")) return [];
			return [];
		});

		const result = await getActiveMarketTraceForAccount(
			tx,
			ACCOUNT_ID,
			{ condition_id: CONDITION_ID },
			"production",
		);
		expect(result).toBeNull();
		expect(seen.some((q) => q.includes("poly_market_metadata"))).toBe(false);
		expect(seen.some((q) => q.includes("poly_market_price_history"))).toBe(
			false,
		);
	});

	it("fails closed before reading public metadata or prices when account has zero association", async () => {
		const { tx, seen } = makeMockTx((q) => {
			if (q.includes("clock_timestamp")) {
				return [{ captured_at: "2026-12-26T06:00:00.000Z" }];
			}
			if (q.includes("poly_wallet_connections")) {
				return [
					{
						kind: "privy_live",
						address: `0x${"11".repeat(20)}`,
						funder_address: null,
					},
				];
			}
			return [];
		});

		const result = await getActiveMarketTraceForAccount(
			tx,
			ACCOUNT_ID,
			{ condition_id: CONDITION_ID },
			"production",
		);
		expect(result).toBeNull();
		expect(seen.some((q) => q.includes("poly_market_metadata"))).toBe(false);
		expect(seen.some((q) => q.includes("poly_market_price_history"))).toBe(
			false,
		);
	});

	it("keeps trace_digest and image.sha256 byte-identical across advancing clock_timestamp and uses mixed fill source + 1d fallback", async () => {
		const runWithClock = (iso: string) =>
			makeMockTx((q) => {
				if (q.includes("clock_timestamp")) return [{ captured_at: iso }];
				if (q.includes("poly_wallet_connections")) {
					return [
						{
							kind: "privy_live",
							address: `0x${"11".repeat(20)}`,
							funder_address: `0x${"22".repeat(20)}`,
						},
					];
				}
				if (
					q.includes("FROM poly_copy_trade_fills") &&
					q.includes("target_id, fill_id")
				) {
					if (q.includes("NOT COALESCE")) {
						// Query 2b resting orders
						return [
							{
								target_id: "t1",
								fill_id: "f-rest",
								client_order_id: "c-rest",
								order_id: "ord-rest",
								status: "open",
								position_lifecycle: "open",
								observed_at: "2026-12-26T05:55:00.000Z",
								created_at: "2026-12-26T05:55:00.000Z",
								price: null,
								shares: null,
								fees_usdc: null,
								algorithm_id: "poly.market-maker.two-sided",
								algorithm_version_id: `sha256:${"a".repeat(64)}`,
								config_hash: `sha256:${"b".repeat(64)}`,
								token_id: TOKEN_B,
								side: "BUY",
								outcome: "Team B",
								limit_price: "0.39",
								size_usdc: "1.95",
								filled_size_usdc: "0",
								venue_fill_role: null,
							},
						];
					}
					// Query 2a fills (2 orders: one covered by poly_order_trades, one fallback)
					return [
						{
							target_id: "t1",
							fill_id: "f-1",
							client_order_id: "c-1",
							order_id: "ord-1",
							status: "filled",
							position_lifecycle: "open",
							observed_at: "2026-12-26T05:30:00.000Z",
							created_at: "2026-12-26T05:30:00.000Z",
							price: "0.52",
							shares: "5",
							fees_usdc: "0",
							algorithm_id: "poly.market-maker.two-sided",
							algorithm_version_id: `sha256:${"a".repeat(64)}`,
							config_hash: `sha256:${"b".repeat(64)}`,
							token_id: TOKEN_A,
							side: "BUY",
							outcome: "Team A",
							limit_price: "0.52",
							size_usdc: "2.60",
							filled_size_usdc: "2.60",
							venue_fill_role: "maker",
						},
						{
							target_id: "t1",
							fill_id: "f-2",
							client_order_id: "c-2",
							order_id: "ord-2",
							status: "filled",
							position_lifecycle: "open",
							observed_at: "2026-12-26T05:40:00.000Z",
							created_at: "2026-12-26T05:40:00.000Z",
							price: "0.42",
							shares: "2",
							fees_usdc: "0",
							algorithm_id: "poly.market-maker.two-sided",
							algorithm_version_id: `sha256:${"a".repeat(64)}`,
							config_hash: `sha256:${"b".repeat(64)}`,
							token_id: TOKEN_B,
							side: "BUY",
							outcome: "Team B",
							limit_price: "0.42",
							size_usdc: "0.84",
							filled_size_usdc: "0.84",
							venue_fill_role: "maker",
						},
					];
				}
				if (q.includes("FROM poly_order_trades")) {
					return [
						{
							venue_trade_id: "vt-1",
							order_id: "ord-1",
							condition_id: CONDITION_ID,
							token_id: TOKEN_A,
							side: "BUY",
							price: "0.52",
							shares: "5",
							fee_usdc: "0",
							venue_fill_role: "maker",
							match_time: "2026-12-26T05:30:05.000Z",
							algorithm_id: "poly.market-maker.two-sided",
							config_hash: `sha256:${"b".repeat(64)}`,
						},
					];
				}
				if (q.includes("FROM poly_copy_trade_decisions")) {
					return [
						{
							decided_at: "2026-12-26T05:56:00.000Z",
							outcome: "placed",
							reason: "quoted",
							algorithm_id: "poly.market-maker.two-sided",
							algorithm_version_id: `sha256:${"a".repeat(64)}`,
							config_hash: `sha256:${"b".repeat(64)}`,
							plan_status: "ready",
							plan_detail: null,
							plan_quotes: [
								{
									tokenId: TOKEN_A,
									outcome: "Team A",
									side: "BUY",
									limitPrice: 0.56,
									shares: 5,
									sizeUsdc: 2.8,
								},
							],
						},
					];
				}
				if (q.includes("FROM poly_algorithm_controls")) {
					return [
						{
							algorithm_id: "poly.market-maker.two-sided",
							desired_enabled: 1,
							updated_at: "2026-12-26T05:00:00.000Z",
							config: {
								pairSum: 0.98,
								levels: 1,
								sizeShares: 5,
								maxSpreadCents: 6,
								inventoryCapShares: 10,
								marketCapUsd: 25,
								realizedLegCap: false,
								engineVersion: "v2",
								maxHedgePairSum: 0.98,
								hedgeCapBasis: "unmatched",
								minHalfSpreadCents: 1,
								minFairPrice: 0.2,
								maxFairPrice: 0.8,
							},
						},
					];
				}
				if (q.includes("FROM poly_market_metadata")) {
					return [
						{
							condition_id: CONDITION_ID,
							market_title: "Team A vs Team B",
							event_title: null,
							event_slug: "team-a-b",
							market_slug: "team-a-b",
							raw: {
								clobTokenIds: JSON.stringify([TOKEN_A, TOKEN_B]),
								outcomes: JSON.stringify(["Team A", "Team B"]),
							},
						},
					];
				}
				if (q.includes("FROM poly_market_outcomes")) {
					return [{ token_id: TOKEN_A }, { token_id: TOKEN_B }];
				}
				if (q.includes("FROM poly_market_price_history")) {
					if (q.includes("fidelity = '1h'")) {
						return [{ ts: "2026-12-26T05:00:00.000Z", price: "0.55" }];
					}
					return [
						{ ts: "2026-12-25T00:00:00.000Z", price: "0.51" },
						{ ts: "2026-12-26T00:00:00.000Z", price: "0.58" },
					];
				}
				return [];
			});

		const first = await getActiveMarketTraceForAccount(
			runWithClock("2026-12-26T06:00:00.000Z").tx,
			ACCOUNT_ID,
			{ condition_id: CONDITION_ID },
			"production",
		);
		const second = await getActiveMarketTraceForAccount(
			runWithClock("2026-12-26T06:00:05.000Z").tx,
			ACCOUNT_ID,
			{ condition_id: CONDITION_ID },
			"production",
		);

		expect(first).not.toBeNull();
		expect(second).not.toBeNull();
		expect(first?.response.trace_digest).toBe(second?.response.trace_digest);
		expect(first?.response.image?.sha256).toBe(second?.response.image?.sha256);
		expect(first?.response.trace.dataQuality.fillSource).toBe("mixed");
		expect(first?.response.trace.dataQuality.priceSeriesSource).toBe(
			"market_price_history",
		);
		expect(first?.response.trace.dataQuality.priceSeriesPoints).toBe(2);
		expect(first?.response.trace.summary.hedgeCapBasis).toBe(
			"fifo_unmatched_lots",
		);
	});

	it("skips Query 4 (poly_copy_trade_decisions) for poly.late-settle and flags truncation caps", async () => {
		const { tx, seen } = makeMockTx((q) => {
			if (q.includes("clock_timestamp")) {
				return [{ captured_at: "2026-12-26T06:00:00.000Z" }];
			}
			if (q.includes("poly_wallet_connections")) {
				return [
					{
						kind: "paper",
						address: `0x${"33".repeat(20)}`,
						funder_address: null,
					},
				];
			}
			if (
				q.includes("FROM poly_copy_trade_fills") &&
				!q.includes("NOT COALESCE")
			) {
				return Array.from({ length: 201 }, (_, i) => ({
					target_id: "t1",
					fill_id: `f-${i}`,
					client_order_id: `c-${i}`,
					order_id: `ord-${i}`,
					status: "filled",
					position_lifecycle: "open",
					observed_at: "2026-12-26T05:00:00.000Z",
					created_at: "2026-12-26T05:00:00.000Z",
					price: "0.95",
					shares: "1",
					fees_usdc: "0",
					algorithm_id: "poly.late-settle",
					algorithm_version_id: `sha256:${"a".repeat(64)}`,
					config_hash: `sha256:${"b".repeat(64)}`,
					token_id: TOKEN_A,
					side: "BUY",
					outcome: "Yes",
					limit_price: "0.95",
					size_usdc: "0.95",
					filled_size_usdc: "0.95",
					venue_fill_role: "maker",
				}));
			}
			if (
				q.includes("FROM poly_copy_trade_fills") &&
				q.includes("NOT COALESCE")
			) {
				return Array.from({ length: 101 }, (_, i) => ({
					target_id: "t1",
					fill_id: `r-${i}`,
					client_order_id: `cr-${i}`,
					order_id: `or-${i}`,
					status: "open",
					position_lifecycle: "open",
					observed_at: "2026-12-26T05:00:00.000Z",
					created_at: "2026-12-26T05:00:00.000Z",
					price: null,
					shares: null,
					fees_usdc: null,
					algorithm_id: "poly.late-settle",
					algorithm_version_id: null,
					config_hash: null,
					token_id: TOKEN_A,
					side: "BUY",
					outcome: "Yes",
					limit_price: "0.96",
					size_usdc: "0.96",
					filled_size_usdc: "0",
					venue_fill_role: null,
				}));
			}
			return [];
		});

		const result = await getActiveMarketTraceForAccount(
			tx,
			ACCOUNT_ID,
			{
				condition_id: CONDITION_ID,
				algorithm_id: "poly.late-settle",
			},
			"production",
		);
		expect(result).not.toBeNull();
		expect(seen.some((q) => q.includes("poly_copy_trade_decisions"))).toBe(
			false,
		);
		expect(result?.response.trace.dataQuality.fillsTruncated).toBe(true);
		expect(result?.response.trace.dataQuality.restingOrdersTruncated).toBe(
			true,
		);
		expect(result?.response.trace.summary.holdingsComplete).toBe(false);
	});

	it("scopes Query 4 to market-maker and rewards-maker when algorithm is unknown and bounds Query 6 by captured_at", async () => {
		const { tx, seen } = makeMockTx((q) => {
			if (q.includes("clock_timestamp")) {
				return [{ captured_at: "2026-12-26T06:00:00.000Z" }];
			}
			if (q.includes("poly_wallet_connections")) {
				return [
					{
						kind: "privy_live",
						address: `0x${"11".repeat(20)}`,
						funder_address: null,
					},
				];
			}
			if (q.includes("FROM poly_copy_trade_decisions")) {
				return [
					{
						decided_at: "2026-12-26T05:56:00.000Z",
						outcome: "placed",
						reason: "quoted",
						algorithm_id: "poly.market-maker.two-sided",
						algorithm_version_id: `sha256:${"a".repeat(64)}`,
						config_hash: `sha256:${"b".repeat(64)}`,
						plan_status: "ready",
						plan_detail: null,
						plan_quotes: [],
					},
				];
			}
			if (q.includes("FROM poly_market_metadata")) {
				return [
					{
						condition_id: CONDITION_ID,
						market_title: "UNKNOWN",
						event_title: null,
						event_slug: "real-match-slug",
						market_slug: "real-match-slug",
						raw: {
							clobTokenIds: JSON.stringify([TOKEN_A, TOKEN_B]),
							outcomes: JSON.stringify(["Yes", "No"]),
						},
					},
				];
			}
			return [];
		});

		const result = await getActiveMarketTraceForAccount(
			tx,
			ACCOUNT_ID,
			{ condition_id: CONDITION_ID },
			"production",
		);
		expect(result).not.toBeNull();
		const q4 = seen.find((q) => q.includes("FROM poly_copy_trade_decisions"));
		expect(q4).toContain("recent AS MATERIALIZED");
		expect(q4).toContain("UNION ALL");
		expect(q4).toContain("d.algorithm_id IS NOT NULL");
		expect(q4).toContain(
			"ORDER BY d.decided_at DESC NULLS FIRST, d.id DESC NULLS FIRST",
		);
		const [recentPart, outerPart] = (q4 ?? "").split("matched AS");
		expect(recentPart).not.toContain("intent->>'market_id'");
		expect(recentPart).not.toContain("d.mode =");
		expect(outerPart).toContain("r.mode =");
		expect(outerPart).toContain("(d_filter.intent->>'market_id') =");
		const q6 = seen.filter((q) => q.includes("FROM poly_market_price_history"));
		expect(q6.length).toBeGreaterThanOrEqual(1);
		for (const stmt of q6) {
			expect(stmt).toContain("ts <=");
		}
		expect(result?.response.market.title).toBe("real-match-slug");
	});

	it("keeps mode and market_id strictly outside recent AS MATERIALIZED for explicit algorithm_id (bug.5358 Option A)", async () => {
		const renderedQueries: Array<{ sql: string; params: unknown[] }> = [];
		const tx = {
			execute: async (query: unknown) => {
				const compiled = dialect.sqlToQuery(query as never);
				renderedQueries.push(compiled);
				const q = compiled.sql;
				if (q.includes("clock_timestamp")) {
					return [{ captured_at: "2026-12-27T10:00:00.000Z" }];
				}
				if (q.includes("poly_wallet_connections")) {
					return [
						{
							kind: "privy_live",
							address: `0x${"11".repeat(20)}`,
							funder_address: null,
						},
					];
				}
				if (q.includes("recent AS MATERIALIZED")) {
					return [
						{
							decided_at: "2026-12-27T09:49:00.654321Z",
							outcome: "placed",
							reason: "quoted",
							algorithm_id: "poly.market-maker.two-sided",
							algorithm_version_id: `sha256:${"a".repeat(64)}`,
							config_hash: `sha256:${"b".repeat(64)}`,
							plan_status: "ready",
							plan_detail: null,
							plan_quotes: [],
						},
					];
				}
				if (q.includes("FROM poly_market_metadata")) {
					return [
						{
							condition_id: CONDITION_ID,
							market_title: "Weather test",
							event_title: null,
							event_slug: "weather-slug",
							market_slug: "weather-slug",
							raw: {
								clobTokenIds: JSON.stringify([TOKEN_A, TOKEN_B]),
								outcomes: JSON.stringify(["Yes", "No"]),
							},
						},
					];
				}
				return [];
			},
		} as unknown as AgentGrantTransaction;

		const result = await getActiveMarketTraceForAccount(
			tx,
			ACCOUNT_ID,
			{
				condition_id: CONDITION_ID,
				algorithm_id: "poly.market-maker.two-sided",
			},
			"production",
		);
		expect(result).not.toBeNull();
		const q4 = renderedQueries.find((x) =>
			x.sql.includes("recent AS MATERIALIZED"),
		);
		expect(q4).toBeDefined();
		expect(q4?.sql).not.toContain("UNION ALL");
		const [recentPart, outerPart] = (q4?.sql ?? "").split("matched AS");
		expect(recentPart).toContain("d.algorithm_id =");
		expect(recentPart).toContain("d.algorithm_id IS NOT NULL");
		expect(recentPart).not.toContain("intent->>'market_id'");
		expect(recentPart).not.toContain("d.mode =");
		expect(outerPart).toContain("r.mode =");
		expect(outerPart).toContain("(d_filter.intent->>'market_id') =");
		expect(q4?.params).toContain("poly.market-maker.two-sided");
		expect(q4?.params).toContain(500);
		expect(result?.response.trace.summary.activeReason).toBe("quoted");
	});

	it("flags tradesTruncated at 401 rows and withholds holdings", async () => {
		const { tx } = makeMockTx((q) => {
			if (q.includes("clock_timestamp")) {
				return [{ captured_at: "2026-12-26T06:00:00.000Z" }];
			}
			if (q.includes("poly_wallet_connections")) {
				return [
					{
						kind: "paper",
						address: `0x${"33".repeat(20)}`,
						funder_address: null,
					},
				];
			}
			if (
				q.includes("FROM poly_copy_trade_fills") &&
				!q.includes("NOT COALESCE")
			) {
				return [
					{
						target_id: "t1",
						fill_id: "f-1",
						client_order_id: "c-1",
						order_id: "ord-1",
						status: "filled",
						position_lifecycle: "open",
						observed_at: "2026-12-26T05:00:00.000Z",
						created_at: "2026-12-26T05:00:00.000Z",
						price: "0.5",
						shares: "1",
						fees_usdc: "0",
						algorithm_id: "poly.market-maker.two-sided",
						algorithm_version_id: null,
						config_hash: null,
						token_id: TOKEN_A,
						side: "BUY",
						outcome: "Yes",
						limit_price: "0.5",
						size_usdc: "0.5",
						filled_size_usdc: "0.5",
						venue_fill_role: "maker",
					},
				];
			}
			if (q.includes("FROM poly_order_trades")) {
				return Array.from({ length: 401 }, (_, i) => ({
					venue_trade_id: `vt-${i}`,
					order_id: "ord-1",
					condition_id: CONDITION_ID,
					token_id: TOKEN_A,
					side: "BUY",
					price: "0.5",
					shares: "0.1",
					fee_usdc: "0",
					venue_fill_role: "maker",
					match_time: "2026-12-26T05:00:00.000Z",
					algorithm_id: "poly.market-maker.two-sided",
					config_hash: null,
				}));
			}
			return [];
		});

		const result = await getActiveMarketTraceForAccount(
			tx,
			ACCOUNT_ID,
			{ condition_id: CONDITION_ID },
			"production",
		);
		expect(result).not.toBeNull();
		expect(result?.response.account.wallet_address).toBeNull();
		expect(result?.response.trace.dataQuality.tradesTruncated).toBe(true);
		expect(result?.response.trace.summary.holdingsComplete).toBe(false);
		expect(result?.response.trace.summary.vwapA).toBeNull();
	});

	it("allows upcoming prepared markets from poly_algorithm_observations.slate with deterministic digest and slate title fallback", async () => {
		const runSlateOnly = (iso: string) =>
			makeMockTx((q) => {
				if (q.includes("clock_timestamp")) return [{ captured_at: iso }];
				if (q.includes("poly_wallet_connections")) {
					return [
						{
							kind: "privy_live",
							address: `0x${"11".repeat(20)}`,
							funder_address: `0x${"22".repeat(20)}`,
						},
					];
				}
				if (q.includes("FROM poly_algorithm_observations")) {
					return [
						{
							algorithm_id: "poly.market-maker.two-sided",
							observed_at: "2026-12-26T05:50:00.000Z",
							slate: {
								changedAt: "2026-12-26T05:45:00.000Z",
								selectorVersion: "market-ranker/v1.7",
								counts: {
									candidates: 100,
									eligible: 10,
									prepared: 1,
									active: 0,
								},
								items: [
									{
										conditionId: CONDITION_ID.toUpperCase(),
										eventSlug: "cbb-prov-vill-2026-12-22",
										title: "CBB Prov Vill Total 145.5 · totals",
										sport: "cbb",
										marketType: "totals",
										stage: "prepared",
										startsAt: "2026-12-26T07:00:00.000Z",
										rank: 4,
										score: 5.1,
										liquidityUsd: 23000,
										spreadCents: 2,
									},
								],
							},
						},
					];
				}
				if (q.includes("FROM poly_algorithm_controls")) {
					return [
						{
							algorithm_id: "poly.market-maker.two-sided",
							desired_enabled: 1,
							updated_at: "2026-12-26T05:00:00.000Z",
							config: {
								pairSum: 0.98,
								engineVersion: "v2",
								minFairPrice: 0.2,
								maxFairPrice: 0.8,
							},
						},
					];
				}
				return [];
			});

		const m1 = runSlateOnly("2026-12-26T06:00:01.000Z");
		const m2 = runSlateOnly("2026-12-26T06:04:59.000Z");
		const r1 = await getActiveMarketTraceForAccount(
			m1.tx,
			ACCOUNT_ID,
			{ condition_id: CONDITION_ID },
			"candidate-a",
		);
		const r2 = await getActiveMarketTraceForAccount(
			m2.tx,
			ACCOUNT_ID,
			{ condition_id: CONDITION_ID },
			"candidate-a",
		);
		expect(r1).not.toBeNull();
		expect(r2).not.toBeNull();
		expect(r1?.response.market.title).toBe(
			"CBB Prov Vill Total 145.5 · totals",
		);
		expect(r1?.response.market.event_slug).toBe("cbb-prov-vill-2026-12-22");
		expect(r1?.response.trace_digest).toBe(r2?.response.trace_digest);
		expect(r1?.response.image?.sha256).toBe(r2?.response.image?.sha256);
		expect(r1?.response.image?.svg).toContain("<svg");

		const noSvg = await getActiveMarketTraceForAccount(
			runSlateOnly("2026-12-26T06:04:59.000Z").tx,
			ACCOUNT_ID,
			{ condition_id: CONDITION_ID, include_svg: "false" },
			"candidate-a",
		);
		expect(noSvg).not.toBeNull();
		expect(noSvg?.response.image).toBeUndefined();
		expect(noSvg?.response.trace_digest).toBe(r1?.response.trace_digest);
		expect(
			m1.seen.some((q) => q.includes("FROM poly_algorithm_observations")),
		).toBe(true);
	});

	it("queries rewards-maker decisions via COALESCE(plan.quotes, orders) with token_id and returns sorted event_siblings", async () => {
		const SIB_A = `0x${"01".repeat(32)}`;
		const SIB_B = `0x${"02".repeat(32)}`;
		const { tx, seen } = makeMockTx((q) => {
			if (q.includes("clock_timestamp")) {
				return [{ captured_at: "2026-12-27T06:00:00.000Z" }];
			}
			if (q.includes("poly_wallet_connections")) {
				return [
					{
						kind: "privy_live",
						address: `0x${"11".repeat(20)}`,
						funder_address: null,
					},
				];
			}
			if (
				q.includes("FROM poly_copy_trade_fills") &&
				!q.includes("NOT COALESCE")
			) {
				return [
					{
						target_id: "t-rw",
						fill_id: "f-rw-1",
						client_order_id: "c-rw-1",
						order_id: "ord-rw-1",
						status: "filled",
						position_lifecycle: "open",
						observed_at: "2026-12-27T05:00:00.000Z",
						created_at: "2026-12-27T05:00:00.000Z",
						price: "0.35",
						shares: "8",
						fees_usdc: "0",
						algorithm_id: "poly.rewards-maker",
						algorithm_version_id: `sha256:${"c".repeat(64)}`,
						config_hash: `sha256:${"d".repeat(64)}`,
						token_id: TOKEN_A,
						side: "BUY",
						outcome: "Yes",
						limit_price: "0.35",
						size_usdc: "2.80",
						filled_size_usdc: "2.80",
						venue_fill_role: "maker",
					},
				];
			}
			if (q.includes("FROM poly_copy_trade_decisions")) {
				return [
					{
						decided_at: "2026-12-27T05:30:00.000Z",
						outcome: "placed",
						reason: "quote_active",
						algorithm_id: "poly.rewards-maker",
						algorithm_version_id: `sha256:${"c".repeat(64)}`,
						config_hash: `sha256:${"d".repeat(64)}`,
						plan_status: "ready",
						plan_detail: "quote_active",
						plan_quotes: [
							{
								token_id: TOKEN_B,
								outcome: "No",
								side: "BUY",
								limit_price: 0.62,
								shares: 20,
								size_usdc: 12.4,
							},
						],
					},
				];
			}
			if (q.includes("FROM poly_algorithm_controls")) {
				return [
					{
						algorithm_id: "poly.rewards-maker",
						desired_enabled: 1,
						updated_at: "2026-12-27T04:00:00.000Z",
						config: {
							market: { kind: "event", slugs: ["tokyo"] },
							config: {
								quoteOffsetFraction: 0.35,
								maxQuoteOffsetCents: 1.5,
								sizeShares: 20,
								marketCapUsd: 50,
								maxInventorySkewShares: 20,
								requoteTicks: 1,
								staleBookMs: 45_000,
								minMid: 0.27,
								maxMid: 0.73,
								minHoursToExpiry: 1.5,
							},
							maxMarkets: 6,
							risk: { maxOrderUsdc: 15 },
						},
					},
				];
			}
			if (q.includes("WHERE event_slug =")) {
				return [
					{
						condition_id: SIB_A,
						event_title: null,
						market_title:
							"Will the highest temperature in Tokyo be 7°C on December 27?",
						market_slug: "highest-temperature-in-tokyo-on-december-27-7c",
						raw: {
							groupItemTitle: "7°C",
							clobTokenIds: JSON.stringify([TOKEN_A, TOKEN_B]),
							outcomes: JSON.stringify(["Yes", "No"]),
							outcomePrices: JSON.stringify(["0.01", "0.99"]),
						},
					},
					{
						condition_id: SIB_B,
						event_title: null,
						market_title:
							"Will the highest temperature in Tokyo be 9°C on December 27?",
						market_slug: "highest-temperature-in-tokyo-on-december-27-9c",
						raw: {
							groupItemTitle: "9°C",
							clobTokenIds: JSON.stringify(["3001", "3002"]),
							outcomes: JSON.stringify(["Yes", "No"]),
							outcomePrices: JSON.stringify(["0.94", "0.06"]),
						},
					},
				];
			}
			if (q.includes("FROM poly_market_metadata")) {
				return [
					{
						condition_id: SIB_A,
						market_title:
							"Will the highest temperature in Tokyo be 7°C on December 27?",
						event_title: null,
						event_slug: "highest-temperature-in-tokyo-on-december-27",
						market_slug: "highest-temperature-in-tokyo-on-december-27-7c",
						raw: {
							clobTokenIds: JSON.stringify([TOKEN_A, TOKEN_B]),
							outcomes: JSON.stringify(["Yes", "No"]),
						},
					},
				];
			}
			return [];
		});

		const res = await getActiveMarketTraceForAccount(
			tx,
			ACCOUNT_ID,
			{ condition_id: SIB_A },
			"production",
		);
		expect(res).not.toBeNull();
		expect(res?.response.trace.algorithmId).toBe("poly.rewards-maker");
		expect(res?.response.trace.summary.configAvailable).toBe(true);
		expect(res?.response.trace.exitMechanism).toBe(
			"paired_opposite_buy_to_settlement",
		);
		expect(
			res?.response.trace.lines.some((l) => l.kind === "desired_quote"),
		).toBe(true);
		expect(res?.response.event_siblings).toHaveLength(2);
		expect(res?.response.event_siblings?.[0]?.label).toBe("7°C");
		expect(res?.response.event_siblings?.[1]?.label).toBe("9°C");
		expect(res?.response.event_siblings?.[1]?.last_price_a).toBe(0.94);

		const decSql =
			seen.find((q) => q.includes("FROM poly_copy_trade_decisions")) ?? "";
		expect(decSql).toContain(
			"COALESCE(d.intent->'plan'->'quotes', d.intent->'orders')",
		);
		expect(decSql).toContain(
			"ORDER BY r.decided_at DESC NULLS LAST, r.id DESC NULLS LAST",
		);
		const sibSql = seen.find((q) => q.includes("WHERE event_slug =")) ?? "";
		expect(sibSql).toContain("ORDER BY condition_id ASC");
	});

	it("formats temperature range, higher+, lower≤, and negative sibling labels accurately with LIMIT 24", async () => {
		const SIB_R1 = `0x${"71".repeat(32)}`;
		const SIB_R2 = `0x${"72".repeat(32)}`;
		const SIB_HI = `0x${"73".repeat(32)}`;
		const SIB_LO = `0x${"74".repeat(32)}`;
		const SIB_NEG = `0x${"75".repeat(32)}`;
		const { tx, seen } = makeMockTx((q) => {
			if (q.includes("clock_timestamp")) {
				return [{ captured_at: "2026-12-27T06:00:00.000Z" }];
			}
			if (q.includes("poly_wallet_connections")) {
				return [
					{
						kind: "privy_live",
						address: `0x${"11".repeat(20)}`,
						funder_address: null,
					},
				];
			}
			if (q.includes("FROM poly_copy_trade_decisions")) {
				return [
					{
						decided_at: "2026-12-27T05:30:00.000Z",
						outcome: "placed",
						reason: "quote_active",
						algorithm_id: "poly.rewards-maker",
						algorithm_version_id: `sha256:${"c".repeat(64)}`,
						config_hash: `sha256:${"d".repeat(64)}`,
						plan_status: "ready",
						plan_detail: "quote_active",
						plan_quotes: [],
					},
				];
			}
			if (q.includes("WHERE event_slug =")) {
				return [
					{
						condition_id: SIB_R1,
						event_title: null,
						market_title:
							"Will the highest temperature in Dallas be between 62°F and 63°F on December 28?",
						market_slug: "dallas-62-63f",
						raw: {
							clobTokenIds: JSON.stringify(["1", "2"]),
							outcomes: JSON.stringify(["Yes", "No"]),
							outcomePrices: JSON.stringify(["0.45", "0.55"]),
						},
					},
					{
						condition_id: SIB_R2,
						event_title: null,
						market_title: "Dallas high 80–81°F?",
						market_slug: "dallas-80-81f",
						raw: {
							clobTokenIds: JSON.stringify(["3", "4"]),
							outcomes: JSON.stringify(["Yes", "No"]),
							outcomePrices: JSON.stringify(["0.20", "0.80"]),
						},
					},
					{
						condition_id: SIB_HI,
						event_title: null,
						market_title:
							"Will the highest temperature in Dallas be 66°F or higher on December 28?",
						market_slug: "dallas-66f-higher",
						raw: {
							clobTokenIds: JSON.stringify(["5", "6"]),
							outcomes: JSON.stringify(["Yes", "No"]),
							outcomePrices: JSON.stringify(["0.15", "0.85"]),
						},
					},
					{
						condition_id: SIB_LO,
						event_title: null,
						market_title:
							"Will the highest temperature in Dallas be 54°F or below on December 28?",
						market_slug: "dallas-54f-below",
						raw: {
							clobTokenIds: JSON.stringify(["7", "8"]),
							outcomes: JSON.stringify(["Yes", "No"]),
							outcomePrices: JSON.stringify(["0.05", "0.95"]),
						},
					},
					{
						condition_id: SIB_NEG,
						event_title: null,
						market_title: "High temp -5°C on December 28?",
						market_slug: "temp-neg-5c",
						raw: {
							clobTokenIds: JSON.stringify(["9", "10"]),
							outcomes: JSON.stringify(["Yes", "No"]),
							outcomePrices: JSON.stringify(["0.02", "0.98"]),
						},
					},
				];
			}
			if (q.includes("FROM poly_market_metadata")) {
				return [
					{
						condition_id: SIB_R1,
						market_title:
							"Will the highest temperature in Dallas be between 62°F and 63°F on December 28?",
						event_title: null,
						event_slug: "highest-temperature-in-dallas-on-december-28",
						market_slug: "dallas-62-63f",
						raw: {
							clobTokenIds: JSON.stringify(["1", "2"]),
							outcomes: JSON.stringify(["Yes", "No"]),
						},
					},
				];
			}
			return [];
		});

		const res = await getActiveMarketTraceForAccount(
			tx,
			ACCOUNT_ID,
			{ condition_id: SIB_R1 },
			"production",
		);
		expect(res?.response.event_siblings?.map((s) => s.label)).toEqual([
			"62-63°F",
			"80-81°F",
			"66°F+",
			"≤54°F",
			"-5°C",
		]);
		const sibSql = seen.find((q) => q.includes("WHERE event_slug =")) ?? "";
		expect(sibSql).toContain("LIMIT $2");
	});
});
