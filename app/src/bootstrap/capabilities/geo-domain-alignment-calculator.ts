// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/geo-domain-alignment-calculator`
 * Purpose: Node calculator `poly.geo-domain-alignment@1`: counts geo-resolved
 *   browser/public-API country-vs-domain alignment (`misaligned_served`,
 *   `misaligned_blocked`, `total_requests`) over `1d` (`24h`) or `30d_rolling`
 *   (`30d`) from `poly_geo_domain_access_total{site_jurisdiction,alignment,action}`.
 * Scope: Measurement only. Registered through `createGoalMetrics({ nodeCalculators })`.
 * Invariants:
 *   - ONE_SOURCE_CALL: single PromQL instant read through `MetricsQueryPort`.
 *   - SCOPE_IN_CODE: `promMatchers` binds node and env in code.
 *   - CLOSED_LABELS: every label checked against `SITE_JURISDICTIONS`,
 *     `GEO_ALIGNMENTS`, `GEO_ACTIONS`; `maxRows` derived from label sets.
 *   - ABSENT_IS_NOT_ZERO: absent series -> `history_unavailable`; below
 *     `min_requests` -> `zero_denominator` EXCEPT when `output === "misaligned_served"`
 *     and `misalignedServedRaw > 0`, which returns `Math.ceil(misalignedServedRaw)`
 *     so fractional hits are never hidden on a `<= 0` compliance target.
 * Side-effects: IO (one Prometheus-compatible instant query per compute)
 * Links: https://poly.cognidao.org/knowledge/polymarket-two-geo-boundaries,
 *   work/items/task.1791071341
 * @public
 */

import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { promMatchers, promScope } from "@cogni-dao/metrics/prometheus";
import { z } from "zod";
import {
	GEO_ACTIONS,
	GEO_ALIGNMENTS,
	type GeoAction,
	type GeoAlignment,
	SITE_JURISDICTIONS,
	type SiteJurisdiction,
} from "@/features/geo";

export const GEO_DOMAIN_ALIGNMENT_CALCULATOR_ID = "poly.geo-domain-alignment@1";

export const GEO_DOMAIN_ALIGNMENT_BUDGET = {
	timeoutMs: 10_000,
	maxSourceCalls: 1,
	maxRows:
		SITE_JURISDICTIONS.length * GEO_ALIGNMENTS.length * GEO_ACTIONS.length,
	maxResponseBytes: 64 * 1024,
} as const;

const SERIES = "poly_geo_domain_access_total";

export const GeoDomainAlignmentParamsSchema = z.strictObject({
	output: z.enum(["misaligned_served", "misaligned_blocked", "total_requests"]),
	window: z.enum(["1d", "30d_rolling"]),
	min_requests: z.number().int().min(1).max(1_000_000).default(1),
});
export type GeoDomainAlignmentParams = z.infer<
	typeof GeoDomainAlignmentParamsSchema
>;

export interface GeoDomainAlignmentReader {
	queryInstant(params: {
		query: string;
		time: Date;
		signal?: AbortSignal;
		maxResponseBytes?: number;
	}): Promise<{
		resultType: string;
		result: ReadonlyArray<{
			metric: Readonly<Record<string, string>>;
			value: readonly [number, string];
		}>;
	}>;
}

export function geoDomainAlignmentQuery(
	matchers: string,
	window: GeoDomainAlignmentParams["window"],
): string {
	const range = window === "1d" ? "24h" : "30d";
	return `sum by (site_jurisdiction, alignment, action) (increase(${SERIES}{${matchers}}[${range}]))`;
}

type Cell = {
	site_jurisdiction: SiteJurisdiction;
	alignment: GeoAlignment;
	action: GeoAction;
	n: number;
};

function readCells(result: unknown): Cell[] | null {
	if (
		!Array.isArray(result) ||
		result.length > GEO_DOMAIN_ALIGNMENT_BUDGET.maxRows
	) {
		return null;
	}
	const seen = new Set<string>();
	const cells: Cell[] = [];
	for (const row of result) {
		const site: unknown = row?.metric?.site_jurisdiction;
		const alignment: unknown = row?.metric?.alignment;
		const action: unknown = row?.metric?.action;
		const raw: unknown = row?.value?.[1];
		const n = typeof raw === "string" ? Number(raw) : Number.NaN;
		if (!SITE_JURISDICTIONS.includes(site as SiteJurisdiction)) return null;
		if (!GEO_ALIGNMENTS.includes(alignment as GeoAlignment)) return null;
		if (!GEO_ACTIONS.includes(action as GeoAction)) return null;
		if (!Number.isFinite(n) || n < 0) return null;
		const key = `${site}:${alignment}:${action}`;
		if (seen.has(key)) return null;
		seen.add(key);
		cells.push({
			site_jurisdiction: site as SiteJurisdiction,
			alignment: alignment as GeoAlignment,
			action: action as GeoAction,
			n,
		});
	}
	return cells;
}

