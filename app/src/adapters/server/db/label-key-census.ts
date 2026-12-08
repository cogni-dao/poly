// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/label-key-census`
 * Purpose: Count, on a small random sample, how many saved `raw` payloads carry each display-label key at their top level. It proves which
 *   label probes in `readPositionMetadata` can match a stored row (task.1791071032), before a probe is deleted or a typed column is added.
 * Scope: One bounded read-only transaction on the service pool. It reads a sample of three user tables and returns key presence counts only. It never returns a row value.
 * Invariants:
 *   - SAMPLED: `TABLESAMPLE SYSTEM (0.1)` reads about 0.1 percent of table pages, never a full scan.
 *   - BOUNDED_READ: a read-only transaction; `SET LOCAL statement_timeout = '5s'` applies to each of the three queries (15 s at most); each query returns at most `CENSUS_GROUP_LIMIT` rows.
 *   - NO_EVIDENCE_AT_ZERO: a page sample can hold no row of a small table. Read `sampled: 0` as no evidence, never as a clean table. A fills source with no sampled row is absent from the output.
 *   - ONCE_PER_LEADER_START: it runs once after a pod becomes the job leader. A failed run is not retried until the next leader start.
 *   - KEY_NAMES_ONLY: the output holds table, source, sample size and one count per fixed key. No tenant value leaves the database.
 *   - LEADER_ONLY_ONCE: the storage telemetry job calls it once per leadership, after its first catalog sample.
 * Side-effects: one short read-only transaction.
 * Links: work/items/task.1791071032, https://poly.cognidao.org/knowledge/poly-position-label-reads
 * @public
 */

import { type SQL, sql } from "drizzle-orm";
import type { StorageDb } from "./storage-telemetry";

/** Percent of table pages the sample reads. */
export const CENSUS_SAMPLE_PERCENT = 0.1;
/** Most groups one table query may return (fills group by `source`). */
export const CENSUS_GROUP_LIMIT = 8;
/** The label keys a probe in `readPositionMetadata` can name. */
export const CENSUS_KEYS = [
	"title",
	"slug",
	"eventTitle",
	"eventSlug",
	"outcome",
	"oppositeAsset",
	"opposite_token_id",
] as const;

export type LabelKeyCensusRow = {
	readonly relation: string;
	/** `source` for fills; `all` for the other tables. */
	readonly source: string;
	readonly sampled: number;
	readonly keys: Readonly<Record<(typeof CENSUS_KEYS)[number], number>>;
};

const rowsOf = (result: unknown): Record<string, unknown>[] =>
	Array.isArray(result)
		? (result as Record<string, unknown>[])
		: (((result as { rows?: Record<string, unknown>[] } | null)?.rows ??
				[]) as Record<string, unknown>[]);

const keyCounts = (): SQL =>
	sql.join(
		CENSUS_KEYS.map(
			(key) =>
				sql`count(*) FILTER (WHERE jsonb_exists(raw, ${key}))::text AS ${sql.identifier(key)}`,
		),
		sql`, `,
	);

function tableQuery(relation: string, grouped: boolean): SQL {
	const table = sql.identifier(relation);
	const source = grouped ? sql`source::text` : sql`'all'::text`;
	return sql`SELECT ${source} AS source, count(*)::text AS sampled, ${keyCounts()}
      FROM ${table} TABLESAMPLE SYSTEM (${sql.raw(String(CENSUS_SAMPLE_PERCENT))})
      WHERE raw IS NOT NULL
      ${grouped ? sql`GROUP BY source` : sql``}
      LIMIT ${sql.raw(String(CENSUS_GROUP_LIMIT))}`;
}

const count = (value: unknown): number => {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
};

/** Pure: shape one table's census rows. */
export function shapeLabelKeyCensus(
	relation: string,
	rows: readonly Record<string, unknown>[],
): LabelKeyCensusRow[] {
	return rows.map((row) => ({
		relation,
		source: typeof row.source === "string" ? row.source : "all",
		sampled: count(row.sampled),
		keys: Object.fromEntries(
			CENSUS_KEYS.map((key) => [key, count(row[key])]),
		) as LabelKeyCensusRow["keys"],
	}));
}

/** One bounded, read-only transaction over three tables. */
export async function sampleLabelKeyCensus(
	db: StorageDb,
): Promise<LabelKeyCensusRow[]> {
	return db.transaction(async (tx) => {
		await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
		const out: LabelKeyCensusRow[] = [];
		for (const [relation, grouped] of [
			["poly_trader_fills", true],
			["poly_trader_position_snapshots", false],
			["poly_trader_current_positions", false],
		] as const) {
			out.push(
				...shapeLabelKeyCensus(
					relation,
					rowsOf(await tx.execute(tableQuery(relation, grouped))),
				),
			);
		}
		return out;
	}, { accessMode: "read only" });
}
