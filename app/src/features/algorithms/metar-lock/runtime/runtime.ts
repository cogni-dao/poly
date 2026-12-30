// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/metar-lock/runtime/runtime`
 * Purpose: Runtime decision composer for `poly.metar-lock`. Reads cached
 *   market facts (including raw bounded `metarObs[]` and afternoon UTC offset)
 *   and off-drain account exposure, evaluates strictly through
 *   `ALGORITHM_DEFINITIONS["poly.metar-lock"]`, routes `maker_only` to
 *   post-only `QuoteDecision.orders`, and isolates `diagnostic_cross` behind
 *   `allowDiagnosticCross` onto `QuoteDecision.takes`.
 * Scope: Runtime composition over injected ports. Zero cross-family imports,
 *   zero raw planner imports (`REGISTRY_IS_THE_ONLY_PLANNER_SEAM`), zero
 *   environment/venue comparisons (`NO_ENV_FORK`).
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5073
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
import { type MetarLockAnyConfig, MetarLockInputSchema } from "../definition";
import type {
	MetarLockBookTop,
	MetarLockObs,
	MetarLockOpenOrder,
	MetarLockTempUnit,
} from "../planner/plan";
import type { MetarDailyLowInput } from "../post-trough";
import { METAR_LOCK_PLANNER_DIGEST } from "./planner-digest";
import { METAR_LOCK_POST_TROUGH_PLANNER_DIGEST } from "./post-trough-digest";

const DEFINITION = ALGORITHM_DEFINITIONS["poly.metar-lock"];

export const METAR_LOCK_RUNTIME_ALGORITHM_ID = "poly.metar-lock" as const;

export { METAR_LOCK_PLANNER_DIGEST };

export interface MetarLockMarketFacts {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly bracketLabel: string;
	readonly unit: MetarLockTempUnit;
	readonly bracketMinInclusive: number | null;
	readonly bracketMaxInclusive: number | null;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly acceptingOrders: boolean | null;
	readonly pendingReview: boolean | null;
	readonly dayEndUtcMs: number;
	readonly stationIcao: string;
	readonly stationUtcOffsetMin: number;
	readonly metarObs: readonly MetarLockObs[];
	readonly bookObservedAtMs: number | null;
	readonly yesBookObservedAtMs?: number | null | undefined;
	readonly noBookObservedAtMs?: number | null | undefined;
	readonly bookUnavailableReason?: string | null | undefined;
	readonly yesBookUnavailableReason?: string | null | undefined;
	readonly noBookUnavailableReason?: string | null | undefined;
	readonly metarReceiptAtMs: number | null;
	readonly yesBook: MetarLockBookTop | null;
	readonly noBook: MetarLockBookTop | null;
	readonly contractKind?: "daily_high" | "daily_low" | undefined;
}

export interface MetarLockFactsFeed {
	current(): MetarLockMarketFacts | null;
	subscribe(onChange: (observedAtMs: number) => void): () => void;
	stop(): void;
}

export interface MetarLockAssignment {
	readonly assignmentId: string;
	readonly billingAccountId: string;
	readonly createdByUserId: string;
	readonly conditionId: string;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly config: MetarLockAnyConfig;
}

export interface MetarLockRuntimeDeps {
	readonly assignment: MetarLockAssignment;
	readonly targetId: string;
	readonly implementationRevision: string;
	readonly plannerDigest?: string;
	readonly facts: MetarLockFactsFeed;
	readonly readMarketExposure: () => Promise<readonly MarketExposureRow[]>;
	/** Set strictly by composition root when venue & deployment allow isolated diagnostic crossing. */
	readonly allowDiagnosticCross?: boolean;
	readonly hasPriorEntry?: () => boolean;
	readonly onDecisionReason?: (
		reason: string,
		diagnostics?: Readonly<Record<string, unknown>>,
	) => void;
	readonly now?: () => number;
}

export interface MetarLockRuntime {
	refreshAccount(): Promise<void>;
	decide(input: QuoteDecisionInput): Promise<QuoteDecision>;
	frameCancels(input: QuoteFrameInput): QuoteDecision | null;
}

function formatParseInputFailureDetail(
	rawInput: MetarDailyLowInput,
	facts: MetarLockMarketFacts,
): string {
	if (facts.tickSize === null || facts.minOrderShares === null) {
		return "metadata_unavailable";
	}
	if (facts.acceptingOrders === null) {
		return "accepting_orders_unavailable";
	}
	const res = MetarLockInputSchema.safeParse(rawInput);
	const issue = !res.success ? res.error.issues[0] : undefined;
	if (issue) {
		const path = issue.path.map(String).join(".") || "root";
		return `input_validation_failed:${path}:${issue.code}`;
	}
	return "input_validation_failed";
}

