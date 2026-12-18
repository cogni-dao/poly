// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.maker.twin-source.v1.contract`
 * Purpose: The public stamp an environment's named twin source publishes and the twin follows
 *   (task.1791071152, hub atom `production-twin`): the control revision and policy, the policy
 *   hash, the runtime-confirmed version key, and (only on request) the settled subset of its
 *   `poly.account.algorithm-net-pnl.v1` aggregate for one whole-hour 7-day window.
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
		"Public stamp of this environment's named twin source: control revision and policy, policy hash, runtime-confirmed maker version key, and the settled net P&L subset of the last whole-hour 7-day window",
	input: z.object({}).strict(),
	output: PolyMakerTwinSourceSchema,
} as const;
