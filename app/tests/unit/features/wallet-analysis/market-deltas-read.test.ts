// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Saved market-delta reads (story.5031 S3, task.1791071020): the pure composers over aggregate
 * and run rows, the keyset cursor, the window, and the SQL the reads send. The statements run
 * against real Postgres in `tests/component/db/market-deltas-read.int.test.ts`.
 */
import { POLY_MARKET_DELTAS_CLOSED_COVERAGE_DAYS } from "@cogni/poly-node-contracts";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { DEFAULT_MARKET_DELTA_LIMITS } from "@/features/wallet-analysis/server/market-delta-writer";
import {
	composeMarketDeltaRows,
	composeMarketDeltasAggregate,
	composeMarketDeltasFreshness,
	decodeMarketDeltaCursor,
	encodeMarketDeltaCursor,
	InvalidMarketDeltaCursorError,
	marketDeltaRowsSelect,
	marketDeltaRunsSelect,
	marketDeltasAggregateSelect,
	marketDeltaWindow,
} from "@/features/wallet-analysis/server/market-deltas-read";

const dialect = new PgDialect();
const ACCOUNT = "9d6b6c9e-6a3b-4b36-8a2e-2f6f9c7d1a01";
const OURS = `0x${"1".repeat(40)}`;
const TARGET = `0x${"2".repeat(40)}`;
const NOW = new Date("2026-12-06T12:00:00.000Z");
const WINDOW = { start: new Date("2026-11-29T12:00:00.000Z"), end: NOW };

const rendered = (statement: Parameters<typeof dialect.sqlToQuery>[0]) =>
	dialect.sqlToQuery(statement);

describe("composeMarketDeltasAggregate", () => {
	const raw = {
		eligible: 40,
		comparable: 25,
		within: 8,
		median: 14.2500004,
		mean: "21.5",
		fees: "16.02",
		cost: "1042.43",
		bins: [3, 5, 4, 6, 4, 2, 1],
	};

	it("divides the KPI share by ELIGIBLE markets and keeps the comparable share as a diagnostic", () => {
		const a = composeMarketDeltasAggregate(raw);
		expect(a.within_threshold_share_pct).toBe(20); // 8 / 40
		expect(a.within_threshold_share_of_comparable_pct).toBe(32); // 8 / 25
		expect(a.follow_rate_pct).toBe(62.5); // 25 / 40
		expect(a.threshold_pct).toBe(10);
	});

	it("labels the 7 bins by the shared edges and reports counts", () => {
		const a = composeMarketDeltasAggregate(raw);
		expect(
			a.histogram.map((b) => [b.label, b.lo_pct, b.hi_pct, b.count]),
		).toEqual([
			["<1%", 0, 1, 3],
			["1–5%", 1, 5, 5],
			["5–10%", 5, 10, 4],
			["10–25%", 10, 25, 6],
			["25–50%", 25, 50, 4],
			["50–100%", 50, 100, 2],
			["100%+", 100, null, 1],
		]);
		expect(a.histogram.reduce((sum, b) => sum + b.count, 0)).toBe(
			a.comparable_markets,
		);
	});

	it("rounds to 6 decimals like the calculator and computes the fee share over row cost", () => {
		const a = composeMarketDeltasAggregate(raw);
		expect(a.median_abs_gap_pct).toBe(14.25);
		expect(a.mean_abs_gap_pct).toBe(21.5);
		expect(a.our_fees_usdc).toBe(16.02);
		expect(a.fee_share_pct).toBeCloseTo(1.5368, 3); // the 1.5% baseline, not the 5.2% of entry cost
	});

	it("median and mean are null below 20 comparable markets, shares still read", () => {
		const a = composeMarketDeltasAggregate({
			...raw,
			comparable: 19,
			within: 4,
		});
		expect(a.median_abs_gap_pct).toBeNull();
		expect(a.mean_abs_gap_pct).toBeNull();
		expect(a.within_threshold_share_pct).toBe(10);
	});

	it("an empty window is null, never 0", () => {
		const a = composeMarketDeltasAggregate({
			eligible: 0,
			comparable: 0,
			within: 0,
			median: null,
			mean: null,
			fees: 0,
			cost: 0,
			bins: [0, 0, 0, 0, 0, 0, 0],
		});
		expect(a.follow_rate_pct).toBeNull();
		expect(a.within_threshold_share_pct).toBeNull();
		expect(a.within_threshold_share_of_comparable_pct).toBeNull();
		expect(a.fee_share_pct).toBeNull();
	});

	it("honours a caller threshold in the echo", () => {
		expect(composeMarketDeltasAggregate(raw, 5).threshold_pct).toBe(5);
	});
});

