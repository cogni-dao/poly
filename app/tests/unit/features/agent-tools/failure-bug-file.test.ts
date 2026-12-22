// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/agent-tools/failure-bug-file`
 * Purpose: Falsifiers for `core__poly_failure_bug_file` (task.1791071150): the closed-item rule, the
 *   evidence floor, backpressure, the read-back, the one terminal event, and the per-run slot that only
 *   a created bug uses. Pure: every port is a fake.
 * Links: task.1791071150
 */

import type { BoundToolRuntime } from "@cogni/ai-core";
import type { PolyAccountAlgorithmFailuresResponse } from "@cogni/poly-node-contracts";
import { describe, expect, it, vi } from "vitest";

import { limitCountedResultsPerRun } from "@/bootstrap/ai/run-tool-limit";
import {
	type FailureBugItem,
	type FailureBugPorts,
	type FailureBugTerminal,
	type FailureReadResult,
	failureClassLabel,
	fileFailureBug,
	sanitizeCause,
	usesFailureBugRunSlot,
} from "@/features/agent-tools/failure-bug-file";

const ACCOUNT = "0f5e8a19-1111-4222-8333-444455556666";
const ALGORITHM = "poly.market-maker.two-sided";
const NOW = "2026-12-21T12:00:00.000Z";
const ACTOR = "node-ai-principal";

type Row = PolyAccountAlgorithmFailuresResponse["reasons"][number];

const failureRow = (over: Partial<Row> = {}): Row => ({
	class: "failure",
	mode: "paper",
	outcome: "error",
	reason: "venue_rejected",
	decisions: 12,
	markets: 4,
	seconds_in_state: 600,
	open_markets: 1,
	first_at: "2026-12-21T01:00:00.000Z",
	last_at: "2026-12-21T11:00:00.000Z",
	sample_condition_ids: ["0xa", "0xb", "0xc", "0xd"],
	...over,
});

const response = (
	reasons: Row[],
	over: Partial<PolyAccountAlgorithmFailuresResponse> = {},
): PolyAccountAlgorithmFailuresResponse => ({
	billing_account_id: ACCOUNT,
	algorithm_id: ALGORITHM,
	since: "2026-12-20T12:00:00.000Z",
	until: NOW,
	complete: true,
	scanned_rows: 100,
	scan_cap: 20_000,
	scanned_since: "2026-12-20T12:00:00.000Z",
	totals: [],
	reasons,
	omitted_reasons: 0,
	...over,
});

const okRead = (
	reasons: Row[],
	over: Partial<PolyAccountAlgorithmFailuresResponse> = {},
): FailureReadResult => ({
	status: "ok",
	data: response(reasons, over),
	bytes: 500,
});

const LABEL = failureClassLabel(ALGORITHM, failureRow());

const input = {
	account: ACCOUNT,
	algorithm: ALGORITHM,
	mode: "paper",
	outcome: "error",
	reason: "venue_rejected",
	cause: "The venue rejects quotes below the tick size.",
};

type Overrides = Partial<FailureBugPorts> & {
	existing?: FailureBugItem[];
	waiting?: number;
};

function harness(over: Overrides = {}) {
	const events: FailureBugTerminal[] = [];
	const created: {
		title: string;
		summary: string;
		labels: readonly string[];
	}[] = [];
	const reads: { since: string; until: string }[] = [];
	const ports: FailureBugPorts = {
		now: () => NOW,
		environment: "candidate-a",
		build: "abc1234",
		actor: () => ACTOR,
		readFailures: vi.fn(async (q) => {
			reads.push({ since: q.since, until: q.until });
			return okRead([failureRow()]);
		}),
		listByLabel: vi.fn(async () => over.existing ?? []),
		countWaiting: vi.fn(async () => over.waiting ?? 0),
		closedAt: vi.fn(async () => null),
		create: vi.fn(async (c) => {
			created.push(c);
			return {
				id: "bug.9001",
				status: "needs_triage",
				revision: 1,
				labels: c.labels,
			};
		}),
		get: vi.fn(async (id) => ({
			id,
			status: "needs_triage",
			revision: 1,
			labels: [LABEL],
			creator: ACTOR,
		})),
		emit: (e) => events.push(e),
		...over,
	};
	// `existing` and `waiting` are test knobs, not ports.
	return { ports, events, created, reads };
}

