// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/label-key-census`
 * Purpose: Prove the saved-label key census (task.1791071032) is sampled, bounded and key-count-only, and that the telemetry job runs it once.
 * Scope: Fake db and fake timers. No Postgres.
 * Invariants under test: SAMPLED / BOUNDED_READ / KEY_NAMES_ONLY (label-key-census.ts); LEADER_ONLY_ONCE (db-storage-telemetry.job.ts).
 * Side-effects: none
 * @internal
 */

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CENSUS_GROUP_LIMIT,
	CENSUS_KEYS,
	sampleLabelKeyCensus,
	shapeLabelKeyCensus,
} from "@/adapters/server/db/label-key-census";
import type { StorageDb } from "@/adapters/server/db/storage-telemetry";
import {
	DB_STORAGE_FIRST_SAMPLE_DELAY_MS,
	startDbStorageTelemetryJob,
} from "@/bootstrap/jobs/db-storage-telemetry.job";
import { EVENT_NAMES } from "@/shared/observability/events";

const dialect = new PgDialect();
const sqlText = (q: SQL): string => dialect.sqlToQuery(q).sql;

function fakeDb(
	statements: string[],
	transactionOptions: unknown[] = [],
): StorageDb {
	return {
		async transaction(fn, options) {
			transactionOptions.push(options);
			return fn({
				async execute(q) {
					const text = sqlText(q);
					statements.push(text);
					if (text.includes("pg_database_size"))
						return [{ database: "poly", database_bytes: "1" }];
					if (text.includes("pg_class")) return [];
					return [];
				},
			});
		},
	};
}

describe("label key census", () => {
	it("is sampled, bounded and reads fixed key names only", async () => {
		const statements: string[] = [];
		const transactionOptions: unknown[] = [];
		await sampleLabelKeyCensus(fakeDb(statements, transactionOptions));
		expect(transactionOptions).toEqual([{ accessMode: "read only" }]);
		expect(statements[0]).toContain("statement_timeout = '5s'");
		const queries = statements.slice(1);
		expect(queries).toHaveLength(3);
		for (const text of queries) {
			expect(text).toContain("TABLESAMPLE SYSTEM (0.1)");
			expect(text).toContain(`LIMIT ${CENSUS_GROUP_LIMIT}`);
			// counts only: the only use of `raw` is the key-presence test
			const beforeFrom = text.split(" FROM ")[0] ?? "";
			expect(beforeFrom.replaceAll("jsonb_exists(raw,", "")).not.toMatch(
				/\braw\b/,
			);
		}
	});

	it("shapes counts per table and source and zeroes bad numbers", () => {
		const rows = shapeLabelKeyCensus("poly_trader_fills", [
			{ source: "data-api", sampled: "10", outcome: "10", title: "x" },
		]);
		expect(rows).toEqual([
			{
				relation: "poly_trader_fills",
				source: "data-api",
				sampled: 10,
				keys: Object.fromEntries(
					CENSUS_KEYS.map((key) => [key, key === "outcome" ? 10 : 0]),
				),
			},
		]);
	});
});

describe("telemetry job census", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("runs the injected census once, after the first sample, and survives its failure", async () => {
		const logger = {
			info: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
			child: vi.fn(),
		};
		logger.child.mockReturnValue(logger);
		const labelKeyCensus = vi.fn().mockRejectedValue(new Error("boom"));
		const stop = startDbStorageTelemetryJob({
			db: fakeDb([]),
			// biome-ignore lint/suspicious/noExplicitAny: test logger
			logger: logger as any,
			labelKeyCensus,
			pollMs: 1000,
		});
		await vi.advanceTimersByTimeAsync(DB_STORAGE_FIRST_SAMPLE_DELAY_MS + 5000);
		stop();
		expect(labelKeyCensus).toHaveBeenCalledTimes(1);
		const events = logger.warn.mock.calls.map(
			(call) => (call[0] as { event?: string }).event,
		);
		expect(events).toContain(EVENT_NAMES.POLY_DB_LABEL_KEY_CENSUS_FAILED);
	});
});
