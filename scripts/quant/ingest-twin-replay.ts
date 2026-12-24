#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Ingest per-order JSONL produced by `sidecars/paper-trader/replay_tape.py --records-jsonl`
 * into `poly_twin_replay_orders` (task.1791071199).
 *
 * Defaults to dry-run (validates every line and prints counts); pass `--apply` with
 * `DATABASE_SERVICE_URL` set to write rows via `upsertTwinReplayOrders`.
 * Never guesses missing version keys, never fabricates zero for null values, rejects duplicate
 * `order_id`s, and never logs DSNs. Dependency-free aside from root `postgres`.
 */

// biome-ignore-all lint/suspicious/noConsole: CLI script
// biome-ignore-all lint/style/noProcessEnv: CLI entrypoint

import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import {
	TWIN_REPLAY_ENGINE_VERSION,
	TWIN_REPLAY_EXCLUSION_REASONS,
	TWIN_REPLAY_SOURCES,
	type TwinReplayExclusionReason,
	type TwinReplayOrderRowInput,
	type TwinReplaySource,
	upsertTwinReplayOrders,
} from "../../app/src/adapters/server/db/twin-replay-orders";

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_OFFSET_RE =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const SOURCE_SET = new Set<string>(TWIN_REPLAY_SOURCES);
const EXCLUSION_SET = new Set<string>(TWIN_REPLAY_EXCLUSION_REASONS);

interface CliArgs {
	input: string;
	billingAccountId: string;
	source: TwinReplaySource;
	engineVersion: string;
	apply: boolean;
}

function asObject(raw: unknown): Record<string, unknown> {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("expected JSON object");
	}
	return raw as Record<string, unknown>;
}

function reqNonEmptyString(obj: Record<string, unknown>, key: string): string {
	const v = obj[key];
	if (typeof v !== "string" || v.length === 0) {
		throw new Error(`${key} must be a non-empty string`);
	}
	return v;
}

function optNonEmptyString(
	obj: Record<string, unknown>,
	key: string,
): string | null {
	const v = obj[key];
	if (v === null || v === undefined) return null;
	if (typeof v !== "string" || v.length === 0) {
		throw new Error(`${key} must be a non-empty string or null`);
	}
	return v;
}

function reqPositiveFinite(obj: Record<string, unknown>, key: string): number {
	const v = obj[key];
	if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
		throw new Error(`${key} must be a positive finite number`);
	}
	return v;
}

function optFinite(obj: Record<string, unknown>, key: string): number | null {
	const v = obj[key];
	if (v === null || v === undefined) return null;
	if (typeof v !== "number" || !Number.isFinite(v)) {
		throw new Error(`${key} must be a finite number or null`);
	}
	return v;
}

function optInt(
	obj: Record<string, unknown>,
	key: string,
	min?: number,
): number | null {
	const v = optFinite(obj, key);
	if (v === null) return null;
	if (!Number.isInteger(v) || (min !== undefined && v < min)) {
		throw new Error(
			`${key} must be an integer${min !== undefined ? ` >= ${min}` : ""} or null`,
		);
	}
	return v;
}

function parseArgs(argv: readonly string[]): CliArgs {
	let input = "";
	let billingAccountId = "";
	let source = "";
	let engineVersion = TWIN_REPLAY_ENGINE_VERSION;
	let apply = false;
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (flag === "--input") input = argv[++i] ?? "";
		else if (flag === "--billing-account-id")
			billingAccountId = argv[++i] ?? "";
		else if (flag === "--source") source = argv[++i] ?? "";
		else if (flag === "--engine-version") engineVersion = argv[++i] ?? "";
		else if (flag === "--apply") apply = true;
		else throw new Error(`unknown flag: ${flag}`);
	}
	if (!input) throw new Error("--input is required");
	if (!UUID_RE.test(billingAccountId)) {
		throw new Error("--billing-account-id must be a UUID");
	}
	if (!SOURCE_SET.has(source)) {
		throw new Error("--source must be 'live' or 'paper'");
	}
	if (!engineVersion) throw new Error("--engine-version must be non-empty");
	return {
		input,
		billingAccountId,
		source: source as TwinReplaySource,
		engineVersion,
		apply,
	};
}

