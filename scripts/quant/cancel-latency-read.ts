#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/cancel-latency-read`
 * Purpose: task.1791071079 — read the maker's cancel latency. Takes
 *   `poly.quote_session.cancel_timing` lines from the operator log API since one
 *   flight's ready time, keeps the stale-quote cancels of ONE build (`path`
 *   replace or blocked, woken by a book frame, stamped `implementation_revision`),
 *   counts a cancel that left the quote resting as censored, and prints n, p50,
 *   p95 and the stage split over the newest 50 as JSON. `cancelP95Ms` is the maker config input; the offset h it implies is
 *   the planner's rule (market-maker-pricing-engine version 1 rule 2), not here.
 * Scope: Read-only. One bounded log read (or a saved response file). No DB, no
 *   venue call, no orders. The math is `app/src/features/trading/cancel-latency.ts`.
 * Invariants:
 *   - BOUNDED: one request, a window of at most 24 h, at most 1000 lines.
 *   - ONE_BUILD: `--build-sha` is required. The job leader can run an older build
 *     than `/version` for minutes after a flight; lines of other builds are
 *     dropped and counted (`dropped_other_build`).
 *   - ONE_CALCULATOR: selection, n, p50 and p95 come from `cancel-latency.ts`.
 *   - TRUNCATION_IS_NAMED: `truncated` is true when the read hit its line limit.
 * Side-effects: one HTTPS GET to cognidao.org (unless --file).
 * Usage (repo root; the key is your operator key from .env.cogni):
 *   set -a; source .env.cogni; set +a
 *   pnpm exec tsx scripts/quant/cancel-latency-read.ts --env candidate-a \
 *     --build-sha <40-hex /version.buildSha> --since 2026-12-13T00:10:00Z \
 *     [--until 2026-12-13T03:00:00Z] [--billing-account <uuid>]
 *   pnpm exec tsx scripts/quant/cancel-latency-read.ts --build-sha <sha> --file /tmp/lines.json
 * Links: https://poly.cognidao.org/work/items/task.1791071079,
 *   https://cognidao.org/knowledge/node-service-logs-read
 * @internal
 */

import { readFileSync } from "node:fs";

import {
	CANCEL_LATENCY_WINDOW,
	CANCEL_TIMING_EVENT,
	nearestRankPercentile,
	selectCancelLatencySamples,
	summarizeCancelLatency,
} from "../../app/src/features/trading/cancel-latency";

const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_LINES = 1000;
const LOG_API = "https://cognidao.org/api/v1/nodes/poly/observability/logs";

interface Args {
	env: string;
	buildSha: string | null;
	since: string | null;
	until: string | null;
	file: string | null;
	billingAccount: string | null;
}

type LogRecord = Record<string, unknown> & { time: string };

function parseArgs(argv: readonly string[]): Args {
	const args: Args = {
		env: "candidate-a",
		buildSha: null,
		since: null,
		until: null,
		file: null,
		billingAccount: null,
	};
	for (let i = 0; i < argv.length; i += 2) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (value === undefined) throw new Error(`missing value for ${flag}`);
		if (flag === "--env") args.env = value;
		else if (flag === "--build-sha") args.buildSha = value;
		else if (flag === "--since") args.since = value;
		else if (flag === "--until") args.until = value;
		else if (flag === "--file") args.file = value;
		else if (flag === "--billing-account") args.billingAccount = value;
		else throw new Error(`unknown flag ${flag}`);
	}
	if (!["candidate-a", "preview", "production"].includes(args.env)) {
		throw new Error("--env must be candidate-a, preview or production");
	}
	if (!args.buildSha || !/^[0-9a-f]{7,40}$/i.test(args.buildSha)) {
		throw new Error(
			"--build-sha is required: the /version.buildSha under test",
		);
	}
	if (args.file) return args;
	if (!args.since) {
		throw new Error("--since is required: the ready time of the flight");
	}
	const sinceMs = Date.parse(args.since);
	const untilMs = args.until ? Date.parse(args.until) : Date.now();
	if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs)) {
		throw new Error("--since and --until must be RFC3339 times");
	}
	if (untilMs <= sinceMs || untilMs - sinceMs > MAX_WINDOW_MS) {
		throw new Error("the window must be positive and at most 24 h");
	}
	return args;
}

async function readRawLines(args: Args): Promise<string[]> {
	const body: unknown = args.file
		? JSON.parse(readFileSync(args.file, "utf8"))
		: await fetchLogs(args);
	const lines = (body as { lines?: Array<{ line?: unknown }> }).lines;
	if (!Array.isArray(lines)) throw new Error("log response has no lines[]");
	return lines.flatMap((row) =>
		typeof row.line === "string" ? [row.line] : [],
	);
}

