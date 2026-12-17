// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Compose the grant-backed maker review with app-role persistence and readers. */
import { createMakerReviewPersistence } from "@/adapters/server/maker-review/postgres";
import { createNodeAiAlgorithmNetPnlReader } from "@/bootstrap/algorithm-net-pnl-node-ai-reader";
import {
	AlgorithmNetPnlParamsSchema,
	algorithmNetPnlRefusal,
} from "@/bootstrap/capabilities/algorithm-net-pnl-calculator";
import { NODE_AI_PRINCIPAL_ID } from "@/bootstrap/capabilities/market-delta-node-ai-reader";
import { getContainer, resolveAppDb } from "@/bootstrap/container";
import { MARKET_MAKER_PLANNER_DIGEST } from "@/features/algorithms/market-maker/runtime/planner-digest";
import type { MakerReviewDeps } from "@/features/capability-plane/maker-review";
import { createMakerReviewStore } from "@/features/capability-plane/maker-review-store";
import type { RequestContext } from "@/shared/observability";

export function resolveMakerReviewDeps(
	args: {
		accountId: string;
		userId: string;
		runId: string;
	},
	ctx: RequestContext,
): MakerReviewDeps {
	const c = getContainer();
	const persistence = createMakerReviewPersistence({
		db: resolveAppDb,
		...args,
		principalId: NODE_AI_PRINCIPAL_ID,
	});
	return {
		metrics: c.goalMetrics,
		knowledge: c.knowledgeStorePort,
		workItems: c.doltgresWorkItems,
		store: createMakerReviewStore({
			persistence,
			accountId: args.accountId,
			principalId: NODE_AI_PRINCIPAL_ID,
		}),
		plannerDigest: MARKET_MAKER_PLANNER_DIGEST,
		parseParams: (input) => {
			const result = AlgorithmNetPnlParamsSchema.safeParse(input);
			return result.success ? result.data : null;
		},
		invalidAggregate: (a) => algorithmNetPnlRefusal("net_pnl", a) !== null,
		readAggregate: createNodeAiAlgorithmNetPnlReader({
			db: resolveAppDb,
			log: ctx.log.child({ runId: args.runId }),
			ctx,
		}),
	};
}