function formatDecisionDetail(
	decision: {
		readonly reason: string;
		readonly diagnostics?: Readonly<Record<string, unknown>>;
	},
	facts: MetarLockMarketFacts,
): string {
	const rawDetail =
		typeof decision.diagnostics?.detail === "string" &&
		decision.diagnostics.detail.trim().length > 0
			? decision.diagnostics.detail.trim()
			: null;
	if (
		decision.reason === "invalid_input" &&
		(rawDetail === "missing_book_timestamp" ||
			rawDetail === "missing_book_timestamp:yes" ||
			rawDetail === "missing_book_timestamp:no")
	) {
		const sideReason =
			rawDetail === "missing_book_timestamp:yes"
				? facts.yesBookUnavailableReason !== undefined
					? facts.yesBookUnavailableReason
					: facts.bookUnavailableReason
				: rawDetail === "missing_book_timestamp:no"
					? facts.noBookUnavailableReason !== undefined
						? facts.noBookUnavailableReason
						: facts.bookUnavailableReason
					: facts.bookUnavailableReason;
		if (typeof sideReason === "string" && sideReason.trim().length > 0) {
			return `missing_book_timestamp:${sideReason.trim()}`;
		}
		return rawDetail;
	}
	if (
		decision.reason === "invalid_input" &&
		rawDetail === "invalid_metar_obs" &&
		facts.metarObs.length === 0
	) {
		return "invalid_metar_obs:empty_metar_obs";
	}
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

export function createMetarLockRuntime(
	deps: MetarLockRuntimeDeps,
): MetarLockRuntime {
	const now = deps.now ?? Date.now;
	const plannerDigest =
		deps.plannerDigest ??
		(deps.assignment.config.temperatureMode === "daily_low"
			? METAR_LOCK_POST_TROUGH_PLANNER_DIGEST
			: METAR_LOCK_PLANNER_DIGEST);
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
				reason: "stale_metar_fact",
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
		let hasExecutedExposure = false;
		for (const row of overlaid) {
			if (row.target_id !== deps.targetId) continue;
			if (row.executed_shares > 0 || row.executed_usdc > 0) {
				hasExecutedExposure = true;
				break;
			}
		}
		const alreadyEntered =
			(deps.hasPriorEntry?.() ?? false) || hasExecutedExposure;

		const openOrders: MetarLockOpenOrder[] = input.ownOrders.map((order) => ({
			orderId: order.orderId,
			tokenId: order.tokenId,
			side: order.side ?? "BUY",
			price: order.limitPrice,
			shares: order.shares,
			placedAtMs: order.placedAtMs,
		}));

		const rawInput: MetarDailyLowInput = {
			conditionId: facts.conditionId,
			eventId: facts.eventId,
			eventSlug: facts.eventSlug,
			bracketLabel: facts.bracketLabel,
			unit: facts.unit,
			bracketMinInclusive: facts.bracketMinInclusive,
			bracketMaxInclusive: facts.bracketMaxInclusive,
			yesTokenId: facts.yesTokenId,
			noTokenId: facts.noTokenId,
			tickSize: facts.tickSize,
			minOrderShares: facts.minOrderShares,
			acceptingOrders: facts.acceptingOrders === true,
			pendingReview: facts.pendingReview,
			dayEndUtcMs: facts.dayEndUtcMs,
			stationIcao: facts.stationIcao,
			stationUtcOffsetMin: facts.stationUtcOffsetMin,
			alreadyEntered,
			metarObs: facts.metarObs,
			nowMs: input.nowMs,
			bookObservedAtMs: facts.bookObservedAtMs,
			...(facts.yesBookObservedAtMs !== undefined
				? { yesBookObservedAtMs: facts.yesBookObservedAtMs }
				: {}),
			...(facts.noBookObservedAtMs !== undefined
				? { noBookObservedAtMs: facts.noBookObservedAtMs }
				: {}),
			...(facts.contractKind !== undefined
				? { contractKind: facts.contractKind }
				: {}),
			metarReceiptAtMs: facts.metarReceiptAtMs,
			yesBook: facts.yesBook,
			noBook: facts.noBook,
			openOrders,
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

		const parsedConfig = ids.parsedConfig.data as MetarLockAnyConfig;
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
		const decisionDetail = formatDecisionDetail(decision, facts);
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

		const orders: QuoteOrderIntent[] = [];
		const takes: QuoteTakeIntent[] = [];
		if (isDiagnosticCross) {
			for (const order of decision.orders) {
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
				orders.push({
					tokenId: order.token_id,
					level: 0,
					outcome: order.outcome ?? "YES",
					limitPrice: order.limit_price,
					shares: order.shares ?? 0,
					sizeUsdc: order.size_usdc,
					side: "BUY",
					positionBranch: "metar_lock_maker",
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
			orders: orders.map(({ tokenId, limitPrice, shares }) => ({
				tokenId,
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
			quoting: decision.status === "ready" && orders.length > 0,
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
				...(takes.length > 0 ? { takes } : {}),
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
