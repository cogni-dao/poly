// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/macro-parity/runtime/runtime`
 * Purpose: Runtime decision composer for `poly.macro-parity`. Evaluates
 *   strictly through `ALGORITHM_DEFINITIONS["poly.macro-parity"]`, routes
 *   passive `maker_only` BUY entries (`macro_parity_maker`) and native SELL
 *   exits (`macro_parity_exit`) onto `QuoteDecision.orders`, isolates
 *   `diagnostic_cross` behind explicit injected `allowDiagnosticCross` (routing
 *   to `QuoteDecision.takes` so `lightLegTakeIntent` is the single allowlisted
 *   taker site emitting `placement: "market_fok"` + `light_leg_take: true`),
 *   tracks immutable `firstEntryFilledAtMs` from persisted `MIN` BUY fill
 *   timestamp, threads guard-computed `slotCapacityUsd`, and deduplicates
 *   matching non-stale resting orders.
 * Scope: Runtime composition over injected ports. Zero cross-family imports,
 *   zero raw planner imports (`REGISTRY_IS_THE_ONLY_PLANNER_SEAM`), zero
 *   environment/venue comparisons (`NO_ENV_FORK`).
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5078, work/items/subtask.5026
 * @public
 */

import type {
	MarketExposureRow,
	QuoteDecision,
	QuoteDecisionInput,
	QuoteFrameInput,
	QuoteOrderIntent,
} from "@/features/trading";
import {
	type QuoteTakeIntent,
	withSessionFills,
} from "@/features/trading/quote-session";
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
import { MacroParityInputSchema } from "../definition";
import type {
	MacroParityBookTop,
	MacroParityConfig,
	MacroParityFeeDescriptor,
	MacroParityInput,
	MacroParityOpenOrder,
	MacroParityReferenceCurve,
	MacroParitySeriesTicker,
} from "../planner/plan";
import type { MacroSurvivalBracketSpec } from "../planner/survival-pav";
import { MACRO_PARITY_PLANNER_DIGEST } from "./planner-digest";

const DEFINITION = ALGORITHM_DEFINITIONS["poly.macro-parity"];
const EPS = 1e-9;

export const MACRO_PARITY_RUNTIME_ALGORITHM_ID = "poly.macro-parity" as const;

export { MACRO_PARITY_PLANNER_DIGEST };

export interface MacroParityMarketFacts {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly bracketLabel: string;
	readonly seriesTicker: MacroParitySeriesTicker;
	readonly bracket: MacroSurvivalBracketSpec;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly polyCloseUtcMs: number;
	readonly kalshiCloseUtcMs: number;
	readonly referenceCurve: MacroParityReferenceCurve | null;
	readonly feeDescriptor: MacroParityFeeDescriptor | null;
	readonly acceptingOrders: boolean | null;
	readonly umaDisputed: boolean | null;
	readonly pendingReview: boolean | null;
	readonly yesBook: MacroParityBookTop | null;
	readonly noBook: MacroParityBookTop | null;
	readonly yesBookObservedAtMs: number | null;
	readonly noBookObservedAtMs: number | null;
	readonly yesBookUnavailableReason?: string | null | undefined;
	readonly noBookUnavailableReason?: string | null | undefined;
}

export interface MacroParityFactsFeed {
	current(): MacroParityMarketFacts | null;
	subscribe(onChange: (observedAtMs: number) => void): () => void;
	stop(): void;
}

export interface MacroParityAssignment {
	readonly assignmentId: string;
	readonly billingAccountId: string;
	readonly createdByUserId: string;
	readonly conditionId: string;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly config: MacroParityConfig;
}

export interface MacroParityRuntimeDeps {
	readonly assignment: MacroParityAssignment;
	readonly targetId: string;
	readonly implementationRevision: string;
	readonly plannerDigest?: string;
	/**
	 * Explicitly injected from composition root (`container.ts`). Must be `true`
	 * ONLY in non-production paper venues; defaults fail-closed to `false`.
	 */
	readonly allowDiagnosticCross?: boolean;
	readonly facts: MacroParityFactsFeed;
	readonly readMarketExposure: () => Promise<readonly MarketExposureRow[]>;
	readonly readFirstEntryFilledAtMs?: (args: {
		readonly tokenId: string;
	}) => Promise<
		| number
		| {
				readonly tsMs: number;
				readonly source: "trade_match" | "order_observed";
		  }
		| null
	>;
	readonly slotCapacityUsd: () => number | null;
	readonly onDecisionReason?: (
		reason: string,
		diagnostics?: Readonly<Record<string, unknown>>,
	) => void;
	readonly now?: () => number;
}

