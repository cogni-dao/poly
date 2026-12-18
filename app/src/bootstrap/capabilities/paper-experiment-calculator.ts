// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/paper-experiment-calculator`
 * Purpose: The node calculator `poly.paper-experiment@1` (task.1791071148): the paper metric
 *   set groups (a) per-arm net, (b) cohort counts and returns, and (e) paired net delta versus
 *   a reference arm, over published paper-only accounts (design atoms `paper-metric-set`,
 *   `paper-metric-publication`). Registered only on local, candidate-a and preview (allowlist).
 * Scope: Selection, pins and arithmetic over the arm-metrics capability. The reader does the IO.
 * Invariants:
 *   - ONE_CALCULATOR: net, settled markets, fills and costs are fields of
 *     `poly.paper-experiment.arm-metrics.v1`, whose net read is the algorithm net P&L
 *     statement; this file only selects, pins and combines.
 *   - PUBLICATION_IS_AUTHORITY: params name `publication_id`, never a billing id. An unknown or
 *     unpublished id refuses `metric_authority_unavailable` (`not_published`); an alias that
 *     differs from the row's refuses (`publication_mismatch`).
 *   - VERSION_PIN: an arm whose lineage holds another, a NULL or more than one config hash
 *     refuses `config_changed`; placed decisions with another, a missing or more than one
 *     planner digest refuse `version_unproven`.
 *   - UNKNOWN_IS_UNAVAILABLE: refusals reuse `algorithmNetPnlRefusal`; never a 0 reading for
 *     unknown. Simulated money: evidence says `fill_model=paper_sidecar`, `fidelity=unproven`.
 *   - NO_PRIVATE_IDS: evidence names aliases, never a billing or owner id.
 *   - SEQUENTIAL_READS: source calls run one after another within the output's budget.
 * Side-effects: IO (app-role DB reads through the reader)
 * Links: https://poly.cognidao.org/knowledge/paper-metric-set,
 *   https://poly.cognidao.org/knowledge/paper-metric-publication, work/items/task.1791071148
 * @public
 */

import {
	PolyAlgorithmFamilyIdSchema,
	type PolyPaperArmMetricsResponse,
} from "@cogni/poly-node-contracts";
import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { z } from "zod";

import { algorithmNetPnlRefusal } from "./algorithm-net-pnl-calculator";

export const PAPER_EXPERIMENT_CALCULATOR_ID = "poly.paper-experiment@1";

/** Per-output budgets (sequential reads on the app-role pool). */
export const PAPER_EXPERIMENT_OUTPUT_BUDGETS = {
	arm_net: { timeoutMs: 16_000, maxSourceCalls: 2 },
	arm_delta_vs_ref: { timeoutMs: 32_000, maxSourceCalls: 3 },
	cohort: { timeoutMs: 60_000, maxSourceCalls: 7 },
} as const;

/** The engine's envelope is the largest output budget; each output enforces its own. */
export const PAPER_EXPERIMENT_BUDGET = {
	timeoutMs: PAPER_EXPERIMENT_OUTPUT_BUDGETS.cohort.timeoutMs,
	maxSourceCalls: PAPER_EXPERIMENT_OUTPUT_BUDGETS.cohort.maxSourceCalls,
	maxRows: 1,
	maxResponseBytes: 64 * 1024,
} as const;

/** paper-metric-set thresholds. */
export const ARM_NET_MIN_SETTLED_MARKETS = 3;
export const COHORT_MIN_SETTLED_MARKETS = 10;
const VERDICT_MIN_PAIRED = 10;
const VERDICT_MIN_FILLS = 150;

const OUTPUTS = {
	arm_net: { unit: "usdc per market" },
	arm_delta_vs_ref: { unit: "usdc per paired condition" },
	presets_tested: { unit: "configs" },
	markets_tested: { unit: "markets" },
	avg_return: { unit: "%" },
	riskreward_best: { unit: "ratio" },
} as const;
type Output = keyof typeof OUTPUTS;

const AliasSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
const VersionSchema = z.string().min(1).max(200);
const base = {
	algorithm_id: PolyAlgorithmFamilyIdSchema,
	days: z.number().int().min(1).max(30),
};
const armPin = {
	arm_alias: AliasSchema,
	publication_id: z.string().uuid(),
	planner_digest: VersionSchema,
	config_hash: VersionSchema,
};

