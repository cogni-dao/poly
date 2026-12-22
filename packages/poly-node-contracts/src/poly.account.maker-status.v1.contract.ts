// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account.maker-status.v1.contract`
 * Purpose: Wire contracts for `poly.account.maker-status.v1` (one account's maker status in one
 *   fixed schema) and `poly.fleet-status.v1` (that status for every maker account a principal
 *   can read), task.1791071233. Hub atom: one deterministic fleet status read.
 * Scope: Pure Zod metadata only. No DB, no env, no handler.
 * Invariants:
 *   - QUOTING_IS_ORDERS: `quoting_now.value` is true only when `orders.placed` in the window is
 *     above 0. Readiness and slate counts never set it.
 *   - NO_FABRICATED_VALUES: an unknown block is null together with an `errors[]` entry, never 0.
 *     The schema rejects a null block with no error entry.
 *   - DECISIONS_ARE_NOT_ORDERS: `decisions` counts saved decision rows, not orders.
 *   - SAME_BYTES: the route, the graph tool and the client return the fleet value unchanged.
 * Side-effects: none
 * Links: work/items/task.1791071233, https://poly.cognidao.org/knowledge/maker-hourly-read
 * @public
 */

import { z } from "zod";

const IsoTimestampSchema = z.string().datetime({ offset: true });
const count = z.number().int().nonnegative();

export const POLY_MAKER_STATUS_DEFAULT_WINDOW_MINUTES = 60;
export const POLY_MAKER_STATUS_MAX_WINDOW_MINUTES = 360;
export const POLY_MAKER_STATUS_TOP_SKIP_REASONS = 5;
export const POLY_FLEET_STATUS_DEFAULT_WINDOW_MINUTES =
	POLY_MAKER_STATUS_DEFAULT_WINDOW_MINUTES;
export const POLY_FLEET_STATUS_MAX_ACCOUNTS = 20;
export const POLY_FLEET_STATUS_DEADLINE_MS = 15_000;
/** A maker control disabled longer ago than this leaves `accounts` for `skipped`. */
export const POLY_FLEET_STATUS_DISABLED_GRACE_MS = 24 * 60 * 60 * 1000;

export const PolyMakerStatusQuerySchema = z.object({
	billing_account_id: z.string().uuid(),
	window_minutes: z.coerce
		.number()
		.int()
		.min(1)
		.max(POLY_MAKER_STATUS_MAX_WINDOW_MINUTES)
		.default(POLY_MAKER_STATUS_DEFAULT_WINDOW_MINUTES),
});
export type PolyMakerStatusQuery = z.infer<typeof PolyMakerStatusQuerySchema>;

export const PolyMakerStatusSourceSchema = z.enum([
	"account",
	"algorithm",
	"mode",
	"orders",
	"decisions",
]);
export type PolyMakerStatusSource = z.infer<typeof PolyMakerStatusSourceSchema>;

export const PolyMakerStatusErrorSchema = z.object({
	source: PolyMakerStatusSourceSchema,
	/** `source_failed`, `no_maker_control`, `mode_unavailable`, `no_mode`. */
	code: z.string().min(1).max(60),
});
export type PolyMakerStatusError = z.infer<typeof PolyMakerStatusErrorSchema>;

const AsOf = { as_of: IsoTimestampSchema } as const;

export const PolyMakerControlStateSchema = z.enum([
	"enabled",
	"disabled",
	"unknown",
	"absent",
]);
export type PolyMakerControlState = z.infer<typeof PolyMakerControlStateSchema>;

