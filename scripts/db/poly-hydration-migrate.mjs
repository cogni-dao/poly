// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Apply journal prerequisites before online index preflight on retained databases. */
// biome-ignore-all lint/style/noProcessEnv: migration entry point
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import postgres from "postgres";
import { runMigrations } from "./migrate-core.mjs";
import {
	discoverIndexSets,
	prepareHydrationIndexes,
} from "./poly-hydration-indexes.mjs";

const folder = process.argv[2];
if (!folder || !process.env.DATABASE_URL)
	throw new Error("migration folder and DATABASE_URL required");
const limits = JSON.parse(process.env.POLY_HYDRATION_MIGRATION_LIMITS ?? "{}");
const hydrationBudget = limits.attemptMs ?? 720000;
if (!Number.isInteger(hydrationBudget) || hydrationBudget <= 0 || hydrationBudget > 720000)
	throw new Error("invalid migration budget");

const journal = JSON.parse(await readFile(join(folder, "meta", "_journal.json"), "utf8"));
const positions = new Map(journal.entries.map((entry, index) => [`${entry.tag}.sql`, index]));
const online = discoverIndexSets(folder).map((set) => {
	const index = positions.get(set.sql);
	if (index === undefined) throw new Error(`untracked index migration: ${set.sql}`);
	return { set, index };
}).sort((left, right) => left.index - right.index);

async function applyPrerequisites(through) {
	const prefix = await mkdtemp(join(tmpdir(), "poly-migration-prefix-"));
	try {
		const entries = journal.entries.slice(0, through + 1);
		await mkdir(join(prefix, "meta"));
		await writeFile(join(prefix, "meta", "_journal.json"), JSON.stringify({ ...journal, entries }));
		for (const { tag } of entries) {
			await symlink(resolve(folder, `${tag}.sql`), join(prefix, `${tag}.sql`));
		}
		// Drizzle derives the original hashes and timestamps from the same SQL and journal entries.
		await runMigrations(prefix, { receipt: false });
	} finally {
		await rm(prefix, { force: true, recursive: true });
	}
}

async function withPreflightPool(work) {
	const pool = postgres(process.env.DATABASE_URL, {
		max: 1,
		connection: { application_name: "poly-hydration-migrate" },
	});
	try {
		return await work(pool);
	} finally {
		// The migration role can have a one-connection limit. Release it before Drizzle runs.
		await pool.end({ timeout: 5 });
	}
}

let preflightMs = 0;
async function preflight(sets) {
	if (sets.length === 0) return;
	const remaining = Math.floor(hydrationBudget - preflightMs);
	if (remaining <= 0) throw new Error("migration attempt deadline exhausted");
	const started = performance.now();
	try {
		await withPreflightPool(async (pool) => {
			const client = await pool.reserve();
			try {
				await prepareHydrationIndexes(client, folder, { ...limits, attemptMs: remaining }, sets);
			} finally {
				client.release();
			}
		});
	} finally {
		preflightMs += performance.now() - started;
	}
}

const [last] = await withPreflightPool(async (pool) => {
	const [ledger] = await pool`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present`;
	return ledger.present
		? pool`SELECT created_at FROM drizzle.__drizzle_migrations ORDER BY created_at DESC LIMIT 1`
		: [];
});
if (!last) {
	// Fresh databases retain the ordinary single migration path.
	await preflight(online.map(({ set }) => set));
} else {
	let appliedThrough = Number(last.created_at);
	const ready = [];
	for (const { set, index } of online) {
		const previous = journal.entries[index - 1];
		if (previous && previous.when > appliedThrough) {
			// Preflight earlier online sets before letting Drizzle apply their SQL.
			await preflight(ready.splice(0));
			await applyPrerequisites(index - 1);
			appliedThrough = previous.when;
		}
		ready.push(set);
	}
	await preflight(ready);
}
await runMigrations(folder);
