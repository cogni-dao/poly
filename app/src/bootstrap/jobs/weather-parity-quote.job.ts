// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/weather-parity-quote.job`
 * Purpose: Leader-only wiring for one `poly.weather-parity` session:
 *   CLOB WS BookTop + 15s REST `/book` refresh + 30s token metadata +
 *   lazy unauthenticated public `kalshi-weather-feed` ladders feeding
 *   `createWeatherParityRuntime` and `startQuoteSession`.
 * Scope: Wiring only. Zero direct imports of `planWeatherParityOrders`
 *   (`REGISTRY_IS_THE_ONLY_PLANNER_SEAM`), zero environment/venue comparisons
 *   (`NO_ENV_FORK`), zero cross-family imports.
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5077, work/items/subtask.5023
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
	createKalshiWeatherFeed,
	type KalshiWeatherSubscription,
} from "@/adapters/server/market-data/kalshi-weather-feed";
import type {
	WeatherParityBookTop,
	WeatherParityTemperatureMode,
} from "@/features/algorithms/weather-parity";
import {
	createWeatherParityRuntime,
	WEATHER_PARITY_PLANNER_DIGEST,
	WEATHER_PARITY_RUNTIME_ALGORITHM_ID,
	type WeatherParityAssignment,
	type WeatherParityFactsFeed,
	type WeatherParityMarketFacts,
} from "@/features/algorithms/weather-parity/runtime";
import {
	type DecisionRowWriter,
	type OrderLedger,
	type QuoteSessionState,
	type QuoteVenuePort,
	startQuoteSession,
} from "@/features/trading";
import { weatherParityTargetId } from "@/shared/util/poly-target-id";
import { fetchRestBookTop, REST_BOOK_REFRESH_MS } from "./rest-book-top";

const METADATA_TTL_MS = 30_000;
const METADATA_REFRESH_MS = 25_000;
const WEATHER_PARITY_ORDER_REFRESH_MS = 30 * 60_000;

export interface WeatherParityFeedInit {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly bracketLabel: string;
	readonly stationIcao: string;
	readonly stationTimezone: string;
	readonly temperatureMode: WeatherParityTemperatureMode;
	readonly unit: "F";
	readonly bracketMinInclusive: number | null;
	readonly bracketMaxInclusive: number | null;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly umaDisputed: boolean | null;
	readonly pendingReview: boolean | null;
	readonly initialTickSize?: number | null;
	readonly initialMinOrderShares?: number | null;
}

export interface WeatherParitySources {
	createFeed(init: WeatherParityFeedInit): WeatherParityFactsFeed;
	close(): Promise<void>;
}

/**
 * Pure mapper converting a BookTop snapshot to `WeatherParityBookTop`.
 * Returns `null` if `bestBidSize` is not a number so callers fail closed as
 * `"malformed"` instead of omitting `bidQueueAheadSh`; preserves raw numbers
 * (`NaN`, `Infinity`, `< 0`) so schema/planner validation fails closed.
 */
export function mapWeatherParityBookTop(
	bestBid: number,
	bestAsk: number,
	bestBidSize: unknown,
): WeatherParityBookTop | null {
	if (typeof bestBidSize !== "number") return null;
	return { bestBid, bestAsk, bidQueueAheadSh: bestBidSize };
}