const item = (status: string, id = "bug.1"): FailureBugItem => ({
	id,
	status,
	revision: 3,
	labels: [LABEL],
});

describe("core__poly_failure_bug_file: filing", () => {
	it("files one bug from the host's own re-read and reads it back by id", async () => {
		const h = harness();
		const r = await fileFailureBug(h.ports, input);
		expect(r).toMatchObject({
			outcome: "created",
			item_id: "bug.9001",
			revision: 1,
			label: LABEL,
			work_status: "needs_triage",
			creator: ACTOR,
		});
		expect(LABEL).toBe(`failure-class:${ALGORITHM}:paper:error:venue_rejected`);
		expect(h.ports.get).toHaveBeenCalledWith("bug.9001");
		// The body is the host's: counts from the row, the alias and never the full account id.
		const body = h.created[0]?.summary ?? "";
		expect(body).toContain("Markets: 4");
		expect(body).toContain("Decisions: 12");
		expect(body).toContain("0f5e8a19");
		expect(body).not.toContain(ACCOUNT);
		expect(body).toContain("0xa, 0xb, 0xc");
		expect(body).not.toContain("0xd");
		expect(body).toContain("Agent hypothesis (unverified)");
		expect(body).toContain("candidate-a");
		expect(h.events).toHaveLength(1);
		expect(h.events[0]).toMatchObject({
			outcome: "created",
			itemId: "bug.9001",
		});
	});

	it("builds the label from the matched row; a null reason reads none", async () => {
		const row = failureRow({ reason: null });
		const h = harness({ readFailures: vi.fn(async () => okRead([row])) });
		const r = await fileFailureBug(h.ports, { ...input, reason: null });
		expect(r.label).toBe(`failure-class:${ALGORITHM}:paper:error:none`);
	});

	it("quotes the cause without links, headings or mentions, cut at 600 characters", async () => {
		const h = harness();
		await fileFailureBug(h.ports, {
			...input,
			cause: `# Boom\nSee [docs](https://evil.example/x) and https://evil.example/y @everyone ${"x".repeat(900)}`,
		});
		const body = h.created[0]?.summary ?? "";
		expect(body).not.toContain("evil.example");
		expect(body).not.toContain("@everyone");
		expect(body).not.toContain("# Boom");
		const quoted = body.split("> ")[1] ?? "";
		expect(quoted.length).toBeLessThanOrEqual(600);
		expect(sanitizeCause("a".repeat(700))).toHaveLength(600);
	});

	it("never writes a full account id, even when the model puts one in the cause", async () => {
		const h = harness();
		await fileFailureBug(h.ports, {
			...input,
			cause: `Account ${ACCOUNT} and ${ACCOUNT.toUpperCase()} held missing_facts.`,
		});
		const body = h.created[0]?.summary ?? "";
		expect(body.toLowerCase()).not.toContain(ACCOUNT);
		expect(body).toContain(`${ACCOUNT.slice(0, 8)}…`);
	});
});