async function fetchLogs(args: Args): Promise<unknown> {
	const key =
		process.env.COGNI_OPERATOR_NODE_API_KEY ??
		process.env.COGNI_OPERATOR_API_KEY;
	if (!key) {
		throw new Error(
			"set COGNI_OPERATOR_NODE_API_KEY or COGNI_OPERATOR_API_KEY (source .env.cogni)",
		);
	}
	const url = new URL(LOG_API);
	url.searchParams.set("env", args.env);
	url.searchParams.set("query", `|= "${CANCEL_TIMING_EVENT}"`);
	url.searchParams.set("limit", String(MAX_LINES));
	url.searchParams.set("start", args.since ?? "");
	if (args.until) url.searchParams.set("end", args.until);
	const response = await fetch(url, {
		headers: { authorization: `Bearer ${key}` },
		signal: AbortSignal.timeout(30_000),
	});
	if (!response.ok) {
		throw new Error(`log read failed: HTTP ${response.status}`);
	}
	return response.json();
}

function parseRecord(raw: string): LogRecord | null {
	try {
		const record = JSON.parse(raw) as Record<string, unknown>;
		return record.event === CANCEL_TIMING_EVENT &&
			typeof record.time === "string"
			? (record as LogRecord)
			: null;
	} catch {
		return null;
	}
}

/** p50 and p95 of one field over the same sampled cancels (no minimum). */
function split(rows: readonly LogRecord[], field: string) {
	const values = rows
		.map((row) => row[field])
		.filter(
			(value): value is number =>
				typeof value === "number" && Number.isFinite(value),
		)
		.sort((a, b) => a - b);
	return {
		n: values.length,
		p50Ms: nearestRankPercentile(values, 0.5),
		p95Ms: nearestRankPercentile(values, 0.95),
	};
}

const countBy = (rows: readonly LogRecord[], field: string) =>
	rows.reduce<Record<string, number>>((acc, row) => {
		const key = String(row[field] ?? "unknown");
		acc[key] = (acc[key] ?? 0) + 1;
		return acc;
	}, {});

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	const raw = await readRawLines(args);
	// Duplicate lines are possible in the log stream (bug.5250).
	const seen = new Set<string>();
	const records = raw
		.map(parseRecord)
		.filter((record): record is LogRecord => record !== null)
		.filter((record) => {
			const key = `${String(record.order_id)}|${record.time}|${String(record.path)}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.sort((a, b) => a.time.localeCompare(b.time));
	const selection = selectCancelLatencySamples(records, {
		buildSha: args.buildSha ?? "",
		billingAccountId: args.billingAccount,
	});
	const newest = selection.samples.slice(-CANCEL_LATENCY_WINDOW);
	const newestRecords = newest.map((row) => row.record);
	const summary = summarizeCancelLatency(
		selection.samples.map((row) => row.ms),
	);
	const report = {
		event: CANCEL_TIMING_EVENT,
		build_sha: args.buildSha,
		env: args.file ? null : args.env,
		window: args.file
			? { file: args.file }
			: { since: args.since, until: args.until ?? "now" },
		billing_account_id: args.billingAccount,
		lines_read: raw.length,
		truncated: !args.file && raw.length >= MAX_LINES,
		cancel_lines: records.length,
		dropped_other_build: selection.droppedOtherBuild,
		dropped_other_account: selection.droppedOtherAccount,
		build_cancel_lines: selection.buildRecords.length,
		build_cancel_lines_by_path: countBy(selection.buildRecords, "path"),
		// Ledger cross-check: compare with the session's canceled ledger rows
		// by cancel reason over the same window, as a coverage ratio.
		settled_by_cancel_reason: countBy(
			selection.buildRecords.filter((row) => row.settled === true),
			"cancel_reason",
		),
		stale_quote_samples: selection.samples.length,
		frame_to_ack: summary,
		cancelP95Ms: summary.p95Ms,
		split_over_same_cancels: {
			queue: split(newestRecords, "queue_ms"),
			decision_write: split(newestRecords, "decision_write_ms"),
			venue: split(newestRecords, "venue_ms"),
			ledger: split(newestRecords, "ledger_ms"),
		},
		venue_outcomes: countBy(newestRecords, "venue_outcome"),
		// Refused by the venue (matched or gone) yet settled: the quote was taken
		// or already off the book when the cancel arrived.
		refused_then_settled: newestRecords.filter(
			(row) =>
				(row.venue_outcome === "not_canceled" ||
					(typeof row.venue_outcome === "string" &&
						row.venue_outcome.startsWith("not_canceled:"))) &&
				row.settled === true,
		).length,
		frame_clamped: newestRecords.filter((row) => row.frame_clamped === true)
			.length,
		oldest_sample_at: newestRecords[0]?.time ?? null,
		newest_sample_at: newestRecords.at(-1)?.time ?? null,
		note: "h is the planner's: read it off market-maker-pricing-engine version 1 rule 2 for cancelP95Ms",
	};
	process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((error: unknown) => {
	process.stderr.write(
		`cancel-latency-read: ${error instanceof Error ? error.message : String(error)}\n`,
	);
	process.exitCode = 1;
});
