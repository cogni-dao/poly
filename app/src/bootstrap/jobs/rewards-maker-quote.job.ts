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

import { randomUUID } from "node:crypto";
import type { BookTopRead, LoggerPort } from "@cogni/poly-market-provider";
import {
	createPolymarketTokenMetadataReader,
	createPolymarketWsClient,
	PolymarketClobPublicClient,
} from "@cogni/poly-market-provider/adapters/polymarket";
import {
	createMetarWeatherFeed,
	type MetarSlotSubscription,
	parseWeatherMarketSpec,
} from "@/adapters/server/market-data/metar-weather-feed";
import type { RewardsMakerBookTop } from "@/features/algorithms/rewards-maker";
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
	type DecisionRowWriter,
	type OrderLedger,
	type QuoteSessionState,
	type QuoteVenuePort,
	startQuoteSession,
} from "@/features/trading";
import { rewardsMakerTargetId } from "@/shared/util/poly-target-id";

const CLOB_BASE_URL = "https://clob.polymarket.com";
const REST_BOOK_REFRESH_MS = 15_000;
const REST_BOOK_TIMEOUT_MS = 5_000;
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

function parseTopFromRestBook(payload: unknown): RewardsMakerBookTop | null {
	if (!payload || typeof payload !== "object") return null;
	const record = payload as {
		bids?: Array<{ price?: unknown; size?: unknown }>;
		asks?: Array<{ price?: unknown; size?: unknown }>;
	};
	let bestBid = Number.NEGATIVE_INFINITY;
	for (const level of record.bids ?? []) {
		const price = Number(level.price);
		const size = Number(level.size);
		if (Number.isFinite(price) && Number.isFinite(size) && size > 0) {
			if (price > bestBid) bestBid = price;
		}
	}
	let bestAsk = Number.POSITIVE_INFINITY;
	for (const level of record.asks ?? []) {
		const price = Number(level.price);
		const size = Number(level.size);
		if (Number.isFinite(price) && Number.isFinite(size) && size > 0) {
			if (price < bestAsk) bestAsk = price;
		}
	}
	if (
		!Number.isFinite(bestBid) ||
		!Number.isFinite(bestAsk) ||
		bestBid <= 0 ||
		bestAsk >= 1 ||
		bestAsk <= bestBid
	) {
		return null;
	}
	return { bestBid, bestAsk };
}

async function fetchRestBookTop(
	tokenId: string,
	logger: LoggerPort,
): Promise<RewardsMakerBookTop | null> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), REST_BOOK_TIMEOUT_MS);
	try {
		const url = `${CLOB_BASE_URL}/book?token_id=${encodeURIComponent(tokenId)}`;
		const res = await fetch(url, {
			method: "GET",
			signal: controller.signal,
			headers: { accept: "application/json" },
		});
		if (!res.ok) {
			logger.warn(
				{ token_id: tokenId, http_status: res.status },
				"rewards-maker REST /book returned non-2xx",
			);
			return null;
		}
		const json = await res.json();
		return parseTopFromRestBook(json);
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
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
						yesBookAtMs = top.receivedAtWallMs;
					} else {
						noBookGen += 1;
						noBook = book;
						noBookAtMs = top.receivedAtWallMs;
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
						yesBookAtMs = null;
					} else {
						noBookGen += 1;
						noBook = null;
						noBookAtMs = null;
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
					yesBook = nextYes;
					yesBookAtMs = atMs;
					changed = true;
				}
				if (nextNo !== null && noBookGen === startNoGen) {
					noBook = nextNo;
					noBookAtMs = atMs;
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
					notify(now());
				},
				stop() {
					if (stopped) return;
					stopped = true;
					clearInterval(restTimer);
					clearInterval(metaTimer);
					offBook();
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
