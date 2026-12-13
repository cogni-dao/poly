// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker-runtime`
 * Purpose: Compose the `poly.market-maker.two-sided` decision for one market
 *   (task.1791071054): read the facts feed and the tenant's market exposure,
 *   assemble one complete planner snapshot, evaluate it through the registry
 *   and hand the quote session a venue-blind decision.
 * Scope: Runtime composition behind injected ports. The planner stays pure in
 *   `./market-maker/`; this module reads, caches and translates.
 * Invariants:
 *   - REGISTRY_IS_THE_ONLY_PLANNER_SEAM — evaluation goes through
 *     `evaluateAlgorithm(ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"])`.
 *   - UNKNOWN_IS_UNAVAILABLE — a missing feed snapshot, token fact or account
 *     read reaches the planner as null and blocks; nothing is defaulted.
 *   - ACCOUNT_FACTS_CACHED — the market-exposure read runs at most every
 *     `accountRefreshMs` (15 s) and on every `resync` trigger; the planner
 *     blocks once the cached read is older than 60 s.
 *   - OWN_FILLS_OVERLAID — the session's own fills not yet in the cached read
 *     are added to its holdings on every decision (`withSessionFills`), so
 *     the inventory cap, the market cap and the version-1 realized-leg cap
 *     see a fill before the ledger read does.
 *   - STALE_FACT_NAMED — a `stale_facts` decision's detail names the input
 *     and its age per token at decision time.
 *   - PLANNER_DIGEST_ON_EVERY_DECISION — every decision record carries the
 *     build-time git tree hash of `./market-maker/`.
 *   - SIGNATURE_IS_THE_PLAN — the write-on-change signature covers version,
 *     status, reason, detail and the desired quotes, never clocks or orderIds.
 * Side-effects: IO through the injected account reader only.
 * Links: https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-04409ecf
 * @public
 */

import {
	ALGORITHM_DEFINITIONS,
	evaluateAlgorithm,
	hashCanonical,
} from "@/features/copy-trade/algorithm-registry";
import {
	MARKET_MAKER_STALE_AFTER_MS,
	type MarketMakerAccountFacts,
	type MarketMakerConfig,
	type MarketMakerGameState,
	type MarketMakerInput,
	type MarketMakerPlan,
	type MarketMakerTokenFacts,
} from "@/features/copy-trade/market-maker/plan";
import {
	MARKET_MAKER_STALE_CHECK_VERSION,
	staleOwnedBids,
} from "@/features/copy-trade/market-maker/stale-bids";
import type {
	MarketExposureRow,
	QuoteDecision,
	QuoteDecisionInput,
	QuoteEagerInput,
} from "@/features/trading";
// Direct module import: the pure overlay without the barrel's DB-backed ledger.
import { withSessionFills } from "@/features/trading/quote-session";

/** The market facts the feed supplies, in the planner's own types. */
export interface MarketMakerMarketFacts {
	readonly conditionId: string;
	/** `[outcome A, outcome B]`, same order as the assignment's tokens. */
	readonly tokens: readonly MarketMakerTokenFacts[];
	readonly game: MarketMakerGameState | null;
}

/**
 * Port: book, token-metadata and game-state facts for one market. The
 * provider-side adapter over the market-data stream (task.1791071064) maps its
 * frames into these planner types; nothing else crosses this seam.
 */
export interface MarketMakerFactsFeed {
	/** Latest facts, or null before the first frame. */
	current(): MarketMakerMarketFacts | null;
	/** Fires on a book frame for either token, a metadata or a game-state change. */
	subscribe(onChange: (observedAtMs: number) => void): () => void;
	/** Optional: the stream's reason per token when its book is unavailable. */
	bookQuality?(): Readonly<Record<string, string | null>>;
	stop(): void;
}

export interface MarketMakerAssignment {
	readonly assignmentId: string;
	readonly billingAccountId: string;
	readonly createdByUserId: string;
	readonly conditionId: string;
	readonly tokens: readonly { tokenId: string; outcome: string }[];
	readonly config: MarketMakerConfig;
}

export interface MarketMakerDeciderDeps {
	readonly assignment: MarketMakerAssignment;
	/** Ledger `target_id` of this family's rows in the market. */
	readonly targetId: string;
	readonly implementationRevision: string;
	readonly plannerDigest: string;
	readonly facts: MarketMakerFactsFeed;
	readonly readMarketExposure: () => Promise<readonly MarketExposureRow[]>;
	readonly now: () => number;
	readonly accountRefreshMs?: number;
}

export const MARKET_MAKER_ACCOUNT_REFRESH_MS = 15_000;

const DEFINITION = ALGORITHM_DEFINITIONS["poly.market-maker.two-sided"];

