// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/market-maker-risk-marks`
 * Purpose: bug.5289 — the guard's marks come from fed or final rows and Gamma
 *   is asked only for the rest; `readMarkets` asks `closed=true` only for ids
 *   the open call did not return; `isFinalMark` keeps only settled closed marks.
 * Links: https://poly.cognidao.org/work/items/bug.5289
 */

import { describe, expect, it } from "vitest";
import { GammaLiveGameClient } from "@/adapters/server/market-data/gamma-live-game";
import {
	createMakerRiskMarks,
	type RiskMarkRow,
} from "@/bootstrap/market-maker-risk-marks";
import { marketMakerGameGapLimitMs } from "@/features/algorithms/market-maker/runtime";
import {
	type AssignmentMarketMark,
	isFinalMark,
} from "@/features/assignment-guards";

const tokens = [{ tokenId: "t-yes" }, { tokenId: "t-no" }];

function row(
	conditionId: string,
	closed: boolean,
	outcomePrices: readonly number[] | null,
): RiskMarkRow {
	return { conditionId, closed, tokens, outcomePrices };
}

function harness(start = 1_000_000) {
	let clock = start;
	const marks = createMakerRiskMarks({
		freshForMs: 20_000,
		isFinal: isFinalMark,
		now: () => clock,
	});
	const asked: string[][] = [];
	const lines: Record<string, unknown>[] = [];
	let answer: (ids: readonly string[]) => readonly RiskMarkRow[] = () => [];
	const context = {
		readRest: async (ids: readonly string[], requests: { count: number }) => {
			asked.push([...ids]);
			requests.count += 1;
			return answer(ids);
		},
		emit: (fields: Record<string, unknown>) => lines.push(fields),
	};
	return {
		marks,
		asked,
		lines,
		context,
		now: () => clock,
		advance: (ms: number) => {
			clock += ms;
		},
		answer: (fn: typeof answer) => {
			answer = fn;
		},
	};
}

describe("isFinalMark (bug.5289)", () => {
	const mark = (
		closed: boolean | null,
		outcomePrices: readonly number[] | null,
	): AssignmentMarketMark => ({
		conditionId: "c",
		closed,
		tokens,
		outcomePrices,
	});

	it("keeps only a closed mark whose every price is 0 or 1", () => {
		expect(isFinalMark(mark(true, [1, 0]))).toBe(true);
		expect(isFinalMark(mark(true, [0.5, 0.5]))).toBe(false);
		expect(isFinalMark(mark(true, null))).toBe(false);
		expect(isFinalMark(mark(false, [1, 0]))).toBe(false);
		expect(isFinalMark(mark(null, [1, 0]))).toBe(false);
		expect(isFinalMark({ ...mark(true, [1, 0]), tokens: null })).toBe(false);
	});
});

describe("marketMakerGameGapLimitMs (bug.5289)", () => {
	it("is the feed's limit: polls held plus 2, capped at 60 s", () => {
		expect(marketMakerGameGapLimitMs({ missedPollsHeld: 0 })).toBe(20_000);
		expect(marketMakerGameGapLimitMs({ missedPollsHeld: 1 })).toBe(30_000);
		expect(
			marketMakerGameGapLimitMs({ gameRefreshMs: 40_000, missedPollsHeld: 0 }),
		).toBe(60_000);
	});
});

