// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Cancel-latency measure (task.1791071079): n, p50 and p95 over the newest 50
 * samples, unknown under 20, and a failed cancel counted as censored, never
 * dropped. The offset h is the planner's, not this module's.
 */

import { describe, expect, it } from "vitest";

import * as cancelLatency from "@/features/trading/cancel-latency";
import {
	CANCEL_LATENCY_MIN_SAMPLES,
	CANCEL_LATENCY_WINDOW,
	CENSORED_CANCEL_MS,
	nearestRankPercentile,
	selectCancelLatencySamples,
	summarizeCancelLatency,
} from "@/features/trading/cancel-latency";
import { EVENT_NAMES } from "@/shared/observability/events";

const range = (n: number, start = 1) =>
	Array.from({ length: n }, (_, i) => start + i);

describe("summarizeCancelLatency", () => {
	it("reads nearest-rank p50 and p95 of 20 samples", () => {
		expect(summarizeCancelLatency(range(20))).toEqual({
			n: 20,
			censored: 0,
			p50Ms: 10,
			p95Ms: 19,
		});
	});

	it("is unknown, never a guess, under the minimum sample count", () => {
		expect(CANCEL_LATENCY_MIN_SAMPLES).toBe(20);
		expect(summarizeCancelLatency(range(19))).toEqual({
			n: 19,
			censored: 0,
			p50Ms: null,
			p95Ms: null,
		});
	});

	it("reads only the newest 50 samples (input oldest first)", () => {
		expect(CANCEL_LATENCY_WINDOW).toBe(50);
		const old = Array.from({ length: 30 }, () => 90_000);
		expect(summarizeCancelLatency([...old, ...range(50, 1_000)])).toEqual({
			n: 50,
			censored: 0,
			p50Ms: 1_024,
			p95Ms: 1_047,
		});
	});

	it("counts failed cancels as censored: 47 fast and 3 failed give no p95", () => {
		const failed = [CENSORED_CANCEL_MS, CENSORED_CANCEL_MS, CENSORED_CANCEL_MS];
		expect(summarizeCancelLatency([...range(47, 100), ...failed])).toEqual({
			n: 50,
			censored: 3,
			p50Ms: 124,
			p95Ms: null,
		});
	});

	it("still reads a p95 when the failures sit above it", () => {
		const summary = summarizeCancelLatency([
			...range(48, 100),
			CENSORED_CANCEL_MS,
			CENSORED_CANCEL_MS,
		]);
		expect(summary).toMatchObject({ n: 50, censored: 2, p95Ms: 147 });
	});

	it("drops NaN and negative values before it counts", () => {
		const summary = summarizeCancelLatency([...range(19), Number.NaN, -5]);
		expect(summary.n).toBe(19);
		expect(summary.p95Ms).toBeNull();
	});

	it("returns an observed value, never an interpolation", () => {
		expect(nearestRankPercentile([100, 200, 300], 0.5)).toBe(200);
		expect(nearestRankPercentile([100, 200, 300], 0.95)).toBe(300);
		expect(nearestRankPercentile([], 0.95)).toBeNull();
	});

	it("is a measure only: it exports no offset or refusal policy", () => {
		expect(Object.keys(cancelLatency).sort()).toEqual([
			"CANCEL_LATENCY_MIN_SAMPLES",
			"CANCEL_LATENCY_WINDOW",
			"CANCEL_TIMING_EVENT",
			"CENSORED_CANCEL_MS",
			"nearestRankPercentile",
			"selectCancelLatencySamples",
			"summarizeCancelLatency",
		]);
	});
});

describe("selectCancelLatencySamples", () => {
	const SHA = "d4bc47ec959e903d8a8bf80cd4f187369b404d2d";
	const line = (over: Record<string, unknown>) => ({
		event: "poly.quote_session.cancel_timing",
		time: "2026-12-13T01:00:00.000Z",
		implementation_revision: SHA,
		billing_account_id: "acct-1",
		path: "replace",
		trigger_reason: "book_change",
		still_owned: false,
		frame_to_ack_ms: 1_500,
		...over,
	});

	it("keeps stale-quote cancels of the build under test only", () => {
		const selection = selectCancelLatencySamples(
			[
				line({ frame_to_ack_ms: 1_000 }),
				line({ implementation_revision: "7586bdb4".padEnd(40, "0") }),
				line({ implementation_revision: undefined }),
				line({ billing_account_id: "acct-2" }),
				line({ path: "stop", trigger_reason: null, frame_to_ack_ms: null }),
				line({ trigger_reason: "resync" }),
				line({ still_owned: true, frame_to_ack_ms: null }),
			],
			{ buildSha: SHA.slice(0, 8), billingAccountId: "acct-1" },
		);
		expect(selection.samples.map((row) => row.ms)).toEqual([
			1_000,
			CENSORED_CANCEL_MS,
		]);
		expect(selection.buildRecords).toHaveLength(4);
		expect(selection.droppedOtherBuild).toBe(2);
		expect(selection.droppedOtherAccount).toBe(1);
	});

	it("refuses a build prefix shorter than 7 characters", () => {
		expect(() =>
			selectCancelLatencySamples([line({})], { buildSha: "d4bc" }),
		).toThrow(/7 characters/);
	});

	it("filters path with includePaths while default keeps replace and blocked only", () => {
		const buildSha = "abcdef1234567";
		const records = [
			{
				event: cancelLatency.CANCEL_TIMING_EVENT,
				implementation_revision: buildSha,
				path: "replace",
				trigger_reason: "book_change",
				still_owned: false,
				frame_to_ack_ms: 150,
			},
			{
				event: cancelLatency.CANCEL_TIMING_EVENT,
				implementation_revision: buildSha,
				path: "blocked",
				trigger_reason: "book_change",
				still_owned: false,
				frame_to_ack_ms: 250,
			},
			{
				event: cancelLatency.CANCEL_TIMING_EVENT,
				implementation_revision: buildSha,
				path: "eager",
				trigger_reason: "book_change",
				still_owned: false,
				frame_to_ack_ms: 350,
			},
		];

		const defaultSelection = selectCancelLatencySamples(records, {
			buildSha,
		});
		expect(defaultSelection.samples.map((row) => row.ms)).toEqual([150, 250]);

		const withEager = selectCancelLatencySamples(records, {
			buildSha,
			includePaths: ["replace", "blocked", "eager"],
		});
		expect(withEager.samples.map((row) => row.ms)).toEqual([150, 250, 350]);
		expect(withEager.buildRecords).toHaveLength(3);
	});
});

describe("CANCEL_TIMING_EVENT", () => {
	it("repeats the registered event name", () => {
		expect(cancelLatency.CANCEL_TIMING_EVENT).toBe(
			EVENT_NAMES.POLY_QUOTE_SESSION_CANCEL_TIMING,
		);
	});
});
