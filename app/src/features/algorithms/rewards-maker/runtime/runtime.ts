// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker/runtime/runtime`
 * Purpose: Runtime decision composer for `poly.rewards-maker` v0. Reads cached
 *   market facts and off-drain account exposure, evaluates strictly through
 *   `ALGORITHM_DEFINITIONS["poly.rewards-maker"]`, and emits venue-blind
 *   `QuoteDecision` objects for `startQuoteSession`.
 * Scope: Runtime composition over injected ports. Zero cross-family imports,
 *   zero raw planner imports (`REGISTRY_IS_THE_ONLY_PLANNER_SEAM`).
 * Links: https://poly.cognidao.org/knowledge/rewards-maker-design,
 *   work/items/task.1791071339
 * @public
 */

import type { StreamingFeatureSnapshot } from "@/features/market-features";
import type {
	MarketExposureRow,
	QuoteDecision,
	QuoteDecisionInput,
	QuoteFrameInput,
	QuoteOrderIntent,
} from "@/features/trading";
import { withSessionFills } from "@/features/trading/quote-session";
import {
	ALGORITHM_DEFINITIONS,
	buildLineage,
	decideValidated,
	deriveAssignmentIds,
	deriveInputSnapshot,
	hashCanonical,
	invalidInputDecision,
	splitValidatedInput,
} from "../../registry";
import type {
	RewardsMakerBookTop,
	RewardsMakerConfig,
	RewardsMakerHolding,
	RewardsMakerInput,
	RewardsMakerOpenOrder,
	RewardsMakerWeatherFloor,
} from "../planner/plan";
import { REWARDS_MAKER_PLANNER_DIGEST } from "./planner-digest";

const DEFINITION = ALGORITHM_DEFINITIONS["poly.rewards-maker"];

export const REWARDS_MAKER_RUNTIME_ALGORITHM_ID = "poly.rewards-maker" as const;

export { REWARDS_MAKER_PLANNER_DIGEST };

export interface RewardsMakerMarketFacts {
	readonly conditionId: string;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly acceptingOrders: boolean | null;
	readonly minOrderUsdc: number | null;
	readonly rewardsMaxSpreadCents: number;
	readonly rewardsMinSizeShares: number;
	readonly weatherFloor: RewardsMakerWeatherFloor | null;
	readonly yesBook: RewardsMakerBookTop | null;
	readonly noBook: RewardsMakerBookTop | null;
	readonly endDateMs: number | null;
	readonly bookObservedAtMs: number | null;
	readonly metadataObservedAtMs: number | null;
	readonly weatherObservedAtMs: number | null;
	readonly yesFeatures?: StreamingFeatureSnapshot | null | undefined;
	readonly noFeatures?: StreamingFeatureSnapshot | null | undefined;
}

export interface RewardsMakerRewardParamsUpdate {
	readonly rewardsMaxSpreadCents: number;
	readonly rewardsMinSizeShares: number;
	readonly endDateMs: number | null;
}

export interface RewardsMakerFactsFeed {
	current(): RewardsMakerMarketFacts | null;
	subscribe(onChange: (observedAtMs: number) => void): () => void;
	updateRewardParams?(update: RewardsMakerRewardParamsUpdate): void;
	stop(): void;
}

export interface RewardsMakerAssignment {
	readonly assignmentId: string;
	readonly billingAccountId: string;
	readonly createdByUserId: string;
	readonly conditionId: string;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly config: RewardsMakerConfig;
}

export interface RewardsMakerRuntimeDeps {
	readonly assignment: RewardsMakerAssignment;
	readonly targetId: string;
	readonly implementationRevision: string;
	readonly plannerDigest?: string;
	readonly facts: RewardsMakerFactsFeed;
	readonly readMarketExposure: () => Promise<readonly MarketExposureRow[]>;
	readonly onDecisionReason?: (
		reason: string,
		diagnostics?: Readonly<Record<string, unknown>>,
	) => void;
	readonly now?: () => number;
}

export interface RewardsMakerRuntime {
	refreshAccount(): Promise<void>;
	decide(input: QuoteDecisionInput): Promise<QuoteDecision>;
	frameCancels(input: QuoteFrameInput): QuoteDecision | null;
}