export const PaperExperimentParamsSchema = z.union([
	z.strictObject({ output: z.literal("arm_net"), ...base, ...armPin }),
	z.strictObject({
		output: z.literal("arm_delta_vs_ref"),
		...base,
		...armPin,
		reference_alias: AliasSchema,
		reference_publication_id: z.string().uuid(),
		reference_planner_digest: VersionSchema,
		reference_config_hash: VersionSchema,
	}),
	z.strictObject({
		output: z.enum([
			"presets_tested",
			"markets_tested",
			"avg_return",
			"riskreward_best",
		]),
		...base,
		arm_publication_ids: z
			.array(z.string().uuid())
			.min(2)
			.max(6)
			.refine((ids) => new Set(ids).size === ids.length, "duplicate arm"),
	}),
]);
export type PaperExperimentParams = z.infer<typeof PaperExperimentParamsSchema>;

export type PaperPublicationLookupResult =
	| {
			status: "ok";
			publications: Map<string, { billingAccountId: string; alias: string }>;
	  }
	| { status: "failed" }
	| { status: "timeout" };

export type PaperArmReadResult =
	| { status: "ok"; data: PolyPaperArmMetricsResponse }
	/** Not published to `node-ai` (or no such account): the read is denied. */
	| { status: "authority_unavailable" }
	| { status: "failed" }
	| { status: "timeout" };

export type PaperExperimentReader = {
	lookup(
		publicationIds: readonly string[],
	): Promise<PaperPublicationLookupResult>;
	readArm(request: {
		billingAccountId: string;
		algorithmId: string;
		windowStart: string;
		windowEnd: string;
	}): Promise<PaperArmReadResult>;
};

type Refusal = {
	reason: NonNullable<MetricSample["reason"]>;
	detail: string;
};

class Refused extends Error {
	constructor(
		readonly refusal: Refusal,
		readonly evidence: string[] = [],
	) {
		super(refusal.detail);
	}
}

const SOURCE = "poly_copy_trade_fills";
const authority = (detail: string): Refusal => ({
	reason: "metric_authority_unavailable",
	detail,
});
const incomplete = (detail: string): Refusal => ({
	reason: "incomplete_or_invalid_source",
	detail,
});
const round = (value: number, places = 6): number =>
	Math.round(value * 10 ** places) / 10 ** places;
const mean = (values: readonly number[]): number =>
	values.reduce((a, b) => a + b, 0) / values.length;

/** Pure: the version-pin refusal of one arm, or null. */
export function paperArmPinRefusal(
	data: PolyPaperArmMetricsResponse,
	pin: { configHash: string; plannerDigest: string },
): Refusal | null {
	const v = data.version;
	// No fill and no order in the read: nothing to pin, and nothing to measure.
	if (v.config_hash_count === 0 && v.null_config_hash_rows === 0)
		return { reason: "insufficient_history", detail: "no_ledger_activity" };
	if (
		v.null_config_hash_rows > 0 ||
		v.config_hash_count !== 1 ||
		v.config_hashes[0] !== pin.configHash
	)
		return incomplete(
			`config_changed:hashes=${v.config_hash_count},null_rows=${v.null_config_hash_rows}`,
		);
	if (
		v.placed_without_digest > 0 ||
		v.planner_digest_count !== 1 ||
		v.planner_digests[0] !== pin.plannerDigest
	)
		return incomplete(
			`version_unproven:digests=${v.planner_digest_count},without_digest=${v.placed_without_digest}`,
		);
	return null;
}

/** Pure: the net refusal of one arm (shared algorithm net P&L rules), or null. */
export function paperArmNetRefusal(
	data: PolyPaperArmMetricsResponse,
): Refusal | null {
	return algorithmNetPnlRefusal("net_pnl", data.net);
}

function armEvidence(alias: string, data: PolyPaperArmMetricsResponse): string {
	const s = data.net.settled;
	const v = data.version;
	return [
		`arm=${alias}`,
		`settled:markets=${s.markets},fills=${s.fills},buy_cost=${s.buy_cost_usdc},net=${s.net_pnl_usdc ?? "unknown"}`,
		`open:markets=${data.net.open.markets},cost=${data.net.open.cost_usdc}`,
		`version:config=${v.config_hashes.join("|") || "none"},digest=${v.planner_digests.join("|") || "none"}`,
		`decisions:placed=${v.placed_decisions},skipped=${data.skipped_decisions},placed_conditions=${data.placed_conditions.count}`,
	].join(";");
}

