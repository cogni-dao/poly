// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/rewards-maker-quote.job`
 * Purpose: Leader-only wiring for one `poly.rewards-maker` v0 quote session:
 *   CLOB WS BookTop + 15s raw REST `/book` refresh + 30s token metadata reader
 *   feeding `createRewardsMakerRuntime` and `startQuoteSession`.
 * Scope: Wiring only. Zero direct imports of `planRewardsMakerQuotes`
 *   (`REGISTRY_IS_THE_ONLY_PLANNER_SEAM`), zero imports from `market-maker/`.
 * Links: https://poly.cognidao.org/knowledge/rewards-maker-design,
 *   work/items/task.1791071339
 * @internal
 */

import {
	createStreamingFeatureEngine,
	type StreamingFeatureEngine,
} from "@/features/market-features";
import { randomUUID } from "node:crypto";
import type { BookTopRead, LoggerPort } from "@cogni/poly-market-provider";
import {
	createStreamingFeatureEngine,
	type StreamingFeatureEngine,
} from "@/features/market-features";
import {
	createPolymarketTokenMetadataReader,
	createPolymarketWsClient,
	PolymarketClobPublicClient,
} from "@cogni/poly-market-provider/adapters/polymarket";
import {
	createStreamingFeatureEngine,
	type StreamingFeatureEngine,
} from "@/features/market-features";
import {
	createMetarWeatherFeed,
	type MetarSlotSubscription,
	parseWeatherMarketSpec,
} from "@/adapters/server/market-data/metar-weather-feed";
import type { RewardsMakerBookTop } from "@/features/algorithms/rewards-maker";
import {
	createStreamingFeatureEngine,
	type StreamingFeatureEngine,
} from "@/features/market-features";
import {
	createRewardsMakerRuntime,
	REWARDS_MAKER_PLANNER_DIGEST,
	REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
	type RewardsMakerAssignment,
	type RewardsMakerFactsFeed,
	type RewardsMakerMarketFacts,
	type RewardsMakerRewardParamsUpdate,
} from "@/features/algorithms/rewards-maker/runtime";
import {
	createStreamingFeatureEngine,
	type StreamingFeatureEngine,
} from "@/features/market-features";
import {
	type DecisionRowWriter,
	type OrderLedger,
	type QuoteSessionState,
	type QuoteVenuePort,
	startQuoteSession,
} from "@/features/trading";
import {
	createStreamingFeatureEngine,
	type StreamingFeatureEngine,
} from "@/features/market-features";
import { rewardsMakerTargetId } from "@/shared/util/poly-target-id";
import {
	createStreamingFeatureEngine,
	type StreamingFeatureEngine,
} from "@/features/market-features";
import { fetchRestBookTop, REST_BOOK_REFRESH_MS } from "./rest-book-top";

const METADATA_TTL_MS = 30_000;
const METADATA_REFRESH_MS = 25_000;
const PAPER_VENUE_MIN_ORDER_USDC = 1;
const REWARDS_ORDER_REFRESH_MS = 30 * 60_000;

export interface RewardsMakerFeedInit {
	readonly conditionId: string;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly rewardsMaxSpreadCents: number;
	readonly rewardsMinSizeShares: number;
	readonly endDateMs: number | null;
	readonly resolutionSource?: string | null;
	readonly groupItemTitle?: string | null;
	readonly question?: string | null;
}

export interface RewardsMakerSources {
	createFeed(init: RewardsMakerFeedInit): RewardsMakerFactsFeed;
	close(): Promise<void>;
}