describe("composeMarketDeltasFreshness", () => {
	const run = (
		wallet: string,
		role: "ours" | "target",
		endedAgoMin: number | null,
	) => ({
		wallet_address: wallet,
		role,
		run_id:
			endedAgoMin === null
				? null
				: `00000000-0000-4000-8000-00000000000${role === "ours" ? 1 : 2}`,
		ended_at:
			endedAgoMin === null
				? null
				: new Date(NOW.getTime() - endedAgoMin * 60_000),
	});

	it("is fresh when every wallet's newest complete run is within 90 minutes", () => {
		const f = composeMarketDeltasFreshness(
			[run(OURS, "ours", 10), run(TARGET, "target", 70)],
			NOW,
		);
		expect(f.status).toBe("fresh");
		expect(f.age_seconds).toBe(70 * 60);
		expect(f.runs).toHaveLength(2);
	});

	it("is stale when the OLDEST newest-run is older than 90 minutes", () => {
		const f = composeMarketDeltasFreshness(
			[run(OURS, "ours", 10), run(TARGET, "target", 91)],
			NOW,
		);
		expect(f.status).toBe("stale");
	});

	it("is never_run when a wallet has no complete run, or there are no rows at all", () => {
		expect(
			composeMarketDeltasFreshness(
				[run(OURS, "ours", 5), run(TARGET, "target", null)],
				NOW,
			).status,
		).toBe("never_run");
		const none = composeMarketDeltasFreshness([], NOW);
		expect(none).toMatchObject({
			status: "never_run",
			age_seconds: null,
			runs: [],
		});
	});
});

