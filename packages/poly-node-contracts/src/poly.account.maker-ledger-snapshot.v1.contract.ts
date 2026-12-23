// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account.maker-ledger-snapshot.v1.contract`
 * Purpose: Pure wire contract for `poly.account.maker-ledger-snapshot.v1`
 *   (`story.5043` Task B) — saved-facts SQL aggregation of maker fill
 *   legs, maker-scoped unresolved open orders, Carve-out 1 `poly_market_outcomes`
 *   resolution fallback, writer-guard non-maker checks, and `poly_maker_quant_telemetry`.
 *   `mode` (`live` default, or `paper`) picks which ledger mode the fills, open orders,
 *   writer guard and condition stats are read from (task.1791071245). The `telemetry`
 *   row is keyed by account, environment and algorithm only, so it is the same in both modes.
 * Scope: Pure Zod metadata only. No DB, no env, no handler.
 * Links: story.5043, task.1791071099
 * @public
 */

import { z } from "zod";
import { WalletExecutionMakerConditionStatsSchema } from "./poly.wallet.execution.v1.contract";

const IsoTimestampSchema = z.string().datetime({ offset: true });

/** Ledger mode of the fills the snapshot reads. Omitted means `live` (task.1791071245). */
export const MakerLedgerSnapshotModeSchema = z.enum(["live", "paper"]);

export const PolyAccountMakerLedgerSnapshotQuerySchema = z.object({
	billing_account_id: z.string().min(1).max(128),
	since: IsoTimestampSchema,
	until: IsoTimestampSchema.optional(),
	mode: MakerLedgerSnapshotModeSchema.optional(),
});
export type PolyAccountMakerLedgerSnapshotQuery = z.infer<
	typeof PolyAccountMakerLedgerSnapshotQuerySchema
>;

export const MakerLedgerSnapshotLegSchema = z.object({
	condition_id: z.string(),
	token_id: z.string(),
	side: z.string(),
	fills_count: z.number().int().nonnegative(),
	shares: z.number(),
	notional_usd: z.number(),
	vwap: z.number(),
});

export const MakerLedgerSnapshotOutcomeSchema = z.object({
	condition_id: z.string(),
	token_id: z.string(),
	outcome: z.enum(["winner", "loser", "unknown"]),
	identity_ambiguous: z.boolean(),
});

export const MakerLedgerSnapshotTelemetrySchema = z.object({
	cancel_build_sha: z.string().nullable(),
	cancel_sample_count: z.number().int().nullable(),
	cancel_censored_count: z.number().int().nullable(),
	cancel_p50_ms: z.number().nullable(),
	cancel_p95_ms: z.number().nullable(),
	cancel_observed_at: z.string().nullable(),
	markout_breach_night_start_ms: z.number().nullable(),
	markout_breach_build_sha: z.string().nullable(),
	markout_breach_reason: z.string().nullable(),
	markout_breach_observed_at: z.string().nullable(),
});

export const PolyAccountMakerLedgerSnapshotResponseSchema = z.object({
	billing_account_id: z.string(),
	environment: z.string(),
	algorithm_id: z.literal("poly.market-maker.two-sided"),
	/** The ledger mode that was read: the requested `mode`, `live` when none was given. */
	mode: MakerLedgerSnapshotModeSchema,
	since: z.string(),
	until: z.string().nullable(),
	fills_truncated: z.boolean(),
	legs: z.array(MakerLedgerSnapshotLegSchema),
	outcomes: z.array(MakerLedgerSnapshotOutcomeSchema),
	maker_open_orders: z.number().int().nonnegative(),
	writer_guard: z.object({
		status: z.enum(["applied", "unavailable"]),
		reason: z.string().nullable(),
		non_maker_fill_conditions: z.array(z.string()),
		non_maker_decision_conditions: z.array(z.string()),
	}),
	telemetry: MakerLedgerSnapshotTelemetrySchema.nullable(),
	pr453_composition: z.enum(["not_deployed", "composed"]),
	/** Per-condition resting quotes, fills/open order counts, and latest waiting reason from the shared SQL helper. */
	condition_stats: z.array(WalletExecutionMakerConditionStatsSchema).optional(),
});
export type PolyAccountMakerLedgerSnapshotResponse = z.infer<
	typeof PolyAccountMakerLedgerSnapshotResponseSchema
>;

export const polyAccountMakerLedgerSnapshotOperation = {
	id: "poly.account.maker-ledger-snapshot.v1",
	summary:
		"Saved-facts market-maker fill legs (live by default, paper on request), maker open orders, market outcomes, writer-guard contamination, and cancel/markout telemetry for one authorized account",
	input: PolyAccountMakerLedgerSnapshotQuerySchema,
	output: PolyAccountMakerLedgerSnapshotResponseSchema,
} as const;
