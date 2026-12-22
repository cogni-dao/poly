// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";

import {
	countStdoutWrites,
	createLogLineCounter,
	startLogLineHeartbeat,
} from "@/shared/observability/server/log-line-counter";

describe("log line counter (bug.5261)", () => {
	it("counts lines and bytes of what is written and passes every write through unchanged", () => {
		const counter = createLogLineCounter(1_000);
		const written: unknown[] = [];
		const stream = countStdoutWrites(
			{ write: (chunk: string | Uint8Array) => written.push(chunk) },
			counter,
		);
		stream.write('{"a":1}\n');
		stream.write(new Uint8Array([123, 125, 10]));
		expect(written).toEqual(['{"a":1}\n', new Uint8Array([123, 125, 10])]);
		const snap = counter.snapshot(61_000);
		expect(snap).toEqual({
			seq: 1,
			lines_total: 2,
			bytes_total: 8 + 3,
			lines_since_last: 2,
			bytes_since_last: 11,
			window_ms: 60_000,
			stdout_write_ms_total: 0,
			stdout_write_ms_max: 0,
		});
	});

	it("times each stdout write: sum and slowest per window, reset after each heartbeat (bug.5283)", () => {
		const counter = createLogLineCounter(0);
		const durations = [2, 3000.04, 10];
		let nowMs = 0;
		let step = 0;
		// Each write reads the clock twice: before and after the write.
		const clock = () => {
			const call = step++;
			if (call % 2 === 0) return nowMs;
			nowMs += durations[(call - 1) / 2] ?? 0;
			return nowMs;
		};
		const stream = countStdoutWrites(
			{ write: (_c: string) => true },
			counter,
			clock,
		);
		stream.write("a\n");
		stream.write("b\n");
		stream.write("c\n");
		const first = counter.snapshot(60_000);
		expect(first.stdout_write_ms_total).toBe(3012);
		expect(first.stdout_write_ms_max).toBe(3000);
		expect(first.lines_since_last).toBe(3);
		const second = counter.snapshot(120_000);
		expect(second.stdout_write_ms_total).toBe(0);
		expect(second.stdout_write_ms_max).toBe(0);
	});

	it("times a write that throws, passes the error on, and a failing clock never stops the write (bug.5283)", () => {
		const counter = createLogLineCounter(0);
		let t = 0;
		const throwing = countStdoutWrites(
			{
				write: (_c: string) => {
					throw new Error("EPIPE");
				},
			},
			counter,
			() => (t += 5),
		);
		expect(() => throwing.write("x\n")).toThrow("EPIPE");
		expect(counter.snapshot(1).stdout_write_ms_max).toBe(5);

		const written: string[] = [];
		const brokenClock = countStdoutWrites(
			{ write: (c: string) => written.push(c) },
			counter,
			() => {
				throw new Error("no clock");
			},
		);
		expect(() => brokenClock.write("y\n")).not.toThrow();
		expect(written).toEqual(["y\n"]);
	});

	it("is cumulative: a lost heartbeat still leaves the next one with the full count and a seq gap", () => {
		const counter = createLogLineCounter(0);
		counter.note("a\n");
		const first = counter.snapshot(60_000);
		counter.note("b\n");
		counter.note("c\n");
		counter.snapshot(120_000); // this heartbeat line is "lost" in the shipper
		counter.note("d\n");
		const third = counter.snapshot(180_000);
		expect(first.seq).toBe(1);
		expect(third.seq).toBe(3);
		expect(third.lines_total).toBe(4);
		expect(third.lines_since_last).toBe(1);
	});

	it("a counting error never stops the write", () => {
		const counter = createLogLineCounter(0);
		counter.note(undefined as unknown as string);
		const written: string[] = [];
		const stream = countStdoutWrites(
			{ write: (chunk: string) => written.push(chunk) },
			{
				...counter,
				note() {
					throw new Error("boom");
				},
			},
		);
		expect(() => stream.write("x\n")).not.toThrow();
		expect(written).toEqual(["x\n"]);
	});

	it("starts one heartbeat per process and reports through the callback", () => {
		vi.useFakeTimers();
		try {
			const counter = createLogLineCounter(0);
			const seen: number[] = [];
			const holder = globalThis as unknown as Record<symbol, unknown>;
			delete holder[Symbol.for("poly.observability.log-line-heartbeat")];
			expect(
				startLogLineHeartbeat((s) => seen.push(s.seq), counter, {
					everyMs: 1_000,
					now: () => 5,
				}),
			).toBe(true);
			expect(startLogLineHeartbeat(() => {}, counter)).toBe(false);
			vi.advanceTimersByTime(3_000);
			expect(seen).toEqual([1, 2, 3]);
		} finally {
			const holder = globalThis as unknown as Record<symbol, unknown>;
			const timer = holder[Symbol.for("poly.observability.log-line-heartbeat")];
			if (timer) clearInterval(timer as ReturnType<typeof setInterval>);
			delete holder[Symbol.for("poly.observability.log-line-heartbeat")];
			vi.useRealTimers();
		}
	});
});