export interface MacroParityRuntime {
	refreshAccount(): Promise<void>;
	decide(input: QuoteDecisionInput): Promise<QuoteDecision>;
	frameCancels(input: QuoteFrameInput): QuoteDecision | null;
}

function formatParseInputFailureDetail(
	rawInput: MacroParityInput,
	facts: MacroParityMarketFacts,
): string {
	if (facts.tickSize === null || facts.minOrderShares === null) {
		return "metadata_unavailable";
	}
	if (facts.acceptingOrders === null) {
		return "accepting_orders_unavailable";
	}
	const res = MacroParityInputSchema.safeParse(rawInput);
	const issue = !res.success ? res.error.issues[0] : undefined;
	if (issue) {
		const path = issue.path.map(String).join(".") || "root";
		return `input_validation_failed:${path}:${issue.code}`;
	}
	return "input_validation_failed";
}

function formatDecisionDetail(decision: {
	readonly reason: string;
	readonly diagnostics?: Readonly<Record<string, unknown>>;
}): string {
	const rawDetail =
		typeof decision.diagnostics?.detail === "string" &&
		decision.diagnostics.detail.trim().length > 0
			? decision.diagnostics.detail.trim()
			: null;
	return rawDetail ?? decision.reason;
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
		takes: [],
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
			takes: [],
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

function recordEarlierTimestamp(
	map: Map<string, number>,
	tokenId: string,
	candidateMs: number | null | undefined,
): void {
	if (typeof candidateMs !== "number" || !Number.isFinite(candidateMs)) return;
	const existing = map.get(tokenId);
	if (existing === undefined || candidateMs < existing) {
		map.set(tokenId, candidateMs);
	}
}

export function createMacroParityRuntime(
	deps: MacroParityRuntimeDeps,
): MacroParityRuntime {
	const now = deps.now ?? Date.now;
	const plannerDigest = deps.plannerDigest ?? MACRO_PARITY_PLANNER_DIGEST;
	const allowDiagnosticCross = deps.allowDiagnosticCross === true;
	const ids = deriveAssignmentIds({
		definition: DEFINITION,
		config: deps.assignment.config,
		implementationRevision: deps.implementationRevision,
	});

	let cachedExposure: readonly MarketExposureRow[] = [];
	let exposureReadStartedAtMs: number | null = null;
	let exposureObservedAtMs: number | null = null;
	let inFlightRefresh: Promise<void> | null = null;
	const firstEntryFilledAtMsByToken = new Map<string, number>();

	async function syncFirstEntryTimestamp(
		rows: readonly MarketExposureRow[],
	): Promise<void> {
		if (!deps.readFirstEntryFilledAtMs) return;
		const heldTokenIds = new Set<string>();
		for (const row of rows) {
			if (row.target_id !== deps.targetId) continue;
			if (row.token_id && row.executed_shares > 0) {
				heldTokenIds.add(row.token_id);
			}
		}
		for (const tokenId of heldTokenIds) {
			try {
				const raw = await deps.readFirstEntryFilledAtMs({ tokenId });
				if (raw === null) continue;
				if (typeof raw === "number") {
					recordEarlierTimestamp(firstEntryFilledAtMsByToken, tokenId, raw);
				} else if (raw.source === "trade_match") {
					recordEarlierTimestamp(
						firstEntryFilledAtMsByToken,
						tokenId,
						raw.tsMs,
					);
				} else if (!firstEntryFilledAtMsByToken.has(tokenId)) {
					recordEarlierTimestamp(
						firstEntryFilledAtMsByToken,
						tokenId,
						raw.tsMs,
					);
				}
			} catch {
				// Fail closed if DB timestamp cannot be read and no earlier timestamp is cached.
			}
		}
	}

	async function refreshAccount(): Promise<void> {
		if (inFlightRefresh) return inFlightRefresh;
		const startedAtMs = now();
		inFlightRefresh = (async () => {
			try {
				const rows = await deps.readMarketExposure();
				cachedExposure = rows;
				exposureReadStartedAtMs = startedAtMs;
				exposureObservedAtMs = now();
				await syncFirstEntryTimestamp(rows);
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
				reason: "reference_feed_missing",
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
			{ trackSellRetirements: true },
		);

		let yesShares = 0;
		let noShares = 0;
		for (const row of overlaid) {
			if (row.target_id !== deps.targetId) continue;
			if (row.executed_shares <= 0) continue;
			if (row.token_id === facts.yesTokenId) yesShares += row.executed_shares;
			if (row.token_id === facts.noTokenId) noShares += row.executed_shares;
		}
		const heldTokenId =
			yesShares > 0 && noShares === 0
				? facts.yesTokenId
				: noShares > 0 && yesShares === 0
					? facts.noTokenId
					: null;
		const heldShares =
			yesShares > 0 && noShares === 0
				? yesShares
				: noShares > 0 && yesShares === 0
					? noShares
					: Math.max(yesShares, noShares);

		if (heldTokenId !== null && input.ownFills) {
			for (const fill of input.ownFills) {
				if (
					fill.tokenId === heldTokenId &&
					(fill.side ?? "BUY") === "BUY" &&
					fill.shares > 0
				) {
					recordEarlierTimestamp(
						firstEntryFilledAtMsByToken,
						heldTokenId,
						fill.observedAtMs,
					);
				}
			}
		}
		const firstEntryFilledAtMs =
			heldTokenId !== null
				? (firstEntryFilledAtMsByToken.get(heldTokenId) ?? null)
				: null;

		const openOrders: MacroParityOpenOrder[] = input.ownOrders.map((order) => ({
			orderId: order.orderId,
			tokenId: order.tokenId,
			side: order.side ?? "BUY",
			price: order.limitPrice,
			shares: order.shares,
			placedAtMs: order.placedAtMs,
		}));

		const rawInput: MacroParityInput = {
			conditionId: facts.conditionId,
			eventId: facts.eventId,
			eventSlug: facts.eventSlug,
			bracketLabel: facts.bracketLabel,
			seriesTicker: facts.seriesTicker,
			bracket: facts.bracket,
			yesTokenId: facts.yesTokenId,
			noTokenId: facts.noTokenId,
			tickSize: facts.tickSize,
			minOrderShares: facts.minOrderShares,
			polyCloseUtcMs: facts.polyCloseUtcMs,
			kalshiCloseUtcMs: facts.kalshiCloseUtcMs,
			referenceCurve: facts.referenceCurve,
			feeDescriptor: facts.feeDescriptor,
			heldTokenId,
			heldShares,
			yesShares,
			noShares,
			nowMs: input.nowMs,
			acceptingOrders: facts.acceptingOrders === true,
			umaDisputed: facts.umaDisputed,
			pendingReview: facts.pendingReview,
			yesBook: facts.yesBook,
			noBook: facts.noBook,
			yesBookObservedAtMs: facts.yesBookObservedAtMs,
			noBookObservedAtMs: facts.noBookObservedAtMs,
			openOrders,
			firstEntryFilledAtMs,
			slotCapacityUsd: deps.slotCapacityUsd(),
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

		const parsedConfig = ids.parsedConfig.data as MacroParityConfig;
		const isDiagnosticCross = parsedConfig.executionMode === "diagnostic_cross";
		if (isDiagnosticCross && !allowDiagnosticCross) {
			return buildBlockedDecision({
				ids,
				assignmentId: deps.assignment.assignmentId,
				correlationId: input.correlationId,
				reason: "diagnostic_cross_disallowed",
				detail: "diagnostic_cross_disabled_by_runtime",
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
				detail: formatParseInputFailureDetail(rawInput, facts),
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
		const decisionDetail = formatDecisionDetail(decision);
		if (emitReason && deps.onDecisionReason) {
			try {
				deps.onDecisionReason(decision.reason, decision.diagnostics);
			} catch {
				// Observer errors must never disturb quoting decisions.
			}
		}

		const openById = new Map(openOrders.map((o) => [o.orderId, o.tokenId]));
		const cancellations = decision.cancellations.map((c) => ({
			orderId: c.order_id,
			tokenId: c.token_id ?? openById.get(c.order_id) ?? "",
			reason: c.reason,
		}));
		const cancelledIds = new Set(cancellations.map((c) => c.orderId));

		const orders: QuoteOrderIntent[] = [];
		const takes: QuoteTakeIntent[] = [];
		if (isDiagnosticCross) {
			for (const order of decision.orders) {
				if (order.side === "SELL") {
					// Passive exits stay strictly post-only limit SELL orders.
					orders.push({
						tokenId: order.token_id,
						level: 0,
						outcome: order.outcome ?? "YES",
						limitPrice: order.limit_price,
						shares: order.shares ?? 0,
						sizeUsdc: order.size_usdc,
						side: "SELL",
						positionBranch: "macro_parity_exit",
						...(order.position_branch
							? { placementMeta: { signalKind: order.position_branch } }
							: {}),
					});
					continue;
				}
				// Routed through QuoteDecision.takes -> lightLegTakeIntent (single
				// allowlisted taker opt-in emitting placement: "market_fok" + light_leg_take: true).
				takes.push({
					tokenId: order.token_id,
					outcome: order.outcome ?? "YES",
					limitPrice: order.limit_price,
					shares: order.shares ?? 0,
					sizeUsdc: order.size_usdc,
				});
			}
		} else {
			for (const order of decision.orders) {
				const orderSide: "BUY" | "SELL" =
					order.side === "SELL" ? "SELL" : "BUY";
				const shares = order.shares ?? 0;
				const matchingResting = openOrders.some(
					(resting) =>
						!cancelledIds.has(resting.orderId) &&
						resting.tokenId === order.token_id &&
						resting.side === orderSide &&
						Math.abs(resting.price - order.limit_price) <= EPS &&
						Math.abs(resting.shares - shares) <= EPS &&
						input.nowMs - resting.placedAtMs <=
							parsedConfig.maxQuoteHoldSec * 1_000,
				);
				if (matchingResting) continue;
				orders.push({
					tokenId: order.token_id,
					level: 0,
					outcome: order.outcome ?? "YES",
					limitPrice: order.limit_price,
					shares,
					sizeUsdc: order.size_usdc,
					side: orderSide,
					positionBranch:
						orderSide === "SELL" ? "macro_parity_exit" : "macro_parity_maker",
					...(order.position_branch
						? { placementMeta: { signalKind: order.position_branch } }
						: {}),
				});
			}
		}

		const signature = hashCanonical({
			version: ids.algorithmVersionId,
			status: decision.status,
			reason: decision.reason,
			...(decision.status === "blocked" ? { detail: decisionDetail } : {}),
			orders: orders.map(({ tokenId, side, limitPrice, shares }) => ({
				tokenId,
				side,
				limitPrice,
				shares,
			})),
			takes: takes.map(({ tokenId, limitPrice, shares }) => ({
				tokenId,
				limitPrice,
				shares,
			})),
			cancellations: cancellations.map(({ orderId, reason }) => ({
				orderId,
				reason,
			})),
		});

		const spreadBook = facts.yesBook ?? facts.noBook;
		const spreadCents =
			spreadBook &&
			Number.isFinite(spreadBook.bestBid) &&
			Number.isFinite(spreadBook.bestAsk)
				? Math.round((spreadBook.bestAsk - spreadBook.bestBid) * 10_000) / 100
				: null;

		return {
			status: decision.status,
			reason: decision.reason,
			quoting:
				decision.status === "ready" && (orders.length > 0 || takes.length > 0),
			signature,
			correlation_id: input.correlationId,
			orders,
			...(takes.length > 0 ? { takes } : {}),
			cancellations,
			spreadCents,
			detail: decisionDetail,
			plannerDigest,
			record: {
				status: decision.status,
				reason: decision.reason,
				detail: decisionDetail,
				planner_digest: plannerDigest,
				diagnostics: decision.diagnostics,
				orders: decision.orders,
				takes,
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
