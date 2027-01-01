// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/macro-parity-quote.job`
 * Purpose: Leader-only wiring for one `poly.macro-parity` session:
 *   CLOB WS BookTop (with top-level share sizes) + 15s REST `/book` refresh +
 *   25s token metadata + `/clob-markets` `fd` fee descriptor refresh + lazy
 *   unauthenticated public `kalshi-macro-feed` survival curves feeding
 *   `createMacroParityRuntime` and `startQuoteSession`.
 * Scope: Wiring only. Zero direct imports of `planMacroParityOrders`
 *   (`REGISTRY_IS_THE_ONLY_PLANNER_SEAM`), zero environment/venue comparisons
 *   (`NO_ENV_FORK`), zero cross-family imports.
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5078, work/items/subtask.5026
 * @internal
 */

import { randomUUID } from "node:crypto";
import type { BookTopRead, LoggerPort } from "@cogni/poly-market-provider";
import {
	createPolymarketTokenMetadataReader,
	createPolymarketWsClient,
	PolymarketClobPublicClient,
} from "@cogni/poly-market-provider/adapters/polymarket";
import {
	createKalshiMacroFeed,
	type KalshiMacroFeed,
	type KalshiMacroSubscription,
} from "@/adapters/server/market-data/kalshi-macro-feed";
import type {
	MacroParityBookTop,
	MacroParityFeeDescriptor,
	MacroParitySeriesTicker,
	MacroSurvivalBracketSpec,
} from "@/features/algorithms/macro-parity";
import {
	createMacroParityRuntime,
	MACRO_PARITY_PLANNER_DIGEST,
	MACRO_PARITY_RUNTIME_ALGORITHM_ID,
	type MacroParityAssignment,
	type MacroParityFactsFeed,
	type MacroParityMarketFacts,
} from "@/features/algorithms/macro-parity/runtime";
import {
	type DecisionRowWriter,
	type OrderLedger,
	type QuoteSessionState,
	type QuoteVenuePort,
	startQuoteSession,
} from "@/features/trading";
import { macroParityTargetId } from "@/shared/util/poly-target-id";
import { fetchRestBookTop, REST_BOOK_REFRESH_MS } from "./rest-book-top";

const METADATA_TTL_MS = 30_000;
const METADATA_REFRESH_MS = 25_000;
const MACRO_PARITY_ORDER_REFRESH_MS = 30 * 60_000;

export interface MacroParityFeedInit {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly bracketLabel: string;
	readonly seriesTicker: MacroParitySeriesTicker;
	readonly kalshiEventTicker: string;
	readonly bracket: MacroSurvivalBracketSpec;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly polyCloseUtcMs: number;
	readonly kalshiCloseUtcMs: number;
	readonly umaDisputed: boolean | null;
	readonly pendingReview: boolean | null;
	readonly initialTickSize?: number | null;
	readonly initialMinOrderShares?: number | null;
	readonly initialFeeDescriptor?: MacroParityFeeDescriptor | null;
}

export interface MacroParitySources {
	createFeed(init: MacroParityFeedInit): MacroParityFactsFeed;
	close(): Promise<void>;
}

function feeScheduleToDescriptor(
	feeSchedule: {
		readonly rate: number;
		readonly exponent: number;
		readonly takerOnly: boolean;
	} | null,
): MacroParityFeeDescriptor {
	if (feeSchedule === null) {
		return { r: 0, e: 1, to: false };
	}
	return {
		r: feeSchedule.rate,
		e: feeSchedule.exponent,
		to: feeSchedule.takerOnly,
	};
}

function feeDescriptorsEqual(
	a: MacroParityFeeDescriptor,
	b: MacroParityFeeDescriptor,
): boolean {
	return a.r === b.r && a.e === b.e && a.to === b.to;
}

