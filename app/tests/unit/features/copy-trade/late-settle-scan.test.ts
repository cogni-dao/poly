// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `tests/unit/features/copy-trade/late-settle-scan`
 * Purpose: The late-settle dry-run tick with a fake result/book client:
 *   books only for facted markets (capped), lineage on log lines, saturation
 *   flags, blocked path and unreadable-source propagation (task.1791071059);
 *   decision book/age/sport fields, provider-refusal histogram, the closedTime
 *   high-water resolution lines and the strict input schema (task.1791071067).
 * Side-effects: none
 * Links: task.1791071059, task.1791071067
 * @internal
 */

import type {
	ClobBookTop,
	ClosedMoneyline,
	ClosedMoneylinesRead,
	SportsMoneylineCandidate,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it, vi } from "vitest";
import {
	ALGORITHM_DEFINITIONS,
	evaluateAlgorithm,
} from "@/features/copy-trade/algorithm-registry";
import { DEFAULT_LATE_SETTLE_CONFIG } from "@/features/copy-trade/late-settle/plan";
import {
	type LateSettleScanClient,
	MAX_BOOK_READS,
	runLateSettleScanTick,
	selectNewResolutions,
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

function closedRow(
	id: string,
	closedAtMs: number | null,
	over: Partial<ClosedMoneyline> = {},
): ClosedMoneyline {
	const finishedAtMs = NOW - 3 * 3_600_000;
	return {
		conditionId: id,
		eventSlug: `cbb-${id}`,
		seriesSlug: "cbb",
		question: `q-${id}`,
		finishedAtMs,
		closedAtMs,
		umaEndDateMs: closedAtMs,
		umaResolutionStatus: "resolved",
		waitMinutes:
			closedAtMs === null ? null : (closedAtMs - finishedAtMs) / 60_000,
		unreadable: closedAtMs === null ? "missing_closed_time" : null,
		...over,
	};
}

function closedRead(
	markets: ClosedMoneyline[],
	saturated = false,
): ClosedMoneylinesRead {
	return { markets, marketsReturned: markets.length, pageSaturated: saturated };
}

function client(
	candidates: SportsMoneylineCandidate[],
	saturated = false,
	closed: ClosedMoneylinesRead = closedRead([]),
): LateSettleScanClient & {
	getBookTop: ReturnType<typeof vi.fn>;
	listRecentlyClosedMoneylines: ReturnType<typeof vi.fn>;
} {
	return {
		listRecentlyClosedMoneylines: vi.fn(async () => closed),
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

	it("logs result age, sport, UMA status and book sizes; unread books are null, never 0", async () => {
		const facted = Array.from({ length: MAX_BOOK_READS + 1 }, (_, i) =>
			candidate(`f${String(i).padStart(2, "0")}`, true),
		);
		const { lines, logger } = fakeLogger();
		await runLateSettleScanTick({
			client: client(facted),
			logger,
			implementationRevision: REVISION,
			now: () => NOW,
		});
		const decisions = lines.filter(
			(l) => l.event === "poly.late_settle.decision",
		);
		const read = decisions.find((d) => d.condition_id === "f00");
		expect(read).toMatchObject({
			result_age_sec: 600,
			result_sport: "cbb",
			uma_resolution_status: "proposed",
			book_read: true,
			bid: 0.95,
			bid_shares: 10,
			ask: 0.97,
			ask_shares: 50,
		});
		// over the book cap: no book read, so every book field is null
		const unread = decisions.find(
			(d) => d.condition_id === `f${String(MAX_BOOK_READS).padStart(2, "0")}`,
		);
		expect(unread).toMatchObject({
			result_age_sec: 600,
			result_sport: "cbb",
			book_read: false,
			bid: null,
			bid_shares: null,
			ask: null,
			ask_shares: null,
		});
	});

	it("puts a refusals histogram keyed by provider refusal on the tick line", async () => {
		const notRead = {
			...candidate("n1", false),
			refusal: "event_not_read" as const,
		};
		const draw = { ...candidate("d1", false), refusal: "draw" as const };
		const { lines, logger } = fakeLogger();
		await runLateSettleScanTick({
			client: client([
				candidate("a", true),
				candidate("b", false),
				candidate("c", false),
				notRead,
				draw,
			]),
			logger,
			implementationRevision: REVISION,
			now: () => NOW,
		});
		const tick = lines.find((l) => l.phase === "tick");
		expect(tick?.refusals).toEqual({ not_final: 2, event_not_read: 1, draw: 1 });
	});

	it("logs each closed condition once per process via the closedTime high-water mark", async () => {
		const t1 = NOW - 60_000;
		const first = closedRead([
			closedRow("c1", t1),
			closedRow("c2", t1 - 1_000),
			// unreadable: no finish stamp / negative interval / no closedTime
			closedRow("u1", t1 - 2_000, {
				finishedAtMs: null,
				waitMinutes: null,
				unreadable: "missing_finished_timestamp",
			}),
			closedRow("u2", t1 - 3_000, {
				waitMinutes: null,
				unreadable: "negative_interval",
			}),
			closedRow("u3", null),
		]);
		const fake = client([candidate("a", true)], false, first);
		const { lines, logger } = fakeLogger();
		const tick1 = await runLateSettleScanTick({
			client: fake,
			logger,
			implementationRevision: REVISION,
			now: () => NOW,
			resolutionHighWaterMs: null,
		});
		const res1 = lines.filter(
			(l) => l.event === "poly.late_settle.resolution",
		);
		expect(res1.map((l) => l.condition_id)).toEqual(["c1", "c2"]);
		expect(res1[0]).toMatchObject({
			finished_at: new Date(NOW - 3 * 3_600_000).toISOString(),
			closed_at: new Date(t1).toISOString(),
			wait_minutes: 179,
			uma_end_date: new Date(t1).toISOString(),
			uma_resolution_status: "resolved",
			series_slug: "cbb",
		});
		expect(res1.every((l) => typeof l.wait_minutes === "number")).toBe(true);
		expect(tick1.resolutionHighWaterMs).toBe(t1);
		expect(lines.find((l) => l.phase === "tick")).toMatchObject({
			resolution_read: "ok",
			resolution_returned: 5,
			resolution_page_saturated: false,
			resolution_logged: 2,
			resolution_unreadable: 3,
			resolution_unreadable_reasons: {
				missing_finished_timestamp: 1,
				negative_interval: 1,
				missing_closed_time: 1,
			},
		});

		// Next tick: same page plus one newer close. Only the new one logs.
		const t2 = NOW + 30_000;
		fake.listRecentlyClosedMoneylines.mockResolvedValue(
			closedRead([closedRow("c3", t2), ...first.markets]),
		);
		const again = fakeLogger();
		const tick2 = await runLateSettleScanTick({
			client: fake,
			logger: again.logger,
			implementationRevision: REVISION,
			now: () => NOW + 60_000,
			resolutionHighWaterMs: tick1.resolutionHighWaterMs,
		});
		expect(
			again.lines
				.filter((l) => l.event === "poly.late_settle.resolution")
				.map((l) => l.condition_id),
		).toEqual(["c3"]);
		expect(tick2.resolutionHighWaterMs).toBe(t2);
		// the closedTime-less row cannot be ordered, so it is counted each read
		expect(again.lines.find((l) => l.phase === "tick")).toMatchObject({
			resolution_logged: 1,
			resolution_unreadable: 1,
		});
	});

	it("flags a possible gap when a saturated page is entirely newer than the mark", () => {
		const page = closedRead(
			[closedRow("x", NOW), closedRow("y", NOW - 1)],
			true,
		);
		expect(selectNewResolutions(page, NOW - 10).gapPossible).toBe(true);
		expect(selectNewResolutions(page, NOW - 1).gapPossible).toBe(false);
		expect(selectNewResolutions(page, null).gapPossible).toBe(false);
	});

	it("reports a failed closed read on the tick line without blocking decisions", async () => {
		const fake = client([candidate("a", true)]);
		fake.listRecentlyClosedMoneylines.mockRejectedValue(
			new Error("unreadable reply /markets"),
		);
		const { lines, logger } = fakeLogger();
		const result = await runLateSettleScanTick({
			client: fake,
			logger,
			implementationRevision: REVISION,
			now: () => NOW,
			resolutionHighWaterMs: 123,
		});
		expect(result.resolutionHighWaterMs).toBe(123);
		expect(
			lines.filter((l) => l.event === "poly.late_settle.decision"),
		).toHaveLength(1);
		expect(lines.find((l) => l.phase === "tick")).toMatchObject({
			resolution_read: "error",
			resolution_error: "unreadable reply /markets",
		});
	});
});

describe("poly.late-settle strict input schema", () => {
	const config = { ...DEFAULT_LATE_SETTLE_CONFIG, allocatedCashUsdc: 100 };
	const evaluate = (input: unknown) =>
		evaluateAlgorithm({
			definition: ALGORITHM_DEFINITIONS["poly.late-settle"],
			input,
			config,
			implementationRevision: REVISION,
			assignmentId: "a",
			correlationId: "c",
		});

	it("blocks malformed candidates instead of throwing in the planner", () => {
		for (const bad of [
			{ nowMs: NOW, candidates: [{}] },
			{ nowMs: NOW, candidates: [{ conditionId: 1 }] },
			{ nowMs: Number.NaN, candidates: [] },
			{ nowMs: NOW, candidates: [], extra: true },
		]) {
			expect(() => evaluate(bad)).not.toThrow();
			expect(evaluate(bad).decision).toMatchObject({
				status: "blocked",
				reason: "invalid_input",
			});
		}
	});

	it("accepts a well-formed candidate (valid control)", () => {
		const input = {
			nowMs: NOW,
			candidates: [
				{
					conditionId: "c",
					slug: "s",
					winningTokenId: "w",
					losingTokenId: "l",
					bestAsk: 0.97,
					opportunityDepthShares: 50,
					tickSize: 0.01,
					minOrderShares: 5,
					makerFeePerShare: 0,
					bookObservedAtMs: NOW,
					resultFact: {
						sourceId: "src",
						sourceUri: "uri",
						eventId: "e",
						gameId: "g",
						winnerTokenId: "w",
						status: "final",
						pendingReview: false,
						publishedAtMs: NOW - 1000,
						observedAtMs: NOW,
					},
				},
			],
		};
		expect(evaluate(input).decision.reason).not.toBe("invalid_input");
	});
});