describe("core__poly_failure_bug_file: gates before any write", () => {
	it("refuses a partial read", async () => {
		const h = harness({
			readFailures: vi.fn(async () =>
				okRead([failureRow()], { complete: false }),
			),
		});
		const r = await fileFailureBug(h.ports, input);
		expect(r).toMatchObject({ outcome: "refused", reason: "read_incomplete" });
		expect(h.ports.create).not.toHaveBeenCalled();
	});

	it("refuses a too-large read and a read error, each typed", async () => {
		for (const reason of [
			"read_too_large",
			"source_unavailable",
			"no_readable_account",
		] as const) {
			const h = harness({
				readFailures: vi.fn(async () => ({
					status: "refused" as const,
					reason,
				})),
			});
			expect(await fileFailureBug(h.ports, input)).toMatchObject({
				outcome: "refused",
				reason,
			});
			expect(h.ports.create).not.toHaveBeenCalled();
		}
		const throwing = harness({
			readFailures: vi.fn(async () => {
				throw new Error("boom");
			}),
		});
		expect(await fileFailureBug(throwing.ports, input)).toMatchObject({
			reason: "read_failed",
		});
	});

	it("refuses a row the read did not return, and a hold or acting row", async () => {
		const missing = harness();
		expect(
			await fileFailureBug(missing.ports, { ...input, reason: "other" }),
		).toMatchObject({ reason: "row_not_found" });
		for (const cls of ["expected_hold", "acting"] as const) {
			const h = harness({
				readFailures: vi.fn(async () => okRead([failureRow({ class: cls })])),
			});
			expect(await fileFailureBug(h.ports, input)).toMatchObject({
				reason: "not_a_failure",
			});
		}
		const unclassified = harness({
			readFailures: vi.fn(async () =>
				okRead([failureRow({ class: "unclassified" })]),
			),
		});
		expect((await fileFailureBug(unclassified.ports, input)).outcome).toBe(
			"created",
		);
	});

	it("holds the evidence floor: 3 markets or 1,800 seconds", async () => {
		const cases: [Partial<Row>, boolean][] = [
			[{ markets: 2, seconds_in_state: 1_799 }, false],
			[{ markets: 3, seconds_in_state: 0 }, true],
			[{ markets: 1, seconds_in_state: 1_800 }, true],
		];
		for (const [over, files] of cases) {
			const h = harness({
				readFailures: vi.fn(async () => okRead([failureRow(over)])),
			});
			const r = await fileFailureBug(h.ports, input);
			expect(r.outcome).toBe(files ? "created" : "refused");
			if (!files) expect(r.reason).toBe("below_floor");
		}
	});

	it("refuses a malformed account id before any read", async () => {
		const h = harness();
		const r = await fileFailureBug(h.ports, {
			...input,
			account: "not-a-uuid",
		});
		expect(r).toMatchObject({ reason: "invalid_input" });
		expect(h.ports.readFailures).not.toHaveBeenCalled();
	});

	it("applies backpressure at 5 failure items waiting at needs_triage, not at 4", async () => {
		const full = harness({ countWaiting: vi.fn(async () => 5) });
		expect(await fileFailureBug(full.ports, input)).toMatchObject({
			outcome: "refused",
			reason: "backpressure",
		});
		expect(full.ports.create).not.toHaveBeenCalled();
		expect(full.ports.countWaiting).toHaveBeenCalledWith(5);
		const room = harness({ countWaiting: vi.fn(async () => 4) });
		expect((await fileFailureBug(room.ports, input)).outcome).toBe("created");
	});

	it("an `exists` answer is not blocked by backpressure", async () => {
		const h = harness({
			listByLabel: vi.fn(async () => [item("needs_triage")]),
			countWaiting: vi.fn(async () => 9),
		});
		expect((await fileFailureBug(h.ports, input)).outcome).toBe("exists");
	});
});