function buildBlockedDecision(args: {
	readonly ids: ReturnType<typeof deriveAssignmentIds>;
	readonly assignmentId: string;
	readonly correlationId: string;
	readonly reason: string;
	readonly detail: string;
	readonly ownOrders: QuoteDecisionInput["ownOrders"];
	readonly plannerDigest: string;
	readonly rawInput: unknown;
}): QuoteDecision {
	const cancellations = args.ownOrders
		.slice()
		.sort((a, b) =>
			a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0,
		)
		.map((order) => ({
			orderId: order.orderId,
			tokenId: order.tokenId,
			reason: args.reason,
		}));
	const signature = hashCanonical({
		version: args.ids.algorithmVersionId,
		status: "blocked",
		reason: args.reason,
		detail: args.detail,
		orders: [],
		cancellations: cancellations.map(({ orderId, reason }) => ({
			orderId,
			reason,
		})),
	});
	return {
		status: "blocked",
		reason: args.reason,
		quoting: false,
		signature,
		correlation_id: args.correlationId,
		orders: [],
		cancellations,
		detail: args.detail,
		plannerDigest: args.plannerDigest,
		record: {
			status: "blocked",
			reason: args.reason,
			detail: args.detail,
			planner_digest: args.plannerDigest,
			orders: [],
			cancellations,
		},
		carry() {
			const parsed = DEFINITION.parseInput(args.rawInput);
			const split = splitValidatedInput(DEFINITION, parsed);
			const { inputSnapshot, runFacts } = deriveInputSnapshot(
				DEFINITION,
				parsed,
				split,
			);
			const lineage = buildLineage({
				definition: DEFINITION,
				ids: args.ids,
				inputSnapshot,
				assignmentId: args.assignmentId,
				correlationId: args.correlationId,
			});
			return { lineage, inputSnapshot, runFacts };
		},
	};
}