export function createRewardsMakerSources(args: {
	readonly logger: LoggerPort;
	readonly executionMode: "live" | "paper";
	readonly now?: () => number;
}): RewardsMakerSources {
	const now = args.now ?? Date.now;
	const minOrderUsdc =
		args.executionMode === "paper" ? PAPER_VENUE_MIN_ORDER_USDC : null;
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
	const metarFeed = createMetarWeatherFeed({
		logger: args.logger,
		now,
	});

	return {
		createFeed(init) {
			const listeners = new Set<(observedAtMs: number) => void>();
			let stopped = false;

			let yesBook: RewardsMakerBookTop | null = null;
			let noBook: RewardsMakerBookTop | null = null;
			let yesBidShares: number | null = null;
			let yesAskShares: number | null = null;
			let noBidShares: number | null = null;
			let noAskShares: number | null = null;
			let yesBookAtMs: number | null = null;
			let noBookAtMs: number | null = null;
			let yesBookGen = 0;
			let noBookGen = 0;

			let tickSize: number | null = null;
			let acceptingOrders: boolean | null = null;
			let metadataMinOrderShares = 0;
			let metadataObservedAtMs: number | null = null;

			let rewardsMaxSpreadCents = init.rewardsMaxSpreadCents;
			let rewardsMinSizeShares = init.rewardsMinSizeShares;
			let endDateMs = init.endDateMs;

			const initialEndDateMs =
				init.endDateMs !== null && Number.isFinite(init.endDateMs)
					? init.endDateMs
					: null;
			const yesEngine: StreamingFeatureEngine = createStreamingFeatureEngine({
				endDateMs: initialEndDateMs,
			});
			const noEngine: StreamingFeatureEngine = createStreamingFeatureEngine({
				endDateMs: initialEndDateMs,
			});

			const notify = (observedAtMs: number) => {
				if (stopped) return;
				for (const listener of listeners) listener(observedAtMs);
			};

			const applyBookRead = (read: BookTopRead) => {
				if (stopped) return;
				const tokenId =
					read.status === "available" ? read.top.tokenId : read.tokenId;
				if (tokenId !== init.yesTokenId && tokenId !== init.noTokenId) {
					return;
				}
				const isYes = tokenId === init.yesTokenId;
				if (read.status === "available") {
					const top = read.top;
					const book = { bestBid: top.bestBid, bestAsk: top.bestAsk };
					if (isYes) {
						yesBookGen += 1;
						yesBook = book;
						yesBidShares = top.bestBidSize;
						yesAskShares = top.bestAskSize;
						yesBookAtMs = top.receivedAtWallMs;
						yesEngine.observeBook(
							{
								observedAtMs: top.receivedAtWallMs,
								bestBid: top.bestBid,
								bestBidShares: top.bestBidSize,
								bestAsk: top.bestAsk,
								bestAskShares: top.bestAskSize,
								bidDepthWithin2c: top.bidDepthWithin2c ?? null,
								askDepthWithin2c: top.askDepthWithin2c ?? null,
								topBids: top.topBids ?? null,
								topAsks: top.topAsks ?? null,
							},
							top.receivedAtWallMs,
						);
					} else {
						noBookGen += 1;
						noBook = book;
						noBidShares = top.bestBidSize;
						noAskShares = top.bestAskSize;
						noBookAtMs = top.receivedAtWallMs;
						noEngine.observeBook(
							{
								observedAtMs: top.receivedAtWallMs,
								bestBid: top.bestBid,
								bestBidShares: top.bestBidSize,
								bestAsk: top.bestAsk,
								bestAskShares: top.bestAskSize,
								bidDepthWithin2c: top.bidDepthWithin2c ?? null,
								askDepthWithin2c: top.askDepthWithin2c ?? null,
								topBids: top.topBids ?? null,
								topAsks: top.topAsks ?? null,
							},
							top.receivedAtWallMs,
						);
					}
					notify(top.receivedAtWallMs);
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
						yesBidShares = null;
						yesAskShares = null;
						yesBookAtMs = null;
						yesEngine.observeBook(null, read.receivedAtWallMs);
					} else {
						noBookGen += 1;
						noBook = null;
						noBidShares = null;
						noAskShares = null;
						noBookAtMs = null;
						noEngine.observeBook(null, read.receivedAtWallMs);
					}
					notify(read.receivedAtWallMs);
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
					const topUnchanged =
						yesBook !== null &&
						yesBook.bestBid === nextYes.bestBid &&
						yesBook.bestAsk === nextYes.bestAsk &&
						yesBidShares === nextYes.bestBidShares &&
						yesAskShares === nextYes.bestAskShares;
					yesBook = { bestBid: nextYes.bestBid, bestAsk: nextYes.bestAsk };
					yesBidShares = nextYes.bestBidShares;
					yesAskShares = nextYes.bestAskShares;
					yesBookAtMs = atMs;
					// R2-B1: skip idle REST fallback polls when top-of-book is unchanged.
					if (!topUnchanged) {
						yesEngine.observeBook(
							{
								observedAtMs: atMs,
								bestBid: nextYes.bestBid,
								bestBidShares: nextYes.bestBidShares,
								bestAsk: nextYes.bestAsk,
								bestAskShares: nextYes.bestAskShares,
								bidDepthWithin2c: null,
								askDepthWithin2c: null,
								topBids: null,
								topAsks: null,
							},
							atMs,
						);
					}
					changed = true;
				}
				if (nextNo !== null && noBookGen === startNoGen) {
					const topUnchanged =
						noBook !== null &&
						noBook.bestBid === nextNo.bestBid &&
						noBook.bestAsk === nextNo.bestAsk &&
						noBidShares === nextNo.bestBidShares &&
						noAskShares === nextNo.bestAskShares;
					noBook = { bestBid: nextNo.bestBid, bestAsk: nextNo.bestAsk };
					noBidShares = nextNo.bestBidShares;
					noAskShares = nextNo.bestAskShares;
					noBookAtMs = atMs;
					// R2-B1: skip idle REST fallback polls when top-of-book is unchanged.
					if (!topUnchanged) {
						noEngine.observeBook(
							{
								observedAtMs: atMs,
								bestBid: nextNo.bestBid,
								bestBidShares: nextNo.bestBidShares,
								bestAsk: nextNo.bestAsk,
								bestAskShares: nextNo.bestAskShares,
								bidDepthWithin2c: null,
								askDepthWithin2c: null,
								topBids: null,
								topAsks: null,
							},
							atMs,
						);
					}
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
						metadataMinOrderShares = Math.max(
							yesMeta.metadata.minOrderSize,
							noMeta.metadata.minOrderSize,
						);
						metadataObservedAtMs = Math.min(
							yesMeta.metadata.observedAtMs,
							noMeta.metadata.observedAtMs,
						);
						notify(metadataObservedAtMs);
					}
				} catch {
					// Fail closed via metadataObservedAtMs aging past 60s.
				}
			};

			const offBook = stream.onBook(applyBookRead);
			const offTrade = stream.onTrade((ev) => {
				if (stopped) return;
				const engine =
					ev.asset_id === init.yesTokenId
						? yesEngine
						: ev.asset_id === init.noTokenId
							? noEngine
							: null;
				if (!engine) return;
				const observedAtMs =
					Number.isFinite(ev.timestamp) && ev.timestamp > 0
						? ev.timestamp
						: now();
				engine.observeTrade({
					observedAtMs,
					price: ev.price,
					size: ev.size,
					side: ev.side,
				});
			});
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

			const weatherSpec = parseWeatherMarketSpec({
				resolutionSource: init.resolutionSource,
				groupItemTitle: init.groupItemTitle,
				question: init.question,
			});
			const metarSub: MetarSlotSubscription | null = weatherSpec
				? metarFeed.register(weatherSpec, (observedAtMs) =>
						notify(observedAtMs),
					)
				: null;

			return {
				current(): RewardsMakerMarketFacts {
					const weatherState = metarSub?.current() ?? null;
					return {
						conditionId: init.conditionId,
						yesTokenId: init.yesTokenId,
						noTokenId: init.noTokenId,
						tickSize,
						acceptingOrders,
						minOrderUsdc,
						rewardsMaxSpreadCents,
						rewardsMinSizeShares: Math.max(
							rewardsMinSizeShares,
							metadataMinOrderShares,
						),
						weatherFloor: weatherState
							? {
									unit: weatherState.unit,
									bracketMaxInclusive: weatherState.bracketMaxInclusive,
									observedHigh: weatherState.observedHigh,
								}
							: null,
						yesBook,
						noBook,
						endDateMs,
						bookObservedAtMs:
							yesBookAtMs !== null && noBookAtMs !== null
								? Math.min(yesBookAtMs, noBookAtMs)
								: null,
						metadataObservedAtMs,
						weatherObservedAtMs: weatherState?.observedAtMs ?? null,
						yesFeatures: yesEngine.snapshot(now()),
						noFeatures: noEngine.snapshot(now()),
					};
				},
				subscribe(onChange) {
					listeners.add(onChange);
					return () => {
						listeners.delete(onChange);
					};
				},
				updateRewardParams(update: RewardsMakerRewardParamsUpdate) {
					rewardsMaxSpreadCents = update.rewardsMaxSpreadCents;
					rewardsMinSizeShares = update.rewardsMinSizeShares;
					endDateMs = update.endDateMs;
					const validEnd =
						update.endDateMs !== null && Number.isFinite(update.endDateMs)
							? update.endDateMs
							: null;
					yesEngine.setEndDateMs(validEnd);
					noEngine.setEndDateMs(validEnd);
					notify(now());
				},
				stop() {
					if (stopped) return;
					stopped = true;
					clearInterval(restTimer);
					clearInterval(metaTimer);
					offBook();
					offTrade();
					metarSub?.stop();
					stream.unsubscribeAsset(init.yesTokenId);
					stream.unsubscribeAsset(init.noTokenId);
					listeners.clear();
				},
			};
		},
		close: async () => {
			metarFeed.close();
			await stream.close();
		},
	};
}