/** Split exposure rows into this family's holdings and other algorithms' rows. */
export function marketMakerAccountFacts(
	rows: readonly MarketExposureRow[],
	ownTargetId: string,
	observedAtMs: number,
): MarketMakerAccountFacts {
	const holdings = rows
		.filter(
			(row) =>
				row.target_id === ownTargetId &&
				row.token_id !== null &&
				row.executed_shares > 0,
		)
		.map((row) => ({
			tokenId: row.token_id as string,
			shares: row.executed_shares,
			costUsdc: row.executed_usdc,
		}))
		.sort((a, b) =>
			a.tokenId < b.tokenId ? -1 : a.tokenId > b.tokenId ? 1 : 0,
		);
	const foreignExposure = rows
		.filter((row) => row.target_id !== ownTargetId)
		.map((row) => ({
			tokenId: row.token_id,
			algorithmId: row.algorithm_id,
			kind:
				row.open_orders > 0 ? ("open_order" as const) : ("position" as const),
		}))
		.sort((a, b) =>
			`${a.tokenId}:${a.algorithmId}:${a.kind}` <
			`${b.tokenId}:${b.algorithmId}:${b.kind}`
				? -1
				: 1,
		);
	return { holdings, foreignExposure, observedAtMs };
}

/**
 * The planner's detail, plus each input's age (ms) when a fact is stale:
 * `book age_ms=6100/1100 stale_after_ms=5000` (tokens in assignment order).
 */
export function marketMakerDecisionDetail(
	input: MarketMakerInput,
	plan: MarketMakerPlan | null,
): string | null {
	const detail = plan?.detail ?? null;
	if (detail === null || plan?.reason !== "stale_facts") return detail;
	const age = (observedAtMs: number | undefined) =>
		observedAtMs === undefined
			? "na"
			: String(Math.round(input.nowMs - observedAtMs));
	let ages: string[];
	let limitMs: number;
	switch (detail) {
		case "book":
			ages = input.tokens.map((token) => age(token.book?.observedAtMs));
			limitMs = MARKET_MAKER_STALE_AFTER_MS.book;
			break;
		case "metadata":
			ages = input.tokens.map((token) => age(token.metadata?.observedAtMs));
			limitMs = MARKET_MAKER_STALE_AFTER_MS.metadata;
			break;
		case "game_state":
			ages = [age(input.game?.observedAtMs)];
			limitMs = MARKET_MAKER_STALE_AFTER_MS.game;
			break;
		case "account":
			ages = [age(input.account?.observedAtMs)];
			limitMs = MARKET_MAKER_STALE_AFTER_MS.account;
			break;
		default:
			return detail;
	}
	return `${detail} age_ms=${ages.join("/")} stale_after_ms=${limitMs}`;
}

/** Planner tokens: feed facts when they match the assignment, else nulls. */
function plannerTokens(
	assignment: MarketMakerAssignment,
	facts: MarketMakerMarketFacts | null,
): MarketMakerTokenFacts[] {
	return assignment.tokens.map((token) => {
		const fact =
			facts !== null && facts.conditionId === assignment.conditionId
				? facts.tokens.find((row) => row.tokenId === token.tokenId)
				: undefined;
		return {
			tokenId: token.tokenId,
			outcome: token.outcome,
			book: fact?.book ?? null,
			metadata: fact?.metadata ?? null,
		};
	});
}