export function createMacroParitySources(args: {
	readonly logger: LoggerPort;
	readonly kalshiFeed?: KalshiMacroFeed;
	readonly now?: () => number;
}): MacroParitySources {
	const now = args.now ?? Date.now;
	const stream = createPolymarketWsClient({
		logger: args.logger,
		heartbeatIntervalMs: 2_500,
		pongTimeoutMs: 2_000,
	});
	const metadataReader = createPolymarketTokenMetadataReader({
		source: new PolymarketClobPublicClient(),
		ttlMs: METADATA_TTL_MS,
		logger: args.logger,
	});
	const ownsKalshiFeed = args.kalshiFeed === undefined;
	const kalshiFeed =
		args.kalshiFeed ??
		createKalshiMacroFeed({
			logger: args.logger,
			now,
		});

	return {
		createFeed(init) {
			const listeners = new Set<(observedAtMs: number) => void>();
			let stopped = false;

			let yesBook: MacroParityBookTop | null = null;
			let noBook: MacroParityBookTop | null = null;
			let yesBookAtMs: number | null = null;
			let noBookAtMs: number | null = null;
			let yesBookGen = 0;
			let noBookGen = 0;
			let yesBookUnavailableReason: string | null = null;
			let noBookUnavailableReason: string | null = null;

			let tickSize: number | null = init.initialTickSize ?? null;
			let minOrderShares: number | null = init.initialMinOrderShares ?? null;
			let feeDescriptor: MacroParityFeeDescriptor | null =
				init.initialFeeDescriptor ?? null;
			let acceptingOrders: boolean | null = null;

			const notify = (observedAtMs: number) => {
				if (stopped) return;
				for (const listener of listeners) listener(observedAtMs);
			};

			const applyBookRead = (read: BookTopRead) => {
				if (stopped) return;
				const tokenId =
					read.status === "available" ? read.top.tokenId : read.tokenId;
				if (tokenId !== init.yesTokenId && tokenId !== init.noTokenId) return;
				const isYes = tokenId === init.yesTokenId;
				if (read.status === "available") {
					const book: MacroParityBookTop = {
						bestBid: read.top.bestBid,
						bestAsk: read.top.bestAsk,
						bestBidShares: read.top.bestBidSize,
						bestAskShares: read.top.bestAskSize,
					};
					if (isYes) {
						yesBookGen += 1;
						yesBook = book;
						yesBookAtMs = read.top.receivedAtWallMs;
						yesBookUnavailableReason = null;
					} else {
						noBookGen += 1;
						noBook = book;
						noBookAtMs = read.top.receivedAtWallMs;
						noBookUnavailableReason = null;
					}
					notify(read.top.receivedAtWallMs);
					return;
				}
				if (
					read.reason === "crossed" ||
					read.reason === "one_sided" ||
					read.reason === "malformed"
				) {
					if (isYes) {
						yesBookGen += 1;
						yesBook = null;
						yesBookAtMs = null;
						yesBookUnavailableReason = read.reason;
					} else {
						noBookGen += 1;
						noBook = null;
						noBookAtMs = null;
						noBookUnavailableReason = read.reason;
					}
					notify(read.receivedAtWallMs);
				} else if (isYes && yesBook === null) {
					yesBookUnavailableReason = read.reason;
				} else if (!isYes && noBook === null) {
					noBookUnavailableReason = read.reason;
				}
			};

			const refreshRestBooks = async () => {
				if (stopped) return;
				const startYesGen = yesBookGen;
				const startNoGen = noBookGen;
				const [nextYes, nextNo] = await Promise.all([
					fetchRestBookTop(init.yesTokenId, args.logger),
					fetchRestBookTop(init.noTokenId, args.logger),
				]);
				if (stopped) return;
				const atMs = now();
				let changed = false;
				if (nextYes !== null && yesBookGen === startYesGen) {
					yesBook = {
						bestBid: nextYes.bestBid,
						bestAsk: nextYes.bestAsk,
						bestBidShares: nextYes.bestBidShares,
						bestAskShares: nextYes.bestAskShares,
					};
					yesBookAtMs = atMs;
					yesBookUnavailableReason = null;
					changed = true;
				}
				if (nextNo !== null && noBookGen === startNoGen) {
					noBook = {
						bestBid: nextNo.bestBid,
						bestAsk: nextNo.bestAsk,
						bestBidShares: nextNo.bestBidShares,
						bestAskShares: nextNo.bestAskShares,
					};
					noBookAtMs = atMs;
					noBookUnavailableReason = null;
					changed = true;
				}
				if (changed) notify(atMs);
			};

			const refreshMetadata = async () => {
				if (stopped) return;
				try {
					const [yesMeta, noMeta] = await Promise.all([
						metadataReader.read(init.conditionId, init.yesTokenId),
						metadataReader.read(init.conditionId, init.noTokenId),
					]);
					if (stopped) return;
					if (yesMeta.status === "available" && noMeta.status === "available") {
						tickSize = Math.max(
							yesMeta.metadata.tickSize,
							noMeta.metadata.tickSize,
						);
						acceptingOrders =
							yesMeta.metadata.acceptingOrders &&
							!yesMeta.metadata.closed &&
							noMeta.metadata.acceptingOrders &&
							!noMeta.metadata.closed;
						minOrderShares = Math.max(
							yesMeta.metadata.minOrderSize,
							noMeta.metadata.minOrderSize,
						);
						const yesFd = feeScheduleToDescriptor(yesMeta.metadata.feeSchedule);
						const noFd = feeScheduleToDescriptor(noMeta.metadata.feeSchedule);
						feeDescriptor = feeDescriptorsEqual(yesFd, noFd) ? yesFd : null;
						notify(
							Math.min(
								yesMeta.metadata.observedAtMs,
								noMeta.metadata.observedAtMs,
							),
						);
					}
				} catch {
					// Fail closed on stale metadata/acceptingOrders/feeDescriptor.
				}
			};

			const offBook = stream.onBook(applyBookRead);
			stream.subscribeAsset(init.yesTokenId);
			stream.subscribeAsset(init.noTokenId);

			const restTimer = setInterval(() => {
				void refreshRestBooks();
			}, REST_BOOK_REFRESH_MS);
			(restTimer as { unref?: () => void }).unref?.();
			const metaTimer = setInterval(() => {
				void refreshMetadata();
			}, METADATA_REFRESH_MS);
			(metaTimer as { unref?: () => void }).unref?.();

			void refreshRestBooks();
			void refreshMetadata();

			const kalshiSub: KalshiMacroSubscription = kalshiFeed.subscribe(
				{
					seriesTicker: init.seriesTicker,
					eventTicker: init.kalshiEventTicker,
				},
				(observedAtMs) => notify(observedAtMs),
			);

			return {
				current(): MacroParityMarketFacts {
					const curve = kalshiSub.current();
					return {
						conditionId: init.conditionId,
						eventId: init.eventId,
						eventSlug: init.eventSlug,
						bracketLabel: init.bracketLabel,
						seriesTicker: init.seriesTicker,
						bracket: init.bracket,
						yesTokenId: init.yesTokenId,
						noTokenId: init.noTokenId,
						tickSize,
						minOrderShares,
						polyCloseUtcMs: init.polyCloseUtcMs,
						kalshiCloseUtcMs: curve?.kalshiCloseUtcMs ?? init.kalshiCloseUtcMs,
						referenceCurve: curve
							? {
									seriesTicker: curve.seriesTicker,
									eventTicker: curve.eventTicker,
									strikes: curve.strikes,
									observedAtMs: curve.observedAtMs,
									receiptAtMs: curve.receiptAtMs,
								}
							: null,
						feeDescriptor,
						acceptingOrders,
						umaDisputed: init.umaDisputed,
						pendingReview: init.pendingReview,
						yesBook,
						noBook,
						yesBookObservedAtMs: yesBookAtMs,
						noBookObservedAtMs: noBookAtMs,
						yesBookUnavailableReason,
						noBookUnavailableReason,
					};
				},
				subscribe(onChange) {
					listeners.add(onChange);
					return () => {
						listeners.delete(onChange);
					};
				},
				stop() {
					if (stopped) return;
					stopped = true;
					clearInterval(restTimer);
					clearInterval(metaTimer);
					offBook();
					kalshiSub.stop();
					stream.unsubscribeAsset(init.yesTokenId);
					stream.unsubscribeAsset(init.noTokenId);
					listeners.clear();
				},
			};
		},
		close: async () => {
			if (ownsKalshiFeed) {
				kalshiFeed.close();
			}
			await stream.close();
		},
	};
}