function toRow(raw: unknown, args: CliArgs): TwinReplayOrderRowInput {
	const obj = asObject(raw);
	const observedAt = reqNonEmptyString(obj, "observed_at");
	if (!ISO_OFFSET_RE.test(observedAt) || !Number.isFinite(Date.parse(observedAt))) {
		throw new Error("observed_at must be an ISO-8601 timestamp with offset");
	}
	const side = reqNonEmptyString(obj, "side");
	if (side !== "BUY" && side !== "SELL") {
		throw new Error("side must be 'BUY' or 'SELL'");
	}
	const tapeGapFree = obj.tape_gap_free;
	if (typeof tapeGapFree !== "boolean") {
		throw new Error("tape_gap_free must be a boolean");
	}
	const rawExclusion = optNonEmptyString(obj, "exclusion_reason");
	if (rawExclusion !== null && !EXCLUSION_SET.has(rawExclusion)) {
		throw new Error(`invalid exclusion_reason: ${rawExclusion}`);
	}
	const algorithmId = optNonEmptyString(obj, "algorithm_id");
	const plannerDigest = optNonEmptyString(obj, "planner_digest");
	const configHash = optNonEmptyString(obj, "config_hash");
	const versionComplete =
		algorithmId !== null && plannerDigest !== null && configHash !== null;
	// Never allow an unjournaled row to bypass `version_unjournaled` and trigger `config_changed`.
	const exclusionReason: TwinReplayExclusionReason | null = versionComplete
		? (rawExclusion as TwinReplayExclusionReason | null)
		: "version_unjournaled";
	return {
		billing_account_id: args.billingAccountId,
		order_id: reqNonEmptyString(obj, "order_id"),
		engine_version: args.engineVersion,
		source: args.source,
		state: "final",
		observed_at: observedAt,
		condition_id: reqNonEmptyString(obj, "condition_id"),
		token_id: reqNonEmptyString(obj, "token_id"),
		side,
		limit_price: reqPositiveFinite(obj, "limit_price"),
		size_shares: reqPositiveFinite(obj, "size_shares"),
		placed_ms: optInt(obj, "placed_ms"),
		cancel_ms: optInt(obj, "cancel_ms"),
		algorithm_id: algorithmId,
		planner_digest: plannerDigest,
		config_hash: configHash,
		tape_id: optNonEmptyString(obj, "tape_id"),
		tape_gap_free: tapeGapFree,
		live_filled_shares: optFinite(obj, "live_filled_shares"),
		live_fill_count: optInt(obj, "live_fill_count", 0),
		live_fee_usdc: optFinite(obj, "live_fee_usdc"),
		live_markout_30s: optFinite(obj, "live_markout_30s"),
		twin_filled_shares_queue_on: optFinite(obj, "twin_filled_shares_queue_on"),
		twin_filled_shares_queue_off: optFinite(
			obj,
			"twin_filled_shares_queue_off",
		),
		twin_fill_count_queue_on: optInt(obj, "twin_fill_count_queue_on", 0),
		twin_fee_queue_on: optFinite(obj, "twin_fee_queue_on"),
		twin_markout_30s_queue_on: optFinite(obj, "twin_markout_30s_queue_on"),
		order_class: reqNonEmptyString(obj, "order_class"),
		exclusion_reason: exclusionReason,
	};
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	const filePath = path.resolve(args.input);
	const lines = fs
		.readFileSync(filePath, "utf8")
		.split(/\r?\n/)
		.filter((line) => line.trim().length > 0);
	const seenOrderIds = new Set<string>();
	const rows = lines.map((line, index) => {
		try {
			const row = toRow(JSON.parse(line), args);
			if (seenOrderIds.has(row.order_id)) {
				throw new Error(`duplicate order_id: ${row.order_id}`);
			}
			seenOrderIds.add(row.order_id);
			return row;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			throw new Error(`invalid record at line ${index + 1}: ${msg}`);
		}
	});
	const exclusions = new Map<string, number>();
	for (const row of rows) {
		const key = row.exclusion_reason ?? "replayed";
		exclusions.set(key, (exclusions.get(key) ?? 0) + 1);
	}
	const summary = {
		mode: args.apply ? "apply" : "dry_run",
		source: args.source,
		engineVersion: args.engineVersion,
		records: rows.length,
		breakdown: Object.fromEntries(exclusions),
	};
	if (!args.apply) {
		console.log(JSON.stringify(summary));
		return;
	}
	const dsn = process.env.DATABASE_SERVICE_URL?.trim();
	if (!dsn) {
		throw new Error("DATABASE_SERVICE_URL is required with --apply");
	}
	const sql = postgres(dsn, { max: 1, prepare: false });
	try {
		const written = await upsertTwinReplayOrders(sql, rows);
		console.log(JSON.stringify({ ...summary, written }));
	} finally {
		await sql.end({ timeout: 5 });
	}
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : String(err));
	process.exitCode = 1;
});
