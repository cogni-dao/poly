#!/usr/bin/env -S pnpm exec tsx
// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Ingest per-order JSONL produced by `sidecars/paper-trader/replay_tape.py --records-jsonl`
 * into `poly_twin_replay_orders` (task.1791071199).
 *
 * Defaults to dry-run (validates every line and prints counts); pass `--apply` with
 * `DATABASE_SERVICE_URL` set to write rows via `upsertTwinReplayOrders`.
 * Never guesses missing version keys, never fabricates zero for null values, and never logs DSNs.
 */

// biome-ignore-all lint/suspicious/noConsole: CLI script
// biome-ignore-all lint/style/noProcessEnv: CLI entrypoint

import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { z } from "zod";
import {
	TWIN_REPLAY_ENGINE_VERSION,
	TWIN_REPLAY_EXCLUSION_REASONS,
	TWIN_REPLAY_SOURCES,
	type TwinReplayOrderRowInput,
	type TwinReplaySource,
	upsertTwinReplayOrders,
} from "../../app/src/adapters/server/db/twin-replay-orders";

const ReplayJsonlRecordSchema = z.object({
	order_id: z.string().min(1),
	observed_at: z.string().datetime({ offset: true }),
	condition_id: z.string().min(1),
	token_id: z.string().min(1),
	side: z.enum(["BUY", "SELL"]),
	limit_price: z.number().finite().positive(),
	size_shares: z.number().finite().positive(),
	placed_ms: z.number().finite().nullable(),
	cancel_ms: z.number().finite().nullable(),
	algorithm_id: z.string().min(1).nullable(),
	planner_digest: z.string().min(1).nullable(),
	config_hash: z.string().min(1).nullable(),
	tape_id: z.string().min(1).nullable(),
	tape_gap_free: z.boolean(),
	live_filled_shares: z.number().finite().nullable(),
	live_fill_count: z.number().int().min(0).nullable(),
	live_fee_usdc: z.number().finite().nullable(),
	live_markout_30s: z.number().finite().nullable(),
	twin_filled_shares_queue_on: z.number().finite().nullable(),
	twin_filled_shares_queue_off: z.number().finite().nullable(),
	twin_fill_count_queue_on: z.number().int().min(0).nullable(),
	twin_fee_queue_on: z.number().finite().nullable(),
	twin_markout_30s_queue_on: z.number().finite().nullable(),
	order_class: z.string().min(1),
	exclusion_reason: z.enum(TWIN_REPLAY_EXCLUSION_REASONS).nullable(),
});

const ArgsSchema = z.object({
	input: z.string().min(1),
	billingAccountId: z.string().uuid(),
	source: z.enum(TWIN_REPLAY_SOURCES),
	engineVersion: z.string().min(1),
	apply: z.boolean(),
});

function parseArgs(argv: readonly string[]): z.infer<typeof ArgsSchema> {
	let input = "";
	let billingAccountId = "";
	let source: TwinReplaySource | "" = "";
	let engineVersion = TWIN_REPLAY_ENGINE_VERSION;
	let apply = false;
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (flag === "--input") input = argv[++i] ?? "";
		else if (flag === "--billing-account-id")
			billingAccountId = argv[++i] ?? "";
		else if (flag === "--source")
			source = (argv[++i] ?? "") as TwinReplaySource;
		else if (flag === "--engine-version") engineVersion = argv[++i] ?? "";
		else if (flag === "--apply") apply = true;
		else throw new Error(`unknown flag: ${flag}`);
	}
	return ArgsSchema.parse({
		input,
		billingAccountId,
		source,
		engineVersion,
		apply,
	});
}

function toRow(
	raw: unknown,
	args: z.infer<typeof ArgsSchema>,
): TwinReplayOrderRowInput {
	const rec = ReplayJsonlRecordSchema.parse(raw);
	const versionComplete =
		rec.algorithm_id !== null &&
		rec.planner_digest !== null &&
		rec.config_hash !== null;
	// Never allow an unjournaled row to bypass `version_unjournaled` and trigger `config_changed`.
	const exclusionReason = versionComplete
		? rec.exclusion_reason
		: "version_unjournaled";
	return {
		billing_account_id: args.billingAccountId,
		order_id: rec.order_id,
		engine_version: args.engineVersion,
		source: args.source,
		state: "final",
		observed_at: rec.observed_at,
		condition_id: rec.condition_id,
		token_id: rec.token_id,
		side: rec.side,
		limit_price: rec.limit_price,
		size_shares: rec.size_shares,
		placed_ms: rec.placed_ms,
		cancel_ms: rec.cancel_ms,
		algorithm_id: rec.algorithm_id,
		planner_digest: rec.planner_digest,
		config_hash: rec.config_hash,
		tape_id: rec.tape_id,
		tape_gap_free: rec.tape_gap_free,
		live_filled_shares: rec.live_filled_shares,
		live_fill_count: rec.live_fill_count,
		live_fee_usdc: rec.live_fee_usdc,
		live_markout_30s: rec.live_markout_30s,
		twin_filled_shares_queue_on: rec.twin_filled_shares_queue_on,
		twin_filled_shares_queue_off: rec.twin_filled_shares_queue_off,
		twin_fill_count_queue_on: rec.twin_fill_count_queue_on,
		twin_fee_queue_on: rec.twin_fee_queue_on,
		twin_markout_30s_queue_on: rec.twin_markout_30s_queue_on,
		order_class: rec.order_class,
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
	const rows = lines.map((line, index) => {
		try {
			return toRow(JSON.parse(line), args);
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