describe("core__poly_failure_bug_file: closed items", () => {
	it("an open item answers exists with its id and writes nothing", async () => {
		for (const status of ["needs_triage", "needs_implement", "blocked"]) {
			const h = harness({
				listByLabel: vi.fn(async () => [item(status, "bug.7")]),
			});
			const r = await fileFailureBug(h.ports, input);
			expect(r).toMatchObject({
				outcome: "exists",
				item_id: "bug.7",
				work_status: status,
			});
			expect(h.ports.create).not.toHaveBeenCalled();
			expect(h.events[0]).toMatchObject({ outcome: "exists", itemId: "bug.7" });
		}
	});

	it("a cancelled item is never refiled, even with an old done item beside it", async () => {
		const h = harness({
			listByLabel: vi.fn(async () => [
				item("done", "bug.2"),
				item("cancelled", "bug.3"),
			]),
		});
		expect(await fileFailureBug(h.ports, input)).toMatchObject({
			outcome: "refused",
			reason: "cancelled",
		});
		expect(h.ports.create).not.toHaveBeenCalled();
	});

	it("a done item refiles only when the re-read from its close time still meets the floor", async () => {
		const closed = "2026-12-21T06:00:00.000Z";
		const h = harness({
			listByLabel: vi.fn(async () => [item("done")]),
			closedAt: vi.fn(async () => closed),
		});
		const r = await fileFailureBug(h.ports, input);
		expect(r.outcome).toBe("created");
		// First the 24 h read, then the re-read from the close time.
		expect(h.reads).toHaveLength(2);
		expect(h.reads[1]).toEqual({ since: closed, until: NOW });
	});

	it("clamps the re-read to the read's 7-day maximum", async () => {
		const h = harness({
			listByLabel: vi.fn(async () => [item("done")]),
			closedAt: vi.fn(async () => "2026-11-01T00:00:00.000Z"),
		});
		await fileFailureBug(h.ports, input);
		expect(h.reads[1]?.since).toBe("2026-12-14T12:00:00.000Z");
	});

	it("does not refile a done item whose failure is gone or under the floor since it closed", async () => {
		for (const second of [
			okRead([]),
			okRead([failureRow({ markets: 1, seconds_in_state: 10 })]),
		]) {
			const read = vi
				.fn<FailureBugPorts["readFailures"]>()
				.mockResolvedValueOnce(okRead([failureRow()]))
				.mockResolvedValueOnce(second);
			const h = harness({
				readFailures: read,
				listByLabel: vi.fn(async () => [item("done")]),
				closedAt: vi.fn(async () => "2026-12-21T06:00:00.000Z"),
			});
			expect(await fileFailureBug(h.ports, input)).toMatchObject({
				outcome: "refused",
				reason: "not_recurring",
			});
			expect(h.ports.create).not.toHaveBeenCalled();
		}
	});

	it("refuses when the re-read from a done item's close time errors", async () => {
		const read = vi
			.fn<FailureBugPorts["readFailures"]>()
			.mockResolvedValueOnce(okRead([failureRow()]))
			.mockResolvedValueOnce({
				status: "refused",
				reason: "source_unavailable",
			});
		const h = harness({
			readFailures: read,
			listByLabel: vi.fn(async () => [item("done")]),
			closedAt: vi.fn(async () => "2026-12-21T06:00:00.000Z"),
		});
		expect(await fileFailureBug(h.ports, input)).toMatchObject({
			outcome: "refused",
			reason: "source_unavailable",
		});
		expect(h.ports.create).not.toHaveBeenCalled();
	});

	it("refuses when the dedupe list cannot be read, or a done item has no close time", async () => {
		const noList = harness({
			listByLabel: vi.fn(async () => {
				throw new Error("down");
			}),
		});
		expect(await fileFailureBug(noList.ports, input)).toMatchObject({
			reason: "dedupe_unavailable",
		});
		const noTime = harness({
			listByLabel: vi.fn(async () => [item("done")]),
			closedAt: vi.fn(async () => null),
		});
		expect(await fileFailureBug(noTime.ports, input)).toMatchObject({
			reason: "dedupe_unavailable",
		});
		expect(noTime.ports.create).not.toHaveBeenCalled();
	});
});

describe("core__poly_failure_bug_file: read-back and the terminal event", () => {
	it("fails on any read-back mismatch and still names the item so it is not refiled", async () => {
		const mismatches: Partial<FailureBugItem>[] = [
			{ status: "needs_design" },
			{ labels: ["failure-class:other"] },
			{ creator: "someone-else" },
			{ id: "bug.other" },
		];
		for (const m of mismatches) {
			const h = harness({
				get: vi.fn(async (id) => ({
					id,
					status: "needs_triage",
					revision: 1,
					labels: [LABEL],
					creator: ACTOR,
					...m,
				})),
			});
			const r = await fileFailureBug(h.ports, input);
			expect(r).toMatchObject({
				outcome: "refused",
				reason: "readback_mismatch",
			});
			expect(r.item_id).toBeTruthy();
		}
		const gone = harness({ get: vi.fn(async () => null) });
		expect(await fileFailureBug(gone.ports, input)).toMatchObject({
			reason: "readback_mismatch",
			item_id: "bug.9001",
		});
	});

	it("a failed create is a typed refusal with no item", async () => {
		const h = harness({
			create: vi.fn(async () => {
				throw new Error("store down");
			}),
		});
		const r = await fileFailureBug(h.ports, input);
		expect(r).toMatchObject({ outcome: "refused", reason: "create_failed" });
		expect(r.item_id).toBeUndefined();
	});

	it("a run with no acting principal writes nothing", async () => {
		const h = harness({
			actor: () => {
				throw new Error("no principal");
			},
		});
		expect(await fileFailureBug(h.ports, input)).toMatchObject({
			reason: "create_failed",
		});
		expect(h.ports.create).not.toHaveBeenCalled();
	});

	it("emits exactly one terminal event on every path, never with the full account id", async () => {
		const paths: Overrides[] = [
			{},
			{ listByLabel: vi.fn(async () => [item("needs_triage")]) },
			{ countWaiting: vi.fn(async () => 5) },
			{
				readFailures: vi.fn(async () => ({
					status: "refused" as const,
					reason: "read_failed" as const,
				})),
			},
			{ get: vi.fn(async () => null) },
		];
		for (const over of paths) {
			const h = harness(over);
			await fileFailureBug(h.ports, input);
			expect(h.events).toHaveLength(1);
			expect(JSON.stringify(h.events[0])).not.toContain(ACCOUNT);
			expect(h.events[0]?.accountAlias).toBe("0f5e8a19");
		}
		const refused = harness({ countWaiting: vi.fn(async () => 5) });
		await fileFailureBug(refused.ports, input);
		expect(refused.events[0]).toMatchObject({
			outcome: "refused",
			reason: "backpressure",
		});
	});
});

