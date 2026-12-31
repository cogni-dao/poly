// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/weather-parity/runtime/runtime`
 * Purpose: Runtime decision composer for `poly.weather-parity`. Evaluates
 *   strictly through `ALGORITHM_DEFINITIONS["poly.weather-parity"]`, routes
 *   both BUY entries (`weather_parity_maker`) and post-only native SELL exits
 *   (`weather_parity_exit`) onto `QuoteDecision.orders` (zero `takes`),
 *   computes DST-exact `preLockEndUtcMs` from station IANA timezone, tracks
 *   immutable `firstEntryFilledAtMs` from persisted `MIN` BUY fill timestamp
 *   (never `lots[].a` / `last_fill_increase_ms`), threads guard-computed
 *   `slotCapacityUsd`, and deduplicates matching non-stale resting orders.
 * Scope: Runtime composition over injected ports. Zero cross-family imports,
 *   zero raw planner imports (`REGISTRY_IS_THE_ONLY_PLANNER_SEAM`), zero
 *   environment/venue comparisons (`NO_ENV_FORK`).
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5077, work/items/subtask.5023
 * @public
 */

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
import { WeatherParityInputSchema } from "../definition";
import type {
	WeatherParityBookTop,
	WeatherParityConfig,
	WeatherParityInput,
	WeatherParityOpenOrder,
	WeatherParityReferenceLadder,
	WeatherParityTemperatureMode,
} from "../planner/plan";
import { WEATHER_PARITY_PLANNER_DIGEST } from "./planner-digest";

const DEFINITION = ALGORITHM_DEFINITIONS["poly.weather-parity"];
const EPS = 1e-9;

export const WEATHER_PARITY_RUNTIME_ALGORITHM_ID =
	"poly.weather-parity" as const;

export { WEATHER_PARITY_PLANNER_DIGEST };

export interface WeatherParityMarketFacts {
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
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly referenceLadder: WeatherParityReferenceLadder | null;
	readonly acceptingOrders: boolean | null;
	readonly umaDisputed: boolean | null;
	readonly pendingReview: boolean | null;
	readonly yesBook: WeatherParityBookTop | null;
	readonly noBook: WeatherParityBookTop | null;
	readonly yesBookObservedAtMs: number | null;
	readonly noBookObservedAtMs: number | null;
	readonly yesBookUnavailableReason?: string | null | undefined;
	readonly noBookUnavailableReason?: string | null | undefined;
}

export interface WeatherParityFactsFeed {
	current(): WeatherParityMarketFacts | null;
	subscribe(onChange: (observedAtMs: number) => void): () => void;
	stop(): void;
}

export interface WeatherParityAssignment {
	readonly assignmentId: string;
	readonly billingAccountId: string;
	readonly createdByUserId: string;
	readonly conditionId: string;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly config: WeatherParityConfig;
}

export interface WeatherParityRuntimeDeps {
	readonly assignment: WeatherParityAssignment;
	readonly targetId: string;
	readonly implementationRevision: string;
	readonly plannerDigest?: string;
	readonly facts: WeatherParityFactsFeed;
	readonly readMarketExposure: () => Promise<readonly MarketExposureRow[]>;
	/**
	 * Immutable persisted MIN BUY fill timestamp (ms epoch) for `(account, mode, condition, token)`.
	 * Accepts either a raw `number` (treated as `"trade_match"`) or tagged `{ tsMs, source }`
	 * so `"order_observed"` intent time never overwrites an observed in-session fill timestamp.
	 */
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
	/** Guard-computed remaining capacity USD for this slot. */
	readonly slotCapacityUsd: () => number | null;
	readonly onDecisionReason?: (
		reason: string,
		diagnostics?: Readonly<Record<string, unknown>>,
	) => void;
	readonly now?: () => number;
}

export interface WeatherParityRuntime {
	refreshAccount(): Promise<void>;
	decide(input: QuoteDecisionInput): Promise<QuoteDecision>;
	frameCancels(input: QuoteFrameInput): QuoteDecision | null;
}

interface LocalDateParts {
	readonly year: number;
	readonly month: number;
	readonly day: number;
	readonly hour: number;
	readonly minute: number;
	readonly second: number;
}

const LOCAL_PARTS_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function getLocalDateParts(
	utcMs: number,
	timeZone: string,
): LocalDateParts | null {
	try {
		let fmt = LOCAL_PARTS_FORMATTERS.get(timeZone);
		if (!fmt) {
			fmt = new Intl.DateTimeFormat("en-CA", {
				timeZone,
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
				hourCycle: "h23",
			});
			LOCAL_PARTS_FORMATTERS.set(timeZone, fmt);
		}
		const values: Record<string, number> = {};
		for (const part of fmt.formatToParts(new Date(utcMs))) {
			if (part.type !== "literal") {
				values[part.type] = Number(part.value);
			}
		}
		const { year, month, day, minute, second } = values;
		const rawHour = values.hour;
		if (
			year === undefined ||
			month === undefined ||
			day === undefined ||
			rawHour === undefined ||
			minute === undefined ||
			second === undefined ||
			!Number.isInteger(year) ||
			!Number.isInteger(month) ||
			!Number.isInteger(day) ||
			!Number.isInteger(rawHour) ||
			!Number.isInteger(minute) ||
			!Number.isInteger(second)
		) {
			return null;
		}
		return {
			year,
			month,
			day,
			hour: rawHour === 24 ? 0 : rawHour,
			minute,
			second,
		};
	} catch {
		return null;
	}
}

/**
 * Computes DST-exact UTC epoch ms for `localHour` (0..24, fractional supported)
 * on the station-local civil day starting at `dayStartUtcMs`.
 */
