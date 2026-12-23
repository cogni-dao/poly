// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/db-storage-telemetry-job`
 * Purpose: Prove the database storage telemetry sampler (task.1791071027): the pure shaping of catalog rows, the bounded transaction, the gauge
 *   publication (relation gauges reset between samples), the stable log events, and that a failed sample never throws out of the job and never
 *   advances `poly_db_storage_sampled_seconds` (task.1791071052).
 * Scope: Fake db with fake timers. No Postgres; the live catalog SQL is proven on candidate-a through the node metrics proxy.
 * Invariants under test: CATALOG_ONLY / BOUNDED_READ / NO_STALE_RELATIONS (storage-telemetry.ts); FAILURE_NEVER_CRASHES / TICK_NO_OVERLAP /
 *   UNREF_TIMERS (db-storage-telemetry.job.ts).
 * Side-effects: none (fake timers; process-local gauges are reset per test)
 * Links: src/adapters/server/db/storage-telemetry.ts, src/bootstrap/jobs/db-storage-telemetry.job.ts
 * @internal
 */

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DB_STORAGE_SAMPLE_RETENTION_DAYS,
	persistStorageSample,
} from "@/adapters/server/db/storage-samples";
import {
	STORAGE_TOP_RELATIONS,
	type StorageDb,
	shapeStorageSample,
	topRelationsForLog,
} from "@/adapters/server/db/storage-telemetry";
import {
	DB_STORAGE_FIRST_SAMPLE_DELAY_MS,
	DB_STORAGE_POLL_MS,
	startDbStorageTelemetryJob,
} from "@/bootstrap/jobs/db-storage-telemetry.job";
import { EVENT_NAMES } from "@/shared/observability/events";
import {
	polyDbDatabaseBytes,
	polyDbRelationBytes,
	polyDbRelationDeadTuples,
	polyDbRelationDeletedTuples,
	polyDbRelationInsertedTuples,
	polyDbRelationLastVacuumSeconds,
	polyDbRelationLiveTuples,
	polyDbRelationToastDeadTuples,
	polyDbRelationVacuums,
	polyDbStorageSampledSeconds,
} from "@/shared/observability/server/metrics";

const dialect = new PgDialect();

type Rows = Record<string, unknown>[];

/**
 * Fake service db: records statements and their params; answers by statement shape. The sample read and the persist write are two transactions;
 * `answers` is consulted once per sample (at its first catalog statement), `persistError` once per persist write.
 */
function makeDb(
	answers: () => { database: Rows; relations: Rows } | Error,
	persistError?: () => Error | undefined,
): {
	db: StorageDb;
	statements: string[];
	params: unknown[][];
	transactions: () => number;
} {
	const statements: string[] = [];
	const params: unknown[][] = [];
	let transactions = 0;
	let current: { database: Rows; relations: Rows } | undefined;
	const db: StorageDb = {
		async transaction(fn) {
			transactions += 1;
			return fn({
				async execute(q) {
					const compiled = dialect.sqlToQuery(q);
					const text = compiled.sql;
					statements.push(text);
					params.push(compiled.params);
					if (text.includes("poly_db_storage_samples")) {
						const err = persistError?.();
						if (err) throw err;
						return [];
					}
					if (text.includes("pg_database_size")) {
						const a = answers();
						if (a instanceof Error) throw a;
						current = a;
						// postgres-js shape (bare array) for the size read, node-postgres ({ rows }) for the relation read.
						return a.database;
					}
					if (text.includes("pg_class"))
						return { rows: current?.relations ?? [] };
					return [];
				},
			});
		},
	};
	return { db, statements, params, transactions: () => transactions };
}

function makeLogger() {
	const logger = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		child: vi.fn(),
	};
	logger.child.mockReturnValue(logger);
	return logger;
}

const relationRow = (
	relation: string,
	bytes: number,
	dead = 0,
	extra: Record<string, unknown> = {},
) => ({
	relation,
	bytes: String(bytes),
	dead_tuples: String(dead),
	...extra,
});