export interface MacroParityQuoteJobDeps {
	readonly assignment: MacroParityAssignment;
	readonly facts: MacroParityFactsFeed;
	readonly ledger: OrderLedger;
	readonly decisionWriter: DecisionRowWriter;
	readonly venue: QuoteVenuePort;
	readonly executionMode: "live" | "paper";
	readonly implementationRevision: string;
	readonly slotCapacityUsd: () => number | null;
	/**
	 * Explicitly injected from composition root (`container.ts`).
	 * ZERO `NO_ENV_FORK` inside this job module.
	 */
	readonly allowDiagnosticCross?: boolean;
	readonly logger: LoggerPort;
	readonly plannerDigest?: string;
	readonly onDecisionReason?: (
		reason: string,
		diagnostics?: Readonly<Record<string, unknown>>,
	) => void;
	readonly now?: () => number;
}

export interface MacroParityQuoteJobHandle {
	state(): QuoteSessionState;
	stop(mode?: "handover"): Promise<void>;
}

export function startMacroParityQuoteJob(
	deps: MacroParityQuoteJobDeps,
): MacroParityQuoteJobHandle {
	const now = deps.now ?? Date.now;
	const { assignment } = deps;
	const plannerDigest = deps.plannerDigest ?? MACRO_PARITY_PLANNER_DIGEST;
	const targetId = macroParityTargetId(assignment.conditionId);
	const marketId = `prediction-market:polymarket:${assignment.conditionId}`;
	const tenant = {
		billing_account_id: assignment.billingAccountId,
		created_by_user_id: assignment.createdByUserId,
	};

	const runtime = createMacroParityRuntime({
		assignment,
		targetId,
		implementationRevision: deps.implementationRevision,
		plannerDigest,
		allowDiagnosticCross: deps.allowDiagnosticCross === true,
		facts: deps.facts,
		slotCapacityUsd: deps.slotCapacityUsd,
		readMarketExposure: () =>
			deps.ledger.readMakerMarketExposure
				? deps.ledger.readMakerMarketExposure({
						billing_account_id: tenant.billing_account_id,
						created_by_user_id: tenant.created_by_user_id,
						market_id: marketId,
						with_sell_retirements: true,
					})
				: deps.ledger
						.forTenant(tenant)
						.marketExposure(marketId, { with_sell_retirements: true }),
		...(deps.ledger.readFirstEntryFilledAtMs
			? {
					readFirstEntryFilledAtMs: ({ tokenId }: { tokenId: string }) => {
						const fn = deps.ledger.readFirstEntryFilledAtMs;
						if (!fn) return Promise.resolve(null);
						return fn({
							billing_account_id: tenant.billing_account_id,
							created_by_user_id: tenant.created_by_user_id,
							mode: deps.executionMode,
							algorithm_id: MACRO_PARITY_RUNTIME_ALGORITHM_ID,
							market_id: marketId,
							token_id: tokenId,
						});
					},
				}
			: {}),
		...(deps.onDecisionReason
			? { onDecisionReason: deps.onDecisionReason }
			: {}),
		now,
	});

	const session = startQuoteSession({
		algorithmId: MACRO_PARITY_RUNTIME_ALGORITHM_ID,
		orderRefreshMs: MACRO_PARITY_ORDER_REFRESH_MS,
		sessionId: randomUUID(),
		tenant,
		targetId,
		marketId,
		conditionId: assignment.conditionId,
		tokenIds: [assignment.yesTokenId, assignment.noTokenId],
		ledger: deps.ledger,
		decisionWriter: deps.decisionWriter,
		venue: deps.venue,
		executionMode: deps.executionMode,
		decide: runtime.decide,
		refreshAccount: runtime.refreshAccount,
		frameCancels: runtime.frameCancels,
		now,
		logger: deps.logger.child({
			algorithm_id: MACRO_PARITY_RUNTIME_ALGORITHM_ID,
			assignment_id: assignment.assignmentId,
			planner_digest: plannerDigest,
			implementation_revision: deps.implementationRevision,
		}),
	});

	const unsubscribe = deps.facts.subscribe((observedAtMs) =>
		session.wake({ reason: "book_change", observedAtMs }),
	);
	let stopping: Promise<void> | null = null;

	return {
		state: () => session.state(),
		stop(mode) {
			stopping ??= (async () => {
				unsubscribe();
				deps.facts.stop();
				await session.stop(mode);
			})();
			return stopping;
		},
	};
}
