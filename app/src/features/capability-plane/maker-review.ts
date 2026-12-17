// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Grant-backed maker review composition. Private evidence never comes from graph input. */
import {
	buildMakerReviewMessage,
	finishMakerReview,
	prepareMakerReview,
	sumMakerNetMicros,
} from "@cogni/poly-graphs";
import type { PolyAccountAlgorithmNetPnlResponse } from "@cogni/poly-node-contracts";
import { rankScore, toWorkItemId, type WorkItemsPort } from "@cogni/work-items";
import type { KnowledgeStorePort } from "@cogni-dao/knowledge-store";
import type { MetricService } from "@cogni-dao/metrics";

type Params = {
	billing_account_id: string;
	algorithm_id: string;
	days: number;
	output: string;
};
type Store = {
	claim(): Promise<{ token: string; state: unknown } | null>;
	save(token: string, state: unknown): Promise<void>;
	release(token: string): Promise<void>;
};
export type MakerReviewDeps = {
	metrics: MetricService | undefined;
	knowledge: KnowledgeStorePort | undefined;
	workItems: Pick<WorkItemsPort, "list" | "listSummaries">;
	store: Store;
	plannerDigest: string;
	parseParams(input: unknown): Params | null;
	invalidAggregate(a: PolyAccountAlgorithmNetPnlResponse): boolean;
	readAggregate(input: {
		billingAccountId: string;
		algorithmId: string;
		windowStart: string;
		windowEnd: string;
		includeMarkets: true;
	}): Promise<
		| { status: "ok"; aggregate: PolyAccountAlgorithmNetPnlResponse }
		| { status: "authority_unavailable" | "failed" | "timeout" }
	>;
};

export const MAKER_REVIEW_PURPOSE = "poly-maker-review-v2";
const preflightReasons = new Set([
	"maker_review_sources_unavailable",
	"maker_review_metric_unavailable",
	"maker_review_authority_or_data_unavailable",
	"maker_review_authority_unavailable",
	"maker_review_unreconciled",
	"maker_review_knowledge_unavailable",
	"maker_review_busy",
	"maker_review_pending_owner_mismatch",
]);

/** Expose only fixed reasons. A diagnostic receipt never makes a failed read successful. */
export function makerReviewFailure(error: unknown) {
	const reason =
		error instanceof Error && preflightReasons.has(error.message)
			? error.message
			: "maker_review_preflight_failed";
	return {
		reason,
		request: { ok: false, errorCode: "internal" },
		status: "error",
		receipt: JSON.stringify({
			schemaVersion: 2,
			verdict: "gap",
			reason,
			observationId: null,
			sandbox: "unavailable",
			triage: "unavailable",
		}),
	} as const;
}

/** Classify a receipt without exposing model output or private evidence to logs. */
export function makerReceiptDecision(receipt: string): {
	verdict: string;
	reason: string;
} {
	const reasons: Record<string, string> = {
		planner_digest_mismatch: "planner_digest_mismatch",
		"invalid evidence or prior state": "invalid_evidence_or_prior_state",
		"duplicate conditions": "duplicate_conditions",
		"prior settlement provenance unavailable":
			"prior_settlement_provenance_unavailable",
		"window start moved backwards": "window_start_moved_backwards",
		"settlement outside current window": "settlement_outside_current_window",
		"settlement disappeared before expiry":
			"settlement_disappeared_before_expiry",
		"settlement provenance updated": "settlement_provenance_updated",
		"no changed conditions or due predictions": "unchanged_evidence",
		"no comparable conditions with matching planner digest":
			"no_comparable_conditions",
	};
	try {
		const value: unknown = JSON.parse(receipt);
		if (!value || typeof value !== "object" || Array.isArray(value))
			throw new Error();
		const data = value as Record<string, unknown>;
		const report =
			data.report &&
			typeof data.report === "object" &&
			!Array.isArray(data.report)
				? (data.report as Record<string, unknown>)
				: undefined;
		const rawVerdict = report?.verdict ?? data.verdict;
		const verdict =
			rawVerdict === "no_change" ||
			rawVerdict === "gap" ||
			rawVerdict === "proposal"
				? rawVerdict
				: "unknown";
		const reason =
			typeof data.reason === "string" && Object.hasOwn(reasons, data.reason)
				? (reasons[data.reason] ?? "unknown")
				: report
					? "model_decision"
					: "unknown";
		return { verdict, reason };
	} catch {
		return { verdict: "unknown", reason: "invalid_receipt" };
	}
}