/** Gauge values keyed `relation/part`. */
async function partValues(
	gauge: typeof polyDbRelationVacuums,
): Promise<Record<string, number>> {
	const { values } = await gauge.get();
	return Object.fromEntries(
		values.map((v) => [`${v.labels.relation}/${v.labels.part}`, v.value]),
	);
}

async function gaugeValues(
	gauge: typeof polyDbRelationBytes,
): Promise<Record<string, number>> {
	const { values } = await gauge.get();
	return Object.fromEntries(
		values.map((v) => [String(v.labels.relation), v.value]),
	);
}

describe("shapeStorageSample (pure)", () => {
	it("orders largest first, coerces bigint text, and caps at 25", () => {
		const relations = Array.from({ length: 30 }, (_, i) =>
			relationRow(`t${i}`, (i + 1) * 1000, i),
		);
		const sample = shapeStorageSample(
			[{ database: "poly", database_bytes: "9007199254" }],
			relations,
		);
		expect(sample.databaseBytes).toBe(9007199254);
		expect(sample.relations).toHaveLength(STORAGE_TOP_RELATIONS);
		expect(sample.relations[0]).toEqual({
			relation: "t29",
			bytes: 30000,
			deadTuples: 29,
			vacuums: 0,
			lastVacuumSeconds: null,
			insertedTuples: 0,
			deletedTuples: 0,
			liveTuples: 0,
			toast: null,
		});
		expect(sample.relations.map((r) => r.bytes)).toEqual(
			[...sample.relations.map((r) => r.bytes)].sort((a, b) => b - a),
		);
	});

	it("drops nameless relations and reads missing or negative counters as 0", () => {
		const sample = shapeStorageSample(
			[{ database: "poly", database_bytes: 10 }],
			[
				{ relation: "", bytes: "5", dead_tuples: "1" },
				{ relation: "a", bytes: "-3", dead_tuples: null },
				{ relation: "b", bytes: "7", dead_tuples: "oops" },
			],
		);
		expect(sample.relations).toEqual([
			{
				relation: "b",
				bytes: 7,
				deadTuples: 0,
				vacuums: 0,
				lastVacuumSeconds: null,
				insertedTuples: 0,
				deletedTuples: 0,
				liveTuples: 0,
				toast: null,
			},
			{
				relation: "a",
				bytes: 0,
				deadTuples: 0,
				vacuums: 0,
				lastVacuumSeconds: null,
				insertedTuples: 0,
				deletedTuples: 0,
				liveTuples: 0,
				toast: null,
			},
		]);
	});

	it("shapes row counters: inserted, deleted and live tuples; missing or negative read 0 (task.1791071201)", () => {
		const sample = shapeStorageSample(
			[{ database: "poly", database_bytes: 10 }],
			[
				relationRow("decisions", 9, 0, {
					inserted_tuples: "25000",
					deleted_tuples: "4000",
					live_tuples: "21000",
				}),
				relationRow("fresh", 8, 0, {
					inserted_tuples: "-1",
					deleted_tuples: null,
				}),
			],
		);
		expect(sample.relations[0]).toMatchObject({
			relation: "decisions",
			insertedTuples: 25000,
			deletedTuples: 4000,
			liveTuples: 21000,
		});
		expect(sample.relations[1]).toMatchObject({
			relation: "fresh",
			insertedTuples: 0,
			deletedTuples: 0,
			liveTuples: 0,
		});
	});

	it("shapes vacuum evidence: heap and TOAST, never-vacuumed reads null (not 0), no TOAST reads null", () => {
		const sample = shapeStorageSample(
			[{ database: "poly", database_bytes: 10 }],
			[
				relationRow("snap", 9, 4, {
					vacuums: "3",
					last_vacuum_seconds: "1796800000.5",
					has_toast: true,
					toast_dead_tuples: "77",
					toast_vacuums: "0",
					toast_last_vacuum_seconds: null,
				}),
				relationRow("plain", 8, 1, {
					vacuums: "0",
					last_vacuum_seconds: null,
					has_toast: false,
					toast_dead_tuples: "0",
				}),
				relationRow("zero", 7, 1, {
					last_vacuum_seconds: "0",
					has_toast: "t",
				}),
			],
		);
		expect(sample.relations[0]).toMatchObject({
			relation: "snap",
			vacuums: 3,
			lastVacuumSeconds: 1796800000.5,
			toast: { deadTuples: 77, vacuums: 0, lastVacuumSeconds: null },
		});
		expect(sample.relations[1]).toMatchObject({
			relation: "plain",
			lastVacuumSeconds: null,
			toast: null,
		});
		expect(sample.relations[2]?.lastVacuumSeconds).toBeNull();
		expect(sample.relations[2]?.toast).not.toBeNull();
	});

	it("throws on a missing database row (malformed read)", () => {
		expect(() => shapeStorageSample([], [])).toThrow(
			/storage_sample_malformed/,
		);
	});

	it("topRelationsForLog carries name and bytes of the top five only", () => {
		const sample = shapeStorageSample(
			[{ database: "poly", database_bytes: 1 }],
			Array.from({ length: 8 }, (_, i) => relationRow(`t${i}`, i + 1, 99)),
		);
		const top = topRelationsForLog(sample);
		expect(top).toHaveLength(5);
		expect(top[0]).toEqual({ relation: "t7", bytes: 8 });
		expect(Object.keys(top[0] as object)).toEqual(["relation", "bytes"]);
	});
});