export interface RewardsMakerQuoteJobDeps {
	readonly assignment: RewardsMakerAssignment;
	readonly facts: RewardsMakerFactsFeed;
	readonly ledger: OrderLedger;
	readonly decisionWriter: DecisionRowWriter;
	readonly venue: QuoteVenuePort;
	readonly executionMode: "live" | "paper";
	readonly implementationRevision: string;
	readonly logger: LoggerPort;
	readonly plannerDigest?: string;
	readonly onDecisionReason?: (
		reason: string,
		diagnostics?: Readonly<Record<string, unknown>>,
	) => void;
	readonly now?: () => number;
}

export interface RewardsMakerQuoteJobHandle {
	state(): QuoteSessionState;
	updateRewardParams(update: RewardsMakerRewardParamsUpdate): void;
	stop(mode?: "handover"): Promise<void>;
}

export function startRewardsMakerQuoteJob(
	deps: RewardsMakerQuoteJobDeps,
): RewardsMakerQuoteJobHandle {
	const now = deps.now ?? Date.now;
	const { assignment } = deps;
	const plannerDigest = deps.plannerDigest ?? REWARDS_MAKER_PLANNER_DIGEST;
	const targetId = rewardsMakerTargetId(assignment.conditionId);
	const marketId = `prediction-market:polymarket:${assignment.conditionId}`;
	const tenant = {
		billing_account_id: assignment.billingAccountId,
		created_by_user_id: assignment.createdByUserId,
	};

	const runtime = createRewardsMakerRuntime({
		assignment,
		targetId,
		implementationRevision: deps.implementationRevision,
		plannerDigest,
		facts: deps.facts,
		readMarketExposure: () =>
			deps.ledger.readMakerMarketExposure
				? deps.ledger.readMakerMarketExposure({
						billing_account_id: tenant.billing_account_id,
						created_by_user_id: tenant.created_by_user_id,
						market_id: marketId,
					})
				: deps.ledger.forTenant(tenant).marketExposure(marketId),
		...(deps.onDecisionReason
			? { onDecisionReason: deps.onDecisionReason }
			: {}),
		now,
	});

	const session = startQuoteSession({
		algorithmId: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
		orderRefreshMs: REWARDS_ORDER_REFRESH_MS,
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
			algorithm_id: REWARDS_MAKER_RUNTIME_ALGORITHM_ID,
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
		updateRewardParams: (update) => deps.facts.updateRewardParams?.(update),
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
