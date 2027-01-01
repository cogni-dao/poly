// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/metar-lock-quote.job`
 * Purpose: Leader-only wiring for one `poly.metar-lock` session:
 *   CLOB WS BookTop + 15s REST `/book` refresh + 30s token metadata +
 *   batched `metar-weather-feed` raw `metarObs[]` feeding
 *   `createMetarLockRuntime` and `startQuoteSession`.
 * Scope: Wiring only. Zero direct imports of `planMetarLockOrders`
 *   (`REGISTRY_IS_THE_ONLY_PLANNER_SEAM`), zero environment/venue comparisons
 *   (`NO_ENV_FORK`), zero cross-family imports.
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5073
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
	type MetarObsSubscription,
} from "@/adapters/server/market-data/metar-weather-feed";
import type { MetarLockBookTop } from "@/features/algorithms/metar-lock";
import {
	createMetarLockRuntime,
	METAR_LOCK_PLANNER_DIGEST,
	METAR_LOCK_POST_TROUGH_PLANNER_DIGEST,
	METAR_LOCK_RUNTIME_ALGORITHM_ID,
	type MetarLockAssignment,
	type MetarLockFactsFeed,
	type MetarLockMarketFacts,
} from "@/features/algorithms/metar-lock/runtime";
import {
	type DecisionRowWriter,
	type OrderLedger,
	type QuoteSessionState,
	type QuoteVenuePort,
	startQuoteSession,
} from "@/features/trading";
import { metarLockTargetId } from "@/shared/util/poly-target-id";
import { fetchRestBookTop, REST_BOOK_REFRESH_MS } from "./rest-book-top";

const METADATA_TTL_MS = 30_000;
const METADATA_REFRESH_MS = 25_000;
const METAR_LOCK_ORDER_REFRESH_MS = 30 * 60_000;

export interface MetarLockFeedInit {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly bracketLabel: string;
	readonly unit: "C" | "F";
	readonly bracketMinInclusive: number | null;
	readonly bracketMaxInclusive: number | null;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly stationIcao: string;
	readonly stationUtcOffsetMin: number;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly pendingReview: boolean | null;
	readonly initialTickSize?: number | null;
	readonly initialMinOrderShares?: number | null;
	readonly contractKind?: "daily_high" | "daily_low" | undefined;
}

export interface MetarLockPerSideBookState {
	readonly yesBook: MetarLockBookTop | null;
	readonly noBook: MetarLockBookTop | null;
	readonly yesBookAtMs: number | null;
	readonly noBookAtMs: number | null;
	readonly yesBookUnavailableReason: string | null;
	readonly noBookUnavailableReason: string | null;
}

export interface MetarLockDerivedBookFacts {
	readonly bookObservedAtMs: number | null;
	readonly yesBookObservedAtMs: number | null;
	readonly noBookObservedAtMs: number | null;
	readonly bookUnavailableReason: string | null;
	readonly yesBookUnavailableReason: string | null;
	readonly noBookUnavailableReason: string | null;
	readonly yesBook: MetarLockBookTop | null;
	readonly noBook: MetarLockBookTop | null;
}

function pickBookUnavailableReason(
	yesReason: string | null,
	noReason: string | null,
): string {
	if (yesReason === "crossed" || noReason === "crossed") return "crossed";
	if (yesReason === "malformed" || noReason === "malformed") return "malformed";
	if (yesReason === "one_sided" || noReason === "one_sided") return "one_sided";
	return yesReason ?? noReason ?? "no_snapshot";
}

/**
 * Pure mapper converting a WS BookTop snapshot to `MetarLockBookTop`.
 * Returns `null` if `bestBidSize` is not a number so callers fail closed as
 * `"malformed"` instead of omitting `bidQueueAheadSh`; preserves raw numbers
 * (`NaN`, `Infinity`, `< 0`) so schema/planner validation fails closed.
 */
export function mapMetarLockBookTop(
	bestBid: number,
	bestAsk: number,
	bestBidSize: unknown,
): MetarLockBookTop | null {
	if (typeof bestBidSize !== "number") return null;
	return { bestBid, bestAsk, bidQueueAheadSh: bestBidSize };
}

/**
 * Pure per-side book fact builder preserving independent YES/NO freshness and
 * unavailable reasons so one token going one-sided never masks the opposite side.
 */
export function deriveMetarLockBookFacts(
	state: MetarLockPerSideBookState,
): MetarLockDerivedBookFacts {
	const yesBookUnavailableReason =
		state.yesBookAtMs !== null
			? null
			: (state.yesBookUnavailableReason ?? "no_snapshot");
	const noBookUnavailableReason =
		state.noBookAtMs !== null
			? null
			: (state.noBookUnavailableReason ?? "no_snapshot");
	const bookObservedAtMs =
		state.yesBookAtMs !== null && state.noBookAtMs !== null
			? Math.min(state.yesBookAtMs, state.noBookAtMs)
			: (state.yesBookAtMs ?? state.noBookAtMs);
	const bookUnavailableReason =
		state.yesBookAtMs === null && state.noBookAtMs === null
			? pickBookUnavailableReason(
					yesBookUnavailableReason,
					noBookUnavailableReason,
				)
			: null;
	return {
		bookObservedAtMs,
		yesBookObservedAtMs: state.yesBookAtMs,
		noBookObservedAtMs: state.noBookAtMs,
		bookUnavailableReason,
		yesBookUnavailableReason,
		noBookUnavailableReason,
		yesBook: state.yesBook,
		noBook: state.noBook,
	};
}