/** Pure: the paired (e) statistics of C versus R over conditions both settled. */
export function pairedDelta(
	c: PolyPaperArmMetricsResponse,
	r: PolyPaperArmMetricsResponse,
): {
	n: number;
	mean: number | null;
	meanWithoutTop3: number | null;
	fillsC: number;
	fillsR: number;
	skipDiff: Record<string, number>;
} {
	const rBy = new Map(r.by_condition.map((x) => [x.condition_id, x]));
	const diffs: number[] = [];
	let fillsC = 0;
	let fillsR = 0;
	for (const x of c.by_condition) {
		const y = rBy.get(x.condition_id);
		if (!y) continue;
		diffs.push(x.net_pnl_usdc - y.net_pnl_usdc);
		fillsC += x.fills;
		fillsR += y.fills;
	}
	const sorted = [...diffs].sort((a, b) => b - a);
	const rest = sorted.slice(3);
	const skipDiff: Record<string, number> = {};
	for (const row of c.skip_rows)
		skipDiff[row.reason] = (skipDiff[row.reason] ?? 0) + row.count;
	for (const row of r.skip_rows)
		skipDiff[row.reason] = (skipDiff[row.reason] ?? 0) - row.count;
	return {
		n: diffs.length,
		mean: diffs.length > 0 ? round(mean(diffs)) : null,
		meanWithoutTop3: rest.length > 0 ? round(mean(rest)) : null,
		fillsC,
		fillsR,
		skipDiff,
	};
}

