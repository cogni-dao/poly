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
