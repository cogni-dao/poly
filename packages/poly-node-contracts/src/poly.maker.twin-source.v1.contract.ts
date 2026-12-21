// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.maker.twin-source.v1.contract`
 * Purpose: The public stamp an environment's named twin source publishes and the twin follows
 *   (task.1791071152, hub atom `production-twin`): the control revision and policy, the policy
 *   hash, the runtime-confirmed version key, and (only on request) the settled subset of its
 *   `poly.account.algorithm-net-pnl.v1` aggregate for one whole-hour window (7 days, or 24 hours when the reader asks for it; bug.5237).
 * Scope: Pure schemas and one operation literal. No authorization, DB, or IO.
 * Invariants:
 *   - NOTHING_MORE: no account, owner, wallet, order or build id, no lineage, no activity (the policy may name a market selector).
 *     Publishing the policy and settled P&L needs the source owner's approval (design gate).
 *   - UNKNOWN_IS_NULL: an unconfirmed version is `version.key: null` with a reason; an unavailable
 *     aggregate is `settled: null` with a reason. Never zeros.
 *   - SAME_AGGREGATE: `settled` copies fields of the capability output, so both sides of the twin
 *     KPIs use one calculator and one refusal rule (`poly.algorithm-net-pnl@1`).
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/production-twin, work/items/task.1791071152
 * @public
 */

import { z } from "zod";
import { PolyAlgorithmFamilyIdSchema } from "./poly.account.algorithm-net-pnl.v1.contract";

const IsoTimestampSchema = z.string().datetime({ offset: true });
const Sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const count = z.number().int().nonnegative();

/** The settled windows the public stamp serves (bug.5237). `7d` is the default and the only one the twin KPIs read. */
export const PolyMakerStampWindowSchema = z.enum(["24h", "7d"]);
export type PolyMakerStampWindow = z.infer<typeof PolyMakerStampWindowSchema>;

export const PolyMakerVersionKeySchema = z
	.object({
		algorithm_id: PolyAlgorithmFamilyIdSchema,
		planner_digest: z.string().regex(/^[a-f0-9]{40}$/),
		config_hash: Sha256Schema,
	})
	.strict();
export type PolyMakerVersionKey = z.infer<typeof PolyMakerVersionKeySchema>;

/** The settled fields of the source aggregate that the twin KPIs and their refusals read. */
export const PolyMakerTwinSettledSchema = z
	.object({
		window_start: IsoTimestampSchema,
		window_end: IsoTimestampSchema,
		/** Database time of the source read; the twin side must read within 15 min of it. */
		read_at: IsoTimestampSchema,
		/** Newest outcome row the read saw; shows settlement lag between environments. */
		outcomes_as_of: IsoTimestampSchema.nullable(),
		modes: z.array(z.string().max(16)).max(4),
		markets: count,
		fills: count,
		net_pnl_usdc: z.number().finite().nullable(),
		lookback_complete: z.boolean(),
		fill_size_unknown: count,
		unknown_fee_fills: count,
		net_short_tokens: count,
		outcome_conflicts: count,
		/**
		 * bug.5237: only when the reader asked for a `window`. `net_pnl_usdc` and `fills` divided by
		 * `markets`; null when `markets` is 0 or net P&L is null. Absent without `window`, so a
		 * reader on an older build (strict parse) never sees them unasked.
		 */
		net_pnl_per_market_usdc: z.number().finite().nullable().optional(),
		fills_per_market: z.number().finite().nullable().optional(),
	})
	.strict();
export type PolyMakerTwinSettled = z.infer<typeof PolyMakerTwinSettledSchema>;

export const PolyMakerTwinSourceSchema = z
	.object({
		control: z
			.object({
				revision: z.number().int().positive(),
				desired_enabled: z.boolean().nullable(),
				/** The whole control policy (`market`, `config`, `maxMarkets`, `risk`); null when invalid. */
				policy: z.record(z.string(), z.unknown()).nullable(),
			})
			.strict(),
		policy_hash: Sha256Schema.nullable(),
		version: z
			.object({
				/** Known only while the runtime confirms the control revision. */
				key: PolyMakerVersionKeySchema.nullable(),
				state: z.enum(["known", "off", "unknown"]),
				reason: z.string().max(80).nullable(),
			})
			.strict(),
		settled: PolyMakerTwinSettledSchema.nullable(),
		settled_reason: z.string().max(80).nullable(),
	})
	.strict();
export type PolyMakerTwinSource = z.infer<typeof PolyMakerTwinSourceSchema>;

export const polyMakerTwinSourceOperation = {
	id: "poly.maker.twin-source.v1",
	summary:
		"Public stamp of this environment's named twin source: control revision and policy, policy hash, runtime-confirmed maker version key, and the settled net P&L subset of the last whole-hour 7-day window (24 hours with ?window=24h)",
	input: z.object({}).strict(),
	output: PolyMakerTwinSourceSchema,
} as const;

/**
 * One published paper arm (task.1791071166): the twin-source body of that arm plus the fields an
 * autoresearch reader needs to judge return on cost. The settled window can span several control
 * revisions; nothing here claims one config (the version-pinned rows are task.1791071148's).
 * Same NOTHING_MORE rule: the alias is the only identity, never an account id.
 */
export const PolyMakerArmFactsSchema = z
	.object({
		alias: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
		buy_cost_usdc: z.number().finite().nullable(),
		open_markets: count.nullable(),
		open_cost_usdc: z.number().finite().nullable(),
	})
	.strict();
export type PolyMakerArmFacts = z.infer<typeof PolyMakerArmFactsSchema>;

export const PolyMakerArmStampSchema = PolyMakerTwinSourceSchema.extend({
	arm: PolyMakerArmFactsSchema,
}).strict();
export type PolyMakerArmStamp = z.infer<typeof PolyMakerArmStampSchema>;

export const polyMakerArmStampOperation = {
	id: "poly.maker.arm-stamp.v1",
	summary:
		"Public stamp of one paper arm this environment names in code: the twin-source body plus the arm alias and its settled buy cost and open cost; with ?window=24h|7d the settled part adds net and fills per settled market",
	input: z
		.object({
			arm: z.string().min(1).max(40),
			window: PolyMakerStampWindowSchema.optional(),
		})
		.strict(),
	output: PolyMakerArmStampSchema,
} as const;