describe("db storage telemetry job", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		polyDbDatabaseBytes.reset();
		polyDbRelationBytes.reset();
		polyDbRelationDeadTuples.reset();
		polyDbRelationToastDeadTuples.reset();
		polyDbRelationVacuums.reset();
		polyDbRelationLastVacuumSeconds.reset();
		polyDbStorageSampledSeconds.reset();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("a pod that never sampled exports no series (labeled gauges, not a 0)", async () => {
		expect((await polyDbDatabaseBytes.get()).values).toEqual([]);
		expect((await polyDbRelationBytes.get()).values).toEqual([]);
		expect((await polyDbStorageSampledSeconds.get()).values).toEqual([]);
	});

	it("samples after the first delay inside one bounded catalog transaction", async () => {
		const fake = makeDb(() => ({
			database: [{ database: "poly", database_bytes: "5000" }],
			relations: [relationRow("big", 4000, 12), relationRow("small", 10, 1)],
		}));
		const logger = makeLogger();
		const stop = startDbStorageTelemetryJob({
			db: fake.db,
			logger: logger as never,
		});

		expect(fake.transactions()).toBe(0);
		await vi.advanceTimersByTimeAsync(DB_STORAGE_FIRST_SAMPLE_DELAY_MS);
		// The catalog read and the sample-row write are separate transactions.
		expect(fake.transactions()).toBe(2);

		expect(fake.statements[0]).toContain("SET LOCAL statement_timeout = '5s'");
		const all = fake.statements.slice(0, 3).join("\n");
		expect(all).not.toContain("poly_db_storage_samples");
		expect(all).toContain("pg_database_size(current_database())");
		expect(all).toContain("pg_total_relation_size(c.oid)");
		expect(all).toContain("pg_stat_all_tables");
		expect(all).toContain("reltoastrelid");
		expect(all).toContain("autovacuum_count");
		expect(all).toContain("last_autovacuum");
		expect(all).toContain("n.nspname = 'public'");
		expect(all).toContain("LIMIT 25");

		const sampledAt = (await polyDbStorageSampledSeconds.get()).values;
		expect(sampledAt).toHaveLength(1);
		expect(sampledAt[0]?.labels).toEqual({ database: "poly" });
		expect(sampledAt[0]?.value).toBe(Date.now() / 1000);

		const dbValues = (await polyDbDatabaseBytes.get()).values;
		expect(dbValues).toHaveLength(1);
		expect(dbValues[0]?.value).toBe(5000);
		expect(dbValues[0]?.labels).toEqual({ database: "poly" });
		expect(await gaugeValues(polyDbRelationBytes)).toEqual({
			big: 4000,
			small: 10,
		});
		expect(await gaugeValues(polyDbRelationDeadTuples)).toEqual({
			big: 12,
			small: 1,
		});

		const sampled = logger.info.mock.calls.find(
			(c) => c[0]?.event === EVENT_NAMES.POLY_DB_STORAGE_SAMPLED,
		);
		expect(sampled?.[0]).toMatchObject({
			database_bytes: 5000,
			persisted: true,
			top_relations: [
				{ relation: "big", bytes: 4000 },
				{ relation: "small", bytes: 10 },
			],
		});
		expect(typeof sampled?.[0].duration_ms).toBe("number");
		stop();
	});

	it("publishes heap and TOAST vacuum gauges; no toast series without TOAST, no last_vacuum series when never vacuumed", async () => {
		const fake = makeDb(() => ({
			database: [{ database: "poly", database_bytes: "5000" }],
			relations: [
				relationRow("snap", 4000, 12, {
					vacuums: "5",
					last_vacuum_seconds: "1796800000",
					has_toast: true,
					toast_dead_tuples: "900",
					toast_vacuums: "2",
					toast_last_vacuum_seconds: null,
				}),
				relationRow("plain", 10, 1, {
					vacuums: "0",
					last_vacuum_seconds: null,
					has_toast: false,
				}),
			],
		}));
		const stop = startDbStorageTelemetryJob({
			db: fake.db,
			logger: makeLogger() as never,
		});
		await vi.advanceTimersByTimeAsync(DB_STORAGE_FIRST_SAMPLE_DELAY_MS);

		expect(await gaugeValues(polyDbRelationToastDeadTuples)).toEqual({
			snap: 900,
		});
		expect(await partValues(polyDbRelationVacuums)).toEqual({
			"snap/heap": 5,
			"snap/toast": 2,
			"plain/heap": 0,
		});
		expect(await partValues(polyDbRelationLastVacuumSeconds)).toEqual({
			"snap/heap": 1796800000,
		});
		const labels = (await polyDbRelationVacuums.get()).values[0]?.labels;
		expect(labels).toMatchObject({ database: "poly" });
		stop();
	});

	it("publishes the row counters per relation and resets them with the rest (task.1791071201)", async () => {
		let call = 0;
		const fake = makeDb(() => {
			call += 1;
			return {
				database: [{ database: "poly", database_bytes: "5000" }],
				relations:
					call === 1
						? [
								relationRow("decisions", 4000, 0, {
									inserted_tuples: "25000",
									deleted_tuples: "4000",
									live_tuples: "21000",
								}),
								relationRow("gone", 10, 0, { inserted_tuples: "1" }),
							]
						: [
								relationRow("decisions", 4000, 0, {
									inserted_tuples: "26000",
									deleted_tuples: "5000",
									live_tuples: "21000",
								}),
							],
			};
		});
		const stop = startDbStorageTelemetryJob({
			db: fake.db,
			logger: makeLogger() as never,
		});
		await vi.advanceTimersByTimeAsync(DB_STORAGE_FIRST_SAMPLE_DELAY_MS);
		expect(await gaugeValues(polyDbRelationInsertedTuples)).toEqual({
			decisions: 25000,
			gone: 1,
		});
		expect(await gaugeValues(polyDbRelationDeletedTuples)).toEqual({
			decisions: 4000,
			gone: 0,
		});
		expect(await gaugeValues(polyDbRelationLiveTuples)).toEqual({
			decisions: 21000,
			gone: 0,
		});
		await vi.advanceTimersByTimeAsync(DB_STORAGE_POLL_MS);
		expect(await gaugeValues(polyDbRelationInsertedTuples)).toEqual({
			decisions: 26000,
		});
		expect(await gaugeValues(polyDbRelationDeletedTuples)).toEqual({
			decisions: 5000,
		});
		stop();
	});

	it("resets relation gauges so a dropped relation does not linger", async () => {
		let call = 0;
		const fake = makeDb(() => {
			call += 1;
			return {
				database: [{ database: "poly", database_bytes: "1" }],
				relations:
					call === 1
						? [relationRow("gone", 9), relationRow("kept", 8)]
						: [relationRow("kept", 8)],
			};
		});
		const stop = startDbStorageTelemetryJob({
			db: fake.db,
			logger: makeLogger() as never,
		});
		await vi.advanceTimersByTimeAsync(DB_STORAGE_FIRST_SAMPLE_DELAY_MS);
		expect(Object.keys(await gaugeValues(polyDbRelationBytes)).sort()).toEqual([
			"gone",
			"kept",
		]);
		await vi.advanceTimersByTimeAsync(DB_STORAGE_POLL_MS);
		expect(Object.keys(await gaugeValues(polyDbRelationBytes))).toEqual([
			"kept",
		]);
		stop();
	});

	it("logs sample_failed with an error code, never throws, and keeps ticking", async () => {
		let fail = true;
		const secret = new Error("password=hunter2 row value") as Error & {
			code?: string;
		};
		secret.code = "57014";
		const fake = makeDb(() =>
			fail
				? secret
				: {
						database: [{ database: "poly", database_bytes: "3" }],
						relations: [],
					},
		);
		const logger = makeLogger();
		const stop = startDbStorageTelemetryJob({
			db: fake.db,
			logger: logger as never,
		});

		await vi.advanceTimersByTimeAsync(DB_STORAGE_FIRST_SAMPLE_DELAY_MS);
		const failed = logger.warn.mock.calls.find(
			(c) => c[0]?.event === EVENT_NAMES.POLY_DB_STORAGE_SAMPLE_FAILED,
		);
		expect(failed?.[0]).toMatchObject({ error_code: "57014" });
		expect(JSON.stringify(failed)).not.toContain("hunter2");
		// A failed sample never stamps freshness.
		expect((await polyDbStorageSampledSeconds.get()).values).toEqual([]);

		fail = false;
		await vi.advanceTimersByTimeAsync(DB_STORAGE_POLL_MS);
		const okAt = (await polyDbStorageSampledSeconds.get()).values[0]?.value;
		// The interval tick fired inside this advance, at or before the fake clock now.
		expect(okAt).toBeGreaterThan(0);
		expect(okAt).toBeLessThanOrEqual(Date.now() / 1000);

		// A later failure keeps the last successful stamp, so the stamp ages.
		fail = true;
		await vi.advanceTimersByTimeAsync(DB_STORAGE_POLL_MS);
		expect((await polyDbStorageSampledSeconds.get()).values[0]?.value).toBe(
			okAt,
		);
		expect(
			logger.info.mock.calls.some(
				(c) => c[0]?.event === EVENT_NAMES.POLY_DB_STORAGE_SAMPLED,
			),
		).toBe(true);
		stop();
	});

	it("persists one row with the same instant as the gauges, then deletes past 14 days, in its own 2 s transaction", async () => {
		const fake = makeDb(() => ({
			database: [{ database: "poly", database_bytes: "189446487399" }],
			relations: [],
		}));
		const stop = startDbStorageTelemetryJob({
			db: fake.db,
			logger: makeLogger() as never,
		});
		await vi.advanceTimersByTimeAsync(DB_STORAGE_FIRST_SAMPLE_DELAY_MS);

		const at = fake.statements.findIndex((t) =>
			t.includes("INSERT INTO poly_db_storage_samples"),
		);
		expect(at).toBeGreaterThan(2);
		expect(fake.statements[at - 1]).toContain(
			"SET LOCAL statement_timeout = '2s'",
		);
		expect(fake.statements[at]).toContain(
			"ON CONFLICT (sampled_at) DO NOTHING",
		);
		const instant = new Date(Date.now()).toISOString();
		expect(fake.params[at]).toEqual([instant, "poly", "189446487399"]);
		// Same instant as poly_db_storage_sampled_seconds.
		expect((await polyDbStorageSampledSeconds.get()).values[0]?.value).toBe(
			Date.parse(instant) / 1000,
		);
		expect(fake.statements[at + 1]).toContain(
			"DELETE FROM poly_db_storage_samples",
		);
		expect(fake.statements[at + 1]).toContain(
			`interval '${DB_STORAGE_SAMPLE_RETENTION_DAYS} days'`,
		);
		expect(fake.params[at + 1]).toEqual([instant]);
		expect(DB_STORAGE_SAMPLE_RETENTION_DAYS).toBe(14);
		stop();
	});

	it("a failed persist (table missing on a pod ahead of its migration) logs persist_failed with the code only, keeps gauges and the sampled log, and keeps ticking", async () => {
		const missing = new Error(
			'relation "poly_db_storage_samples" does not exist password=hunter2',
		) as Error & { code?: string };
		missing.code = "42P01";
		const fake = makeDb(
			() => ({
				database: [{ database: "poly", database_bytes: "3" }],
				relations: [],
			}),
			() => missing,
		);
		const logger = makeLogger();
		const stop = startDbStorageTelemetryJob({
			db: fake.db,
			logger: logger as never,
		});
		await vi.advanceTimersByTimeAsync(DB_STORAGE_FIRST_SAMPLE_DELAY_MS);

		const failed = logger.warn.mock.calls.find(
			(c) => c[0]?.event === EVENT_NAMES.POLY_DB_STORAGE_SAMPLE_PERSIST_FAILED,
		);
		expect(failed?.[0]).toMatchObject({ error_code: "42P01" });
		expect(JSON.stringify(failed)).not.toContain("hunter2");
		expect(EVENT_NAMES.POLY_DB_STORAGE_SAMPLE_PERSIST_FAILED).toBe(
			"poly.db_storage.sample_persist_failed",
		);
		// The sample itself did not fail.
		expect(
			logger.warn.mock.calls.some(
				(c) => c[0]?.event === EVENT_NAMES.POLY_DB_STORAGE_SAMPLE_FAILED,
			),
		).toBe(false);
		expect(
			logger.info.mock.calls.find(
				(c) => c[0]?.event === EVENT_NAMES.POLY_DB_STORAGE_SAMPLED,
			)?.[0],
		).toMatchObject({ persisted: false });
		expect((await polyDbDatabaseBytes.get()).values[0]?.value).toBe(3);

		await vi.advanceTimersByTimeAsync(DB_STORAGE_POLL_MS);
		expect(fake.transactions()).toBe(4);
		stop();
	});

	it("skips a tick while the previous sample is still running", async () => {
		let release: (() => void) | undefined;
		let started = 0;
		const db: StorageDb = {
			async transaction() {
				started += 1;
				await new Promise<void>((r) => {
					release = r;
				});
				throw new Error("done");
			},
		};
		const stop = startDbStorageTelemetryJob({
			db,
			logger: makeLogger() as never,
			pollMs: 1000,
			firstSampleDelayMs: 10,
		});
		await vi.advanceTimersByTimeAsync(10);
		await vi.advanceTimersByTimeAsync(3000);
		expect(started).toBe(1);
		release?.();
		stop();
	});

	it("stop() cancels the first sample and future ticks", async () => {
		const fake = makeDb(() => ({
			database: [{ database: "poly", database_bytes: "1" }],
			relations: [],
		}));
		const stop = startDbStorageTelemetryJob({
			db: fake.db,
			logger: makeLogger() as never,
		});
		stop();
		await vi.advanceTimersByTimeAsync(DB_STORAGE_POLL_MS * 2);
		expect(fake.transactions()).toBe(0);
	});
});

describe("persistStorageSample (pure module)", () => {
	it("rejects when the write fails so the caller can log it", async () => {
		const fake = makeDb(
			() => new Error("unused"),
			() => Object.assign(new Error("boom"), { code: "57014" }),
		);
		await expect(
			persistStorageSample(
				fake.db,
				{ database: "poly", databaseBytes: 1 },
				Date.parse("2026-12-23T12:00:00.000Z"),
			),
		).rejects.toMatchObject({ code: "57014" });
		// The insert failed, so no retention delete ran.
		expect(fake.statements.some((t) => t.includes("DELETE"))).toBe(false);
	});
});
