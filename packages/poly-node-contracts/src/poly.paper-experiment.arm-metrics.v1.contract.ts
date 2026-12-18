// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.paper-experiment.arm-metrics.v1.contract`
 * Purpose: The paper aggregates of ONE published paper-only account for ONE algorithm over a
 *   half-open window (task.1791071148, design atom `paper-metric-publication`): the paper net
 *   P&L read, its version key evidence, settled net per condition and skip counts by reason.
 *   The calculator `poly.paper-experiment@1` is a client of it as `node-ai`; the owner reads
 *   the same capability.
 * Scope: Pure schemas and one descriptor. No authorization, DB, or IO.
 * Invariants:
 *   - PUBLISHED_SCOPE_ONLY: `requiredScope` is `paper-metrics:read`, which no grant holds. The
 *     descriptor stays OUT of `POLY_ACCOUNT_READ_OPERATIONS`, so discovery never lists it.
 *   - PAPER_ONLY: the net read always runs with `mode = 'paper'`.
 *   - VERSION_IS_EVIDENCE: config hashes and planner digests are returned, never judged here.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/paper-metric-publication, work/items/task.1791071148
 * @public
 */

import { z } from "zod";

import {
	POLY_ALGORITHM_NET_PNL_MAX_WINDOW_DAYS,
	PolyAccountAlgorithmNetPnlResponseSchema,
	PolyAlgorithmFamilyIdSchema,
} from "./poly.account.algorithm-net-pnl.v1.contract";
import {
	defineAccountReadOperation,
	PAPER_METRICS_READ_SCOPE,
} from "./poly.capability-plane.v1.contract";

const IsoTimestampSchema = z.string().datetime({ offset: true });
const count = z.number().int().nonnegative();

/** Settled conditions returned per read; more sets `by_condition_truncated`. */
export const POLY_PAPER_ARM_MAX_CONDITIONS = 500;
/** Distinct placed conditions returned per read; more sets `placed_conditions.truncated`. */
export const POLY_PAPER_ARM_MAX_PLACED_CONDITIONS = 1000;
/** Distinct config hashes or planner digests returned per read. */
export const POLY_PAPER_ARM_MAX_VERSIONS = 8;
/** Distinct skip reasons returned per read; more sets `skip_rows_truncated`. */
export const POLY_PAPER_ARM_MAX_SKIP_REASONS = 64;

/**
 * Lanes where a paper publication may exist and `poly.paper-experiment@1` registers. An
 * allowlist, so production, an unset lane and any new lane refuse (fail-closed). Migration
 * 0128 holds the same list in the publication `environment` CHECK.
 */
export const PAPER_PUBLICATION_ENVIRONMENTS = [
	"local",
	"candidate-a",
	"preview",
] as const;
export type PaperPublicationEnvironment =
	(typeof PAPER_PUBLICATION_ENVIRONMENTS)[number];

export function isPaperPublicationEnvironment(
	environment: string | undefined,
): environment is PaperPublicationEnvironment {
	return (PAPER_PUBLICATION_ENVIRONMENTS as readonly string[]).includes(
		environment ?? "",
	);
}

export const PolyPaperArmMetricsQuerySchema = z
	.strictObject({
		billing_account_id: z.string().uuid(),
		algorithm_id: PolyAlgorithmFamilyIdSchema,
		window_start: IsoTimestampSchema,
		window_end: IsoTimestampSchema,
	})
	.refine((q) => Date.parse(q.window_start) < Date.parse(q.window_end), {
		message: "`window_start` must be before `window_end`",
		path: ["window_start"],
	})
	.refine(
		(q) =>
			Date.parse(q.window_end) - Date.parse(q.window_start) <=
			POLY_ALGORITHM_NET_PNL_MAX_WINDOW_DAYS * 86_400_000,
		{ message: "window longer than 30 days", path: ["window_end"] },
	);
export type PolyPaperArmMetricsQuery = z.infer<
	typeof PolyPaperArmMetricsQuerySchema
>;

const VersionValuesSchema = z
	.array(z.string())
	.max(POLY_PAPER_ARM_MAX_VERSIONS);

export const PolyPaperArmMetricsResponseSchema = z.object({
	/** The algorithm net P&L read with `mode = 'paper'`. */
	net: PolyAccountAlgorithmNetPnlResponseSchema,
	version: z.object({
		/** Distinct ledger `config_hash` over the lineage rows (realized fills from lookback, orders in the window). */
		config_hashes: VersionValuesSchema,
		config_hash_count: count,
		/** Lineage rows with no `config_hash`. */
		null_config_hash_rows: count,
		/** Distinct `config_hash` of orders placed in the window. */
		placed_config_hashes: VersionValuesSchema,
		placed_config_hash_count: count,
		/** Distinct `intent.planner_digest` of placed decisions in `[lookback_start, window_end)` plus the newest earlier one. */
		planner_digests: VersionValuesSchema,
		planner_digest_count: count,
		/** Placed decisions read for the digest check. */
		placed_decisions: count,
		/** Placed decisions read that carry no planner digest. */
		placed_without_digest: count,
	}),
	/** Distinct conditions with at least one placed order in the window. */
	placed_conditions: z.object({
		count,
		condition_ids: z
			.array(z.string())
			.max(POLY_PAPER_ARM_MAX_PLACED_CONDITIONS),
		truncated: z.boolean(),
	}),
	/** Settled net per condition; the values sum to `net.settled.net_pnl_usdc` when it is known. */
	by_condition: z
		.array(
			z.object({
				condition_id: z.string(),
				net_pnl_usdc: z.number(),
				fills: count,
			}),
		)
		.max(POLY_PAPER_ARM_MAX_CONDITIONS),
	by_condition_truncated: z.boolean(),
	/** Skipped decisions in the window, counted by reason (changed plans that ended in a skip). */
	skip_rows: z
		.array(z.object({ reason: z.string(), count }))
		.max(POLY_PAPER_ARM_MAX_SKIP_REASONS),
	skip_rows_truncated: z.boolean(),
	/** Skipped decisions in the window. */
	skipped_decisions: count,
});
export type PolyPaperArmMetricsResponse = z.infer<
	typeof PolyPaperArmMetricsResponseSchema
>;

/**
 * The arm-metrics read. `accountFrom: "input"`: the owner names its own account (from
 * `GET /api/v1/poly/account/algorithms`), `node-ai` names a published one.
 */
export const polyPaperExperimentArmMetricsOperation =
	defineAccountReadOperation({
		id: "poly.paper-experiment.arm-metrics.v1",
		summary:
			"Paper net P&L, version key evidence, settled net per condition and skip counts of one published paper-only account",
		input: PolyPaperArmMetricsQuerySchema,
		output: PolyPaperArmMetricsResponseSchema,
		requiredScope: PAPER_METRICS_READ_SCOPE,
		method: "GET",
		path: "/api/v1/poly/paper-account/arm-metrics",
		readOnly: true,
		accountFrom: "input",
	});
