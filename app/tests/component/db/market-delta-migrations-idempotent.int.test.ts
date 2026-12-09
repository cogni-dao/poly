// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/market-delta-migrations-idempotent.int.test`
 * Purpose: Prove, on real Postgres, that the two market-delta migrations end in ONE schema from
 *   eight starting states, and that running both again changes nothing and raises nothing.
 * Scope: A scratch schema per state (`search_path = scratch, public`); the real chain is not touched.
 *   The earlier shapes are copies of the SQL that ran on candidate-a (fixtures `earlier-0101`, `earlier-0102`).
 * Invariants:
 *   - SAME_SCHEMA: tables, columns, constraints, indexes, policies and RLS flags are equal to the fresh lane.
 *   - RERUN_SAFE: both migrations run twice, back to back, with no error.
 *   - BACKFILL: a leg of the earlier shape keeps its typed inputs, read out of the old vendor payload.
 * Side-effects: IO (testcontainers Postgres)
 * Links: story.5031, https://poly.cognidao.org/knowledge/market-delta-contract (section 5)
 * @internal
 */

import { randomUUID } from "node:crypto";
import {
	applyMarketDeltaMigrations,
	describeSchema,
	type SchemaExec,
	START_STATES,
} from "@tests/_fixtures/db/market-delta-migration-proof";
import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";

// The DB owner (`DATABASE_URL`, app_user, the role that runs the migrations): the foreign key to
// `public.billing_accounts` needs REFERENCES on it, which the BYPASSRLS service role does not hold.
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL not set (run via the component config)");
const client = postgres(url, { max: 1, onnotice: () => undefined });
const created: string[] = [];

const exec: SchemaExec = (schema, statement) =>
	client.begin(async (tx) => {
		await tx.unsafe(`SET LOCAL search_path TO "${schema}", public`);
		return (await tx.unsafe(statement)) as unknown as Record<
			string,
			unknown
		>[];
	});

async function scratch(): Promise<string> {
	const name = `md_proof_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
	await client.unsafe(`CREATE SCHEMA "${name}"`);
	created.push(name);
	return name;
}

describe("market-delta migrations from every starting state", () => {
	afterAll(async () => {
		for (const name of created) {
			await client.unsafe(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
		}
		await client.end();
	});

	it("reach the same schema, and a second run changes nothing", async () => {
		const results = new Map<string, string>();
		for (const state of START_STATES) {
			const schema = await scratch();
			await state.prepare(exec, schema);
			await applyMarketDeltaMigrations(exec, schema);
			await state.check?.(exec, schema);
			const once = await describeSchema(exec, schema);
			// Both migrations again, then again: no error and no change.
			await applyMarketDeltaMigrations(exec, schema);
			await applyMarketDeltaMigrations(exec, schema);
			expect(await describeSchema(exec, schema), state.name).toBe(once);
			results.set(state.name, once);
		}
		const [reference, ...rest] = [...results.entries()];
		expect(reference?.[1]).toContain("poly_market_resolutions");
		for (const [name, description] of rest) {
			expect(description, `${name} differs from ${reference?.[0]}`).toBe(
				reference?.[1],
			);
		}
	}, 120_000);
});