export function computeDstExactPreLockEndUtcMs(args: {
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly stationTimezone: string;
	readonly localHour: number;
}): number | null {
	const { dayStartUtcMs, dayEndUtcMs, stationTimezone, localHour } = args;
	if (
		!Number.isFinite(dayStartUtcMs) ||
		!Number.isFinite(dayEndUtcMs) ||
		dayEndUtcMs <= dayStartUtcMs ||
		!stationTimezone.trim() ||
		!Number.isFinite(localHour) ||
		localHour < 0 ||
		localHour > 24
	) {
		return null;
	}
	if (localHour === 0) return dayStartUtcMs;
	if (localHour === 24) return dayEndUtcMs;

	// Sample 6h past dayStartUtcMs to identify the unambiguous civil date even across DST.
	const anchorParts = getLocalDateParts(
		dayStartUtcMs + 6 * 3_600_000,
		stationTimezone,
	);
	if (!anchorParts) return null;

	const totalSeconds = Math.round(localHour * 3_600);
	const hour = Math.floor(totalSeconds / 3_600);
	const minute = Math.floor((totalSeconds % 3_600) / 60);
	const second = totalSeconds % 60;
	const targetAsUtc = Date.UTC(
		anchorParts.year,
		anchorParts.month - 1,
		anchorParts.day,
		hour,
		minute,
		second,
	);

	let candidate = targetAsUtc;
	for (let i = 0; i < 4; i += 1) {
		const parts = getLocalDateParts(candidate, stationTimezone);
		if (!parts) return null;
		const asUtc = Date.UTC(
			parts.year,
			parts.month - 1,
			parts.day,
			parts.hour,
			parts.minute,
			parts.second,
		);
		const next = targetAsUtc - (asUtc - candidate);
		if (next === candidate) break;
		candidate = next;
	}

	if (candidate < dayStartUtcMs) return dayStartUtcMs;
	if (candidate > dayEndUtcMs) return dayEndUtcMs;
	return candidate;
}

function formatParseInputFailureDetail(
	rawInput: WeatherParityInput,
	facts: WeatherParityMarketFacts,
): string {
	if (facts.tickSize === null || facts.minOrderShares === null) {
		return "metadata_unavailable";
	}
	if (facts.acceptingOrders === null) {
		return "accepting_orders_unavailable";
	}
	const res = WeatherParityInputSchema.safeParse(rawInput);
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

export function createWeatherParityRuntime(
	deps: WeatherParityRuntimeDeps,
): WeatherParityRuntime {
	const now = deps.now ?? Date.now;
	const plannerDigest = deps.plannerDigest ?? WEATHER_PARITY_PLANNER_DIGEST;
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
					// Intent-placement observed_at fallback is used only when no fill time is known yet.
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

		// Capture immutable earliest BUY fill time seen in-session for held token
		// (NEVER use exposure lots[].a / last_fill_increase_ms).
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

		const configForWindow = ids.parsedConfig.success
			? (ids.parsedConfig.data as WeatherParityConfig)
			: deps.assignment.config;
		const preLockLocalHour =
			facts.temperatureMode === "daily_high"
				? configForWindow.highPreLockMaxLocalHour
				: configForWindow.lowPreLockMaxLocalHour;
		const preLockEndUtcMs = computeDstExactPreLockEndUtcMs({
			dayStartUtcMs: facts.dayStartUtcMs,
			dayEndUtcMs: facts.dayEndUtcMs,
			stationTimezone: facts.stationTimezone,
			localHour: preLockLocalHour,
		});

		const openOrders: WeatherParityOpenOrder[] = input.ownOrders.map(
			(order) => ({
				orderId: order.orderId,
				tokenId: order.tokenId,
				side: order.side ?? "BUY",
				price: order.limitPrice,
				shares: order.shares,
				placedAtMs: order.placedAtMs,
			}),
		);

		const rawInput: WeatherParityInput = {
			conditionId: facts.conditionId,
			eventId: facts.eventId,
			eventSlug: facts.eventSlug,
			bracketLabel: facts.bracketLabel,
			stationIcao: facts.stationIcao,
			temperatureMode: facts.temperatureMode,
			unit: facts.unit,
			bracketMinInclusive: facts.bracketMinInclusive,
			bracketMaxInclusive: facts.bracketMaxInclusive,
			yesTokenId: facts.yesTokenId,
			noTokenId: facts.noTokenId,
			tickSize: facts.tickSize,
			minOrderShares: facts.minOrderShares,
			dayStartUtcMs: facts.dayStartUtcMs,
			dayEndUtcMs: facts.dayEndUtcMs,
			preLockEndUtcMs: preLockEndUtcMs ?? Number.NaN,
			referenceLadder: facts.referenceLadder,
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

		if (preLockEndUtcMs === null) {
			return buildBlockedDecision({
				ids,
				assignmentId: deps.assignment.assignmentId,
				correlationId: input.correlationId,
				reason: "invalid_input",
				detail: "invalid_station_timezone_or_prelock_window",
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

		const parsedConfig = ids.parsedConfig.data as WeatherParityConfig;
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

		// Deduplicate matching non-stale resting orders before emitting new placements.
		const orders: QuoteOrderIntent[] = [];
		for (const order of decision.orders) {
			const orderSide: "BUY" | "SELL" = order.side === "SELL" ? "SELL" : "BUY";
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
					orderSide === "SELL" ? "weather_parity_exit" : "weather_parity_maker",
				...(order.position_branch
					? { placementMeta: { signalKind: order.position_branch } }
					: {}),
			});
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
