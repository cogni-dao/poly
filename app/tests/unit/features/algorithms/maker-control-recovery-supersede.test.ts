import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * bug.5307: the recovery guard is keyed by revision. A recovery for an older
 * revision that never settles does not hold a newer enable; a newer Off still
 * waits behind it; a lane stop that never settles still holds `busy`, and the
 * blocked enable is reported once per revision.
 */
const VALID_POLICY = {
	market: { kind: "ranked_universe" as const, liveSlots: 1, paperSlots: 0 },
	config: {
		pairSum: 0.99,
		levels: 1 as const,
		sizeShares: 5,
		maxSpreadCents: 10,
		inventoryCapShares: 10,
		marketCapUsd: 20,
		realizedLegCap: false,
	},
	maxMarkets: 1,
	risk: { nightLossStopUsd: 30, lossBudgetUsd: 100, maxOpenCostUsd: 100 },
};

const NEVER = new Promise<never>(() => {});

function deferred<T>() {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

async function harness(opts: {
	row: { desiredEnabled: boolean; revision: number };
	resolveVenue?: () => Promise<null>;
}) {
	const { startMakerControlRuntime } = await import(
		"@/features/algorithms/market-maker/runtime"
	);
	const row = {
		billingAccountId: "acct",
		environment: "preview",
		algorithmId: "poly.market-maker.two-sided",
		config: VALID_POLICY,
		riskStart: new Date(0),
		updatedAt: new Date(),
		...opts.row,
	};
	const emit = vi.fn();
	const setObservation = vi.fn(async () => {});
	const recoveryPage = vi.fn(async () => []);
	const slateWrites: Array<Record<string, unknown>> = [];
	const runtime = startMakerControlRuntime({
		environment: "preview",
		leaderEpoch: 1,
		buildSha: "sha",
		current: () => true,
		emit,
		store: {
			listMakerControls: vi.fn(async () => [{ ...row }]),
			setObservation,
			setObservationSlate: vi.fn(
				async (_key: unknown, val: { slate: Record<string, unknown> }) => {
					slateWrites.push(val.slate);
					return true;
				},
			),
		},
		ledger: {
			listMakerRecoveryPage: recoveryPage,
			updateStatus: vi.fn(),
		} as never,
		executor: async () => ({}) as never,
		...(opts.resolveVenue ? { resolveVenue: opts.resolveVenue } : {}),
	});
	const stop = vi.fn(async () => {});
	const boot = vi.fn(async () => stop);
	runtime.setBoot(boot);
	const observed = () =>
		setObservation.mock.calls.map(
			([, v]) => v as { observedRevision: number; stopStatus: string },
		);
	return {
		runtime,
		row,
		emit,
		boot,
		stop,
		recoveryPage,
		observed,
		setObservation,
		slateWrites,
	};
}

afterEach(() => vi.useRealTimers());

const phasesOf = (emit: { mock: { calls: unknown[][] } }, phase: string) =>
	emit.mock.calls
		.map(([f]) => f as Record<string, unknown>)
		.filter((f) => f.phase === phase);

describe("bug.5307: the recovery guard is keyed by revision", () => {
	it("an enable at a newer revision starts its own recovery while the older one never settles", async () => {
		vi.useFakeTimers();
		let calls = 0;
		const h = await harness({
			row: { desiredEnabled: false, revision: 1 },
			resolveVenue: () => {
				calls += 1;
				return calls === 1 ? (NEVER as Promise<null>) : Promise.resolve(null);
			},
		});
		try {
			await vi.advanceTimersByTimeAsync(35_000);
			expect(h.observed().every((o) => o.observedRevision === 1)).toBe(true);
			h.row.desiredEnabled = true;
			h.row.revision = 2;
			await vi.advanceTimersByTimeAsync(20_000);
			expect(calls).toBe(2);
			expect(h.boot).toHaveBeenCalledTimes(1);
			expect(
				h
					.observed()
					.filter((o) => o.observedRevision === 2 && o.stopStatus === "ENABLED")
					.length,
			).toBeGreaterThanOrEqual(1);
		} finally {
			await h.runtime.stop();
		}
	});

	it("a superseded recovery that settles late neither deletes the newer entry nor admits the older revision", async () => {
		vi.useFakeTimers();
		const first = deferred<null>();
		const second = deferred<null>();
		let calls = 0;
		const h = await harness({
			row: { desiredEnabled: true, revision: 1 },
			resolveVenue: () => {
				calls += 1;
				if (calls === 1) return first.promise;
				if (calls === 2) return second.promise;
				return Promise.resolve(null);
			},
		});
		try {
			await vi.advanceTimersByTimeAsync(20_000);
			expect(calls).toBe(1);
			h.row.revision = 2;
			await vi.advanceTimersByTimeAsync(10_000);
			expect(calls).toBe(2);
			// The older recovery settles while the newer one is still pending.
			first.resolve(null);
			await vi.advanceTimersByTimeAsync(20_000);
			// An unconditional delete would let the poll start a third recovery for revision 2.
			expect(calls).toBe(2);
			expect(h.boot).not.toHaveBeenCalled();
			expect(h.observed().filter((o) => o.observedRevision === 1)).toHaveLength(
				0,
			);
			second.resolve(null);
			await vi.advanceTimersByTimeAsync(20_000);
			expect(calls).toBe(2);
			expect(h.boot).toHaveBeenCalledTimes(1);
			expect(
				h
					.observed()
					.every((o) => o.observedRevision === 2 && o.stopStatus === "ENABLED"),
			).toBe(true);
		} finally {
			await h.runtime.stop();
		}
	});

	it("a superseded recovery that fails late changes nothing for the newer revision", async () => {
		vi.useFakeTimers();
		const first = deferred<null>();
		let calls = 0;
		const h = await harness({
			row: { desiredEnabled: true, revision: 1 },
			resolveVenue: () => {
				calls += 1;
				return calls === 1 ? first.promise : Promise.resolve(null);
			},
		});
		try {
			await vi.advanceTimersByTimeAsync(20_000);
			h.row.revision = 2;
			await vi.advanceTimersByTimeAsync(30_000);
			expect(h.boot).toHaveBeenCalledTimes(1);
			// The older recovery wakes up and fails: it may log and set its own backoff.
			first.reject(new Error("maker_stop_superseded"));
			await vi.advanceTimersByTimeAsync(60_000);
			expect(
				phasesOf(h.emit, "recovery_failed").every((f) => f.revision === 1),
			).toBe(true);
			expect(h.boot).toHaveBeenCalledTimes(1);
			expect(h.stop).not.toHaveBeenCalled();
			expect(h.observed().filter((o) => o.observedRevision === 1)).toHaveLength(
				0,
			);
			expect(
				h
					.observed()
					.filter((o) => o.observedRevision === 2)
					.every((o) => o.stopStatus === "ENABLED"),
			).toBe(true);
		} finally {
			await h.runtime.stop();
		}
	});

	it("a newer Off behind a pending recovery only heartbeats; it starts no recovery", async () => {
		vi.useFakeTimers();
		let calls = 0;
		const h = await harness({
			row: { desiredEnabled: true, revision: 1 },
			resolveVenue: () => {
				calls += 1;
				return NEVER as Promise<null>;
			},
		});
		try {
			await vi.advanceTimersByTimeAsync(20_000);
			h.row.desiredEnabled = false;
			h.row.revision = 2;
			await vi.advanceTimersByTimeAsync(95_000);
			const off = h.observed().filter((o) => o.observedRevision === 2);
			expect(off.length).toBeGreaterThanOrEqual(2);
			expect(
				off.every(
					(o) => o.stopStatus === "STOPPING" || o.stopStatus === "UNCONFIRMED",
				),
			).toBe(true);
			expect(calls).toBe(1);
			expect(h.recoveryPage).not.toHaveBeenCalled();
			expect(phasesOf(h.emit, "recovery_superseded")).toHaveLength(0);
		} finally {
			await h.runtime.stop();
		}
	});

	it("when every recovery hangs, the enable is silent: no observation, no lane start (pinned behaviour)", async () => {
		vi.useFakeTimers();
		let calls = 0;
		const h = await harness({
			row: { desiredEnabled: false, revision: 1 },
			resolveVenue: () => {
				calls += 1;
				return NEVER as Promise<null>;
			},
		});
		try {
			await vi.advanceTimersByTimeAsync(35_000);
			h.row.desiredEnabled = true;
			h.row.revision = 2;
			const n = h.observed().length;
			await vi.advanceTimersByTimeAsync(120_000);
			// The newer recovery starts and hangs on the same await: it pins at its own revision.
			expect(calls).toBe(2);
			expect(h.observed().length).toBe(n);
			expect(h.observed().filter((o) => o.observedRevision === 2)).toHaveLength(
				0,
			);
			expect(h.boot).not.toHaveBeenCalled();
		} finally {
			await h.runtime.stop();
		}
	});
});

describe("bug.5307: a pinned account is visible in logs", () => {
	it("recovery_superseded is emitted once, with both revisions", async () => {
		vi.useFakeTimers();
		let calls = 0;
		const h = await harness({
			row: { desiredEnabled: false, revision: 1 },
			resolveVenue: () => {
				calls += 1;
				return calls === 1 ? (NEVER as Promise<null>) : Promise.resolve(null);
			},
		});
		try {
			await vi.advanceTimersByTimeAsync(35_000);
			expect(phasesOf(h.emit, "recovery_superseded")).toHaveLength(0);
			h.row.desiredEnabled = true;
			h.row.revision = 2;
			await vi.advanceTimersByTimeAsync(60_000);
			const lines = phasesOf(h.emit, "recovery_superseded");
			expect(lines).toHaveLength(1);
			expect(lines[0]).toMatchObject({
				billing_account_id: "acct",
				revision: 2,
				superseded_revision: 1,
			});
		} finally {
			await h.runtime.stop();
		}
	});

	it("lane_reenable_blocked names an enable held by a stop that never settles, not an Off row held by it", async () => {
		vi.useFakeTimers();
		const h = await harness({ row: { desiredEnabled: true, revision: 1 } });
		try {
			await vi.advanceTimersByTimeAsync(5_000);
			expect(h.boot).toHaveBeenCalledTimes(1);
			h.stop.mockImplementation(() => NEVER as Promise<void>);
			h.row.desiredEnabled = false;
			h.row.revision = 2;
			await vi.advanceTimersByTimeAsync(30_000);
			expect(h.stop).toHaveBeenCalledTimes(1);
			// An Off row held by `busy` is not a blocked enable.
			expect(phasesOf(h.emit, "lane_reenable_blocked")).toHaveLength(0);
			h.row.desiredEnabled = true;
			h.row.revision = 3;
			await vi.advanceTimersByTimeAsync(30_000);
			expect(h.boot).toHaveBeenCalledTimes(1);
			// One line when the enable is first held, one more when the sweep verdict
			// joins it (a changed signature); never one per poll.
			const first = phasesOf(h.emit, "lane_reenable_blocked");
			expect(first.length).toBeGreaterThanOrEqual(1);
			expect(first.length).toBeLessThanOrEqual(2);
			for (const line of first) {
				expect(line).toMatchObject({
					billing_account_id: "acct",
					revision: 3,
					busy: true,
					busyPhase: "stopping",
					admitted: false,
				});
				expect(typeof line.busyMs).toBe("number");
				expect(line.busyMs as number).toBeGreaterThanOrEqual(0);
			}
			// Unchanged, it repeats at most once a minute.
			await vi.advanceTimersByTimeAsync(90_000);
			const later = phasesOf(h.emit, "lane_reenable_blocked");
			expect(later.length).toBeGreaterThan(first.length);
			expect(later.length).toBeLessThanOrEqual(first.length + 2);
		} finally {
			await h.runtime.stop();
		}
	});

	it("a blocker held while the observed revision lags does not join the slate once the stop settles", async () => {
		vi.useFakeTimers();
		const h = await harness({ row: { desiredEnabled: true, revision: 1 } });
		const report = (digest: string) =>
			h.runtime.reportSlate("acct", "poly.market-maker.two-sided", {
				changedAt: "2026-12-15T00:00:00.000Z",
				counts: { candidates: 1, eligible: 1, prepared: 1, active: 0 },
				items: [],
				digest,
			});
		try {
			await vi.advanceTimersByTimeAsync(5_000);
			report("digest-a");
			const gate = deferred<void>();
			h.stop.mockImplementation(() => gate.promise);
			h.row.desiredEnabled = false;
			h.row.revision = 2;
			await vi.advanceTimersByTimeAsync(10_000);
			h.row.desiredEnabled = true;
			h.row.revision = 3;
			await vi.advanceTimersByTimeAsync(20_000);
			// The enable is held; the observed revision lags, so nothing reaches the slate row.
			expect(phasesOf(h.emit, "lane_reenable_blocked").length).toBeGreaterThan(
				0,
			);
			const before = h.slateWrites.length;
			gate.resolve();
			await vi.advanceTimersByTimeAsync(20_000);
			expect(h.boot).toHaveBeenCalledTimes(2);
			report("digest-b");
			await vi.advanceTimersByTimeAsync(5_000);
			expect(h.slateWrites.length).toBeGreaterThan(before);
			for (const w of h.slateWrites.slice(before))
				expect(w).not.toHaveProperty("reenableBlocked");
		} finally {
			await h.runtime.stop();
		}
	});

	it("lane_reenable_blocked reports busyPhase=starting and dedups changing busyMs within 60s", async () => {
		vi.useFakeTimers();
		const h = await harness({ row: { desiredEnabled: true, revision: 1 } });
		try {
			h.boot.mockImplementation(() => NEVER as Promise<() => Promise<void>>);
			await vi.advanceTimersByTimeAsync(15_000);
			expect(h.boot).toHaveBeenCalledTimes(1);
			const first = phasesOf(h.emit, "lane_reenable_blocked");
			expect(first).toHaveLength(1);
			expect(first[0]).toMatchObject({
				billing_account_id: "acct",
				revision: 1,
				busy: true,
				busyPhase: "starting",
				inflight: 0,
				sweeping: false,
			});
			expect(typeof first[0]?.busyMs).toBe("number");
			expect(first[0]?.busyMs as number).toBeGreaterThanOrEqual(0);
			// Elapsed busyMs changes every poll but must not bust the 60s dedup window.
			await vi.advanceTimersByTimeAsync(30_000);
			expect(phasesOf(h.emit, "lane_reenable_blocked")).toHaveLength(1);
		} finally {
			await h.runtime.stop();
		}
	});
});