describe("createMakerRiskMarks (bug.5289)", () => {
	it("serves a fresh fed row with no Gamma call, keyed lowercase", async () => {
		const h = harness();
		h.marks.recordFed("0xABC", row("0xABC", false, [0.4, 0.6]), h.now());
		const marks = await h.marks.read(["0xabc", "0xAbC"], h.context);
		expect(marks).toEqual([
			{
				conditionId: "0xABC",
				closed: false,
				tokens,
				outcomePrices: [0.4, 0.6],
			},
		]);
		expect(h.asked).toEqual([]);
		expect(h.lines[0]).toMatchObject({
			event: "poly.maker_risk_marks.read",
			window_conditions: 1,
			marks_fed: 1,
			marks_final: 0,
			marks_read: 0,
			rest_conditions: 0,
			venue_calls: 0,
			reads_total: 1,
			venue_calls_total: 0,
			baseline_calls_total: 2,
		});
	});

	it("sends a fed row older than the gap limit to Gamma", async () => {
		const h = harness();
		h.marks.recordFed("0xa", row("0xa", false, [0.4, 0.6]), h.now());
		h.advance(20_001);
		h.answer(() => [row("0xa", false, [0.3, 0.7])]);
		const marks = await h.marks.read(["0xa"], h.context);
		expect(h.asked).toEqual([["0xa"]]);
		expect(marks[0]?.outcomePrices).toEqual([0.3, 0.7]);
		expect(h.lines[0]).toMatchObject({
			marks_fed: 0,
			marks_read: 1,
			venue_calls: 1,
		});
	});

	it("drops the fed row when a poll finds no market", async () => {
		const h = harness();
		h.marks.recordFed("0xa", row("0xa", false, [0.4, 0.6]), h.now());
		h.marks.recordFed("0xa", null, h.now());
		h.answer(() => [row("0xa", true, [1, 0])]);
		await h.marks.read(["0xa"], h.context);
		expect(h.asked).toEqual([["0xa"]]);
	});

	it("keeps a final row for good and reads it once", async () => {
		const h = harness();
		h.answer(() => [row("0xA", true, [1, 0])]);
		await h.marks.read(["0xA"], h.context);
		h.advance(3_600_000);
		const marks = await h.marks.read(["0xa"], h.context);
		expect(h.asked).toEqual([["0xA"]]);
		expect(marks[0]).toMatchObject({ closed: true, outcomePrices: [1, 0] });
		expect(h.lines[0]).toMatchObject({ rest_closed: 1, marks_read: 1 });
		expect(h.lines[1]).toMatchObject({
			marks_final: 1,
			venue_calls: 0,
			reads_total: 2,
			venue_calls_total: 1,
			baseline_calls_total: 4,
		});
	});

	it("never keeps a void closed market: it is read every time", async () => {
		const h = harness();
		h.answer(() => [row("0xv", true, [0.5, 0.5])]);
		await h.marks.read(["0xv"], h.context);
		await h.marks.read(["0xv"], h.context);
		expect(h.asked).toEqual([["0xv"], ["0xv"]]);
		expect(h.lines[1]).toMatchObject({ marks_final: 0, rest_closed: 1 });
	});

	it("rejects the whole read when the rest fails, logging and counting the call", async () => {
		const h = harness();
		h.marks.recordFed("0xa", row("0xa", false, [0.4, 0.6]), h.now());
		h.answer(() => {
			throw new Error("gamma_http_429");
		});
		await expect(h.marks.read(["0xa", "0xb"], h.context)).rejects.toThrow(
			"gamma_http_429",
		);
		expect(h.lines[0]).toMatchObject({
			failed: true,
			marks_fed: 1,
			rest_conditions: 1,
			venue_calls: 1,
			venue_calls_total: 1,
		});
		h.answer(() => [row("0xb", false, [0.5, 0.5])]);
		await h.marks.read(["0xa", "0xb"], h.context);
		expect(h.lines[1]).toMatchObject({
			failed: false,
			marks_fed: 1,
			marks_read: 1,
			reads_total: 2,
			venue_calls_total: 2,
			baseline_calls_total: 4,
		});
	});

	it("stamps a fed row when its poll was sent, so a slow poll ages from then", async () => {
		const h = harness();
		const sentAtMs = h.now();
		h.advance(11_000);
		h.marks.recordFed("0xa", row("0xa", false, [0.4, 0.6]), sentAtMs);
		h.advance(9_001);
		h.answer(() => [row("0xa", false, [0.4, 0.6])]);
		await h.marks.read(["0xa"], h.context);
		expect(h.asked).toEqual([["0xa"]]);
	});

	it("serves a settled row from a poll with no Gamma call", async () => {
		const h = harness();
		h.marks.recordFed("0xa", row("0xa", true, [0, 1]), h.now());
		h.advance(3_600_000);
		const marks = await h.marks.read(["0xa"], h.context);
		expect(h.asked).toEqual([]);
		expect(marks[0]).toMatchObject({ closed: true, outcomePrices: [0, 1] });
		expect(h.lines[0]).toMatchObject({ marks_final: 1, venue_calls: 0 });
	});

	it("counts the old code's two requests per 50 ids as the baseline", async () => {
		const h = harness();
		const ids = Array.from({ length: 51 }, (_, i) => `0x${i}`);
		h.answer((asked) => asked.map((id) => row(id, false, [0.5, 0.5])));
		await h.marks.read(ids, h.context);
		expect(h.lines[0]).toMatchObject({
			window_conditions: 51,
			rest_conditions: 51,
			baseline_calls_total: 4,
		});
	});
});