export function createWeatherParitySources(args: {
	readonly logger: LoggerPort;
	readonly now?: () => number;
}): WeatherParitySources {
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
	const kalshiFeed = createKalshiWeatherFeed({
		logger: args.logger,
		now,
	});

	return {
		createFeed(init) {
			const listeners = new Set<(observedAtMs: number) => void>();
			let stopped = false;

			let yesBook: WeatherParityBookTop | null = null;
			let noBook: WeatherParityBookTop | null = null;
			let yesBookAtMs: number | null = null;
			let noBookAtMs: number | null = null;
			let yesBookGen = 0;
			let noBookGen = 0;
			let yesBookUnavailableReason: string | null = null;
			let noBookUnavailableReason: string | null = null;

			let tickSize: number | null = init.initialTickSize ?? null;
			let minOrderShares: number | null = init.initialMinOrderShares ?? null;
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
					const book = mapWeatherParityBookTop(
						read.top.bestBid,
						read.top.bestAsk,
						read.top.bestBidSize,
					);
					if (book === null) {
						if (isYes) {
							yesBookGen += 1;
							yesBook = null;
							yesBookAtMs = null;
							yesBookUnavailableReason = "malformed";
						} else {
							noBookGen += 1;
							noBook = null;
							noBookAtMs = null;
							noBookUnavailableReason = "malformed";
						}
						notify(read.top.receivedAtWallMs);
						return;
					}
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
					const mappedYes = mapWeatherParityBookTop(
						nextYes.bestBid,
						nextYes.bestAsk,
						nextYes.bestBidShares,
					);
					if (mappedYes === null) {
						yesBookGen += 1;
						yesBook = null;
						yesBookAtMs = null;
						yesBookUnavailableReason = "malformed";
					} else {
						yesBook = mappedYes;
						yesBookAtMs = atMs;
						yesBookUnavailableReason = null;
					}
					changed = true;
				}
				if (nextNo !== null && noBookGen === startNoGen) {
					const mappedNo = mapWeatherParityBookTop(
						nextNo.bestBid,
						nextNo.bestAsk,
						nextNo.bestBidShares,
					);
					if (mappedNo === null) {
						noBookGen += 1;
						noBook = null;
						noBookAtMs = null;
						noBookUnavailableReason = "malformed";
					} else {
						noBook = mappedNo;
						noBookAtMs = atMs;
						noBookUnavailableReason = null;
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
						minOrderShares = Math.max(
							yesMeta.metadata.minOrderSize,
							noMeta.metadata.minOrderSize,
						);
						notify(
							Math.min(
								yesMeta.metadata.observedAtMs,
								noMeta.metadata.observedAtMs,
							),
						);
					}
				} catch {
					// Fail closed on stale metadata/acceptingOrders.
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

			const kalshiSub: KalshiWeatherSubscription = kalshiFeed.subscribe(
				{
					stationIcao: init.stationIcao,
					temperatureMode: init.temperatureMode,
					dayStartUtcMs: init.dayStartUtcMs,
				},
				(observedAtMs) => notify(observedAtMs),
			);

			return {
				current(): WeatherParityMarketFacts {
					const ladder = kalshiSub.current();
					return {
						conditionId: init.conditionId,
						eventId: init.eventId,
						eventSlug: init.eventSlug,
						bracketLabel: init.bracketLabel,
						stationIcao: init.stationIcao,
						stationTimezone: init.stationTimezone,
						temperatureMode: init.temperatureMode,
						unit: init.unit,
						bracketMinInclusive: init.bracketMinInclusive,
						bracketMaxInclusive: init.bracketMaxInclusive,
						yesTokenId: init.yesTokenId,
						noTokenId: init.noTokenId,
						tickSize,
						minOrderShares,
						dayStartUtcMs: init.dayStartUtcMs,
						dayEndUtcMs: init.dayEndUtcMs,
						referenceLadder: ladder
							? {
									stationIcao: ladder.stationIcao,
									temperatureMode: ladder.temperatureMode,
									localDateIso: ladder.localDateIso,
									unit: ladder.unit,
									brackets: ladder.brackets,
									observedAtMs: ladder.observedAtMs,
									receiptAtMs: ladder.receiptAtMs,
								}
							: null,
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
			kalshiFeed.close();
			await stream.close();
		},
	};
}

export interface WeatherParityQuoteJobDeps {
	readonly assignment: WeatherParityAssignment;
	readonly facts: WeatherParityFactsFeed;
	readonly ledger: OrderLedger;
	readonly decisionWriter: DecisionRowWriter;
	readonly venue: QuoteVenuePort;
	readonly executionMode: "live" | "paper";
	readonly implementationRevision: string;
	readonly slotCapacityUsd: () => number | null;
	readonly logger: LoggerPort;
	readonly plannerDigest?: string;
	readonly onDecisionReason?: (
		reason: string,
		diagnostics?: Readonly<Record<string, unknown>>,
	) => void;
	readonly now?: () => number;
}

export interface WeatherParityQuoteJobHandle {
	state(): QuoteSessionState;
	stop(mode?: "handover"): Promise<void>;
}

export function startWeatherParityQuoteJob(
	deps: WeatherParityQuoteJobDeps,
): WeatherParityQuoteJobHandle {
	const now = deps.now ?? Date.now;
	const { assignment } = deps;
	const plannerDigest = deps.plannerDigest ?? WEATHER_PARITY_PLANNER_DIGEST;
	const targetId = weatherParityTargetId(assignment.conditionId);
	const marketId = `prediction-market:polymarket:${assignment.conditionId}`;
	const tenant = {
		billing_account_id: assignment.billingAccountId,
		created_by_user_id: assignment.createdByUserId,
	};

	const runtime = createWeatherParityRuntime({
		assignment,
		targetId,
		implementationRevision: deps.implementationRevision,
		plannerDigest,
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
							algorithm_id: WEATHER_PARITY_RUNTIME_ALGORITHM_ID,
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
		algorithmId: WEATHER_PARITY_RUNTIME_ALGORITHM_ID,
		orderRefreshMs: WEATHER_PARITY_ORDER_REFRESH_MS,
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
			algorithm_id: WEATHER_PARITY_RUNTIME_ALGORITHM_ID,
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
