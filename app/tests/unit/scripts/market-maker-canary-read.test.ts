// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * The broad canary read's pure helpers (task.1791071078): market universe,
 * pair accounting, tape markouts, the two pass rules and the ledger target
 * ids. Worked examples from market-maker-pricing-engine §Calibration and the
 * SA at BOS fills of 2026-12-12.
 * Links: app/scripts/market-maker-canary-read.mjs
 */

import { describe, expect, it } from "vitest";

import {
	canaryVerdict,
	copyTargetId,
	gameOf,
	isCanaryMarket,
	makerTargetId,
	markoutPrice,
	pairOf,
	splitWriters,
} from "../../../scripts/market-maker-canary-read.mjs";
import {
	marketMakerTargetId,
	targetIdFromWallet,
} from "@/shared/util/poly-target-id";

const A = "111";
const B = "222";
const buy = (token: string, size: number, price: number) => ({
	side: "BUY",
	token_id: token,
	size,
	price,
});

describe("market-maker canary read", () => {
	it("keeps soccer team-wins and spreads and NBA moneylines and totals only", () => {
		const row = (slug: string, event_slug: string, title = "") => ({
			slug,
			event_slug,
			title,
		});
		expect(isCanaryMarket(row("epl-ips-new-2026-12-12-ips", "epl-ips-new-2026-12-12", "Will Ipswich Town FC win on 2026-12-12?"))).toBe(true);
		expect(isCanaryMarket(row("epl-ips-new-2026-12-12-draw", "epl-ips-new-2026-12-12", "Will Ipswich Town FC vs. Newcastle United FC end in a draw?"))).toBe(false);
		expect(isCanaryMarket(row("epl-ips-new-2026-12-12-spread-home-1pt5", "epl-ips-new-2026-12-12-more-markets", "Spread: Ipswich Town FC (-1.5)"))).toBe(true);
		expect(isCanaryMarket(row("epl-ips-new-2026-12-12-total-2pt5", "epl-ips-new-2026-12-12-more-markets"))).toBe(false);
		expect(isCanaryMarket(row("atp-dellave-hoole-2026-12-11", "atp-dellave-hoole-2026-12-11", "Nonthaburi 3: Matthew Dellavedova vs Casey Hoole"))).toBe(false);
		expect(gameOf("epl-ips-new-2026-12-12-more-markets")).toBe("epl-ips-new-2026-12-12");
		expect(isCanaryMarket(row("nba-sas-bos-2026-12-11", "nba-sas-bos-2026-12-11"))).toBe(true);
		expect(isCanaryMarket(row("nba-sas-bos-2026-12-11-total-213pt5", "nba-sas-bos-2026-12-11"))).toBe(true);
		expect(isCanaryMarket(row("nba-sas-bos-2026-12-11-spread-away-2pt5", "nba-sas-bos-2026-12-11"))).toBe(false);
		expect(isCanaryMarket(row("nba-sas-bos-2026-12-11-points-victor-wembanyama-29pt5", "nba-sas-bos-2026-12-11"))).toBe(false);
		expect(isCanaryMarket(row("cbb-kan-uconn-2026-12-12", "cbb-kan-uconn-2026-12-12"))).toBe(false);
	});

	it("prices a pair as the sum of both legs' VWAPs over the smaller leg (SA at BOS: 1.0325 on 15 pairs)", () => {
		const fills = [
			buy(A, 5, 0.65),
			buy(A, 5, 0.64),
			buy(B, 5, 0.37),
			buy(A, 5, 0.62),
			buy(A, 5, 0.58),
			buy(B, 5, 0.42),
			buy(B, 5, 0.44),
			{ ...buy(B, 9, 0.9), side: "SELL" },
		];
		const pair = pairOf(fills);
		expect(pair.two_sided).toBe(true);
		expect(pair.pairs).toBe(15);
		expect(pair.pair_cost).toBeCloseTo(0.6225 + 0.41, 9);
		expect(pairOf([buy(A, 5, 0.5)])).toMatchObject({ two_sided: false, pair_cost: null });
	});

	it("marks a fill at the prints around fill + Δ, never at the fill's own print, and none without a later print", () => {
		const fillSec = 1_000;
		const tape = [
			{ timestamp: 1_000, token_id: A, price: 0.5, size: 5 }, // the fill's own second
			{ timestamp: 1_020, token_id: A, price: 0.52, size: 10 },
			{ timestamp: 1_028, token_id: A, price: 0.53, size: 10 },
			{ timestamp: 1_033, token_id: B, price: 0.45, size: 10 }, // A at 0.55
		];
		// 30 s: prints at 1028 and 1033 sit within ±5 s of 1030.
		expect(markoutPrice(tape, A, fillSec, 30)).toBeCloseTo((0.53 + 0.55) / 2, 9);
		// 60 s: no print near 1060; the last print by 1060 is B at 0.45.
		expect(markoutPrice(tape, A, fillSec, 60)).toBeCloseTo(0.55, 9);
		// Only the fill's own second: no markout, never 0.
		expect(markoutPrice(tape.slice(0, 1), A, fillSec, 30)).toBeNull();
	});

	it("passes rule 1 within 2 cents of RN1 and fails rule 2 only below -1 cent at t >= 2", () => {
		const market = (
			event: string,
			ours: number | null,
			ourPairs: number,
			rn1: number | null,
			rn1Pairs: number,
		) => ({
			event_slug: event,
			our_pair_cost: ours,
			our_pairs: ourPairs,
			rn1_pair_cost: rn1,
			rn1_pairs: rn1Pairs,
		});
		const markets = [
			market("g1", 0.99, 10, 0.98, 100),
			market("g2", 1.01, 10, 0.98, 100),
			// RN1 one-sided: rule 2 only.
			market("g3", 0.9, 10, null, 0),
		];
		const flat = (n: number, m60: number | null) =>
			Array.from({ length: n }, (_, i) => ({
				markout_30s: 0,
				markout_60s: m60 === null ? null : m60 + (i % 2 === 0 ? 0.001 : -0.001),
			}));
		const ok = canaryVerdict(markets, flat(20, -0.005));
		expect(ok.our_pair_weighted_cost).toBeCloseTo(1.0, 9);
		expect(ok.rn1_pair_weighted_cost).toBeCloseTo(0.98, 9);
		expect(ok.rule1_pair_cost).toBe("pass");
		expect(ok.rule2_markout).toBe("pass");
		expect(ok.games).toBe(3);
		expect(ok.first_look_floor_met).toBe(false);
		const worse = canaryVerdict([market("g1", 1.02, 10, 0.98, 100)], flat(20, -0.02));
		expect(worse.rule1_pair_cost).toBe("fail");
		expect(worse.rule2_markout).toBe("fail");
		// Missing markouts are counted, not averaged as 0.
		const missing = canaryVerdict(markets, [...flat(3, -0.02), ...flat(2, null)]);
		expect(missing.markouts_missing_60s).toBe(2);
		expect(missing.mean_markout_60s).toBeCloseTo(-0.02, 2);
	});

	it("splits each market's placed attempts into the maker's and any other writer's", () => {
		const maker = "0x00000000000000000000000000000000000000000000000000000000000000aa";
		const shared = "0x00000000000000000000000000000000000000000000000000000000000000bb";
		const attempt = (condition: string, target_id: string) => ({
			market_id: `prediction-market:polymarket:${condition}`,
			target_id,
		});
		const split = splitWriters([
			attempt(maker, makerTargetId(maker)),
			attempt(shared, makerTargetId(shared)),
			// A legacy target with no lineage (not the RN1 copy target) in the same market.
			attempt(shared, "7f692659-0000-4000-8000-000000000000"),
			attempt(shared, copyTargetId("0x2005d16a84ceefa912d4e380cd32e7ff827875ea")),
		]);
		expect(split.get(maker)).toMatchObject({ others: [] });
		expect(split.get(maker)?.maker).toHaveLength(1);
		expect(split.get(shared)?.others).toHaveLength(2);
	});

	it("derives the same ledger target ids as the app", () => {
		const rn1 = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
		const condition =
			"0x018ae231aed3f7043d461c9971412bc5d4000000000000000000000000000000";
		expect(copyTargetId(rn1)).toBe(targetIdFromWallet(rn1));
		expect(makerTargetId(condition)).toBe(marketMakerTargetId(condition));
	});
});
