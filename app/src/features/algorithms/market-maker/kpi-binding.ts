// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Schema-validated KPI builder for binding `poly.algorithm-net-pnl@1`
 * to `goal-dao-profit` (`market-making-roadmap` P2).
 */

import { KnowledgeEntryIdSchema } from "@cogni/knowledge-store";
import {
	type KpiBinding,
	KpiBindingsSchema,
	StoredMetricSpecSchema,
} from "@cogni-dao/metrics/contracts";

type StoredMetricSpec = ReturnType<typeof StoredMetricSpecSchema.parse>;

export const DEFAULT_PROD_BILLING_ACCOUNT_ID =
	"2aa53f4c-65bd-40af-8b53-b41722e39d4f";
export const MAKER_ALGORITHM_FAMILY_ID = "poly.market-maker.two-sided";
export const DEFAULT_MAKER_NET_PNL_METRIC_ID = "maker-net-pnl-7d";
export const ALL_ALGORITHMS_FAMILY_ID = "all";
export const DEFAULT_PORTFOLIO_NET_PNL_METRIC_ID = "portfolio-net-pnl-7d";

export interface ExistingKnowledgeGoal {
	readonly id: string;
	readonly domain: string;
	readonly title: string;
	readonly content: string;
	readonly useWhen?: string | null;
	readonly entryType?: string | null;
	readonly tags?: readonly string[] | null;
	readonly entityId?: string | null;
	readonly evaluateAt?: string | null;
	readonly resolutionStrategy?: string | null;
	readonly kpiBindings?: unknown;
}

export function resolveNetPnlMetricId(billingAccountId: string): string {
	const raw =
		billingAccountId === DEFAULT_PROD_BILLING_ACCOUNT_ID
			? DEFAULT_MAKER_NET_PNL_METRIC_ID
			: `maker-pnl-${
					billingAccountId
						.toLowerCase()
						.replace(/[^a-z0-9]/g, "")
						.slice(0, 8) || "acct"
				}`;
	return KnowledgeEntryIdSchema.parse(raw);
}

/** 4-segment canonical KPI id matching `KnowledgeEntryIdSchema` (task.1791071429). */
export function resolvePortfolioNetPnlMetricId(
	billingAccountId: string,
): string {
	const raw =
		billingAccountId === DEFAULT_PROD_BILLING_ACCOUNT_ID
			? DEFAULT_PORTFOLIO_NET_PNL_METRIC_ID
			: `portfolio-pnl-${
					billingAccountId
						.toLowerCase()
						.replace(/[^a-z0-9]/g, "")
						.slice(0, 8) || "acct"
				}`;
	return KnowledgeEntryIdSchema.parse(raw);
}

/** Additive multi-family live portfolio 7d net P&L KPI payload (preserves maker-net-pnl-7d). */
export function buildPortfolioNetPnlKpiPayload(billingAccountId: string): {
	readonly metricId: string;
	readonly metricSpec: StoredMetricSpec;
	readonly kpiBinding: KpiBinding;
	readonly metricEntry: {
		readonly id: string;
		readonly domain: string;
		readonly title: string;
		readonly content: string;
		readonly useWhen: string;
		readonly entryType: "metric";
		readonly tags: readonly string[];
		readonly metricSpec: StoredMetricSpec;
	};
} {
	const metricId = resolvePortfolioNetPnlMetricId(billingAccountId);
	const isProdFlagship = billingAccountId === DEFAULT_PROD_BILLING_ACCOUNT_ID;
	const summary = isProdFlagship
		? "Seven-day realized live net P&L after fees across all attributed algorithm families."
		: `Seven-day realized live portfolio net P&L after fees for account ${billingAccountId.slice(0, 8)}.`;

	const parsedSpec = StoredMetricSpecSchema.parse({
		calculatorId: "poly.algorithm-net-pnl@1",
		params: {
			algorithm_id: ALL_ALGORITHMS_FAMILY_ID,
			billing_account_id: billingAccountId,
			mode: "live",
			days: 7,
			output: "net_pnl",
		},
		cadenceSeconds: 3600,
		maxAgeSeconds: 7200,
		band: {
			comparator: "gte",
			target: { value: 0, unit: "usdc" },
			breach: "failing",
		},
		brief: {
			summary,
			justification:
				"Measures goal-dao-profit across market maker, rewards, weather lock, and future live families.",
		},
	});
	const kpiBinding = KpiBindingsSchema.parse([
		{
			metricId,
			comparator: "gte",
			target: { value: 0, unit: "usdc" },
		},
	])[0] as KpiBinding;

	return {
		metricId,
		metricSpec: parsedSpec,
		kpiBinding,
		metricEntry: {
			id: metricId,
			domain: "strategy",
			title: isProdFlagship
				? "Portfolio live 7d net P&L"
				: `Portfolio live 7d net P&L (${billingAccountId.slice(0, 8)})`,
			content: `Numerator: settlement + sell proceeds minus buy cost and fees (\`usdc\`) summed across all non-null \`algorithm_id\` live ledger rows on billing account \`${billingAccountId}\` via \`poly.algorithm-net-pnl@1\` (\`algorithm_id="all"\`, \`mode="live"\`, [independent-paper-pnl-design](https://poly.cognidao.org/knowledge/independent-paper-pnl-design)). Denominator: none; unit \`usdc\`. Window: half-open \`[T - 7d, T)\` keyed by \`resolved_at\`. Exclusions: paper rows, legacy rows with \`algorithm_id IS NULL\`, unrealized open marks, Liquidity Rewards (\`poly-rewards-usdc-7d\`), and \`MAKER_REBATE\` (\`bug.5232\`). Source: \`poly_copy_trade_fills\` and \`poly_market_outcomes\`.`,
			useWhen:
				"Checking goal-dao-profit 7-day realized live net P&L across all algorithm families alongside maker-net-pnl-7d.",
			entryType: "metric",
			tags: ["portfolio", "kpi", "pnl"],
			metricSpec: parsedSpec,
		},
	};
}

