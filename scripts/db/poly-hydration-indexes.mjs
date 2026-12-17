// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Poly-only concurrent index preflight on one reserved migration session.
 * Refuses definition collisions and unowned invalid indexes. Deadlines include
 * cancellation/exit confirmation and cleanup. An uncertain session stops activation.
 */
// biome-ignore-all lint/suspicious/noConsole: migration receipts
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Every migration that needs online index builds ships `NNNN_hydration-indexes.json` next to
// its `NNNN_<tag>.sql`. The manifest pins each statement's hash and expected definition, in
// statement order. Sets run in migration order. A manifest entry may name its `owner`
// (work item, used only for the cleanup ownership marker); 0100 predates the field.
export function discoverIndexSets(folder) {
	const files = readdirSync(folder).sort();
	return files
		.filter((file) => /^\d{4}_hydration-indexes\.json$/.test(file))
		.map((manifest) => {
			const prefix = manifest.slice(0, 5);
			const sqlFiles = files.filter(
				(file) => file.startsWith(prefix) && file.endsWith(".sql"),
			);
			if (sqlFiles.length !== 1)
				throw new Error(`index manifest ${manifest} needs exactly one .sql`);
			return { sql: sqlFiles[0], manifest };
		});
}

export async function prepareHydrationIndexes(
	client,
	folder,
	limits = {},
	sets = discoverIndexSets(folder),
) {
	const ceiling = {
		attemptMs: 720000,
		buildMs: 600000,
		cleanupMs: 60000,
		cancelMs: 10000,
	};
	const budget = Object.fromEntries(
		Object.entries(ceiling).map(([key, max]) => {
			const value = limits[key] ?? max;
			if (!Number.isInteger(value) || value <= 0 || value > max)
				throw new Error("invalid migration budget");
			return [key, value];
		}),
	);
	// Let the server finish cancellation before the client would send a CancelRequest.
	// Equal deadlines can deliver that request to the following ownership/cleanup query.
	const serverBuildMs = Math.max(1, budget.buildMs - budget.cancelMs);
	let deadline = performance.now() + budget.attemptMs;
	let unsafeSession = false;
	let failure;
	const remaining = () => Math.max(1, Math.floor(deadline - performance.now()));
	async function bounded(promise, ms) {
		let timer;
		try {
			return await Promise.race([
				promise,
				new Promise((_, reject) => {
					timer = setTimeout(
						() => reject(new Error("migration deadline exceeded")),
						ms,
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
	async function execute(query, ms = budget.cleanupMs) {
		if (performance.now() >= deadline)
			throw new Error("migration attempt deadline exhausted");
		const settled = Promise.resolve(query.execute()).then(
			(value) => ({ value }),
			(error) => ({ error }),
		);
		let result;
		try {
			result = await bounded(
				settled,
				Math.min(ms, Math.max(1, remaining() - 2 * budget.cancelMs)),
			);
		} catch (timeout) {
			try {
				// postgres.js CancelRequest uses a cancellation socket, not a second role/pool.
				await bounded(query.cancel(), budget.cancelMs);
				await bounded(settled, budget.cancelMs);
			} catch {
				unsafeSession = true;
				throw new Error("build cancellation/exit unconfirmed; stop activation");
			}
			throw timeout;
		}
		if (result.error) throw result.error;
		return result.value;
	}
	const lock = 0x436f676e6901n;
	await execute(client`SET lock_timeout = '2s'`);
	await execute(
		client`SELECT set_config('statement_timeout', ${String(serverBuildMs)}, false)`,
	);
	await execute(client`SELECT pg_advisory_lock(${lock})`);
	const [session] = await execute(client`SELECT pg_backend_pid() AS pid`);
	const checkSession = async () => {
		const [current] = await execute(client`SELECT pg_backend_pid() AS pid`);
		if (current.pid !== session.pid) {
			unsafeSession = true;
			throw new Error("migration session changed; stop without retry");
		}
		const [progress] = await execute(
			client`SELECT EXISTS(SELECT 1 FROM pg_stat_progress_create_index WHERE pid=${session.pid}) AS building`,
		);
		if (progress.building) {
			unsafeSession = true;
			throw new Error("identified build has not exited");
		}
	};
	async function unlock() {
		try {
			await execute(
				client`SELECT pg_advisory_unlock(${lock})`,
				budget.cancelMs,
			);
		} catch (error) {
			if (!failure) throw error;
			console.log(
				JSON.stringify({
					event: "poly.hydration.unlock_failure",
					message: error.message,
				}),
			);
		}
	}
	const normalize = (text) => text.replace(/\s+/g, " ").trim();
	try {
		for (const set of sets) {
			const manifest = JSON.parse(
				readFileSync(join(folder, set.manifest), "utf8"),
			);
			const tables = [...new Set(manifest.map((entry) => entry.table))];
			const present = [];
			for (const table of tables) {
				if (!/^[a-z0-9_]+$/.test(table))
					throw new Error("invalid index identity");
				const [found] = await execute(
					client`SELECT to_regclass(${`public.${table}`}) AS oid`,
				);
				if (found.oid) present.push(table);
			}
			// A fresh database has no tables yet: the unchanged core migrator creates the indexes.
			if (present.length === 0) continue;
			if (present.length !== tables.length)
				throw new Error("partial schema: migrate prerequisite tables first");
			const statements = readFileSync(join(folder, set.sql), "utf8").split(
				"--> statement-breakpoint",
			);
			for (const [i, expected] of manifest.entries()) {
				const ddl = statements[i];
				if (createHash("sha256").update(ddl).digest("hex") !== expected.ddlHash)
					throw new Error("index manifest/DDL mismatch");
				const { name, table } = expected;
				if (!/^[a-z0-9_]+$/.test(name) || !/^[a-z0-9_]+$/.test(table))
					throw new Error("invalid index identity");
				if (expected.requiresStageA) {
					const { column, columnType, trigger } = expected.requiresStageA;
					const [col] = await execute(
						client`SELECT format_type(a.atttypid, a.atttypmod) AS typ FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = ${table} AND a.attname = ${column} AND NOT a.attisdropped`,
					);
					if (!col || col.typ !== columnType)
						throw new Error(
							`stage A prerequisite missing: ${table}.${column} (${columnType})`,
						);
					const [trg] = await execute(
						client`SELECT t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = ${table} AND t.tgname = ${trigger} AND NOT t.tgisinternal`,
					);
					if (!trg || (trg.tgenabled !== "O" && trg.tgenabled !== "A"))
						throw new Error(
							`stage A prerequisite missing or disabled trigger: ${trigger}`,
						);
				}
				const marker = `poly-murmur:${expected.owner ?? "bug.5052"}:${expected.ddlHash}`;
				const inspect = async () => {
					await checkSession();
					const [state] = await execute(
						client`SELECT i.indisvalid AS valid, i.indisready AS ready, i.indislive AS live, t.relname AS table_name, tn.nspname AS table_schema, pg_get_indexdef(x.oid) AS definition, obj_description(x.oid,'pg_class') AS owner_marker, EXISTS(SELECT 1 FROM pg_depend d WHERE d.refobjid=x.oid) AS dependent FROM pg_index i JOIN pg_class x ON x.oid=i.indexrelid JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=x.relnamespace JOIN pg_namespace tn ON tn.oid=t.relnamespace WHERE n.nspname='public' AND x.relname=${name}`,
					);
					if (
						state &&
						(state.table_schema !== "public" ||
							state.table_name !== table ||
							normalize(state.definition) !== normalize(expected.definition))
					)
						throw new Error("hydration index definition collision; never drop");
					if (state?.valid && (!state.ready || !state.live))
						throw new Error("index readiness mismatch");
					return state;
				};
				const cleanup = async (state, createdHere) => {
					if (
						state.valid ||
						state.dependent ||
						(!createdHere && state.owner_marker !== marker)
					)
						throw new Error(
							"invalid index cleanup lacks ownership/dependency proof",
						);
					// Cleanup is separately bounded, including after the build deadline.
					deadline = Math.min(deadline, performance.now() + budget.cleanupMs);
					await execute(
						client`SELECT set_config('statement_timeout', ${String(budget.cleanupMs)}, false)`,
					);
					await execute(
						client.unsafe(`DROP INDEX CONCURRENTLY public."${name}"`),
					);
					if (await inspect())
						throw new Error("owned invalid index cleanup failed");
				};
				let state = await inspect();
				if (state?.valid) continue;
				if (state) await cleanup(state, false);
				for (let attempt = 0; attempt < 2; attempt++) {
					deadline = performance.now() + budget.attemptMs;
					await execute(
						client`SELECT set_config('statement_timeout', ${String(serverBuildMs)}, false)`,
					);
					if (await inspect())
						throw new Error("index appeared before owned build");
					console.log(
						JSON.stringify({
							event: "poly.hydration.index_build",
							name,
							pid: session.pid,
							attempt,
							ddl_hash: expected.ddlHash,
							started_at: new Date().toISOString(),
						}),
					);
					let phase = "build";
					try {
						await execute(
							client.unsafe(
								ddl.replace(
									"CREATE INDEX IF NOT EXISTS",
									"CREATE INDEX CONCURRENTLY",
								),
							),
							budget.buildMs,
						);
						phase = "verify_build";
						state = await inspect();
						if (!state?.valid) throw new Error("hydration index is not valid");
						await execute(
							client.unsafe(`COMMENT ON INDEX public."${name}" IS '${marker}'`),
						);
						console.log(`POLY_HYDRATION_INDEX_READY ${name}`);
						break;
					} catch (error) {
						console.log(
							JSON.stringify({
								event: "poly.hydration.index_failure",
								name,
								phase,
								code: error.code,
								message: error.message,
								remaining_ms: remaining(),
								unsafe_session: unsafeSession,
							}),
						);
						if (unsafeSession) throw error;
						// Only an absent-before-build index with the full expected definition
						// can be ours. Duplicate-object races are never owned by this attempt.
						if (performance.now() >= deadline) throw error;
						state = await inspect();
						if (state && !state.valid) {
							if (error.code === "42P07") throw error;
							console.log(
								JSON.stringify({
									event: "poly.hydration.index_cleanup",
									name,
									phase: "mark_ownership",
									remaining_ms: remaining(),
								}),
							);
							await execute(
								client.unsafe(
									`COMMENT ON INDEX public."${name}" IS '${marker}'`,
								),
							);
							await cleanup(state, true);
						}
						if (attempt === 1) throw error;
					}
				}
			}
		}
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		if (!unsafeSession) {
			deadline = performance.now() + 3 * budget.cancelMs;
			await unlock();
		}
	}
}
