// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/market-maker-risk-marks-refusal`
 * Purpose: bug.5289 LIMIT — the refused-read path at the adapter boundary. The
 *   real Gamma client answers 429 through a stubbed fetch; the chain the
 *   container wires (client → marks store → risk reader → guard) must refuse
 *   admission, count toward the unreadable halt, and never pass on a missing
 *   mark. A guard that passes on a missing mark is the dangerous direction.
 * Links: https://poly.cognidao.org/work/items/bug.5289,
 *   https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate
 */

import { describe, expect, it, vi } from "vitest";
import { GammaLiveGameClient } from "@/adapters/server/market-data/gamma-live-game";
import { createMakerRiskMarks } from "@/bootstrap/market-maker-risk-marks";
import {
	type AssignmentGuardContext,
	createAssignmentRiskGuard,
	createAssignmentRiskReader,
	GUARD_UNREADABLE_HALT_AFTER,
	isFinalMark,
} from "@/features/assignment-guards";

const NOW = Date.parse("2026-12-22T14:00:00Z");
const LIMITS = {
	nightLossStopUsd: 30,
	lossBudgetUsd: 100,
	maxOpenCostUsd: 100,
	startMs: NOW - 86_400_000,
};
const FED = "0xfed";
const UNFED = "0xunfed";

function ctx(): AssignmentGuardContext {
	const log = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		child: () => log,
	};
	return {
		log: log as unknown as AssignmentGuardContext["log"],
		nowMs: NOW,
		live: true,
		activeMarkets: 1,
	};
}

function chain(conditionIds: readonly string[]) {
	const requests: string[] = [];
	const fetchImpl = (async (input: string) => {
		requests.push(input);
		return new Response("rate limited", { status: 429 });
	}) as unknown as typeof fetch;
	const client = new GammaLiveGameClient({ fetchImpl });
	const marks = createMakerRiskMarks({
		freshForMs: 20_000,
		isFinal: isFinalMark,
		now: () => NOW,
	});
	const lines: Record<string, unknown>[] = [];
	const rows = conditionIds.map((id) => ({
		market_id: `prediction-market:polymarket:${id}`,
		token_id: `${id}-yes`,
		executed_shares: 10,
		executed_usdc: 5,
	}));
	const guard = createAssignmentRiskGuard({
		limits: LIMITS,
		read: createAssignmentRiskReader({
			limits: LIMITS,
			algorithmId: "poly.market-maker.two-sided",
			now: () => NOW,
			exposureWindows: async () => ({ night: rows, total: rows }),
			readMarks: (ids) =>
				marks.read(ids, {
					readRest: (rest, counter) => client.readMarkets(rest, counter),
					emit: (fields) => lines.push(fields),
				}),
		}),
	});
	return { guard, marks, requests, lines };
}

async function check(guard: ReturnType<typeof chain>["guard"]) {
	try {
		return guard.readingArrived(await guard.read(), ctx());
	} catch (error) {
		return guard.readFailed(error, ctx());
	}
}

describe("refused Gamma read at the adapter boundary (bug.5289 LIMIT)", () => {
	it("refuses admission when Gamma answers 429 for a mark not in memory", async () => {
		const { guard, requests, lines } = chain([UNFED]);
		const verdict = await check(guard);
		expect(verdict).toEqual({ kind: "refuse", stopReason: "risk_read_failed" });
		expect(requests).toHaveLength(1);
		expect(lines[0]).toMatchObject({ failed: true, venue_calls: 1 });
	});

	it("halts as unreadable after the configured run of refused reads", async () => {
		const { guard } = chain([UNFED]);
		let verdict: Awaited<ReturnType<typeof check>> | undefined;
		for (let i = 0; i < GUARD_UNREADABLE_HALT_AFTER; i += 1) {
			verdict = await check(guard);
		}
		expect(verdict).toMatchObject({
			kind: "halt",
			reason: "risk_unreadable",
			consecutiveFailures: GUARD_UNREADABLE_HALT_AFTER,
		});
	});

	it("still refuses when one mark is fed and another must be read", async () => {
		const { guard, marks } = chain([FED, UNFED]);
		marks.recordFed(
			FED,
			{
				conditionId: FED,
				closed: false,
				tokens: [{ tokenId: `${FED}-yes` }, { tokenId: `${FED}-no` }],
				outcomePrices: [0.5, 0.5],
			},
			NOW,
		);
		expect(await check(guard)).toEqual({
			kind: "refuse",
			stopReason: "risk_read_failed",
		});
	});

	it("needs no Gamma call, so a 429 cannot refuse, when every mark is fed", async () => {
		const { guard, marks, requests } = chain([FED]);
		marks.recordFed(
			FED,
			{
				conditionId: FED,
				closed: false,
				tokens: [{ tokenId: `${FED}-yes` }, { tokenId: `${FED}-no` }],
				outcomePrices: [0.5, 0.5],
			},
			NOW,
		);
		const verdict = await check(guard);
		expect(requests).toHaveLength(0);
		expect(verdict.kind).toBe("admit");
	});
});
