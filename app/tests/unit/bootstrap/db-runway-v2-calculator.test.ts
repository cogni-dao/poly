// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.db-runway@2` (bug.5326): days until Poly's database files fill a declared capacity, from the newest `poly_db_storage_samples` row at or
 * before the window end and at or before the window start, through a fake injected reader. No network, no Postgres. Proves formula parity with
 * `poly.db-runway@1`, the 20-minute staleness edge, the reason markers, and both driver result shapes (postgres-js bare array, node-postgres `{ rows }`).
 */
import type { CalculatorContext } from "@cogni-dao/metrics";
import { describe, expect, it, vi } from "vitest";
import {
	createDbRunwayCalculator,
	DB_RUNWAY_CAP_DAYS,
	type DbRunwayReader,
} from "@/bootstrap/capabilities/db-runway-calculator";
import {
	createDbRunwaySamplesReader,
	DB_RUNWAY_SAMPLES_SQL,
} from "@/bootstrap/capabilities/db-runway-samples-reader";
import {
	createDbRunwayV2Calculator,
	DB_RUNWAY_V2_BUDGET,
	type DbRunwaySamplesReader,
} from "@/bootstrap/capabilities/db-runway-v2-calculator";

vi.mock("@/shared/config", () => ({ getNodeId: () => "test-node" }));

const END = "2026-12-08T12:00:00.000Z";
const END_MS = Date.parse(END);
const HOUR = 3600 * 1000;
const ctx = (): CalculatorContext => ({
	window: { start: "2026-12-07T12:00:00.000Z", end: END },
	signal: new AbortController().signal,
	budget: DB_RUNWAY_V2_BUDGET,
	read: (source) => source(new AbortController().signal, DB_RUNWAY_V2_BUDGET),
});

type Row = {
	at: string;
	sampled_at: unknown;
	database: string;
	database_bytes: unknown;
};
const row = (
	at: "now" | "start",
	sampledAtMs: number,
	bytes: string | number,
	database = "poly",
): Row => ({
	at,
	sampled_at: new Date(sampledAtMs),
	database,
	database_bytes: String(bytes),
});

/** The two endpoints for a window; sample ages default to 5 minutes. */
function rows(
	nowBytes: string | number,
	startBytes: string | number,
	opts: { windowHours?: number; nowAgeMin?: number; startAgeMin?: number } = {},
): Row[] {
	const w = (opts.windowHours ?? 24) * HOUR;
	return [
		row("now", END_MS - (opts.nowAgeMin ?? 5) * 60_000, nowBytes),
		row("start", END_MS - w - (opts.startAgeMin ?? 5) * 60_000, startBytes),
	];
}

function reader(result: unknown) {
	const fn = vi.fn(async (_req: Parameters<DbRunwaySamplesReader>[0]) => {
		if (result instanceof Error) throw result;
		return result;
	});
	return { read: fn as DbRunwaySamplesReader, fn };
}
const calc = (read?: DbRunwaySamplesReader) =>
	createDbRunwayV2Calculator(read ? { read } : {});
const DAY = { capacity_gb: 210, window_hours: 24 } as const;
const WEEK = { capacity_gb: 210, window_hours: 168 } as const;

