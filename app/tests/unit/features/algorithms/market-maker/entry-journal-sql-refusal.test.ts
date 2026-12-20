// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/algorithms/market-maker/entry-journal-sql-refusal`
 * Purpose: bug.5230 — a SQL-refused non-admission entry write is final; a thrown write still retries.
 * Scope: createEntryJournal record/retry only; the writer is a fake.
 * Links: app/src/features/algorithms/market-maker/runtime/lane/entry-journal.ts, https://poly.cognidao.org/knowledge/market-maker-entry-policy
 * @internal
 */

import { describe, expect, it, vi } from "vitest";

import { createEntryJournal } from "@/features/algorithms/market-maker/runtime/lane/entry-journal";
import type { MakerEntry, WriteMakerEntry } from "@/ports";

const NOW = Date.parse("2026-12-20T07:00:00Z");

function spent(): MakerEntry {
	return {
		conditionId: "0x01c5",
		revision: 4,
		phase: "spent",
		eventId: "e1",
		eventSlug: "e-1",
		sport: "nba",
		requiresLivePeriod: false,
		startMs: NOW - 3_600_000,
		endMs: NOW + 3_600_000,
		tokens: [
			{ tokenId: "1", outcome: "Yes" },
			{ tokenId: "2", outcome: "No" },
		],
		armedAtMs: NOW - 7_200_000,
		enteredAtMs: NOW - 3_000_000,
		expiresAtMs: NOW + 86_400_000,
	};
}

function journal(write: WriteMakerEntry) {
	const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
	const j = createEntryJournal(
		{
			scope: {
				billingAccountId: "acct",
				environment: "candidate-a",
				algorithmId: "poly.market-maker.two-sided",
				configHash: "h",
				plannerDigest: "d",
			},
			revision: () => 4,
			write,
			buildSha: "test",
		},
		() => true,
		log as never,
	);
	return { j, log };
}

describe("entry journal sql refusal (bug.5230)", () => {
	it("does not re-queue a sql-refused spent write", async () => {
		const write = vi.fn<WriteMakerEntry>(async () => false);
		const { j, log } = journal(write);

		expect(await j.record(spent())).toBe(false);
		j.retry(NOW);
		await j.drain();
		j.retry(NOW + 60_000);
		await j.drain();

		expect(write).toHaveBeenCalledTimes(1);
		const refusals = log.warn.mock.calls.filter(
			([f]) => (f as { stage?: string }).stage === "sql",
		);
		expect(refusals).toHaveLength(1);
	});

	it("still retries a spent write whose writer threw", async () => {
		const write = vi.fn<WriteMakerEntry>(async () => {
			throw new Error("lock_not_available");
		});
		const { j } = journal(write);

		expect(await j.record(spent())).toBe(false);
		expect(write).toHaveBeenCalledTimes(2); // two attempts in commit
		j.retry(NOW);
		await j.drain();
		expect(write).toHaveBeenCalledTimes(4);
	});

	it("still retries an in_write stale refusal", async () => {
		const write = vi.fn<WriteMakerEntry>(async () => "stale");
		const { j } = journal(write);

		await j.record(spent());
		j.retry(NOW);
		await j.drain();
		expect(write).toHaveBeenCalledTimes(2);
	});
});