export interface MetarLockSources {
	createFeed(init: MetarLockFeedInit): MetarLockFactsFeed;
	close(): Promise<void>;
}

export function createMetarLockSources(args: {
	readonly logger: LoggerPort;
	readonly now?: () => number;
}): MetarLockSources {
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
	const metarFeed = createMetarWeatherFeed({
		logger: args.logger,
		now,
	});

	return {
		createFeed(init) {
			const listeners = new Set<(observedAtMs: number) => void>();
			let stopped = false;

			let yesBook: MetarLockBookTop | null = null;
			let noBook: MetarLockBookTop | null = null;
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
					const book = mapMetarLockBookTop(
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
					yesBook = {
						bestBid: nextYes.bestBid,
						bestAsk: nextYes.bestAsk,
						bidQueueAheadSh: nextYes.bestBidShares,
					};
					yesBookAtMs = atMs;
					yesBookUnavailableReason = null;
					changed = true;
				}
				if (nextNo !== null && noBookGen === startNoGen) {
					noBook = {
						bestBid: nextNo.bestBid,
						bestAsk: nextNo.bestAsk,
						bidQueueAheadSh: nextNo.bestBidShares,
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

			const metarSub: MetarObsSubscription = metarFeed.registerObservations(
				{
					icao: init.stationIcao,
					dayStartUtcMs: init.dayStartUtcMs,
					dayEndUtcMs: init.dayEndUtcMs,
					...(init.contractKind === "daily_low"
						? { temperatureMode: "daily_low" as const }
						: {}),
				},
				(observedAtMs) => notify(observedAtMs),
			);

			return {
				current(): MetarLockMarketFacts {
					const obsSnap = metarSub.current();
					const bookFacts = deriveMetarLockBookFacts({
						yesBook,
						noBook,
						yesBookAtMs,
						noBookAtMs,
						yesBookUnavailableReason,
						noBookUnavailableReason,
					});
					return {
						conditionId: init.conditionId,
						eventId: init.eventId,
						eventSlug: init.eventSlug,
						bracketLabel: init.bracketLabel,
						unit: init.unit,
						bracketMinInclusive: init.bracketMinInclusive,
						bracketMaxInclusive: init.bracketMaxInclusive,
						yesTokenId: init.yesTokenId,
						noTokenId: init.noTokenId,
						tickSize,
						minOrderShares,
						acceptingOrders,
						pendingReview: init.pendingReview,
						dayEndUtcMs: init.dayEndUtcMs,
						stationIcao: init.stationIcao,
						stationUtcOffsetMin: init.stationUtcOffsetMin,
						metarObs: obsSnap?.metarObs ?? [],
						...bookFacts,
						metarReceiptAtMs: obsSnap?.receiptAtMs ?? null,
						...(init.contractKind !== undefined
							? { contractKind: init.contractKind }
							: {}),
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
					metarSub.stop();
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

export interface MetarLockQuoteJobDeps {
	readonly assignment: MetarLockAssignment;
	readonly facts: MetarLockFactsFeed;
	readonly ledger: OrderLedger;
	readonly decisionWriter: DecisionRowWriter;
	readonly venue: QuoteVenuePort;
	readonly executionMode: "live" | "paper";
	readonly implementationRevision: string;
	readonly logger: LoggerPort;
	readonly allowDiagnosticCross?: boolean;
	readonly plannerDigest?: string;
	readonly onDecisionReason?: (
		reason: string,
		diagnostics?: Readonly<Record<string, unknown>>,
	) => void;
	readonly now?: () => number;
}

export interface MetarLockQuoteJobHandle {
	state(): QuoteSessionState;
	stop(mode?: "handover"): Promise<void>;
}

export function startMetarLockQuoteJob(
	deps: MetarLockQuoteJobDeps,
): MetarLockQuoteJobHandle {
	const now = deps.now ?? Date.now;
	const { assignment } = deps;
	const plannerDigest =
		deps.plannerDigest ??
		(assignment.config.temperatureMode === "daily_low"
			? METAR_LOCK_POST_TROUGH_PLANNER_DIGEST
			: METAR_LOCK_PLANNER_DIGEST);
	const targetId = metarLockTargetId(assignment.conditionId);
	const marketId = `prediction-market:polymarket:${assignment.conditionId}`;
	const tenant = {
		billing_account_id: assignment.billingAccountId,
		created_by_user_id: assignment.createdByUserId,
	};

	const runtime = createMetarLockRuntime({
		assignment,
		targetId,
		implementationRevision: deps.implementationRevision,
		plannerDigest,
		facts: deps.facts,
		allowDiagnosticCross: deps.allowDiagnosticCross === true,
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
		algorithmId: METAR_LOCK_RUNTIME_ALGORITHM_ID,
		orderRefreshMs: METAR_LOCK_ORDER_REFRESH_MS,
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
			algorithm_id: METAR_LOCK_RUNTIME_ALGORITHM_ID,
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