export function createRewardsMakerRuntime(
	deps: RewardsMakerRuntimeDeps,
): RewardsMakerRuntime {
	const now = deps.now ?? Date.now;
	const plannerDigest = deps.plannerDigest ?? REWARDS_MAKER_PLANNER_DIGEST;
	const ids = deriveAssignmentIds({
		definition: DEFINITION,
		config: deps.assignment.config,
		implementationRevision: deps.implementationRevision,
	});

	let cachedExposure: readonly MarketExposureRow[] = [];
	let exposureReadStartedAtMs: number | null = null;
	let exposureObservedAtMs: number | null = null;
	let inFlightRefresh: Promise<void> | null = null;

	async function refreshAccount(): Promise<void> {
		if (inFlightRefresh) return inFlightRefresh;
		const startedAtMs = now();
		inFlightRefresh = (async () => {
			try {
				const rows = await deps.readMarketExposure();
				cachedExposure = rows;
				exposureReadStartedAtMs = startedAtMs;
				exposureObservedAtMs = now();
			} finally {
				inFlightRefresh = null;
			}
		})();
		return inFlightRefresh;
	}

	function evaluate(
		input: QuoteDecisionInput,
		emitReason: boolean,
	): QuoteDecision {
		const facts = deps.facts.current();
		if (!facts) {
			return buildBlockedDecision({
				ids,
				assignmentId: deps.assignment.assignmentId,
				correlationId: input.correlationId,
				reason: "stale_facts",
				detail: "facts_unavailable",
				ownOrders: input.ownOrders,
				plannerDigest,
				rawInput: null,
			});
		}

		const overlaid = withSessionFills(
			cachedExposure,
			input.ownFills ?? [],
			deps.targetId,
			exposureReadStartedAtMs ?? 0,
		);
		const holdings: RewardsMakerHolding[] = [];
		for (const row of overlaid) {
			if (row.target_id !== deps.targetId || row.token_id === null) continue;
			if (row.executed_shares > 0 || row.executed_usdc > 0) {
				holdings.push({
					tokenId: row.token_id,
					shares: row.executed_shares,
					costUsdc: row.executed_usdc,
				});
			}
		}

		const openOrders: RewardsMakerOpenOrder[] = input.ownOrders.map(
			(order) => ({
				orderId: order.orderId,
				tokenId: order.tokenId,
				side: "BUY",
				price: order.limitPrice,
				shares: order.shares,
				placedAtMs: order.placedAtMs,
			}),
		);

		const rawInput: RewardsMakerInput & {
			readonly yesFeatures?: StreamingFeatureSnapshot | null | undefined;
			readonly noFeatures?: StreamingFeatureSnapshot | null | undefined;
		} = {
			conditionId: facts.conditionId,
			yesTokenId: facts.yesTokenId,
			noTokenId: facts.noTokenId,
			tickSize: facts.tickSize ?? 0,
			acceptingOrders: facts.acceptingOrders === true,
			minOrderUsdc: facts.minOrderUsdc,
			rewardsMaxSpreadCents: facts.rewardsMaxSpreadCents,
			rewardsMinSizeShares: facts.rewardsMinSizeShares,
			weatherFloor: facts.weatherFloor,
			yesBook: facts.yesBook,
			noBook: facts.noBook,
			holdings,
			openOrders,
			nowMs: input.nowMs,
			endDateMs: facts.endDateMs,
			bookObservedAtMs: facts.bookObservedAtMs,
			metadataObservedAtMs: facts.metadataObservedAtMs,
			accountObservedAtMs: exposureObservedAtMs,
			weatherObservedAtMs: facts.weatherObservedAtMs,
			...(deps.assignment.config.regimeFreezeEnabled === true
				? {
						...(facts.yesFeatures !== undefined
							? { yesFeatures: facts.yesFeatures }
							: {}),
						...(facts.noFeatures !== undefined
							? { noFeatures: facts.noFeatures }
							: {}),
					}
				: {}),
		};

		if (!ids.revisionValid || !ids.parsedConfig.success) {
			return buildBlockedDecision({
				ids,
				assignmentId: deps.assignment.assignmentId,
				correlationId: input.correlationId,
				reason: "invalid_input",
				detail: !ids.revisionValid ? "invalid_revision" : "invalid_config",
				ownOrders: input.ownOrders,
				plannerDigest,
				rawInput,
			});
		}

		const parsedInput = DEFINITION.parseInput(rawInput);
		if (!parsedInput.success) {
			const invalid = invalidInputDecision();
			return buildBlockedDecision({
				ids,
				assignmentId: deps.assignment.assignmentId,
				correlationId: input.correlationId,
				reason: invalid.reason,
				detail:
					facts.tickSize === null
						? "metadata_unavailable"
						: facts.acceptingOrders === null
							? "accepting_orders_unavailable"
							: "input_validation_failed",
				ownOrders: input.ownOrders,
				plannerDigest,
				rawInput,
			});
		}

		const split = splitValidatedInput(DEFINITION, parsedInput);
		const decision = decideValidated({
			definition: DEFINITION,
			input: parsedInput.data,
			split,
			config: ids.parsedConfig.data,
		});
		if (emitReason && deps.onDecisionReason) {
			try {
				deps.onDecisionReason(decision.reason, decision.diagnostics);
			} catch {
				// Observer errors must never disturb quoting decisions.
			}
		}

		const orders: QuoteOrderIntent[] = decision.orders.map((order) => ({
			tokenId: order.token_id,
			level: 0,
			outcome: order.outcome ?? "YES",
			limitPrice: order.limit_price,
			shares: order.shares ?? 0,
			sizeUsdc: order.size_usdc,
		}));
		const openById = new Map(openOrders.map((o) => [o.orderId, o.tokenId]));
		const cancellations = decision.cancellations.map((c) => ({
			orderId: c.order_id,
			tokenId: c.token_id ?? openById.get(c.order_id) ?? "",
			reason: c.reason,
		}));
		const spreadCents =
			facts.yesBook &&
			Number.isFinite(facts.yesBook.bestBid) &&
			Number.isFinite(facts.yesBook.bestAsk)
				? Math.round((facts.yesBook.bestAsk - facts.yesBook.bestBid) * 10_000) /
					100
				: null;
		const signature = hashCanonical({
			version: ids.algorithmVersionId,
			status: decision.status,
			reason: decision.reason,
			orders: orders.map(({ tokenId, limitPrice, shares }) => ({
				tokenId,
				limitPrice,
				shares,
			})),
			cancellations: cancellations.map(({ orderId, reason }) => ({
				orderId,
				reason,
			})),
		});

		return {
			status: decision.status,
			reason: decision.reason,
			quoting: decision.status === "ready" || decision.reason === "quote_hold",
			signature,
			correlation_id: input.correlationId,
			orders,
			cancellations,
			spreadCents,
			detail: decision.reason,
			plannerDigest,
			record: {
				status: decision.status,
				reason: decision.reason,
				planner_digest: plannerDigest,
				diagnostics: decision.diagnostics,
				orders: decision.orders,
				cancellations: decision.cancellations,
			},
			carry() {
				const { inputSnapshot, runFacts } = deriveInputSnapshot(
					DEFINITION,
					parsedInput,
					split,
				);
				const lineage = buildLineage({
					definition: DEFINITION,
					ids,
					inputSnapshot,
					assignmentId: deps.assignment.assignmentId,
					correlationId: input.correlationId,
				});
				return { lineage, inputSnapshot, runFacts };
			},
		};
	}

	return {
		refreshAccount,
		decide: (input) => Promise.resolve(evaluate(input, true)),
		frameCancels(input) {
			if (input.ownOrders.length === 0 || exposureObservedAtMs === null) {
				return null;
			}
			const decision = evaluate(input, false);
			return decision.cancellations.length > 0 || decision.status === "blocked"
				? decision
				: null;
		},
	};
}
