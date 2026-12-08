// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Helpers for the market-delta migration proof (story.5031): apply the market-delta migrations to a
 * scratch schema from several starting states and describe the resulting tables from the catalog.
 *
 * The migrations are idempotent because candidate-a ran an EARLIER shape of the same tables under
 * other tags (`fixtures earlier-0101.sql` and `earlier-0102.sql`, copied from the builds that ran
 * there). A fresh lane gets the final shape from the first migration; the second reconciles an
 * earlier shape. This module lets a test prove that every starting state ends in the same schema
 * and that running both migrations again changes nothing and raises nothing.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Runs one statement in its own transaction with `search_path = <schema>, public`. */
export type SchemaExec = (
	schema: string,
	statement: string,
) => Promise<Record<string, unknown>[]>;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(
	HERE,
	"../../../src/adapters/server/db/migrations",
);

export const MARKET_DELTA_TABLES = [
	"poly_market_delta_rows",
	"poly_market_delta_runs",
	"poly_market_resolutions",
	"poly_public_position_legs",
] as const;

/** A migration file by its name after the number: `_market_delta_v2_rows.sql`. */
export function readMigration(suffix: string): string {
	const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(suffix));
	if (files.length !== 1) {
		throw new Error(`expected one migration ending ${suffix}, got ${files}`);
	}
	return readFileSync(path.join(MIGRATIONS_DIR, files[0] as string), "utf8");
}

export function readEarlier(name: "earlier-0101" | "earlier-0102"): string {
	return readFileSync(
		path.join(HERE, "market-delta-earlier", `${name}.sql`),
		"utf8",
	);
}

export const splitMigration = (text: string): string[] =>
	text
		.split("--> statement-breakpoint")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);

export async function applyMigration(
	exec: SchemaExec,
	schema: string,
	text: string,
): Promise<void> {
	for (const statement of splitMigration(text)) {
		await exec(schema, statement);
	}
}

/** The final-shape creator, then the reconcile: the two migrations of this work, in order. */
export async function applyMarketDeltaMigrations(
	exec: SchemaExec,
	schema: string,
): Promise<void> {
	await applyMigration(exec, schema, readMigration("_market_delta_v2_rows.sql"));
	await applyMigration(exec, schema, readMigration("_market_delta_storage.sql"));
}

const list = MARKET_DELTA_TABLES.map((t) => `'${t}'`).join(", ");

/** Catalog description of the four tables; equal text means an equal schema. */
export async function describeSchema(
	exec: SchemaExec,
	schema: string,
): Promise<string> {
	const q = (text: string) => exec(schema, text);
	const columns = await q(`
    SELECT c.relname AS t, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
           a.attnotnull AS notnull, pg_get_expr(d.adbin, d.adrelid) AS dflt
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE n.nspname = '${schema}' AND c.relkind = 'r' AND c.relname IN (${list})
       AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY 1, 2`);
	const constraints = await q(`
    SELECT c.relname AS t, con.conname AS name, pg_get_constraintdef(con.oid) AS def
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = '${schema}' AND c.relname IN (${list})
     ORDER BY 1, 2`);
	const indexes = await q(`
    SELECT tablename AS t, indexname AS name, indexdef AS def
      FROM pg_indexes
     WHERE schemaname = '${schema}' AND tablename IN (${list})
     ORDER BY 1, 2`);
	const policies = await q(`
    SELECT tablename AS t, policyname AS name, cmd, permissive, roles::text AS roles, qual, with_check
      FROM pg_policies
     WHERE schemaname = '${schema}' AND tablename IN (${list})
     ORDER BY 1, 2`);
	const rls = await q(`
    SELECT c.relname AS t, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = '${schema}' AND c.relname IN (${list})
     ORDER BY 1`);
	return JSON.stringify({ columns, constraints, indexes, policies, rls }, null, 1)
		.replaceAll(`${schema}.`, "")
		.replaceAll(`"${schema}".`, "");
}

const LEG_COLUMNS_EARLIER_0101 =
	"wallet_address, condition_id, token_id, status, event_slug, last_event_at, payload, payload_hash, run_id";