describe("freshness attempts (a stuck or failing writer shows without logs)", () => {
	const ATTEMPT_RUN = "00000000-0000-4000-8000-0000000000a1";

	it("lists the newest run of each wallet in any state, and a never-completed wallet stays never_run", () => {
		const f = composeMarketDeltasFreshness(
			[
				{
					wallet_address: TARGET,
					role: "target",
					run_id: null,
					ended_at: null,
					attempt_id: ATTEMPT_RUN,
					attempt_started_at: new Date(NOW.getTime() - 20 * 60_000),
					attempt_ended_at: null,
					attempt_complete: false,
					attempt_reason: "running",
				},
				{
					wallet_address: OURS,
					role: "ours",
					run_id: null,
					ended_at: null,
					attempt_id: null,
				},
			],
			NOW,
		);
		expect(f.status).toBe("never_run");
		expect(f.runs).toEqual([]);
		expect(f.attempts).toEqual([
			{
				wallet_address: TARGET,
				role: "target",
				run_id: ATTEMPT_RUN,
				started_at: "2026-12-06T11:40:00.000Z",
				ended_at: null,
				complete: false,
				reason: "running",
			},
		]);
	});

	it("selects the account's own active pair wallets only while the account has no saved row, and the latest run in any state", () => {
		const text = rendered(
			marketDeltaRunsSelect(ACCOUNT, WINDOW, undefined),
		).sql;
		expect(text).toContain("FROM poly_wallet_connections c");
		expect(text).toContain("FROM poly_copy_trade_targets t");
		expect(text.match(/NOT EXISTS \(\s*SELECT 1 FROM poly_market_delta_rows x/g)).toHaveLength(2);
		// The attempt is the newest run whatever its state: no `complete` filter on that join.
		const attempt = text.slice(text.indexOf("a.id AS attempt_id"));
		expect(attempt).toContain("ORDER BY started_at DESC");
	});
});

describe("freshness has no provisional state", () => {
	// One wallet row: its newest COMPLETE run (id, end) and its newest attempt of any state.
	const wallet = (
		endedAgoMin: number,
		attempt: { reason: string | null; complete: boolean; ended: boolean },
	) => ({
		wallet_address: TARGET,
		role: "target" as const,
		run_id: "00000000-0000-4000-8000-0000000000b1",
		ended_at: new Date(NOW.getTime() - endedAgoMin * 60_000),
		attempt_id: "00000000-0000-4000-8000-0000000000b2",
		attempt_started_at: new Date(NOW.getTime() - 3 * 60_000),
		attempt_ended_at: attempt.ended ? new Date(NOW.getTime() - 60_000) : null,
		attempt_complete: attempt.complete,
		attempt_reason: attempt.reason,
	});

	it("is fresh for a complete run, even when an old run row still carries a backfill reason", () => {
		const done = { reason: null, complete: true, ended: true };
		expect(composeMarketDeltasFreshness([wallet(10, done)], NOW).status).toBe("fresh");
		// A row written by the retired backfill: its stale reason text changes nothing.
		const legacy = { ...wallet(10, done), run_reason: "backfill_pending:1795213632" };
		expect(composeMarketDeltasFreshness([legacy as never], NOW).status).toBe("fresh");
	});

	it("stays fresh while a later attempt runs or is rate limited", () => {
		for (const later of [
			{ reason: "running", complete: false, ended: false },
			{ reason: "rate_limited", complete: false, ended: true },
		]) {
			expect(composeMarketDeltasFreshness([wallet(10, later)], NOW).status).toBe("fresh");
		}
	});

	it("stale still wins for an old run", () => {
		const done = { reason: null, complete: true, ended: true };
		expect(composeMarketDeltasFreshness([wallet(180, done)], NOW).status).toBe("stale");
	});

	it("states the CLOSED walk window the rows cover, equal to the writer's window", () => {
		expect(POLY_MARKET_DELTAS_CLOSED_COVERAGE_DAYS).toBe(9);
		expect(DEFAULT_MARKET_DELTA_LIMITS.closedWindowDays).toBe(
			POLY_MARKET_DELTAS_CLOSED_COVERAGE_DAYS,
		);
	});
});

describe("marketDeltaWindow", () => {
	it("derives a half-open window ending now from the interval", () => {
		expect(marketDeltaWindow({ interval: "1W" }, NOW)).toEqual({
			start: new Date("2026-11-29T12:00:00.000Z"),
			end: NOW,
		});
		expect(marketDeltaWindow({ interval: "ALL" }, NOW)).toEqual({
			start: null,
			end: NOW,
		});
		expect(marketDeltaWindow({ interval: "YTD" }, NOW).start).toEqual(
			new Date("2026-01-01T00:00:00.000Z"),
		);
	});
	it("an explicit window wins over the interval", () => {
		const w = marketDeltaWindow(
			{
				interval: "1W",
				window_start: "2026-11-01T00:00:00.000Z",
				window_end: "2026-11-08T00:00:00.000Z",
			},
			NOW,
		);
		expect(w).toEqual({
			start: new Date("2026-11-01T00:00:00.000Z"),
			end: new Date("2026-11-08T00:00:00.000Z"),
		});
	});
});

describe("keyset cursor", () => {
	const cursor = {
		sort: "abs_gap" as const,
		value: "23.99",
		targetWallet: TARGET,
		ourWallet: OURS,
		market: "cs2-ts7-nemi1-2026-12-03",
	};
	it("round-trips and a null |gap| (a market we did not enter) is a valid position", () => {
		expect(
			decodeMarketDeltaCursor(encodeMarketDeltaCursor(cursor), "abs_gap"),
		).toEqual(cursor);
		const unentered = { ...cursor, value: null };
		expect(
			decodeMarketDeltaCursor(encodeMarketDeltaCursor(unentered), "abs_gap"),
		).toEqual(unentered);
	});
	it("rejects a cursor of the other sort, garbage and an injected value", () => {
		const encoded = encodeMarketDeltaCursor(cursor);
		expect(() => decodeMarketDeltaCursor(encoded, "finished_at")).toThrow(
			InvalidMarketDeltaCursorError,
		);
		expect(() => decodeMarketDeltaCursor("not-a-cursor", "abs_gap")).toThrow(
			InvalidMarketDeltaCursorError,
		);
		const injected = encodeMarketDeltaCursor({
			...cursor,
			value: "1; DROP TABLE x",
		});
		expect(() => decodeMarketDeltaCursor(injected, "abs_gap")).toThrow(
			InvalidMarketDeltaCursorError,
		);
	});
});

describe("SQL the reads send", () => {
	it("the aggregate is ONE scan over every row of the window with width_bucket, percentile_cont and FILTER, scoped to the account", () => {
		const { sql: text, params } = rendered(
			marketDeltasAggregateSelect(ACCOUNT, WINDOW, undefined),
		);
		expect(text).toContain(
			"width_bucket(abs_gap_pct, ARRAY[1,5,10,25,50,100]::numeric[])",
		);
		expect(text).toContain("percentile_cont(0.5) WITHIN GROUP");
		expect(text).toContain("billing_account_id = $");
		expect(text).not.toMatch(/\blimit\b/i);
		expect(params).toContain(ACCOUNT);
	});

	it("ABS_GAP_IS_THE_MEASURE: the signed gap never orders, filters or buckets", () => {
		const statements = [
			marketDeltasAggregateSelect(ACCOUNT, WINDOW, TARGET),
			marketDeltaRowsSelect({
				accountId: ACCOUNT,
				window: WINDOW,
				targetWallet: TARGET,
				sort: "abs_gap",
				cursor: null,
				limit: 25,
			}),
			marketDeltaRowsSelect({
				accountId: ACCOUNT,
				window: WINDOW,
				targetWallet: undefined,
				sort: "abs_gap",
				cursor: {
					sort: "abs_gap",
					value: "12.5",
					targetWallet: TARGET,
					ourWallet: OURS,
					market: "m",
				},
				limit: 25,
			}),
		];
		for (const statement of statements) {
			const { sql: text } = rendered(statement);
			const afterFrom = text.slice(text.indexOf("FROM poly_market_delta_rows"));
			expect(afterFrom).not.toContain("signed_gap");
		}
	});

	it("the rows page sorts by |gap| with unentered markets last, and by finished_at otherwise", () => {
		const byGap = rendered(
			marketDeltaRowsSelect({
				accountId: ACCOUNT,
				window: WINDOW,
				targetWallet: undefined,
				sort: "abs_gap",
				cursor: null,
				limit: 25,
			}),
		);
		expect(byGap.sql).toContain(
			"ORDER BY poly_market_delta_rows.abs_gap_pct DESC NULLS LAST, target_wallet ASC, market ASC, our_wallet ASC",
		);
		expect(byGap.params).toContain(26); // limit + 1 probe
		const byTime = rendered(
			marketDeltaRowsSelect({
				accountId: ACCOUNT,
				window: WINDOW,
				targetWallet: undefined,
				sort: "finished_at",
				cursor: null,
				limit: 25,
			}),
		);
		expect(byTime.sql).toContain(
			"ORDER BY finished_at DESC, target_wallet ASC",
		);
	});

	it("a |gap| cursor continues past equal gaps and into the null tail; a null cursor stays in the tail", () => {
		const base = {
			accountId: ACCOUNT,
			window: WINDOW,
			targetWallet: undefined,
			sort: "abs_gap" as const,
			limit: 25,
		};
		const mid = rendered(
			marketDeltaRowsSelect({
				...base,
				cursor: {
					sort: "abs_gap",
					value: "12.5",
					targetWallet: TARGET,
					ourWallet: OURS,
					market: "m",
				},
			}),
		).sql;
		expect(mid).toContain("abs_gap_pct < $");
		expect(mid).toContain("abs_gap_pct IS NULL OR");
		const tail = rendered(
			marketDeltaRowsSelect({
				...base,
				cursor: {
					sort: "abs_gap",
					value: null,
					targetWallet: TARGET,
					ourWallet: OURS,
					market: "m",
				},
			}),
		).sql;
		expect(tail).toContain("abs_gap_pct IS NULL AND");
		expect(tail).not.toContain("abs_gap_pct < $");
	});

	it("ORDER BY names the table column, never the text output alias of the same name (17 of 29 rows bug)", () => {
		const { sql: text } = rendered(
			marketDeltaRowsSelect({
				accountId: ACCOUNT,
				window: WINDOW,
				targetWallet: undefined,
				sort: "abs_gap",
				cursor: null,
				limit: 25,
			}),
		);
		expect(text).toContain("abs_gap_pct::text AS abs_gap_pct");
		const order = text.slice(text.indexOf("ORDER BY"));
		expect(order).not.toMatch(/ORDER BY abs_gap_pct/);
		expect(order).toContain(
			"poly_market_delta_rows.abs_gap_pct DESC NULLS LAST",
		);
	});

	it("freshness covers only the wallets of the rows in the same window", () => {
		const windowed = rendered(marketDeltaRunsSelect(ACCOUNT, WINDOW, TARGET));
		// Both wallet lists carry the rows' own predicate: account, version, window and target.
		expect(windowed.sql.match(/finished_at < \$/g)).toHaveLength(2);
		expect(windowed.sql.match(/finished_at >= \$/g)).toHaveLength(2);
		expect(windowed.sql.match(/target_wallet = \$/g)).toHaveLength(2);
		expect(windowed.params).toContain(WINDOW.start.toISOString());
		const all = rendered(
			marketDeltaRunsSelect(ACCOUNT, { start: null, end: NOW }, undefined),
		);
		expect(all.sql).not.toContain("finished_at >=");
		expect(all.sql).toContain("finished_at < $");
	});

	it("never writes", () => {
		const { sql: text } = rendered(
			marketDeltaRowsSelect({
				accountId: ACCOUNT,
				window: WINDOW,
				targetWallet: undefined,
				sort: "finished_at",
				cursor: null,
				limit: 1,
			}),
		);
		expect(text).not.toMatch(/\b(insert|update|delete)\b/i);
	});
});

describe("composeMarketDeltaRows", () => {
	const row = {
		market: "cs2-ts7-nemi1-2026-12-03",
		our_wallet: OURS,
		target_wallet: TARGET,
		finished_at: new Date("2026-12-03T08:00:00.000Z"),
		finished_at_cursor: "2026-12-03T08:00:00.000000Z",
		entered: true,
		abs_gap_pct: "23.99",
		signed_gap_pct: "-23.99",
		our_legs: 4,
		our_cost_usdc: "9.57",
		our_pnl_usdc: "0.43",
		our_return_pct: "4.53",
		our_fees_usdc: "0.2",
		target_legs: 10,
		target_cost_usdc: "95213",
		target_pnl_usdc: "-18527",
		target_return_pct: "-19.46",
		target_fees_usdc: "762.79",
	};
	const leg = (
		wallet: string,
		token: string,
		title: string | null,
		cost: number,
	) => ({
		wallet_address: wallet,
		condition_id: `0x${token}`,
		token_id: token,
		status: "REDEEMABLE" as const,
		event_slug: "cs2-ts7-nemi1-2026-12-03",
		title,
		outcome: "Nemiga",
		cost,
		settle_price: "0",
	});

	it("reports the worked case in percent and attaches only the legs of its own pair and market", () => {
		const [out] = composeMarketDeltaRows(
			[row],
			[
				leg(OURS, "11", "CS2: TS7 vs Nemi1 - Map 1", 1.2),
				leg(TARGET, "22", "CS2: TS7 vs Nemi1 - Match Winner", 41_000),
				leg(`0x${"9".repeat(40)}`, "33", "someone else", 1e9),
				{ ...leg(OURS, "44", "other market", 5), event_slug: "other-market" },
			],
		);
		expect(out?.abs_gap_pct).toBe(23.99);
		expect(out?.ours.return_pct).toBe(4.53);
		expect(out?.target.return_pct).toBe(-19.46);
		expect(out?.legs.map((l) => [l.side, l.token_id])).toEqual([
			["ours", "11"],
			["target", "22"],
		]);
		// The title of the largest leg of the pair stands for the market.
		expect(out?.title).toBe("CS2: TS7 vs Nemi1 - Match Winner");
	});

	it("a market we did not enter has no gap (null, not 0) and keeps its title-less state honest", () => {
		const [out] = composeMarketDeltaRows(
			[
				{
					...row,
					entered: false,
					abs_gap_pct: null,
					signed_gap_pct: null,
					our_legs: 0,
					our_cost_usdc: "0",
					our_pnl_usdc: "0",
					our_return_pct: null,
					our_fees_usdc: "0",
				},
			],
			[],
		);
		expect(out).toMatchObject({
			entered: false,
			abs_gap_pct: null,
			signed_gap_pct: null,
			title: null,
			legs: [],
		});
		expect(out?.ours.return_pct).toBeNull();
	});
});
