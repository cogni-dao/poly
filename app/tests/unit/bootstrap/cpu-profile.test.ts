// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/cpu-profile`
 * Purpose: bug.5283 — the CPU profiler is bounded, once per boot, rate-limited after a stall, never overlaps, never throws, and reports the top self-time frames in one log line.
 * Scope: Fake inspector session and fake timers. No real inspector.
 * Side-effects: none
 * Links: src/bootstrap/cpu-profile.ts
 * @internal
 */

import { Session } from "node:inspector";
import { describe, expect, it, vi } from "vitest";

import {
	BOOT_CAPTURE_MS,
	createCpuProfiler,
	type ProfilerSession,
	SAMPLING_INTERVAL_US,
	STALL_CAPTURE_MS,
	STALL_MIN_GAP_MS,
	summariseCpuProfile,
	type V8CpuProfile,
} from "@/bootstrap/cpu-profile";

const frame = (
	id: number,
	functionName: string,
	url = "",
	lineNumber = 0,
	columnNumber?: number,
) => ({
	id,
	callFrame:
		columnNumber === undefined
			? { functionName, url, lineNumber }
			: { functionName, url, lineNumber, columnNumber },
});

// Samples hit node 2 four times, node 3 twice, node 4 once; node 5 is the same function as node 2 at the same line.
const PROFILE: V8CpuProfile = {
	nodes: [
		frame(1, "(root)"),
		frame(
			2,
			"rankCandidates",
			"file:///app/.next/server/chunks/scan.js",
			41,
			6,
		),
		frame(3, "(garbage collector)"),
		frame(4, "JSON.stringify"),
		frame(
			5,
			"rankCandidates",
			"file:///app/.next/server/chunks/scan.js",
			41,
			6,
		),
	],
	samples: [2, 2, 3, 5, 4, 3, 2],
	// Each sample's time is the delta to the next one (the first delta is the start offset).
	timeDeltas: [100, 5000, 5000, 5000, 5000, 5000, 5000],
};

describe("summariseCpuProfile", () => {
	it("ranks frames by self time, adds same-function nodes, keeps pseudo-frames", () => {
		const out = summariseCpuProfile(PROFILE);
		// delta to the NEXT sample: s0=5000 s1=5000 s2=5000 s3=5000 s4=5000 s5=5000 s6=interval(5000)
		expect(out.samples).toBe(7);
		expect(out.total_ms).toBe(35);
		expect(out.top.map((t) => [t.frame, t.self_ms])).toEqual([
			["rankCandidates server/chunks/scan.js:42:7", 20],
			["(garbage collector)", 10],
			["JSON.stringify", 5],
		]);
		expect(out.top[0]?.pct).toBe(57.1);
		expect(out.top[1]?.pct).toBe(28.6);
	});

	it("keeps one-letter functions on the same minified line apart by their column", () => {
		const url = "file:///app/.next/server/chunks/lane.js";
		const out = summariseCpuProfile({
			nodes: [
				frame(1, "(root)"),
				frame(2, "e", url, 0, 120),
				frame(3, "e", url, 0, 4200),
				frame(4, "legacy", url, 7),
			],
			samples: [4, 2, 3, 3],
			timeDeltas: [0, 3000, 1000, 1000],
		});
		expect(out.top.map((t) => t.frame)).toEqual([
			"e server/chunks/lane.js:1:4201",
			"legacy server/chunks/lane.js:8",
			"e server/chunks/lane.js:1:121",
		]);
	});

	it("returns at most the asked number of frames and tolerates an empty profile", () => {
		expect(summariseCpuProfile(PROFILE, 1).top).toHaveLength(1);
		expect(summariseCpuProfile({ nodes: [] })).toEqual({
			samples: 0,
			total_ms: 0,
			top: [],
		});
	});
});

function harness(opts: { failAt?: string; holdAt?: string } = {}) {
	const held: (() => void)[] = [];
	const posts: { method: string; params: unknown }[] = [];
	let connected = 0;
	let disconnected = 0;
	const session: ProfilerSession = {
		connect: () => {
			connected += 1;
		},
		disconnect: () => {
			disconnected += 1;
		},
		post(method, params, cb) {
			posts.push({ method, params });
			const reply = () => {
				if (opts.failAt === method) return cb(new Error("boom"));
				if (method === "Profiler.stop") return cb(null, { profile: PROFILE });
				cb(null, {});
			};
			if (opts.holdAt === method) held.push(reply);
			else queueMicrotask(reply);
		},
	};
	const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
	const logger = { info: vi.fn(), warn: vi.fn() };
	const clock = { now: 1_000_000 };
	const profiler = createCpuProfiler({
		logger: logger as never,
		createSession: () => session,
		setTimeout: (fn, ms) => {
			const t = { fn, ms, cleared: false };
			timers.push(t);
			return t;
		},
		clearTimeout: (h) => {
			(h as { cleared: boolean }).cleared = true;
		},
		now: () => clock.now,
	});
	const settle = async () => {
		for (let i = 0; i < 20; i += 1) await Promise.resolve();
	};
	/** Fire the newest armed window timer and let the stop and the log settle. */
	const finish = async () => {
		await settle();
		const t = [...timers].reverse().find((x) => !x.cleared);
		if (!t) throw new Error("no armed capture window");
		t.cleared = true;
		t.fn();
		await settle();
	};
	return {
		profiler,
		posts,
		logger,
		timers,
		clock,
		finish,
		settle,
		counts: () => ({ connected, disconnected }),
		/** Answer the held inspector call, then let the capture settle. */
		release: async () => {
			for (const fn of held.splice(0)) fn();
			await settle();
		},
	};
}