export function createPaperExperimentCalculator(deps: {
	reader: PaperExperimentReader;
}): MetricCalculator {
	const unitOf = (params: unknown) =>
		OUTPUTS[PaperExperimentParamsSchema.parse(params).output as Output].unit;
	return {
		id: PAPER_EXPERIMENT_CALCULATOR_ID,
		unit: OUTPUTS.arm_net.unit,
		unitFor: unitOf,
		display: "volume",
		windowSeconds: (params) =>
			PaperExperimentParamsSchema.parse(params).days * 86_400,
		paramsSchema: PaperExperimentParamsSchema,
		budget: PAPER_EXPERIMENT_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = PaperExperimentParamsSchema.parse(params);
			const unit = OUTPUTS[p.output as Output].unit;
			const group =
				p.output === "arm_net" || p.output === "arm_delta_vs_ref"
					? p.output
					: "cohort";
			const budget = PAPER_EXPERIMENT_OUTPUT_BUDGETS[group];
			const startedAt = Date.now();
			let calls = 0;
			let watermark: string | null = null;
			const windowRef = `${SOURCE}:${p.algorithm_id}:mode=paper:${ctx.window.start}..${ctx.window.end}`;
			const common = [
				windowRef,
				"fill_model=paper_sidecar",
				"fidelity=unproven",
			];

			/** One sequential source call inside this output's own budget. */
			const call = async <T>(source: () => Promise<T>): Promise<T> => {
				calls += 1;
				if (calls > budget.maxSourceCalls)
					throw new Error("paper_experiment_source_call_budget");
				const result = await ctx.read(() => source());
				if (Date.now() - startedAt > budget.timeoutMs)
					throw new Refused({
						reason: "source_timeout",
						detail: "output_budget",
					});
				return result;
			};

			const lookup = async (ids: readonly string[]) => {
				const r = await call(() => deps.reader.lookup(ids));
				if (r.status === "timeout")
					throw new Refused({ reason: "source_timeout", detail: "lookup" });
				if (r.status === "failed")
					throw new Error("paper_experiment_lookup_failed");
				return r.publications;
			};
			const resolveArm = (
				publications: Map<string, { billingAccountId: string; alias: string }>,
				publicationId: string,
				alias: string | null,
			) => {
				const found = publications.get(publicationId);
				if (!found) throw new Refused(authority("not_published"));
				if (alias !== null && found.alias !== alias)
					throw new Refused(authority("publication_mismatch"));
				return found;
			};
			const readArm = async (arm: {
				billingAccountId: string;
				alias: string;
			}): Promise<PolyPaperArmMetricsResponse> => {
				const r = await call(() =>
					deps.reader.readArm({
						billingAccountId: arm.billingAccountId,
						algorithmId: p.algorithm_id,
						windowStart: ctx.window.start,
						windowEnd: ctx.window.end,
					}),
				);
				if (r.status === "authority_unavailable")
					throw new Refused(authority("not_published"));
				if (r.status === "timeout")
					throw new Refused({
						reason: "source_timeout",
						detail: "statement_timeout",
					});
				if (r.status === "failed")
					throw new Error("paper_experiment_arm_read_failed");
				if (watermark === null || r.data.net.read_at < watermark)
					watermark = r.data.net.read_at;
				return r.data;
			};
			const requireNet = (
				alias: string,
				data: PolyPaperArmMetricsResponse,
				pin?: { configHash: string; plannerDigest: string },
			) => {
				const refusal =
					(pin ? paperArmPinRefusal(data, pin) : null) ??
					paperArmNetRefusal(data);
				if (refusal)
					throw new Refused(
						{ ...refusal, detail: `${refusal.detail}:arm=${alias}` },
						[armEvidence(alias, data)],
					);
			};
			const sample = (value: number, evidence: string[]): MetricSample => ({
				value,
				unit,
				complete: true,
				sourceWatermarks: [
					{ source: SOURCE, asOf: watermark },
					{ source: "poly_copy_trade_decisions", asOf: watermark },
				],
				evidenceRefs: [...common, ...evidence],
			});

			try {
				if (p.output === "arm_net") {
					const pubs = await lookup([p.publication_id]);
					const arm = resolveArm(pubs, p.publication_id, p.arm_alias);
					const data = await readArm(arm);
					requireNet(p.arm_alias, data, {
						configHash: p.config_hash,
						plannerDigest: p.planner_digest,
					});
					const s = data.net.settled;
					const evidence = [armEvidence(p.arm_alias, data)];
					if (s.markets < ARM_NET_MIN_SETTLED_MARKETS)
						throw new Refused(
							{
								reason: "insufficient_history",
								detail: `settled_markets_below:${ARM_NET_MIN_SETTLED_MARKETS}`,
							},
							evidence,
						);
					const net = s.net_pnl_usdc as number;
					return sample(round(net / s.markets), [
						...evidence,
						`net_usdc=${net},return_pct=${s.buy_cost_usdc > 0 ? round((net / s.buy_cost_usdc) * 100, 4) : "unavailable"}`,
					]);
				}

				if (p.output === "arm_delta_vs_ref") {
					const pubs = await lookup([
						p.publication_id,
						p.reference_publication_id,
					]);
					const cArm = resolveArm(pubs, p.publication_id, p.arm_alias);
					const rArm = resolveArm(
						pubs,
						p.reference_publication_id,
						p.reference_alias,
					);
					const c = await readArm(cArm);
					const r = await readArm(rArm);
					requireNet(p.arm_alias, c, {
						configHash: p.config_hash,
						plannerDigest: p.planner_digest,
					});
					requireNet(p.reference_alias, r, {
						configHash: p.reference_config_hash,
						plannerDigest: p.reference_planner_digest,
					});
					const evidence = [
						armEvidence(p.arm_alias, c),
						`reference_${armEvidence(p.reference_alias, r)}`,
					];
					if (c.by_condition_truncated || r.by_condition_truncated)
						throw new Refused(incomplete("conditions_truncated"), evidence);
					if (c.skip_rows_truncated || r.skip_rows_truncated)
						throw new Refused(incomplete("skip_reasons_truncated"), evidence);
					const d = pairedDelta(c, r);
					if (d.n === 0 || d.mean === null)
						throw new Refused(
							{ reason: "zero_denominator", detail: "no_paired_conditions" },
							evidence,
						);
					const inconclusive = [
						...(d.n < VERDICT_MIN_PAIRED
							? [`n_below_${VERDICT_MIN_PAIRED}`]
							: []),
						...(d.fillsC < VERDICT_MIN_FILLS || d.fillsR < VERDICT_MIN_FILLS
							? [`fills_below_${VERDICT_MIN_FILLS}`]
							: []),
						"twin_fidelity_unproven",
					];
					const skips = Object.entries(d.skipDiff)
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([reason, n]) => `${reason}=${n}`)
						.join(",");
					return sample(d.mean, [
						...evidence,
						`paired:n=${d.n},fills_c=${d.fillsC},fills_r=${d.fillsR},mean_without_top3=${d.meanWithoutTop3 ?? "unavailable"}`,
						`skips_c_minus_r:${skips || "none"}`,
						`verdict=inconclusive:${inconclusive.join("|")}`,
					]);
				}

				// (b) cohort: one lookup, then at most six arm reads, one after another.
				const pubs = await lookup(p.arm_publication_ids);
				const arms = p.arm_publication_ids.map((id) =>
					resolveArm(pubs, id, null),
				);
				const reads: { alias: string; data: PolyPaperArmMetricsResponse }[] =
					[];
				for (const arm of arms)
					reads.push({ alias: arm.alias, data: await readArm(arm) });
				const evidence = reads.map((x) => armEvidence(x.alias, x.data));
				for (const x of reads)
					if (x.data.net.modes.length > 1)
						throw new Refused(
							incomplete(`mixed_modes:arm=${x.alias}`),
							evidence,
						);

				if (p.output === "presets_tested") {
					const hashes = new Set<string>();
					for (const x of reads) {
						if (
							x.data.version.placed_config_hash_count >
							x.data.version.placed_config_hashes.length
						)
							throw new Refused(
								incomplete(`versions_truncated:arm=${x.alias}`),
								evidence,
							);
						for (const h of x.data.version.placed_config_hashes) hashes.add(h);
					}
					return sample(hashes.size, evidence);
				}
				if (p.output === "markets_tested") {
					const conditions = new Set<string>();
					for (const x of reads) {
						if (x.data.placed_conditions.truncated)
							throw new Refused(
								incomplete(`placed_conditions_truncated:arm=${x.alias}`),
								evidence,
							);
						for (const id of x.data.placed_conditions.condition_ids)
							conditions.add(id.toLowerCase());
					}
					return sample(conditions.size, evidence);
				}

				// avg_return / riskreward_best: accounts with >= 10 settled markets.
				const qualified = reads.filter(
					(x) => x.data.net.settled.markets >= COHORT_MIN_SETTLED_MARKETS,
				);
				if (qualified.length === 0)
					throw new Refused(
						{
							reason: "zero_denominator",
							detail: `no_arm_with_${COHORT_MIN_SETTLED_MARKETS}_settled_markets`,
						},
						evidence,
					);
				for (const x of qualified) requireNet(x.alias, x.data);
				if (p.output === "avg_return") {
					const returns = qualified.map((x) => {
						const s = x.data.net.settled;
						if (s.buy_cost_usdc <= 0)
							throw new Refused(
								{
									reason: "zero_denominator",
									detail: `no_buy_cost:arm=${x.alias}`,
								},
								evidence,
							);
						return {
							alias: x.alias,
							markets: s.markets,
							pct: ((s.net_pnl_usdc as number) / s.buy_cost_usdc) * 100,
						};
					});
					return sample(round(mean(returns.map((x) => x.pct)), 4), [
						...evidence,
						`returns:${returns.map((x) => `${x.alias}=${round(x.pct, 4)}%@n=${x.markets}`).join(",")}`,
					]);
				}
				const ratios = qualified.map((x) => {
					const s = x.data.net.settled;
					const peak = s.buy_cost_usdc + x.data.net.open.cost_usdc;
					if (peak <= 0)
						throw new Refused(
							{
								reason: "zero_denominator",
								detail: `no_deployed_cost:arm=${x.alias}`,
							},
							evidence,
						);
					return {
						alias: x.alias,
						hash: x.data.version.config_hashes.join("|") || "none",
						ratio: (s.net_pnl_usdc as number) / peak,
					};
				});
				const best = ratios.reduce((a, b) => (b.ratio > a.ratio ? b : a));
				return sample(round(best.ratio), [
					...evidence,
					`best:arm=${best.alias},config=${best.hash}`,
				]);
			} catch (error) {
				if (!(error instanceof Refused)) throw error;
				return {
					// The engine persists an incomplete sample's value as null.
					value: 0,
					unit,
					complete: false,
					reason: error.refusal.reason,
					sourceWatermarks: [{ source: SOURCE, asOf: watermark }],
					evidenceRefs: [
						...common,
						...error.evidence,
						`detail=${error.refusal.detail}`,
					],
				};
			}
		},
	};
}