export function createMarketMakerDecider(
	deps: MarketMakerDeciderDeps,
): (input: QuoteDecisionInput) => Promise<QuoteDecision> {
	const refreshMs = deps.accountRefreshMs ?? MARKET_MAKER_ACCOUNT_REFRESH_MS;
	/** Last successful exposure read: rows, when it started and when it returned. */
	let exposure: {
		rows: readonly MarketExposureRow[];
		startedAtMs: number;
		observedAtMs: number;
	} | null = null;
	let accountReadAtMs = Number.NEGATIVE_INFINITY;

	async function refreshAccount(force: boolean): Promise<void> {
		const nowMs = deps.now();
		if (!force && nowMs - accountReadAtMs < refreshMs) return;
		accountReadAtMs = nowMs;
		try {
			const rows = await deps.readMarketExposure();
			exposure = { rows, startedAtMs: nowMs, observedAtMs: deps.now() };
		} catch {
			// Keep the last read; the planner blocks once it is older than 60 s.
		}
	}

	return async (input) => {
		await refreshAccount(input.trigger.reason === "resync");
		const account: MarketMakerAccountFacts | null =
			exposure === null
				? null
				: marketMakerAccountFacts(
						withSessionFills(
							exposure.rows,
							input.ownFills ?? [],
							deps.targetId,
							exposure.startedAtMs,
						),
						deps.targetId,
						exposure.observedAtMs,
					);
		const facts = deps.facts.current();
		const plannerInput: MarketMakerInput = {
			nowMs: input.nowMs,
			conditionId: deps.assignment.conditionId,
			tokens: plannerTokens(deps.assignment, facts),
			game:
				facts !== null && facts.conditionId === deps.assignment.conditionId
					? facts.game
					: null,
			account,
			ownOrders: input.ownOrders.map((order) => ({
				orderId: order.orderId,
				tokenId: order.tokenId,
				level: order.level,
				limitPrice: order.limitPrice,
				shares: order.shares,
			})),
		};
		const evaluation = evaluateAlgorithm({
			definition: DEFINITION,
			input: plannerInput,
			config: deps.assignment.config,
			implementationRevision: deps.implementationRevision,
			assignmentId: deps.assignment.assignmentId,
			correlationId: input.correlationId,
		});
		const plan = (evaluation.decision.diagnostics.source_plan ??
			null) as MarketMakerPlan | null;
		const decision = evaluation.decision;
		const signature = hashCanonical({
			algorithm_version_id: evaluation.lineage.algorithm_version_id,
			status: decision.status === "blocked" ? "blocked" : "planned",
			reason: decision.reason,
			detail: plan?.detail ?? null,
			quotes: (plan?.quotes ?? []).map((quote) => ({
				token_id: quote.tokenId,
				level: quote.level,
				limit_price: quote.limitPrice,
				shares: quote.shares,
			})),
		});
		const firstBook = facts?.tokens.find(
			(token) => token.tokenId === deps.assignment.tokens[0]?.tokenId,
		)?.book;
		const spreadCents =
			firstBook && firstBook.bestBid !== null && firstBook.bestAsk !== null
				? Number(((firstBook.bestAsk - firstBook.bestBid) * 100).toFixed(4))
				: null;
		return {
			status: decision.status,
			reason: decision.reason,
			detail: marketMakerDecisionDetail(plannerInput, plan),
			spreadCents,
			quoting: plan !== null && plan.quotes.length > 0,
			signature,
			orders: (plan?.intents ?? []).map((quote) => ({
				tokenId: quote.tokenId,
				level: quote.level,
				outcome: quote.outcome,
				limitPrice: quote.limitPrice,
				shares: quote.shares,
				sizeUsdc: quote.sizeUsdc,
			})),
			cancellations: (plan?.cancels ?? []).map((cancel) => ({
				orderId: cancel.orderId,
				tokenId: cancel.tokenId,
				reason: cancel.reason,
			})),
			lineage: evaluation.lineage,
			inputSnapshot: evaluation.inputSnapshot,
			record: {
				planner_digest: deps.plannerDigest,
				code_version: DEFINITION.codeVersion,
				trigger_kind: DEFINITION.nativeTrigger,
				trigger_reason: input.trigger.reason,
				trigger_observed_at_ms: input.trigger.observedAtMs,
				plan:
					plan === null
						? null
						: {
								status: plan.status,
								reason: plan.reason,
								detail: plan.detail,
								quotes: plan.quotes,
								cancels: plan.cancels,
								diagnostics: plan.diagnostics,
							},
				run_facts: evaluation.runFacts,
				book_quality: deps.facts.bookQuality?.() ?? null,
			},
		};
	};
}

/**
 * EAGER_CANCEL (task.1791071082) — the quote session's synchronous stale
 * check. It runs the planner directory's pure `staleOwnedBids` (engine version
 * 1 rule 6) on the feed's latest book and returns a cancel-only decision with
 * full lineage (same algorithm version and config; the input snapshot is what
 * the check read, account omitted), or null when no owned bid is stale.
 */
export function createMarketMakerEagerCancel(
	deps: Pick<
		MarketMakerDeciderDeps,
		"assignment" | "implementationRevision" | "plannerDigest" | "facts"
	>,
): (input: QuoteEagerInput) => QuoteDecision | null {
	return (input) => {
		const facts = deps.facts.current();
		const tokens = plannerTokens(deps.assignment, facts);
		const ownOrders = input.ownOrders.map((order) => ({
			orderId: order.orderId,
			tokenId: order.tokenId,
			level: order.level,
			limitPrice: order.limitPrice,
			shares: order.shares,
		}));
		const stale = staleOwnedBids(
			{ nowMs: input.nowMs, tokens, ownOrders },
			deps.assignment.config,
		);
		if (stale.length === 0) return null;
		const plannerInput: MarketMakerInput = {
			nowMs: input.nowMs,
			conditionId: deps.assignment.conditionId,
			tokens,
			game:
				facts !== null && facts.conditionId === deps.assignment.conditionId
					? facts.game
					: null,
			account: null,
			ownOrders,
		};
		const evaluation = evaluateAlgorithm({
			definition: DEFINITION,
			input: plannerInput,
			config: deps.assignment.config,
			implementationRevision: deps.implementationRevision,
			assignmentId: deps.assignment.assignmentId,
			correlationId: input.correlationId,
		});
		return {
			status: "ready",
			reason: "stale_bid",
			detail: `stale_bid orders=${stale.map((cancel) => cancel.orderId).join(",")}`,
			quoting: false,
			signature: `eager:${input.correlationId}`,
			orders: [],
			cancellations: stale.map((cancel) => ({
				orderId: cancel.orderId,
				tokenId: cancel.tokenId,
				reason: cancel.reason,
			})),
			lineage: evaluation.lineage,
			inputSnapshot: evaluation.inputSnapshot,
			record: {
				planner_digest: deps.plannerDigest,
				code_version: DEFINITION.codeVersion,
				stale_check: MARKET_MAKER_STALE_CHECK_VERSION,
				trigger_kind: DEFINITION.nativeTrigger,
				trigger_reason: input.trigger.reason,
				trigger_observed_at_ms: input.trigger.observedAtMs,
				eager: true,
				cancels: stale,
				run_facts: evaluation.runFacts,
			},
		};
	};
}