const MAX_RECEIPT_LENGTH = 32768;
function validReceipt(receipt: unknown): receipt is string {
	return (
		typeof receipt === "string" &&
		receipt.length > 0 &&
		receipt.length <= MAX_RECEIPT_LENGTH
	);
}
function serializeReceipt(value: unknown): string {
	const receipt = JSON.stringify(value);
	if (!validReceipt(receipt)) throw new Error("maker_review_invalid_pending");
	return receipt;
}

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

/** Fail closed when a governing section or the rank-one row has moved. */
export function selectMakerSources(
	contents: Record<string, string>,
): Record<string, string> {
	const section = (id: string, start: string, end: string, limit: number) => {
		const content = contents[id];
		if (content === undefined)
			throw new Error("maker_review_knowledge_unavailable");
		const from = content.indexOf(start);
		const to = from < 0 ? -1 : content.indexOf(end, from + start.length);
		if (from < 0 || to < 0 || to - from > limit)
			throw new Error("maker_review_knowledge_unavailable");
		return content.slice(from, to).trim();
	};
	const strategy = contents["poly-strategy-index"];
	const row = strategy?.split("\n").find((line) => /^\|\s*1\s*\|/.test(line));
	if (
		!row ||
		!/Two-sided sports market making/i.test(row) ||
		row.length > 10000
	)
		throw new Error("maker_review_knowledge_unavailable");
	const gate = section("market-making-roadmap", "### P3 —", "### P4 —", 4000);
	if (!gate.includes("P3.R2") || !gate.includes("Exit —"))
		throw new Error("maker_review_knowledge_unavailable");
	return {
		"poly-strategy-index": `${row.split("|").slice(0, 9).join("|")} | (remaining evidence cells omitted)`,
		"market-making-roadmap": gate,
		"quant-mm-research-canon": section(
			"quant-mm-research-canon",
			"## Empirical Polymarket microstructure",
			"## Classical LOB",
			6000,
		),
		"quant-proof-checklist": section(
			"quant-proof-checklist",
			"## Before the test",
			"## Sizing",
			6000,
		),
		"poly-capital-allocation": section(
			"poly-capital-allocation",
			"## The ladder",
			"## Authorized measurement scope",
			6000,
		),
	};
}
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
export async function beginMakerReview(
	deps: MakerReviewDeps,
	args: {
		accountId: string;
		userId: string;
		runId: string;
	},
) {
	if (!deps.metrics || !deps.knowledge)
		throw new Error("maker_review_sources_unavailable");
	const metrics = deps.metrics;
	const knowledge = deps.knowledge;
	const store = deps.store;
	const lease = await store.claim();
	if (!lease) throw new Error("maker_review_busy");
	try {
		const prior =
			lease.state &&
			typeof lease.state === "object" &&
			!Array.isArray(lease.state)
				? (lease.state as Record<string, unknown>)
				: null;
		if (prior?.pendingReceipt !== undefined) {
			const pending = prior.pendingReceipt;
			if (!pending || typeof pending !== "object" || Array.isArray(pending))
				throw new Error("maker_review_invalid_pending");
			const record = pending as Record<string, unknown>;
			if (record.userId !== args.userId)
				throw new Error("maker_review_pending_owner_mismatch");
			if (
				typeof record.runId !== "string" ||
				!record.runId ||
				!validReceipt(record.receipt)
			)
				throw new Error("maker_review_invalid_pending");
			return {
				kind: "replay",
				receipt: record.receipt,
				ack: async () => {
					const { pendingReceipt: _pending, ...rest } = prior;
					await store.save(lease.token, rest);
				},
				release: () => store.release(lease.token),
			} as const;
		}
		const view = await metrics.read("maker-net-pnl-7d");
		const obs = view.latestAttempt;
		const params = deps.parseParams(view.definition.spec.params);
		if (
			view.viewState !== "ok" ||
			!obs ||
			obs.status !== "ok" ||
			obs.value === null ||
			obs.unit !== "usdc" ||
			!params ||
			params.billing_account_id !== args.accountId ||
			params.algorithm_id !== "poly.market-maker.two-sided" ||
			params.days !== 7 ||
			params.output !== "net_pnl"
		)
			throw new Error("maker_review_metric_unavailable");
		const read = () =>
			deps.readAggregate({
				billingAccountId: args.accountId,
				algorithmId: params.algorithm_id,
				windowStart: obs.window.start,
				windowEnd: obs.window.end,
				includeMarkets: true,
			});
		const aggregate = await read();
		if (aggregate.status !== "ok" || deps.invalidAggregate(aggregate.aggregate))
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
			data.settled.net_pnl_usdc === null ||
			sumMakerNetMicros(markets.rows.map((r) => r.netUsdc)) !==
				sumMakerNetMicros([obs.value.toFixed(6)]) ||
			sumMakerNetMicros([data.settled.net_pnl_usdc.toFixed(6)]) !==
				sumMakerNetMicros([obs.value.toFixed(6)])
		)
			throw new Error("maker_review_unreconciled");
		if (deps.plannerDigest !== EXCERPT_DIGEST)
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
			plannerDigest: deps.plannerDigest,
			observationId: obs.id,
			windowStart: obs.window.start,
		});
		if (
			(review.kind === "skip" || review.kind === "gap") &&
			"state" in review &&
			review.state
		) {
			const receipt = serializeReceipt({
				schemaVersion: 2,
				runId: args.runId,
				verdict: review.kind === "gap" ? "gap" : "no_change",
				reason: review.reason,
				observationId: obs.id,
				queueFull: review.state.queueFull === true,
				predictionQueueFull: review.state.predictionQueueFull === true,
				sandbox: "unavailable",
				triage: "unavailable",
			});
			await store.save(lease.token, {
				...review.state,
				pendingReceipt: { runId: args.runId, userId: args.userId, receipt },
			});
			return {
				kind: "replay",
				receipt,
				ack: () => store.save(lease.token, review.state),
				release: () => store.release(lease.token),
			} as const;
		}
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
		const sources = selectMakerSources(
			Object.fromEntries(ids.map((id, i) => [id, entries[i]?.content ?? ""])),
		);
		sources["planner-source"] = PLANNER_EXCERPT;
		const work = await deps.workItems.listSummaries({
			text: "maker",
			statuses: [
				"needs_triage",
				"needs_research",
				"needs_design",
				"needs_design_review",
				"needs_implement",
				"needs_implementation_review",
				"needs_validation",
				"needs_merge",
				"needs_closeout",
				"blocked",
			],
			sortBy: "rankScore",
			sortDirection: "desc",
			limit: 20,
		});
		const top = work.items.slice(0, 5);
		const details = top.length
			? await deps.workItems.list({
					ids: top.map((i) => toWorkItemId(i.id)),
					limit: top.length,
				})
			: { items: [], nextCursor: undefined };
		const byId = new Map(
			details.items.map((item) => [item.id as string, item]),
		);
		const items: Array<Record<string, unknown>> = [];
		let incomplete =
			!!work.nextCursor ||
			work.pageInfo.hasMore ||
			!!details.nextCursor ||
			work.items.length > top.length ||
			details.items.length !== top.length ||
			byId.size !== details.items.length;
		for (const [index, i] of work.items.entries()) {
			const detail = index < top.length ? byId.get(i.id) : undefined;
			const aligned =
				detail &&
				detail.id === i.id &&
				detail.title === i.title &&
				detail.status === i.status;
			if (index < top.length && !aligned) incomplete = true;
			const item = {
				id: i.id,
				title: i.title.slice(0, 200),
				status: i.status,
				priority: i.priority,
				rankScore: rankScore(i.scores ?? undefined),
				summary: aligned ? detail.summary?.slice(0, 400) : undefined,
			};
			if (
				JSON.stringify({ items: [...items, item], incomplete: true }).length >
				5000
			) {
				incomplete = true;
				break;
			}
			items.push(item);
			if (
				i.title.length > 200 ||
				(aligned && (detail.summary?.length ?? 0) > 400)
			)
				incomplete = true;
		}
		sources["matching-work"] = JSON.stringify({ items, incomplete });
		const message = buildMakerReviewMessage(review, sources);
		return {
			kind: "review",
			message,
			observationId: obs.id,
			release: () => store.release(lease.token),
			finish: async (content: string) => {
				const result = finishMakerReview(review, content);
				const receipt = serializeReceipt({
					schemaVersion: 2,
					runId: args.runId,
					observationId: obs.id,
					report: result.report,
					queueFull: result.state.queueFull === true,
					predictionQueueFull: result.state.predictionQueueFull === true,
					sandbox: "unavailable",
					triage: "unavailable",
				});
				// save independently rechecks node-ai's account grant inside the transaction.
				const state = {
					...result.state,
					pendingReceipt: { runId: args.runId, userId: args.userId, receipt },
				};
				await store.save(lease.token, state);
				return {
					...result,
					receipt,
					ack: async () => {
						await store.save(lease.token, result.state);
					},
				};
			},
		} as const;
	} catch (error) {
		await store.release(lease.token);
		throw error;
	}
}
