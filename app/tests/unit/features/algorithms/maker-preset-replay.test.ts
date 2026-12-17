// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Replay code-path proof for `scripts/quant/maker-preset-replay.ts`
 * (task.1791071126).
 *
 * The fixture below is SYNTHETIC and only proves code paths: the capture
 * record shapes, the serving ports, the strict-through execution rule and
 * determinism. It is never experiment evidence; every number in a real
 * screening report comes from a real capture (task.1791071140).
 *
 * Links: https://poly.cognidao.org/work/items/task.1791071126,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract
 */

import { describe, expect, it } from "vitest";
import {
	formatReport,
	parseCapture,
	runReplay,
} from "../../../../../scripts/quant/maker-preset-replay";

const CONDITION = `0x${"ab".repeat(32)}`;
const TOKEN_A = "1111";
const TOKEN_B = "2222";
const T0 = Date.UTC(2026, 11, 17, 20, 0, 0);

/** SYNTHETIC wire-shaped frames (code-path fixture, not data). */
function fixtureLines(options: { printPriceA: number }): string {
	const lines: unknown[] = [];
	lines.push({
		kind: "header",
		version: 1,
		startedAtMs: T0,
		event: { slug: "synthetic-code-path-fixture", id: "0" },
		markets: [
			{
				conditionId: CONDITION,
				slug: "synthetic-moneyline",
				tokenIds: [TOKEN_A, TOKEN_B],
				outcomes: ["A", "B"],
			},
		],
		source: "synthetic-code-path-fixture",
	});
	lines.push({
		kind: "metadata",
		recvMs: T0,
		source: "synthetic",
		key: "markets",
		body: {
			condition_id: CONDITION,
			minimum_tick_size: 0.01,
			minimum_order_size: 5,
			neg_risk: false,
			accepting_orders: true,
			closed: false,
			tokens: [
				{ token_id: TOKEN_A, outcome: "A" },
				{ token_id: TOKEN_B, outcome: "B" },
			],
		},
	});
	lines.push({
		kind: "metadata",
		recvMs: T0,
		source: "synthetic",
		key: "clob-markets",
		body: { c: CONDITION, fd: null },
	});
	const game = (recv: number) => ({
		kind: "game",
		recvMs: recv,
		source: "synthetic",
		body: [
			{
				conditionId: CONDITION,
				slug: "synthetic-moneyline",
				sportsMarketType: "moneyline",
				outcomes: JSON.stringify(["A", "B"]),
				clobTokenIds: JSON.stringify([TOKEN_A, TOKEN_B]),
				acceptingOrders: true,
				closed: false,
				events: [
					{
						id: "1",
						slug: "nba-aaa-bbb-2026-12-17",
						startTime: new Date(T0 - 3_600_000).toISOString(),
						live: true,
						ended: false,
						period: "Q2",
					},
				],
			},
		],
	});
	lines.push(game(T0));
	const book = (token: string, bid: number, ask: number, ts: number) => ({
		event_type: "book",
		asset_id: token,
		market: CONDITION,
		timestamp: String(ts),
		bids: [{ price: bid.toFixed(2), size: "100" }],
		asks: [{ price: ask.toFixed(2), size: "100" }],
		tick_size: "0.01",
	});
	for (let second = 0; second < 90; second += 1) {
		const recv = T0 + 1_000 + second * 1_000;
		if (second % 10 === 0) lines.push(game(recv));
		lines.push({
			kind: "ws",
			recvMs: recv,
			monoMs: 10_000 + second * 1_000,
			frame: [book(TOKEN_A, 0.49, 0.51, recv), book(TOKEN_B, 0.49, 0.51, recv)],
		});
		if (second === 30 || second === 60) {
			lines.push({
				kind: "ws",
				recvMs: recv + 500,
				monoMs: 10_000 + second * 1_000 + 500,
				frame: {
					event_type: "last_trade_price",
					asset_id: TOKEN_A,
					market: CONDITION,
					side: "SELL",
					price: String(options.printPriceA),
					size: "3",
					timestamp: String(recv + 500),
				},
			});
		}
	}
	lines.push({
		kind: "footer",
		endedAtMs: T0 + 100_000,
		reason: "test",
		counts: {},
	});
	return lines.map((l) => JSON.stringify(l)).join("\n");
}

describe("maker preset replay (synthetic code-path fixture)", () => {
	it("parses the capture contract and replays deterministically through the serving ports", async () => {
		const capture = parseCapture(fixtureLines({ printPriceA: 0.4 }));
		expect(capture.markets).toHaveLength(1);
		const a = await runReplay(capture, {
			only: ["R", "I5"],
			sensitivity: false,
		});
		const b = await runReplay(capture, {
			only: ["R", "I5"],
			sensitivity: false,
		});
		expect(a.deterministic).toBe(true);
		expect(JSON.stringify({ ...a, elapsedMs: 0 })).toBe(
			JSON.stringify({ ...b, elapsedMs: 0 }),
		);
		expect(a.label).toBe("pessimistic opportunity, not venue fills");
		expect(a.trialCount).toBe(7);
		const reference = a.presets.find((p) => p.presetId === "R");
		expect(reference?.decisions).toBeGreaterThan(0);
		expect(reference?.verdict.verdict).toBe("control");
		expect(formatReport(a)).toContain("pessimistic opportunity");
	});

	it("executes a resting BUY only when a print trades strictly through its limit", async () => {
		const through = await runReplay(
			parseCapture(fixtureLines({ printPriceA: 0.1 })),
			{ only: ["R"], sensitivity: false },
		);
		const atLimit = await runReplay(
			parseCapture(fixtureLines({ printPriceA: 0.99 })),
			{ only: ["R"], sensitivity: false },
		);
		const run = through.runs.find((r) => r.presetId === "R");
		expect(run?.quotesPlaced).toBeGreaterThan(0);
		expect(run?.opportunities).toBeGreaterThan(0);
		for (const execution of run?.executions ?? []) {
			expect(execution.shares).toBeLessThanOrEqual(3);
		}
		const none = atLimit.runs.find((r) => r.presetId === "R");
		expect(none?.opportunities).toBe(0);
	});

	it("reports unsettled when the capture carries no resolution", async () => {
		const report = await runReplay(
			parseCapture(fixtureLines({ printPriceA: 0.4 })),
			{ only: ["R"], sensitivity: false },
		);
		expect(report.presets[0]?.netPerSettledMarketUsd).toBe("unsettled");
	});
});
