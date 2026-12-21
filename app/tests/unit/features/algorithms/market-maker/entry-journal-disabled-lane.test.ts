// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/algorithms/market-maker/entry-journal-disabled-lane`
 * Purpose: task.1791071193 — a lane the control fence reads Off writes no armed, unarmed or spent entry row (bug.5249); entering and active still write.
 * Scope: createEntryJournal record only; the writer and the fence are fakes.
 * Links: app/src/features/algorithms/market-maker/runtime/lane/entry-journal.ts, https://poly.cognidao.org/knowledge/poly-runtime-budgets
 * @internal
 */

import { describe, expect, it, vi } from "vitest";

import { createEntryJournal } from "@/features/algorithms/market-maker/runtime/lane/entry-journal";
import { createMakerControlFence } from "@/features/algorithms/market-maker/runtime/maker-control";
import type { MakerEntry, WriteMakerEntry } from "@/ports";

const NOW = Date.parse("2026-12-21T07:00:00Z");

function entry(phase: MakerEntry["phase"], revision = 4): MakerEntry {
	return {
		conditionId: "0x01c5",
		revision,
		phase,
		eventId: "e1",
		eventSlug: "e-1",
		sport: "nba",
		requiresLivePeriod: false,
		startMs: NOW,
		endMs: NOW + 3_600_000,
		tokens: [
			{ tokenId: "1", outcome: "Yes" },
			{ tokenId: "2", outcome: "No" },
		],
		armedAtMs: NOW - 1000,
		enteredAtMs: phase === "armed" || phase === "unarmed" ? null : NOW,
		expiresAtMs: NOW + 86_400_000,
	};
}

function journal(
	write: WriteMakerEntry,
	disabled?: (revision: number) => boolean,
) {
	const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
	return createEntryJournal(
		{
			scope: {
				billingAccountId: "acct",
				environment: "preview",
				algorithmId: "poly.market-maker.two-sided",
				configHash: "h",
				plannerDigest: "d",
			},
			revision: () => 4,
			...(disabled ? { disabled } : {}),
			write,
			buildSha: "test",
		},
		() => true,
		log as never,
	);
}

describe("entry journal on a disabled lane (task.1791071193)", () => {
	it("skips armed and unarmed rows while the fence reads Off at that revision", async () => {
		const write = vi.fn<WriteMakerEntry>(async () => "written");
		const j = journal(write, (rev) => rev === 4);
		expect(await j.record(entry("armed"))).toBe(false);
		expect(await j.record(entry("unarmed"))).toBe(false);
		j.retry(NOW);
		await j.drain();
		expect(write).not.toHaveBeenCalled();
	});

	it("still writes entering and active while Off (orders may rest on the venue)", async () => {
		const write = vi.fn<WriteMakerEntry>(async () => "written");
		const j = journal(write, () => true);
		expect(await j.record(entry("entering"))).toBe(true);
		expect(await j.record(entry("active"))).toBe(true);
		expect(write).toHaveBeenCalledTimes(2);
	});

	it("skips a spent row while the fence reads Off at that revision (bug.5249)", async () => {
		const write = vi.fn<WriteMakerEntry>(async () => "written");
		const j = journal(write, (rev) => rev === 4);
		expect(await j.record(entry("spent"))).toBe(false);
		await j.drain();
		expect(write).not.toHaveBeenCalled();
	});

	it("writes a spent row when the fence does not read Off at the entry's revision", async () => {
		const write = vi.fn<WriteMakerEntry>(async () => "written");
		const j = journal(write, (rev) => rev === 3);
		expect(await j.record(entry("spent", 4))).toBe(true);
		const none = journal(write);
		expect(await none.record(entry("spent"))).toBe(true);
		expect(write).toHaveBeenCalledTimes(2);
	});

	it("writes armed when the fence does not read Off at this revision", async () => {
		const write = vi.fn<WriteMakerEntry>(async () => "written");
		const j = journal(write, (rev) => rev === 3);
		expect(await j.record(entry("armed", 4))).toBe(true);
		expect(write).toHaveBeenCalledTimes(1);
	});

	it("writes armed when no fence predicate is wired", async () => {
		const write = vi.fn<WriteMakerEntry>(async () => "written");
		const j = journal(write);
		expect(await j.record(entry("armed"))).toBe(true);
	});

	it("a skipped unarmed supersedes a queued armed write that has not started", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const write = vi.fn<WriteMakerEntry>(async () => {
			await gate;
			return "written";
		});
		let off = false;
		const j = journal(write, () => off);
		const inFlight = j.record(entry("entering")); // occupies the writer
		const queued = j.record(entry("armed")); // queued behind it, supersedes entering
		off = true;
		expect(await j.record(entry("unarmed"))).toBe(false); // skipped, supersedes queued
		release();
		await j.drain();
		expect(await queued).toBe(false);
		await inFlight;
	});

	it("a control read that is a minute old still skips armed, unarmed and spent (bug.5242, bug.5249)", async () => {
		let now = 1000;
		const fence = createMakerControlFence(() => now);
		fence.update("acct", { enabled: false, revision: 4 });
		now += 60_000; // control reads failing for a minute: the five-second window is long gone
		expect(fence.isOff("acct", 4)).toBe(false);
		const write = vi.fn<WriteMakerEntry>(async () => "written");
		const j = journal(write, (rev) => fence.isOffAtRevision("acct", rev));
		expect(await j.record(entry("armed"))).toBe(false);
		expect(await j.record(entry("unarmed"))).toBe(false);
		expect(write).not.toHaveBeenCalled();
		expect(await j.record(entry("spent"))).toBe(false);
		expect(write).not.toHaveBeenCalled();
		expect(await j.record(entry("entering"))).toBe(true);
		expect(write).toHaveBeenCalledTimes(1);
	});

	it("a skipped spent supersedes a queued armed write that has not started", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const write = vi.fn<WriteMakerEntry>(async () => {
			await gate;
			return "written";
		});
		let off = false;
		const j = journal(write, () => off);
		const inFlight = j.record(entry("entering"));
		const queued = j.record(entry("armed"));
		off = true;
		expect(await j.record(entry("spent"))).toBe(false);
		release();
		await j.drain();
		expect(await queued).toBe(false);
		await inFlight;
	});
});
