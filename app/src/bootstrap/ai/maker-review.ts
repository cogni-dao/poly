// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Grant-backed maker review composition. Private evidence never comes from graph input. */
import {
	buildMakerReviewMessage,
	finishMakerReview,
	prepareMakerReview,
} from "@cogni/poly-graphs";
import { createNodeAiAlgorithmNetPnlReader } from "@/bootstrap/algorithm-net-pnl-node-ai-reader";
import {
	AlgorithmNetPnlParamsSchema,
	algorithmNetPnlRefusal,
} from "@/bootstrap/capabilities/algorithm-net-pnl-calculator";
import { getContainer, resolveAppDb } from "@/bootstrap/container";
import { MARKET_MAKER_PLANNER_DIGEST } from "@/features/algorithms/market-maker/runtime/planner-digest";
import { createMakerReviewStore } from "./maker-review-store";

export const MAKER_REVIEW_PURPOSE = "poly-maker-review-v2";
const EXCERPT_DIGEST = "46037dc0cb10916235b0bf6daabd09145b240b58";
const PLANNER_EXCERPT = `https://github.com/cogni-dao/poly/blob/614c2ba9e62171426b29d5e9bd9d7e6b9b6e02a3/app/src/features/algorithms/market-maker/planner/plan.ts#L1159-L1177
const unmatchedShares: readonly [number, number] = [
  Math.max(0, held[0].shares - held[1].shares),
  Math.max(0, held[1].shares - held[0].shares),
];
if (config.engineVersion === "v1") {
  return pricePairBidsV1(
    tokens,
    topA,
    topB,
    scale,
    held,
    unmatchedShares,
    config,
    nowMs,
  );
}
return pricePairBidsV0(topA, topB, scale, held, unmatchedShares, config);`;
export function isMakerReview(
	graphId: string,
	input: Record<string, unknown>,
	grantId: string | null,
): boolean {
	const meta = input._meta;
	return (
		graphId === "langgraph:poly-algorithm-evaluation" &&
		!!grantId &&
		!!meta &&
		typeof meta === "object" &&
		(meta as Record<string, unknown>).purpose === MAKER_REVIEW_PURPOSE &&
		(meta as Record<string, unknown>).version === 2
	);
}

/** Caller must already validate the execution grant and claim the delivery slot. */
export async function beginMakerReview(args: {
	accountId: string;
	userId: string;
	runId: string;
}) {
	const c = getContainer();
	if (!c.goalMetrics || !c.knowledgeStorePort)
		throw new Error("maker_review_sources_unavailable");
	const knowledge = c.knowledgeStorePort;
	const view = await c.goalMetrics.read("maker-net-pnl-7d");
	const obs = view.latestAttempt;
	const params = AlgorithmNetPnlParamsSchema.safeParse(
		view.definition.spec.params,
	);
	if (
		view.viewState !== "ok" ||
		!obs ||
		obs.status !== "ok" ||
		obs.value === null ||
		obs.unit !== "usdc" ||
		!params.success ||
		params.data.billing_account_id !== args.accountId ||
		params.data.algorithm_id !== "poly.market-maker.two-sided" ||
		params.data.days !== 7 ||
		params.data.output !== "net_pnl"
	)
		throw new Error("maker_review_metric_unavailable");
	const reader = createNodeAiAlgorithmNetPnlReader({
		db: resolveAppDb,
		log: c.log,
	});
	const read = () =>
		reader({
			billingAccountId: args.accountId,
			algorithmId: params.data.algorithm_id,
			windowStart: obs.window.start,
			windowEnd: obs.window.end,
			includeMarkets: true,
		});
	const aggregate = await read();
	if (
		aggregate.status !== "ok" ||
		algorithmNetPnlRefusal("net_pnl", aggregate.aggregate)
	)
		throw new Error("maker_review_authority_or_data_unavailable");
	const data = aggregate.aggregate;
	const markets = data.markets;
	const cohort = obs.evidenceRefs.find((ref) =>
		ref.startsWith("settled:markets="),
	);
	const counts = cohort?.match(/^settled:markets=(\d+),fills=(\d+),/);
	if (
		!markets ||
		markets.overflow ||
		!counts ||
		Number(counts[1]) !== data.settled.markets ||
		Number(counts[2]) !== data.settled.fills ||
		markets.rows.length !== data.settled.markets ||
		markets.rows.reduce((a, r) => a + r.fills, 0) !== data.settled.fills ||
		Math.round(markets.rows.reduce((a, r) => a + r.netUsdc, 0) * 1e6) !==
			Math.round(obs.value * 1e6) ||
		Math.round((data.settled.net_pnl_usdc ?? NaN) * 1e6) !==
			Math.round(obs.value * 1e6)
	)
		throw new Error("maker_review_unreconciled");
	const store = createMakerReviewStore({
		db: resolveAppDb,
		accountId: args.accountId,
		userId: args.userId,
		runId: args.runId,
	});
	const lease = await store.claim();
	if (!lease) throw new Error("maker_review_busy");
	try {
		if (MARKET_MAKER_PLANNER_DIGEST !== EXCERPT_DIGEST)
			return {
				kind: "gap",
				reason: "planner_digest_mismatch",
				observationId: obs.id,
				release: () => store.release(lease.token),
			} as const;
		const review = prepareMakerReview({
			rows: markets.rows,
			previous: lease.state,
			now: new Date().toISOString(),
			plannerDigest: MARKET_MAKER_PLANNER_DIGEST,
			observationId: obs.id,
		});
		if (review.kind !== "review")
			return {
				kind: review.kind,
				reason: review.reason,
				observationId: obs.id,
				release: () => store.release(lease.token),
			} as const;
		const ids = [
			"quant-mm-research-canon",
			"quant-proof-checklist",
			"poly-strategy-index",
			"market-making-roadmap",
			"poly-capital-allocation",
		];
		const entries = await Promise.all(
			ids.map((id) => knowledge.getKnowledge(id)),
		);
		if (entries.some((e) => !e?.content))
			throw new Error("maker_review_knowledge_unavailable");
		const sources: Record<string, string> = Object.fromEntries(
			ids.map((id, i) => {
				const content = entries[i]?.content ?? "";
				const match = /maker|market making|proof|risk/i.exec(content);
				return [
					id,
					content.slice(
						Math.max(0, (match?.index ?? 0) - 200),
						Math.max(0, (match?.index ?? 0) - 200) + 2000,
					),
				];
			}),
		);
		sources["planner-source"] = PLANNER_EXCERPT;
		const work = await c.workItemQuery.list({
			text: "market maker",
			limit: 20,
		});
		sources["matching-work"] = JSON.stringify({
			items: work.items.map((i) => ({
				id: i.id,
				title: i.title,
				status: i.status,
			})),
			incomplete: !!work.nextCursor,
		});
		const message = buildMakerReviewMessage(review, sources);
		return {
			kind: "review",
			message,
			observationId: obs.id,
			release: () => store.release(lease.token),
			finish: async (content: string) => {
				const result = finishMakerReview(review, content);
				// save independently rechecks node-ai's account grant inside the transaction.
				await store.save(lease.token, result.state);
				return result;
			},
		} as const;
	} catch (error) {
		await store.release(lease.token);
		throw error;
	}
}