describe("GammaLiveGameClient.readMarkets (bug.5289)", () => {
	function gamma(
		open: readonly string[],
		closed: readonly string[],
		now?: () => number,
	) {
		const urls: URL[] = [];
		const market = (conditionId: string, isClosed: boolean) => ({
			conditionId,
			closed: isClosed,
			outcomes: JSON.stringify(["Yes", "No"]),
			clobTokenIds: JSON.stringify([`${conditionId}-y`, `${conditionId}-n`]),
			outcomePrices: JSON.stringify(isClosed ? ["1", "0"] : ["0.4", "0.6"]),
		});
		const fetchImpl = (async (input: string) => {
			const url = new URL(input);
			urls.push(url);
			const ids = url.searchParams.getAll("condition_ids");
			const wantClosed = url.searchParams.get("closed") === "true";
			const pool = wantClosed ? closed : open;
			const body = ids
				.filter((id) => pool.includes(id.toLowerCase()))
				.map((id) => market(id, wantClosed));
			return new Response(JSON.stringify(body), { status: 200 });
		}) as unknown as typeof fetch;
		return {
			client: new GammaLiveGameClient({
				fetchImpl,
				...(now ? { now } : {}),
			}),
			urls,
		};
	}

	it("skips closed=true when the open call returned every id", async () => {
		const { client, urls } = gamma(["0xa", "0xb"], []);
		const requests = { count: 0 };
		const rows = await client.readMarkets(["0xa", "0xb"], requests);
		expect(rows.map((r) => r.conditionId)).toEqual(["0xa", "0xb"]);
		expect(urls.map((u) => u.searchParams.get("closed"))).toEqual(["false"]);
		expect(requests.count).toBe(1);
	});

	it("batches 50 ids per request and dedupes repeats", async () => {
		const ids = Array.from({ length: 51 }, (_, i) => `0x${i}`);
		const { client, urls } = gamma(ids, []);
		const requests = { count: 0 };
		const rows = await client.readMarkets([...ids, "0x0"], requests);
		expect(rows).toHaveLength(51);
		expect(
			urls.map((u) => u.searchParams.getAll("condition_ids").length),
		).toEqual([50, 1]);
		expect(requests.count).toBe(2);
	});

	it("asks closed=true only for the ids the open call did not return", async () => {
		const { client, urls } = gamma(["0xa"], ["0xb"]);
		const requests = { count: 0 };
		const rows = await client.readMarkets(["0xA", "0xb"], requests);
		expect(rows.map((r) => [r.conditionId, r.closed])).toEqual([
			["0xA", false],
			["0xb", true],
		]);
		expect(urls[1]?.searchParams.get("closed")).toBe("true");
		expect(urls[1]?.searchParams.getAll("condition_ids")).toEqual(["0xb"]);
		expect(requests.count).toBe(2);
	});

	it("emits distinct monotonic _cb params on closed=false and closed=true calls while preserving batching and open-only skip (bug.5338)", async () => {
		const frozenNow = 1_700_000_000_000;
		const { client: openOnly, urls: openOnlyUrls } = gamma(
			["0xa", "0xb"],
			[],
			() => frozenNow,
		);
		await openOnly.readMarkets(["0xa", "0xb"]);
		expect(openOnlyUrls.map((u) => u.searchParams.get("closed"))).toEqual([
			"false",
		]);
		expect(openOnlyUrls.map((u) => u.searchParams.get("_cb"))).toEqual([
			String(frozenNow),
		]);

		const ids = Array.from({ length: 51 }, (_, i) => `0x${i}`);
		const { client, urls } = gamma(
			ids.slice(0, 49),
			ids.slice(49),
			() => frozenNow,
		);
		await client.readMarkets([...ids, "0x0"]);
		expect(urls.map((u) => u.searchParams.get("closed"))).toEqual([
			"false",
			"true",
			"false",
			"true",
		]);
		expect(
			urls.map((u) => u.searchParams.getAll("condition_ids").length),
		).toEqual([50, 1, 1, 1]);
		expect(urls.map((u) => u.searchParams.get("_cb"))).toEqual([
			String(frozenNow),
			String(frozenNow + 1),
			String(frozenNow + 2),
			String(frozenNow + 3),
		]);
	});
});