describe("createCpuProfiler", () => {
	it("boot: one bounded capture, one info line with the top frames, then the session is released", async () => {
		const h = harness();
		h.profiler.captureAtBoot();
		await h.settle();
		expect(h.posts.map((p) => p.method)).toEqual([
			"Profiler.enable",
			"Profiler.setSamplingInterval",
			"Profiler.start",
		]);
		expect(h.posts[1]?.params).toEqual({ interval: SAMPLING_INTERVAL_US });
		expect(h.timers).toHaveLength(1);
		expect(h.timers[0]?.ms).toBe(BOOT_CAPTURE_MS);
		expect(h.logger.info).not.toHaveBeenCalled();
		await h.finish();
		expect(h.logger.info).toHaveBeenCalledTimes(1);
		const [fields, msg] = h.logger.info.mock.calls[0] as [
			Record<string, unknown>,
			string,
		];
		expect(msg).toBe("cpu profile");
		expect(fields).toMatchObject({
			event: "process.cpu_profile",
			trigger: "boot",
			window_ms: BOOT_CAPTURE_MS,
			interval_us: SAMPLING_INTERVAL_US,
			samples: 7,
			total_ms: 35,
		});
		expect((fields.top as unknown[]).length).toBe(3);
		expect(h.posts.map((p) => p.method).slice(-2)).toEqual([
			"Profiler.stop",
			"Profiler.disable",
		]);
		expect(h.counts()).toEqual({ connected: 1, disconnected: 1 });
		expect(h.logger.warn).not.toHaveBeenCalled();
		expect(h.profiler.last()).toMatchObject({
			trigger: "boot",
			window_ms: BOOT_CAPTURE_MS,
			samples: 7,
			total_ms: 35,
		});
		expect(h.profiler.last()?.top).toHaveLength(3);
	});

	it("keeps no summary before the first capture ends or after a failed or disposed one", async () => {
		const h = harness({ failAt: "Profiler.start" });
		expect(h.profiler.last()).toBeNull();
		h.profiler.captureAtBoot();
		await h.settle();
		expect(h.profiler.last()).toBeNull();
	});

	it("the boot capture runs once per process", async () => {
		const h = harness();
		h.profiler.captureAtBoot();
		await h.finish();
		h.profiler.captureAtBoot();
		await h.settle();
		expect(h.timers).toHaveLength(1);
	});

	it("a stall capture needs a minute max over 1000 ms (1000 itself does not start one)", async () => {
		const h = harness();
		h.profiler.onEventLoopMax(999);
		h.profiler.onEventLoopMax(1000);
		await h.settle();
		expect(h.timers).toHaveLength(0);
		h.profiler.onEventLoopMax(1001);
		await h.settle();
		expect(h.timers).toHaveLength(1);
		expect(h.timers[0]?.ms).toBe(STALL_CAPTURE_MS);
		await h.finish();
		expect(h.logger.info.mock.calls[0]?.[0]).toMatchObject({
			trigger: "stall",
			window_ms: STALL_CAPTURE_MS,
		});
	});

	it("stall captures start at most once per ten minutes, measured from the last START not the end", async () => {
		const h = harness();
		h.profiler.onEventLoopMax(4000);
		await h.settle();
		// The capture runs for its whole window before it ends.
		h.clock.now += STALL_CAPTURE_MS;
		await h.finish();
		h.clock.now += STALL_MIN_GAP_MS - STALL_CAPTURE_MS - 1;
		h.profiler.onEventLoopMax(4000);
		await h.settle();
		expect(h.timers).toHaveLength(1);
		h.clock.now += 1;
		h.profiler.onEventLoopMax(4000);
		await h.settle();
		expect(h.timers).toHaveLength(2);
	});

	it("a failed stall capture also uses up its ten minutes", async () => {
		const h = harness({ failAt: "Profiler.start" });
		h.profiler.onEventLoopMax(4000);
		await h.settle();
		expect(h.logger.warn).toHaveBeenCalledTimes(1);
		h.clock.now += 60_000;
		h.profiler.onEventLoopMax(4000);
		await h.settle();
		expect(h.logger.warn).toHaveBeenCalledTimes(1);
		h.clock.now += STALL_MIN_GAP_MS;
		h.profiler.onEventLoopMax(4000);
		await h.settle();
		expect(h.logger.warn).toHaveBeenCalledTimes(2);
	});

	it("never overlaps: a stall during a running capture starts nothing and does not use up the ten minutes", async () => {
		const h = harness();
		h.profiler.captureAtBoot();
		await h.settle();
		h.profiler.onEventLoopMax(5000);
		await h.settle();
		expect(h.timers).toHaveLength(1);
		await h.finish();
		h.profiler.onEventLoopMax(5000);
		await h.settle();
		expect(h.timers).toHaveLength(2);
		expect(h.timers[1]?.ms).toBe(STALL_CAPTURE_MS);
	});

	it("an inspector error gives one warn line, never throws, and frees the next capture", async () => {
		const h = harness({ failAt: "Profiler.start" });
		expect(() => h.profiler.captureAtBoot()).not.toThrow();
		await h.settle();
		expect(h.logger.warn).toHaveBeenCalledTimes(1);
		expect(h.logger.warn.mock.calls[0]?.[0]).toMatchObject({
			unavailable: true,
			trigger: "boot",
			err: "boom",
		});
		expect(h.logger.info).not.toHaveBeenCalled();
		expect(h.counts().disconnected).toBe(1);
		h.profiler.onEventLoopMax(4000);
		await h.settle();
		expect(h.logger.warn).toHaveBeenCalledTimes(2);
	});

	it("dispose during a capture cancels the window, logs nothing, and releases the session", async () => {
		const h = harness();
		h.profiler.captureAtBoot();
		await h.settle();
		h.profiler.dispose();
		await h.settle();
		expect(h.timers[0]?.cleared).toBe(true);
		expect(h.logger.info).not.toHaveBeenCalled();
		expect(h.logger.warn).not.toHaveBeenCalled();
		expect(h.posts.map((p) => p.method)).not.toContain("Profiler.stop");
		expect(h.posts.map((p) => p.method).slice(-1)).toEqual([
			"Profiler.disable",
		]);
		expect(h.counts()).toEqual({ connected: 1, disconnected: 1 });
		h.profiler.onEventLoopMax(9000);
		await h.settle();
		expect(h.timers).toHaveLength(1);
	});

	it("dispose while Profiler.start is pending: no window timer, no stop, no log, session released", async () => {
		const h = harness({ holdAt: "Profiler.start" });
		h.profiler.captureAtBoot();
		await h.settle();
		h.profiler.dispose();
		await h.release();
		expect(h.timers).toHaveLength(0);
		expect(h.logger.info).not.toHaveBeenCalled();
		expect(h.logger.warn).not.toHaveBeenCalled();
		expect(h.posts.map((p) => p.method)).not.toContain("Profiler.stop");
		expect(h.counts()).toEqual({ connected: 1, disconnected: 1 });
	});

	it("dispose while Profiler.stop is pending: nothing is logged, session released", async () => {
		const h = harness({ holdAt: "Profiler.stop" });
		h.profiler.captureAtBoot();
		await h.settle();
		h.timers[0]?.fn();
		await h.settle();
		h.profiler.dispose();
		await h.release();
		expect(h.logger.info).not.toHaveBeenCalled();
		expect(h.logger.warn).not.toHaveBeenCalled();
		expect(h.counts()).toEqual({ connected: 1, disconnected: 1 });
	});

	it("a NaN minute max never starts a capture", async () => {
		const h = harness();
		h.profiler.onEventLoopMax(Number.NaN);
		await h.settle();
		expect(h.timers).toHaveLength(0);
		expect(h.posts).toHaveLength(0);
	});
});