export function createGeoDomainAlignmentCalculator(deps: {
	prometheus?: { query: GeoDomainAlignmentReader };
	node: string;
	environment: string;
}): MetricCalculator {
	return {
		id: GEO_DOMAIN_ALIGNMENT_CALCULATOR_ID,
		unit: "requests",
		unitFor: (params) => GeoDomainAlignmentParamsSchema.parse(params).output,
		display: "volume",
		windowSeconds: (params) =>
			GeoDomainAlignmentParamsSchema.parse(params).window === "1d"
				? 86_400
				: 2_592_000,
		paramsSchema: GeoDomainAlignmentParamsSchema,
		budget: GEO_DOMAIN_ALIGNMENT_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = GeoDomainAlignmentParamsSchema.parse(params);
			const unit = p.output;
			const asOf = ctx.window.end;
			const base = [
				"source:prometheus",
				`series:${SERIES}`,
				`query:${GEO_DOMAIN_ALIGNMENT_CALCULATOR_ID}`,
				`output:${p.output}`,
				`window:${p.window}`,
				`min_requests:${p.min_requests}`,
			];
			const unavailable = (
				reason: NonNullable<MetricSample["reason"]>,
				refs: string[],
			): MetricSample => ({
				value: 0,
				unit,
				complete: false,
				reason,
				sourceWatermarks: [{ source: `prometheus.${SERIES}`, asOf }],
				evidenceRefs: [...base, ...refs],
			});

			if (!deps.prometheus) {
				return unavailable("source_failed", ["prometheus:not_configured"]);
			}
			const end = Date.parse(asOf);
			if (!Number.isFinite(end)) {
				return unavailable("incomplete_or_invalid_source", ["invalid_window"]);
			}

			const query = geoDomainAlignmentQuery(
				promMatchers(promScope({}), deps.node, deps.environment),
				p.window,
			);
			const reader = deps.prometheus.query;
			const result = await ctx.read((signal, budget) =>
				reader.queryInstant({
					query,
					time: new Date(end),
					signal,
					maxResponseBytes: Math.min(
						budget.maxResponseBytes,
						GEO_DOMAIN_ALIGNMENT_BUDGET.maxResponseBytes,
					),
				}),
			);

			const cells =
				result.resultType === "vector" ? readCells(result.result) : null;
			if (cells === null) {
				return unavailable("incomplete_or_invalid_source", ["invalid_vector"]);
			}
			if (cells.length === 0) {
				return unavailable("history_unavailable", ["series_absent"]);
			}

			const totalRequestsRaw = cells
				.filter((c) => c.alignment !== "internal_or_unknown")
				.reduce((s, c) => s + c.n, 0);
			const misalignedServedRaw = cells
				.filter((c) => c.alignment === "misaligned_served")
				.reduce((s, c) => s + c.n, 0);
			const misalignedBlockedRaw = cells
				.filter((c) => c.alignment === "misaligned_blocked")
				.reduce((s, c) => s + c.n, 0);

			const counts = [
				`total_requests:${Math.round(totalRequestsRaw)}`,
				`misaligned_served:${Math.ceil(misalignedServedRaw)}`,
				`misaligned_blocked:${Math.round(misalignedBlockedRaw)}`,
			];

			// Never mask a fractional misaligned_served hit behind zero_denominator on a <=0 target.
			if (p.output === "misaligned_served" && misalignedServedRaw > 0) {
				return {
					value: Math.ceil(misalignedServedRaw),
					unit,
					complete: true,
					sourceWatermarks: [{ source: `prometheus.${SERIES}`, asOf }],
					evidenceRefs: [...base, ...counts, "fractional_violation_guard"],
				};
			}

			if (totalRequestsRaw < p.min_requests) {
				return unavailable("zero_denominator", [
					...counts,
					"below_min_requests",
				]);
			}

			const value =
				p.output === "misaligned_served"
					? Math.ceil(misalignedServedRaw)
					: p.output === "misaligned_blocked"
						? Math.round(misalignedBlockedRaw)
						: Math.round(totalRequestsRaw);

			return {
				value,
				unit,
				complete: true,
				sourceWatermarks: [{ source: `prometheus.${SERIES}`, asOf }],
				evidenceRefs: [...base, ...counts],
			};
		},
	};
}