export function mergeGoalKpiBindings(
	existingRaw: unknown,
	nextBinding: KpiBinding,
): KpiBinding[] {
	const existing =
		existingRaw === undefined || existingRaw === null
			? []
			: KpiBindingsSchema.parse(existingRaw);
	const filtered = existing.filter((b) => b.metricId !== nextBinding.metricId);
	return KpiBindingsSchema.parse([...filtered, nextBinding]);
}

export function buildMakerNetPnlKpiPayload(billingAccountId: string): {
	readonly metricId: string;
	readonly metricSpec: StoredMetricSpec;
	readonly kpiBinding: KpiBinding;
	readonly metricEntry: {
		readonly id: string;
		readonly domain: string;
		readonly title: string;
		readonly content: string;
		readonly useWhen: string;
		readonly entryType: "metric";
		readonly tags: readonly string[];
		readonly metricSpec: StoredMetricSpec;
	};
} {
	const metricId = resolveNetPnlMetricId(billingAccountId);
	const isProdFlagship = billingAccountId === DEFAULT_PROD_BILLING_ACCOUNT_ID;
	const summary = isProdFlagship
		? "Seven-day realized net P&L after fees for the production two-sided market maker."
		: `Seven-day realized net P&L after fees for market maker account ${billingAccountId.slice(0, 8)}.`;

	const parsedSpec = StoredMetricSpecSchema.parse({
		calculatorId: "poly.algorithm-net-pnl@1",
		params: {
			algorithm_id: MAKER_ALGORITHM_FAMILY_ID,
			billing_account_id: billingAccountId,
			days: 7,
			output: "net_pnl",
		},
		cadenceSeconds: 3600,
		maxAgeSeconds: 7200,
		band: {
			comparator: "gte",
			target: { value: 0, unit: "usdc" },
			breach: "failing",
		},
		brief: {
			summary,
			justification:
				"Directly measures goal-dao-profit from settled order-ledger fills, payouts, and maker fees.",
		},
	});
	const kpiBinding = KpiBindingsSchema.parse([
		{
			metricId,
			comparator: "gte",
			target: { value: 0, unit: "usdc" },
		},
	])[0] as KpiBinding;

	return {
		metricId,
		metricSpec: parsedSpec,
		kpiBinding,
		metricEntry: {
			id: metricId,
			domain: "strategy",
			title: isProdFlagship
				? "Market maker 7d net P&L"
				: `Market maker 7d net P&L (${billingAccountId.slice(0, 8)})`,
			content: `Realized 7-day net P&L after fees (\`usdc\`) for \`${MAKER_ALGORITHM_FAMILY_ID}\` on billing account \`${billingAccountId}\` (\`poly.algorithm-net-pnl@1\`), computed over settled ledger cohorts and saved payouts.`,
			useWhen:
				"Checking goal-dao-profit KPI performance or evaluating market maker P2-P4 promotion gates.",
			entryType: "metric",
			tags: ["market-making", "kpi", "pnl"],
			metricSpec: parsedSpec,
		},
	};
}

/** Build a clean `KnowledgeEntryInput`-compatible update preserving optional non-null goal metadata. */
export function buildGoalDaoProfitUpdateEntry(
	goal: ExistingKnowledgeGoal,
	nextBinding: KpiBinding,
) {
	const mergedBindings = mergeGoalKpiBindings(goal.kpiBindings, nextBinding);
	return {
		id: goal.id,
		domain: goal.domain,
		title: goal.title,
		content: goal.content,
		...(typeof goal.useWhen === "string" && goal.useWhen.length > 0
			? { useWhen: goal.useWhen }
			: {}),
		...(typeof goal.entryType === "string" && goal.entryType.length > 0
			? { entryType: goal.entryType }
			: {}),
		...(Array.isArray(goal.tags) && goal.tags.length > 0
			? { tags: goal.tags }
			: {}),
		...(typeof goal.entityId === "string" && goal.entityId.length > 0
			? { entityId: goal.entityId }
			: {}),
		...(typeof goal.evaluateAt === "string" && goal.evaluateAt.length > 0
			? { evaluateAt: goal.evaluateAt }
			: {}),
		...(typeof goal.resolutionStrategy === "string" &&
		goal.resolutionStrategy.length > 0
			? { resolutionStrategy: goal.resolutionStrategy }
			: {}),
		kpiBindings: mergedBindings,
	};
}
