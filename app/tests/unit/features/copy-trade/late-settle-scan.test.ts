// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `tests/unit/features/copy-trade/late-settle-scan`
 * Purpose: The late-settle dry-run tick with a fake result/book client:
 *   books only for facted markets (capped), lineage on log lines, saturation
 *   flags, blocked path and unreadable-source propagation (task.1791071059).
 * Side-effects: none
 * Links: task.1791071059
 * @internal
 */

import type {
	ClobBookTop,
	SportsMoneylineCandidate,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it, vi } from "vitest";
import {
	type LateSettleScanClient,
	MAX_BOOK_READS,
	runLateSettleScanTick,
} from "@/features/copy-trade/late-settle/scan";

const NOW = 1_800_000_000_000;
const REVISION = "a".repeat(40);

function candidate(id: string, facted: boolean): SportsMoneylineCandidate {
	return {
		eventSlug: `slug-${id}`,
		conditionId: id,
		question: `q-${id}`,
		winningTokenId: facted ? `${id}-w` : null,
		losingTokenId: facted ? `${id}-l` : null,
		tickSize: 0.01,
		minOrderShares: 5,
		makerFeePerShare: 0,
		umaResolutionStatus: "proposed",
		refusal: facted ? null : "not_final",
		fact: facted
			? {
					sourceId: "polymarket-gamma-sports-events",
					sourceUri: `https://gamma/events/slug/slug-${id}`,
					eventId: `e-${id}`,
					gameId: `g-${id}`,
					sport: "cbb",
					winnerTokenId: `${id}-w`,
					winnerName: "W",
					score: "80-70",
					period: "VFT",
					status: "final",
					pendingReview: false,
					publishedAtMs: NOW - 600_000,
					observedAtMs: NOW,
				}
			: null,
	};
}

function fakeLogger() {
	const lines: Record<string, unknown>[] = [];
	const make = (bindings: Record<string, unknown>) => {
		const emit = (obj: Record<string, unknown>) =>
			lines.push({ ...bindings, ...obj });
		return {
			info: emit,
			warn: emit,
			error: emit,
			debug: emit,
			child: (more: Record<string, unknown>) => make({ ...bindings, ...more }),
		};
	};
	return { lines, logger: make({}) as never };
}

function client(
	candidates: SportsMoneylineCandidate[],
	saturated = false,
): LateSettleScanClient & { getBookTop: ReturnType<typeof vi.fn> } {
	return {
		listOfficialFinalMoneylines: vi.fn(async () => ({
			candidates,
			marketsReturned: candidates.length,
			pageSaturated: saturated,
			finishedEvents: candidates.filter((c) => c.fact).length,
			eventsRead: candidates.filter((c) => c.fact).length,
		})),
		getBookTop: vi.fn(
			async (tokenId: string): Promise<ClobBookTop> => ({
				tokenId,
				bestAsk: 0.97,
				bestAskShares: 50,
				bestBid: 0.95,
				bestBidShares: 10,
				tickSize: 0.01,
				minOrderShares: 5,
				observedAtMs: NOW,
			}),
		),
	};
}

describe("runLateSettleScanTick", () => {
	it("reads books only for facted markets, capped, and logs lineage + saturation", async () => {
		const facted = Array.from({ length: MAX_BOOK_READS + 5 }, (_, i) =>
			candidate(`f${String(i).padStart(2, "0")}`, true),
		);
		const fake = client([...facted, candidate("bookonly", false)], true);
		const { lines, logger } = fakeLogger();
		const result = await runLateSettleScanTick({
			client: fake,
			logger,
			implementationRevision: REVISION,
			now: () => NOW,
		});
		expect(fake.getBookTop).toHaveBeenCalledTimes(MAX_BOOK_READS);
		expect(
			fake.getBookTop.mock.calls.every(([token]) =>
				String(token).endsWith("-w"),
			),
		).toBe(true);
		const bookOnly = result.plan?.rows.find((r) => r.conditionId === "bookonly");
		expect(bookOnly).toMatchObject({ reason: "not_eligible" });
		const tick = lines.find(
			(l) => l.event === "poly.late_settle.scan" && l.phase === "tick",
		);
		expect(tick).toMatchObject({
			algorithm_id: "poly.late-settle",
			page_saturated: true,
			events_returned: MAX_BOOK_READS + 6,
			book_reads: MAX_BOOK_READS,
		});
		for (const key of [
			"algorithm_version_id",
			"config_hash",
			"input_snapshot_id",
			"assignment_id",
			"correlation_id",
		]) {
			expect(tick).toHaveProperty(key);
		}
		const decisions = lines.filter(
			(l) => l.event === "poly.late_settle.decision",
		);
		// only rows with an official final get a decision line
		expect(decisions).toHaveLength(MAX_BOOK_READS + 5);
		expect(tick).toMatchObject({
			book_targets: MAX_BOOK_READS + 5,
			book_cap_hit: true,
		});
		expect(decisions.every((d) => d.algorithm_id === "poly.late-settle")).toBe(
			true,
		);
		// tail stop is unapproved: book-read facted rows are tail_stop with wouldAllocate
		expect(tick?.reasons).toMatchObject({ allocated: 0 });
	});

	it("keys books by token so two markets never share or overwrite a book", async () => {
		const a = candidate("a", true);
		const b = candidate("b", true);
		const fake = client([a, b]);
		fake.getBookTop = vi.fn(
			async (tokenId: string): Promise<ClobBookTop> => ({
				tokenId,
				bestAsk: tokenId === "a-w" ? 0.96 : 0.98,
				bestAskShares: 50,
				bestBid: null,
				bestBidShares: null,
				tickSize: 0.01,
				minOrderShares: 5,
				observedAtMs: NOW,
			}),
		);
		const { logger } = fakeLogger();
		const result = await runLateSettleScanTick({
			client: fake,
			logger,
			implementationRevision: REVISION,
			now: () => NOW,
		});
		const asks = Object.fromEntries(
			(result.plan?.rows ?? []).map((r) => [r.conditionId, r.ask]),
		);
		expect(asks).toEqual({ a: 0.96, b: 0.98 });
	});

	it("logs blocked when the revision cannot bind lineage", async () => {
		const { lines, logger } = fakeLogger();
		const result = await runLateSettleScanTick({
			client: client([candidate("a", true)]),
			logger,
			implementationRevision: "not-a-sha",
			now: () => NOW,
		});
		expect(result.plan).toBeNull();
		expect(lines.find((l) => l.phase === "blocked")).toMatchObject({
			reason: "invalid_input",
		});
	});

	it("propagates an unreadable source reply instead of reporting no markets", async () => {
		const { logger } = fakeLogger();
		const broken = client([]);
		broken.listOfficialFinalMoneylines = vi.fn(async () => {
			throw new Error("unreadable reply /markets");
		});
		await expect(
			runLateSettleScanTick({
				client: broken,
				logger,
				implementationRevision: REVISION,
				now: () => NOW,
			}),
		).rejects.toThrow("unreadable reply");
	});
});