describe("limitCountedResultsPerRun: only a created bug uses the slot", () => {
	const runtime = (outcomes: string[]): BoundToolRuntime => {
		const queue = [...outcomes];
		return {
			id: "core__poly_failure_bug_file",
			exec: vi.fn(async () => ({ outcome: queue.shift() ?? "created" })),
		} as unknown as BoundToolRuntime;
	};
	const limited = (rt: BoundToolRuntime) =>
		limitCountedResultsPerRun(rt, {
			max: 1,
			counts: usesFailureBugRunSlot,
			exhausted: () => ({ outcome: "refused", reason: "run_slot_used" }),
		});
	const call = (rt: BoundToolRuntime) =>
		rt.exec({} as never, {} as never) as Promise<{
			outcome: string;
			reason?: string;
		}>;

	it("refused and exists answers keep the slot; the first created uses it", async () => {
		const inner = runtime(["refused", "exists", "created", "created"]);
		const rt = limited(inner);
		expect((await call(rt)).outcome).toBe("refused");
		expect((await call(rt)).outcome).toBe("exists");
		expect((await call(rt)).outcome).toBe("created");
		expect(await call(rt)).toEqual({
			outcome: "refused",
			reason: "run_slot_used",
		});
		expect(inner.exec).toHaveBeenCalledTimes(3);
	});

	it("a readback_mismatch landed a write, so it uses the slot too", async () => {
		const inner: BoundToolRuntime = {
			id: "core__poly_failure_bug_file",
			exec: vi
				.fn()
				.mockResolvedValueOnce({
					outcome: "refused",
					reason: "readback_mismatch",
				})
				.mockResolvedValue({ outcome: "created" }),
		} as unknown as BoundToolRuntime;
		const rt = limited(inner);
		expect((await call(rt)).reason).toBe("readback_mismatch");
		expect(await call(rt)).toEqual({
			outcome: "refused",
			reason: "run_slot_used",
		});
		expect(inner.exec).toHaveBeenCalledTimes(1);
		expect(
			usesFailureBugRunSlot({ outcome: "refused", reason: "backpressure" }),
		).toBe(false);
	});

	it("two calls in one model turn cannot both create", async () => {
		const inner = runtime(["created", "created"]);
		const rt = limited(inner);
		const [a, b] = await Promise.all([call(rt), call(rt)]);
		expect([a.outcome, b.outcome].sort()).toEqual(["created", "refused"]);
		expect(inner.exec).toHaveBeenCalledTimes(1);
	});

	it("a throwing call does not use the slot", async () => {
		const exec = vi
			.fn()
			.mockRejectedValueOnce(new Error("denied"))
			.mockResolvedValueOnce({ outcome: "created" });
		const rt = limited({ id: "x", exec } as unknown as BoundToolRuntime);
		await expect(call(rt)).rejects.toThrow("denied");
		expect((await call(rt)).outcome).toBe("created");
	});
});