export const PolyMakerStatusSchema = z
	.object({
		schema: z.literal("poly.maker-status.v1"),
		window: z.object({ from: IsoTimestampSchema, to: IsoTimestampSchema }),
		read_at: IsoTimestampSchema,
		account: z
			.object({
				billing_account_id: z.string().uuid(),
				access: z.enum(["owner", "delegated"]),
				...AsOf,
			})
			.nullable(),
		mode: z
			.object({
				value: z.enum(["paper", "live"]),
				source: z.literal("poly_wallet_connections.kind"),
				...AsOf,
			})
			.nullable(),
		algorithm: z
			.object({
				id: z.string(),
				config_hash: z.string().nullable(),
				/** `no_order_in_window` when `config_hash` is null because no order was placed. */
				/**
				 * `orders_in_window`: every order row has the same non-null hash. `no_order_in_window`: no row.
				 * `unstamped_rows`: some row has no hash. `several_configs`: two or more hashes. Null when the
				 * orders source failed or mode is null.
				 */
				config_hash_basis: z
					.enum([
						"orders_in_window",
						"no_order_in_window",
						"unstamped_rows",
						"several_configs",
					])
					.nullable(),
				control_state: PolyMakerControlStateSchema,
				control_revision: z.number().int().nullable(),
				control_updated_at: IsoTimestampSchema.nullable(),
				observed_revision: z.number().int().nullable(),
				build_sha: z.string().nullable(),
				stop_status: z.string().nullable(),
				observed_at: IsoTimestampSchema.nullable(),
				...AsOf,
			})
			.nullable(),
		quoting_now: z
			.object({
				value: z.boolean(),
				basis: z.literal("orders_placed_in_window"),
				...AsOf,
			})
			.nullable(),
		orders: z
			.object({
				placed: count,
				taker: count,
				unproven: count,
				...AsOf,
			})
			.nullable(),
		net_pnl_read: z
			.object({
				path: z.literal("/api/v1/poly/account/algorithm-net-pnl"),
				billing_account_id: z.string().uuid(),
				mode: z.enum(["paper", "live"]),
				window_start: IsoTimestampSchema,
				window_end: IsoTimestampSchema,
			})
			.nullable(),
		slate: z
			.object({
				value: z.unknown().nullable(),
				observed_at: IsoTimestampSchema.nullable(),
				...AsOf,
			})
			.nullable(),
		decisions: z
			.object({
				place_decided: count,
				skip_decided: count,
				top_skip_reasons: z
					.array(z.object({ reason: z.string().nullable(), n: count }))
					.max(POLY_MAKER_STATUS_TOP_SKIP_REASONS),
				/** False when the scan hit its row cap; then only rows from `scanned_since` on were counted. */
				complete: z.boolean(),
				scanned_since: IsoTimestampSchema.nullable(),
				...AsOf,
			})
			.nullable(),
		errors: z.array(PolyMakerStatusErrorSchema),
	})
	.superRefine((s, ctx) => {
		const blocks = [
			"account",
			"mode",
			"algorithm",
			"quoting_now",
			"orders",
			"net_pnl_read",
			"slate",
			"decisions",
		] as const;
		const nulls = blocks.filter((b) => s[b] === null);
		if (nulls.length > 0 && s.errors.length === 0) {
			ctx.addIssue({
				code: "custom",
				path: ["errors"],
				message: `null block(s) ${nulls.join(", ")} need an errors entry`,
			});
		}
	});
export type PolyMakerStatus = z.infer<typeof PolyMakerStatusSchema>;

export const PolyFleetSkipReasonSchema = z.enum([
	"no_maker_control",
	"disabled_over_24h",
	"denied",
	"failed",
	"deadline",
	"over_account_cap",
]);
export type PolyFleetSkipReason = z.infer<typeof PolyFleetSkipReasonSchema>;

export const PolyFleetStatusQuerySchema = z.object({
	window_minutes: z.coerce
		.number()
		.int()
		.min(1)
		.max(POLY_MAKER_STATUS_MAX_WINDOW_MINUTES)
		.default(POLY_MAKER_STATUS_DEFAULT_WINDOW_MINUTES),
});
export type PolyFleetStatusQuery = z.infer<typeof PolyFleetStatusQuerySchema>;

export const PolyFleetStatusSchema = z.object({
	schema: z.literal("poly.fleet-status.v1"),
	environment: z.string(),
	/** The serving pod's `APP_BUILD_SHA`; null when the pod does not know it. */
	served_build: z.string().nullable(),
	read_at: IsoTimestampSchema,
	window: z.object({ from: IsoTimestampSchema, to: IsoTimestampSchema }),
	accounts: z.array(PolyMakerStatusSchema),
	skipped: z.array(
		z.object({
			billing_account_id: z.string().uuid(),
			reason: PolyFleetSkipReasonSchema,
		}),
	),
});
export type PolyFleetStatus = z.infer<typeof PolyFleetStatusSchema>;

export const polyAccountMakerStatusOperation = {
	id: "poly.account.maker-status.v1",
	summary:
		"One maker account's status in one fixed schema: mode, control and lane observation, orders placed in the window, quoting_now (orders only), config_hash with its basis, a net_pnl_read pointer to algorithm-net-pnl for fills, open and settled net, slate, decision counts, and a named error for every block that could not be read",
	input: PolyMakerStatusQuerySchema,
	output: PolyMakerStatusSchema,
} as const;
