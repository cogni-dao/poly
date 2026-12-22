// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Bounded planning-only diagnostics; never executes a projection or changes wallet truth. */
import { type SQL, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { summarizeDbPlan } from "@/shared/observability/db-plan-summary";
import { safeErrorDimensions } from "@/shared/observability/safe-error-dimensions";

type Db = PostgresJsDatabase<Record<string, unknown>>;
type Plan = Record<string, unknown> & { Plans?: Plan[] };
const COOLDOWN_MS = 5 * 60_000;
const PLAN_TIMEOUT_MS = 1_000;
const CTE_NAMES = new Set([
	"wallet_identity",
	"eligible_wallet_identity",
	"observer_summary",
	"ledger_candidates",
	"origin_keys",
	"history_facts",
	"current_ranked",
	"current_facts",
	"driven_keys",
	"target_correlated_keys",
	"single_wallet_fill_parts",
	"wallet_fill_candidates",
	"wallet_fill_groups",
	"fill_conflicted_keys",
	"canonical_fills",
	"position_flows",
	"outcome_consensus",
	"economic_position_base",
	"generation_authority",
	"event_authority",
	"classified_raw",
	"classified",
	"windowed",
	"ranked",
	"preview",
]);
const rows = <T>(value: unknown): T[] =>
	Array.isArray(value)
		? value
		: value &&
				typeof value === "object" &&
				"rows" in value &&
				Array.isArray(value.rows)
			? value.rows
			: [];

/** Only estimates and static schema labels survive; predicates and SQL never do. */
export function summarizeEconomicProjectionPlan(
	detail: Record<string, unknown>,
) {
	return summarizeDbPlan(detail, { cteNames: CTE_NAMES });
}
export type EconomicProjectionPlanSummary = ReturnType<
	typeof summarizeEconomicProjectionPlan
>;
export type EconomicProjectionPlanProbe = {
	status: "captured" | "failed" | "skipped_cooldown" | "skipped_inflight";
	durationMs: number | null;
	plan?: EconomicProjectionPlanSummary;
	err_class?: string | undefined;
	err_code?: string | undefined;
	cause_class?: string | undefined;
	cause_code?: string | undefined;
};

/** One reservation per process/5 minutes, including failed probes; no fleet-wide claim. */
export function createEconomicProjectionPlanProbe(
	now: () => number = Date.now,
) {
	let nextAt = 0;
	let inFlight = false;
	return async (db: Db, query: SQL): Promise<EconomicProjectionPlanProbe> => {
		if (inFlight) return { status: "skipped_inflight", durationMs: null };
		if (now() < nextAt) return { status: "skipped_cooldown", durationMs: null };
		nextAt = now() + COOLDOWN_MS;
		inFlight = true;
		const startedAt = performance.now();
		try {
			// Caller owns the app-role READ ONLY REPEATABLE READ transaction. This
			// nested transaction is a savepoint after the original failed read rolled back.
			const plan = await db.transaction(async (tx) => {
				const previous = rows<{ value: string }>(
					await tx.execute(
						sql`SELECT current_setting('statement_timeout') AS value`,
					),
				)[0]?.value;
				if (!previous) throw new Error("Missing statement timeout");
				await tx.execute(
					sql.raw(`SET LOCAL statement_timeout = ${PLAN_TIMEOUT_MS}`),
				);
				const detail = rows<{ "QUERY PLAN": Array<Record<string, unknown>> }>(
					await tx.execute(sql`EXPLAIN (FORMAT JSON) ${query}`),
				)[0]?.["QUERY PLAN"][0];
				if (!detail) throw new Error("Missing projection EXPLAIN detail");
				const summary = summarizeEconomicProjectionPlan(detail);
				await tx.execute(
					sql`SELECT set_config('statement_timeout', ${previous}, true)`,
				);
				return summary;
			});
			return {
				status: "captured",
				durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
				plan,
			};
		} catch (error) {
			// A failed savepoint rolls back the local 1s timeout, restoring the
			// caller's business-read budget before its next query.
			const { err_class, err_code, cause_class, cause_code } =
				safeErrorDimensions(error);
			return {
				status: "failed",
				durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
				err_class,
				err_code,
				cause_class,
				cause_code,
			};
		} finally {
			inFlight = false;
		}
	};
}

export const captureEconomicProjectionPlan =
	createEconomicProjectionPlanProbe();