describe("summariseCpuProfile on a real V8 profile", () => {
	it("names the function that burned the CPU as the top self-time frame", async () => {
		const session = new Session();
		session.connect();
		const post = (method: string, params?: object) =>
			new Promise<unknown>((resolve, reject) =>
				session.post(method, params, (err, result) =>
					err ? reject(err) : resolve(result),
				),
			);
		await post("Profiler.enable");
		await post("Profiler.setSamplingInterval", {
			interval: SAMPLING_INTERVAL_US,
		});
		await post("Profiler.start");
		const until = Date.now() + 400;
		let acc = 0;
		function burnCpuForTheProfileTest() {
			for (let i = 0; i < 2e5; i += 1) acc += Math.sqrt(i) % 7;
		}
		while (Date.now() < until) burnCpuForTheProfileTest();
		const stopped = (await post("Profiler.stop")) as { profile: V8CpuProfile };
		await post("Profiler.disable");
		session.disconnect();
		const out = summariseCpuProfile(stopped.profile);
		expect(acc).toBeGreaterThan(0);
		expect(out.samples).toBeGreaterThan(20);
		expect(out.total_ms).toBeGreaterThan(200);
		expect(out.top[0]?.frame).toContain("burnCpuForTheProfileTest");
		expect(out.top[0]?.pct).toBeGreaterThan(50);
	});
});