describe("poly.db-runway@2 compute", () => {
	it("normal: headroom / daily growth, one reader call with both instants", async () => {
		// 187.38 GB used, +0.05 GB over 24h, 210 GB capacity: 22.62 / 0.05 = 452.4 days.
		const r = reader(rows("187380000000", "187330000000"));
		const out = await calc(r.read).compute(DAY, ctx());
		expect(out).toMatchObject({ value: 452.4, unit: "days", complete: true });
		expect(r.fn).toHaveBeenCalledTimes(1);
		const req = r.fn.mock.calls[0]?.[0];
		expect(req?.nowAt).toEqual(new Date(END_MS));
		expect(req?.startAt).toEqual(new Date(END_MS - 24 * HOUR));
		expect(req?.signal).toBeInstanceOf(AbortSignal);
		expect(out.evidenceRefs).toEqual(
			expect.arrayContaining([
				"query:poly.db-runway@2",
				"source:postgres",
				"database:poly",
				"now_bytes:187380000000",
				"start_bytes:187330000000",
				`now_sampled_at:${new Date(END_MS - 5 * 60_000).toISOString()}`,
				`start_sampled_at:${new Date(END_MS - 24 * HOUR - 5 * 60_000).toISOString()}`,
				"capacity_gb:210",
				"window:24h",
				"growth_gb_per_day:0.05",
				"headroom_gb:22.62",
				"now_sample_age_seconds:300",
				"start_sample_age_seconds:300",
			]),
		);
	});

	it("a 168h window divides growth by 7 days and asks for the instant 168h back", async () => {
		const r = reader(
			rows("200000000000", "199300000000", { windowHours: 168 }),
		);
		const out = await calc(r.read).compute(WEEK, ctx());
		expect(out).toMatchObject({ value: 100, complete: true });
		expect(r.fn.mock.calls[0]?.[0].startAt).toEqual(
			new Date(END_MS - 168 * HOUR),
		);
		expect(out.evidenceRefs).toContain("window:168h");
	});

	it("formula parity with poly.db-runway@1 over the same bytes", async () => {
		const cases: [string, string][] = [
			["187380000000", "187330000000"], // normal
			["200000000000", "197000000000"], // rounds to 0.1
			["100000000000", "99999999999"], // capped
			["187380000000", "187380000000"], // zero growth
			["187380000000", "190000000000"], // shrinking
			["215000000000", "214000000000"], // no headroom
			["210000000000", "214000000000"], // no headroom, shrinking
		];
		for (const [now, start] of cases) {
			const v2 = await calc(reader(rows(now, start)).read).compute(DAY, ctx());
			const endS = END_MS / 1000;
			const tagged = (at: string, gauge: string, v: number | string) => ({
				metric: { at, gauge, database: "poly" },
				value: [1, String(v)] as const,
			});
			const v1Reader: DbRunwayReader = {
				queryInstant: async () => ({
					resultType: "vector",
					result: [
						tagged("now", "bytes", now),
						tagged("now", "sampled", endS - 300),
						tagged("start", "bytes", start),
						tagged("start", "sampled", endS - 24 * 3600 - 300),
					],
				}),
			};
			const v1ctx = {
				...ctx(),
				budget: {
					timeoutMs: 10_000,
					maxSourceCalls: 1,
					maxRows: 4,
					maxResponseBytes: 65536,
				},
			} as CalculatorContext;
			v1ctx.read = (source) =>
				source(new AbortController().signal, v1ctx.budget);
			const v1 = await createDbRunwayCalculator({
				node: "n",
				environment: "production",
				prometheus: { query: v1Reader },
			}).compute(DAY, v1ctx);
			expect(v2.value).toBe(v1.value);
			expect(v2.complete).toBe(v1.complete);
		}
	});

	it("rounds to 0.1 day and caps at 3650", async () => {
		const rounded = await calc(
			reader(rows("200000000000", "197000000000")).read,
		).compute(DAY, ctx());
		expect(rounded.value).toBe(3.3);
		const capped = await calc(
			reader(rows("100000000000", "99999999999")).read,
		).compute(DAY, ctx());
		expect(capped).toMatchObject({ value: DB_RUNWAY_CAP_DAYS, complete: true });
		expect(capped.evidenceRefs).toContain("runway_capped");
	});

	it("headroom first: none reads 0 even when growth is nonpositive; growth <= 0 with headroom reads the cap", async () => {
		const none = await calc(
			reader(rows("215000000000", "216000000000")).read,
		).compute(DAY, ctx());
		expect(none).toMatchObject({ value: 0, complete: true });
		expect(none.evidenceRefs).toContain("headroom_exhausted");
		const flat = await calc(
			reader(rows("187380000000", "187380000000")).read,
		).compute(DAY, ctx());
		expect(flat).toMatchObject({ value: 3650, complete: true });
		expect(flat.evidenceRefs).toContain("growth_nonpositive");
	});

	it("staleness: 20 minutes at each endpoint is ok, 25 minutes is stale_sample", async () => {
		const ok = await calc(
			reader(
				rows("187380000000", "187330000000", {
					nowAgeMin: 20,
					startAgeMin: 20,
				}),
			).read,
		).compute(DAY, ctx());
		expect(ok).toMatchObject({ complete: true, value: 452.4 });

		const staleNow = await calc(
			reader(rows("187380000000", "187330000000", { nowAgeMin: 25 })).read,
		).compute(DAY, ctx());
		expect(staleNow).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(staleNow.evidenceRefs).toEqual(
			expect.arrayContaining([
				"stale_sample",
				"stale:now",
				"now_sample_age_seconds:1500",
			]),
		);
		expect(staleNow.evidenceRefs).not.toContain("stale:start");

		const staleStart = await calc(
			reader(rows("187380000000", "187330000000", { startAgeMin: 25 })).read,
		).compute(DAY, ctx());
		expect(staleStart.complete).toBe(false);
		expect(staleStart.evidenceRefs).toEqual(
			expect.arrayContaining(["stale_sample", "stale:start"]),
		);
	});

	it("database_mismatch across endpoints reads unavailable, never a number", async () => {
		const r = rows("187380000000", "187330000000");
		const out = await calc(
			reader([r[0], { ...(r[1] as Row), database: "poly_old" }]).read,
		).compute(DAY, ctx());
		expect(out).toMatchObject({
			complete: false,
			reason: "incomplete_or_invalid_source",
		});
		expect(out.evidenceRefs).toContain("database_mismatch");
	});

	it("a missing endpoint reads history_unavailable and names it", async () => {
		const [now, start] = rows("187380000000", "187330000000") as [Row, Row];
		const noStart = await calc(reader([now]).read).compute(DAY, ctx());
		expect(noStart).toMatchObject({
			complete: false,
			reason: "history_unavailable",
		});
		expect(noStart.evidenceRefs).toEqual(
			expect.arrayContaining([
				"sample_absent:start",
				expect.stringMatching(/^now_bytes:/),
			]),
		);
		const noNow = await calc(reader([start]).read).compute(DAY, ctx());
		expect(noNow).toMatchObject({
			complete: false,
			reason: "history_unavailable",
		});
		expect(noNow.evidenceRefs).toContain("sample_absent:now");
		const empty = await calc(reader([]).read).compute(DAY, ctx());
		expect(empty).toMatchObject({
			complete: false,
			reason: "history_unavailable",
		});
		expect(empty.evidenceRefs).toEqual(
			expect.arrayContaining(["sample_absent:now", "sample_absent:start"]),
		);
	});

	it("parses both driver shapes: postgres-js bare array and node-postgres { rows }, with Date, ISO string and epoch ms timestamps", async () => {
		const [now, start] = rows("187380000000", "187330000000") as [Row, Row];
		const shapes: unknown[] = [
			[now, start], // postgres-js: Date objects, bigint as text
			{ rows: [now, start], rowCount: 2 }, // node-postgres
			[
				{ ...now, sampled_at: (now.sampled_at as Date).toISOString() },
				{ ...start, sampled_at: (start.sampled_at as Date).toISOString() },
			],
			{
				rows: [
					{
						...now,
						sampled_at: (now.sampled_at as Date).getTime(),
						database_bytes: 187380000000,
					},
					{
						...start,
						sampled_at: (start.sampled_at as Date).getTime(),
						database_bytes: 187330000000,
					},
				],
			},
			[
				{ ...now, sampled_at: "2026-12-08 11:55:00+00" }, // Postgres text form
				{ ...start, sampled_at: "2026-12-07 11:55:00+00" },
			],
		];
		for (const shape of shapes) {
			const out = await calc(reader(shape).read).compute(DAY, ctx());
			expect(out).toMatchObject({ value: 452.4, complete: true });
			expect(out.evidenceRefs).toEqual(
				expect.arrayContaining([
					"now_sampled_at:2026-12-08T11:55:00.000Z",
					"start_sampled_at:2026-12-07T11:55:00.000Z",
					"now_sample_age_seconds:300",
				]),
			);
		}
	});

	it("malformed rows read incomplete_or_invalid_source", async () => {
		const [now, start] = rows("1", "1") as [Row, Row];
		for (const bad of [
			[now, { ...start, at: "now" }], // duplicate endpoint
			[{ ...now, at: "later" }, start],
			[{ ...now, sampled_at: "not a date" }, start],
			[{ ...now, database_bytes: "-1" }, start],
			[{ ...now, database: "" }, start],
			[now, start, now], // more than two rows
			// Timestamp after its instant: the query cannot return it.
			[{ ...now, sampled_at: new Date(END_MS + 60_000) }, start],
		]) {
			const out = await calc(reader(bad).read).compute(DAY, ctx());
			expect(out).toMatchObject({
				complete: false,
				reason: "incomplete_or_invalid_source",
			});
			expect(out.evidenceRefs).toContain("invalid_rows");
		}
	});

	it("an unconfigured reader reads source_failed; a failed or timed-out read throws for the engine", async () => {
		const none = await calc().compute(DAY, ctx());
		expect(none).toMatchObject({ complete: false, reason: "source_failed" });
		for (const code of ["53300", "57014"]) {
			const err = Object.assign(new Error("boom"), { code });
			await expect(calc(reader(err).read).compute(DAY, ctx())).rejects.toBe(
				err,
			);
		}
	});

	it("rejects bad params through the shared schema", () => {
		const schema = calc().paramsSchema;
		expect(schema.safeParse({ capacity_gb: 0, window_hours: 24 }).success).toBe(
			false,
		);
		expect(
			schema.safeParse({ capacity_gb: 210, window_hours: 12 }).success,
		).toBe(false);
		expect(schema.safeParse(DAY).success).toBe(true);
	});
});