/** One leg in the shape of the earlier 0101: the typed inputs only inside the vendor payload. */
export const EARLIER_LEG_SQL = `INSERT INTO poly_public_position_legs (${LEG_COLUMNS_EARLIER_0101})
  VALUES ('0x' || repeat('a', 40), '0x' || repeat('1', 64), '11', 'CLOSED', 'ev-1', now(),
    '{"avg_price":0.4724,"total_size":5.5,"current_size":0,"total_cost_usdc":2.3621,"entry_fees_usdc":0.06,"realized_pnl":1.5,"percent_realized_pnl":63.5}',
    'h', gen_random_uuid())`;

/** One leg in the shape after the earlier 0102 (typed columns, last_seen_run_id). */
export const TYPED_LEG_SQL = `INSERT INTO poly_public_position_legs
  (wallet_address, condition_id, token_id, status, event_slug, last_event_at, avg_price, total_size,
   current_size, total_cost_usdc, realized_pnl, payload_hash, last_seen_run_id)
  VALUES ('0x' || repeat('a', 40), '0x' || repeat('1', 64), '11', 'CLOSED', 'ev-1', now(),
    0.4724, 5.5, 0, 2.3621, 1.5, 'h', gen_random_uuid())`;

export interface StartState {
	name: string;
	/** Statements and files applied before the two migrations. */
	prepare: (exec: SchemaExec, schema: string) => Promise<void>;
	/** Run after the migrations: the checks that belong to this state. */
	check?: (exec: SchemaExec, schema: string) => Promise<void>;
}

const earlier0101 = (e: SchemaExec, s: string) =>
	applyMigration(e, s, readEarlier("earlier-0101"));
const earlier0102 = (e: SchemaExec, s: string) =>
	applyMigration(e, s, readEarlier("earlier-0102"));
const first = (e: SchemaExec, s: string) =>
	applyMigration(e, s, readMigration("_market_delta_v2_rows.sql"));

/** The eight starting states of the proof. */
export const START_STATES: readonly StartState[] = [
	{ name: "1 fresh lane", prepare: async () => undefined },
	{ name: "2 earlier 0101 (candidate-a before 0102)", prepare: earlier0101 },
	{
		name: "3 earlier 0101 and earlier 0102 (candidate-a today)",
		prepare: async (e, s) => {
			await earlier0101(e, s);
			await earlier0102(e, s);
		},
	},
	{
		name: "4 earlier 0101 holding a leg",
		prepare: async (e, s) => {
			await earlier0101(e, s);
			await e(s, EARLIER_LEG_SQL);
		},
		check: async (e, s) => {
			const [leg] = await e(
				s,
				"SELECT avg_price, total_size, entry_fees_usdc, percent_realized_pnl, absent_runs FROM poly_public_position_legs",
			);
			// The typed inputs came out of the old vendor payload.
			expectEqual(leg, {
				avg_price: 0.4724,
				total_size: 5.5,
				entry_fees_usdc: 0.06,
				percent_realized_pnl: 63.5,
				absent_runs: 0,
			});
		},
	},
	{
		name: "5 earlier 0101 and 0102 holding a leg",
		prepare: async (e, s) => {
			await earlier0101(e, s);
			await earlier0102(e, s);
			await e(s, TYPED_LEG_SQL);
		},
		check: async (e, s) => {
			const rows = await e(s, "SELECT avg_price FROM poly_public_position_legs");
			expectEqual(rows.length, 1);
		},
	},
	{
		name: "6 final shape already created by the first migration",
		prepare: first,
	},
	{
		name: "7 earlier 0101 then only the first migration (reconcile not yet run)",
		prepare: async (e, s) => {
			await earlier0101(e, s);
			await first(e, s);
		},
	},
	{
		name: "8 earlier 0101 and 0102 holding a leg, then the first migration",
		prepare: async (e, s) => {
			await earlier0101(e, s);
			await earlier0102(e, s);
			await e(s, TYPED_LEG_SQL);
			await first(e, s);
		},
	},
];

function expectEqual(actual: unknown, expected: unknown): void {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) throw new Error(`expected ${b}, got ${a}`);
}