describe("db runway samples reader (service pool)", () => {
	it("one statement: UNION ALL of two ORDER BY sampled_at DESC LIMIT 1 subqueries, with statement_timeout 2s", async () => {
		const calls: { text: string; params?: unknown[] }[] = [];
		const result = [{ at: "now" }];
		const sql = {
			begin: async (fn: (tx: unknown) => Promise<unknown>) =>
				fn({
					unsafe: async (text: string, params?: unknown[]) => {
						calls.push({ text, params });
						return text.includes("UNION ALL") ? result : [];
					},
				}),
		};
		const read = createDbRunwaySamplesReader({ sql: sql as never });
		const out = await read({
			nowAt: new Date(END_MS),
			startAt: new Date(END_MS - 24 * HOUR),
		});
		expect(out).toBe(result);
		expect(calls[0]?.text).toBe("SET LOCAL statement_timeout = '2s'");
		expect(calls).toHaveLength(2);
		expect(calls[1]?.text).toBe(DB_RUNWAY_SAMPLES_SQL);
		expect(DB_RUNWAY_SAMPLES_SQL.match(/UNION ALL/g)).toHaveLength(1);
		expect(
			DB_RUNWAY_SAMPLES_SQL.match(/ORDER BY sampled_at DESC\s+LIMIT 1/g),
		).toHaveLength(2);
		expect(calls[1]?.params).toEqual([
			new Date(END_MS).toISOString(),
			new Date(END_MS - 24 * HOUR).toISOString(),
		]);
	});

	it("a wait for a pooled connection that outlasts the bound rejects, and the queued statement never runs", async () => {
		vi.useFakeTimers();
		try {
			let release: (() => void) | undefined;
			let ran = false;
			const sql = {
				begin: (fn: (tx: unknown) => Promise<unknown>) =>
					new Promise((resolve, reject) => {
						// The pool's single connection is held by someone else.
						release = () => {
							fn({
								unsafe: async () => {
									ran = true;
									return [];
								},
							}).then(resolve, reject);
						};
					}),
			};
			const read = createDbRunwaySamplesReader({
				sql: sql as never,
				timeoutMs: 2500,
			});
			const pending = read({
				nowAt: new Date(END_MS),
				startAt: new Date(END_MS - HOUR),
			});
			const settled = expect(pending).rejects.toThrow("db_runway_read_timeout");
			await vi.advanceTimersByTimeAsync(2500);
			await settled;
			release?.();
			await vi.advanceTimersByTimeAsync(0);
			expect(ran).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("an aborted engine signal rejects", async () => {
		const sql = { begin: () => new Promise(() => undefined) };
		const ac = new AbortController();
		ac.abort();
		const read = createDbRunwaySamplesReader({ sql: sql as never });
		await expect(
			read({
				nowAt: new Date(END_MS),
				startAt: new Date(END_MS),
				signal: ac.signal,
			}),
		).rejects.toThrow("db_runway_read_aborted");
	});
});
