// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/weather-parity/runtime/lane`
 * Purpose: Account-scoped lane runner for `poly.weather-parity`. Polls the
 *   injected weather scanner and `AssignmentRiskGuard`, enforces per-market
 *   `risk.maxMarketCostUsd` and correlated city-day `risk.maxEventCostUsd`
 *   via `guard.scopedCapacityUsd`, passes dynamic guard-computed
 *   `slotCapacityUsd` to each slot, stops slots on halt, and publishes
 *   schema-valid `PolyAlgorithmSlate` snapshots (`marketType: "weather"`).
 * Scope: Runtime orchestration over injected ports only. Whole-statement
 *   `import type` for `@/features/assignment-guards` (`NO_BLEED`), zero
 *   environment/venue comparisons (`NO_ENV_FORK`).
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5077, work/items/subtask.5023
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import type {
	PolyAlgorithmSlate,
	PolyAlgorithmSlateItem,
	WeatherParityControlPolicy,
} from "@cogni/poly-node-contracts";
import type {
	AssignmentGuardVerdict,
	AssignmentRiskGuard,
	AssignmentRiskReading,
} from "@/features/assignment-guards";
import { EVENT_NAMES } from "@/shared/observability/events";

export interface WeatherParitySlotCandidate {
	readonly conditionId: string;
	readonly rank: number;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly stationIcao: string;
	readonly stationTimezone: string;
	readonly temperatureMode: "daily_high" | "daily_low";
	readonly bracketLabel: string;
	readonly unit: "F";
	readonly bracketMinInclusive: number | null;
	readonly bracketMaxInclusive: number | null;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly liquidityUsd: number | null;
	readonly spreadCents: number | null;
	readonly question: string;
	readonly umaDisputed: boolean | null;
	readonly pendingReview: boolean | null;
}

export interface WeatherParityCandidatesSnapshot {
	readonly selectorVersion: string;
	readonly scanComplete: boolean;
	readonly candidates: readonly WeatherParitySlotCandidate[];
	readonly warnings?: readonly string[] | undefined;
	readonly pagesFetched?: number | undefined;
	readonly eventsScanned?: number | undefined;
}

export interface WeatherParitySlotHandle {
	stop(mode?: "handover"): Promise<void>;
}

export interface WeatherParityLaneDeps {
	readonly billingAccountId: string;
	readonly assignmentId: string;
	readonly policy: WeatherParityControlPolicy;
	readonly guard: AssignmentRiskGuard;
	readonly getCandidates: (args: {
		readonly version?: string | undefined;
		readonly held: readonly { readonly conditionId: string }[];
		readonly liveSlots: number;
		readonly limit: number;
	}) => Promise<WeatherParityCandidatesSnapshot | null>;
	readonly startSlot: (args: {
		readonly candidate: WeatherParitySlotCandidate;
		readonly effectiveMaxCostUsd: number;
		readonly getSlotCapacityUsd: () => number | null;
	}) => Promise<WeatherParitySlotHandle>;
	readonly onSlate?: (slate: PolyAlgorithmSlate) => void;
	readonly logger: LoggerPort;
	readonly pollMs?: number;
	readonly now?: () => number;
	readonly isCurrent?: () => boolean;
}

export interface WeatherParityLaneHandle {
	activeConditionIds(): readonly string[];
	hasInitialPollCompleted(): boolean;
	pollNow(): Promise<void>;
	stop(mode?: "handover"): Promise<void>;
}

const DEFAULT_POLL_MS = 60_000;
const MAX_SLATE_ITEMS = 24;

function buildSlate(args: {
	readonly nowMs: number;
	readonly snapshot: WeatherParityCandidatesSnapshot | null;
	readonly activeSlots: ReadonlyMap<
		string,
		{ readonly candidate: WeatherParitySlotCandidate }
	>;
	readonly eligibleIds: ReadonlySet<string>;
}): PolyAlgorithmSlate {
	const merged = new Map<string, WeatherParitySlotCandidate>();
	for (const c of args.snapshot?.candidates ?? []) {
		merged.set(c.conditionId, c);
	}
	for (const [conditionId, entry] of args.activeSlots) {
		if (!merged.has(conditionId)) {
			merged.set(conditionId, entry.candidate);
		}
	}
	const items: PolyAlgorithmSlateItem[] = [...merged.values()]
		.sort((a, b) => {
			const aActive = args.activeSlots.has(a.conditionId) ? 0 : 1;
			const bActive = args.activeSlots.has(b.conditionId) ? 0 : 1;
			if (aActive !== bActive) return aActive - bActive;
			return a.rank - b.rank;
		})
		.slice(0, MAX_SLATE_ITEMS)
		.map((c) => ({
			conditionId: c.conditionId,
			eventSlug: c.eventSlug,
			title: c.question,
			sport: "weather",
			marketType: "weather",
			stage: args.activeSlots.has(c.conditionId) ? "quoting" : "eligible",
			startsAt: new Date(c.dayEndUtcMs).toISOString(),
			rank: c.rank > 0 ? Math.floor(c.rank) : null,
			score: null,
			liquidityUsd: c.liquidityUsd,
			spreadCents: c.spreadCents,
		}));

	return {
		changedAt: new Date(args.nowMs).toISOString(),
		counts: {
			candidates: args.snapshot?.candidates.length ?? 0,
			eligible: args.eligibleIds.size,
			prepared: 0,
			active: args.activeSlots.size,
		},
		items,
		...(args.snapshot?.selectorVersion
			? { selectorVersion: args.snapshot.selectorVersion }
			: {}),
	};
}

function requiredEntryCostUsd(policy: WeatherParityControlPolicy): number {
	return Math.max(0.01, policy.config.sizeShares * policy.config.maxEntryPrice);
}

interface EventReservation {
	readonly keys: readonly string[];
	readonly unfilledUsd: number;
}

function canonicalEventKeys(
	eventId: string,
	eventSlug: string,
	groupMap: Readonly<Record<string, string>> | undefined,
): string[] {
	const out = new Set<string>();
	for (const raw of [eventId, eventSlug]) {
		const key = raw.trim().toLowerCase();
		if (key.length === 0) continue;
		out.add(key);
		if (groupMap !== undefined && Object.hasOwn(groupMap, key)) {
			const group = groupMap[key];
			if (typeof group === "string") {
				const normGroup = group.trim().toLowerCase();
				if (normGroup.length > 0) {
					out.add(normGroup);
				}
			}
		}
	}
	return [...out];
}

function eventReservationUsd(
	candKeys: readonly string[],
	reservations: readonly EventReservation[],
): number {
	if (candKeys.length === 0 || reservations.length === 0) return 0;
	const reachable = new Set(candKeys);
	const visited = new Set<number>();
	let changed = true;
	while (changed) {
		changed = false;
		for (let i = 0; i < reservations.length; i++) {
			if (visited.has(i)) continue;
			const res = reservations[i];
			if (!res) continue;
			if (res.keys.some((k) => reachable.has(k))) {
				visited.add(i);
				for (const k of res.keys) reachable.add(k);
				changed = true;
			}
		}
	}
	let total = 0;
	for (const idx of visited) {
		total += reservations[idx]?.unfilledUsd ?? 0;
	}
	return total;
}

export function startWeatherParityLane(
	deps: WeatherParityLaneDeps,
): WeatherParityLaneHandle {
	const now = deps.now ?? Date.now;
	const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
	const isCurrent = deps.isCurrent ?? (() => true);
	const { policy } = deps;
	const maxSlots =
		policy.market.kind === "condition"
			? 1
			: Math.max(1, Math.floor(policy.maxMarkets));
	const minOrderCostUsd = requiredEntryCostUsd(policy);

	const activeSlots = new Map<
		string,
		{
			readonly candidate: WeatherParitySlotCandidate;
			readonly handle: WeatherParitySlotHandle;
			readonly reservedUsd: number;
			slotCapacityUsd: number | null;
		}
	>();

	let stopped = false;
	let inFlight: Promise<void> | null = null;
	let lastSnapshot: WeatherParityCandidatesSnapshot | null = null;
	let initialPollCompleted = false;

	async function stopAllSlots(mode?: "handover"): Promise<void> {
		const entries = [...activeSlots.values()];
		activeSlots.clear();
		await Promise.allSettled(entries.map((entry) => entry.handle.stop(mode)));
	}

	async function evaluateGuard(): Promise<{
		readonly verdict: AssignmentGuardVerdict;
		readonly reading: AssignmentRiskReading | null;
	}> {
		const ctx = {
			log: deps.logger,
			nowMs: now(),
			live: !stopped && isCurrent(),
			activeMarkets: activeSlots.size,
		};
		const pre = deps.guard.refuseBeforeRead(ctx);
		if (pre) return { verdict: pre, reading: null };
		try {
			const reading = await deps.guard.read();
			return {
				verdict: deps.guard.readingArrived(reading, {
					...ctx,
					nowMs: now(),
					live: !stopped && isCurrent(),
					activeMarkets: activeSlots.size,
				}),
				reading,
			};
		} catch (error) {
			return {
				verdict: deps.guard.readFailed(error, {
					...ctx,
					nowMs: now(),
					live: !stopped && isCurrent(),
					activeMarkets: activeSlots.size,
				}),
				reading: null,
			};
		}
	}

	async function runPoll(): Promise<void> {
		if (stopped || !isCurrent()) return;
		const { verdict: guardVerdict, reading: guardReading } =
			await evaluateGuard();
		if (stopped || !isCurrent()) return;

		if (guardVerdict.kind === "halt") {
			deps.guard.recordHalt(guardVerdict.reason, guardVerdict.reading);
			await stopAllSlots();
			if (stopped || !isCurrent()) return;
			initialPollCompleted = true;
			deps.onSlate?.(
				buildSlate({
					nowMs: now(),
					snapshot: lastSnapshot,
					activeSlots,
					eligibleIds: new Set(),
				}),
			);
			deps.logger.warn(
				{
					event: EVENT_NAMES.POLY_WEATHER_PARITY_SLATE,
					billing_account_id: deps.billingAccountId,
					assignment_id: deps.assignmentId,
					guard_halt: guardVerdict.reason,
					active_slots: 0,
				},
				"weather-parity lane halted by assignment guard",
			);
			return;
		}

		const selectorVersion =
			policy.market.kind === "weather_parity_ranked_universe"
				? policy.market.version
				: undefined;
		const held = [...activeSlots.keys()].map((conditionId) => ({
			conditionId,
		}));
		let snapshot: WeatherParityCandidatesSnapshot | null = null;
		try {
			snapshot = await deps.getCandidates({
				version: selectorVersion,
				held,
				liveSlots: maxSlots,
				limit: policy.market.kind === "condition" ? 50 : MAX_SLATE_ITEMS,
			});
		} catch (error) {
			deps.logger.warn(
				{
					event: EVENT_NAMES.POLY_WEATHER_PARITY_SLATE,
					billing_account_id: deps.billingAccountId,
					assignment_id: deps.assignmentId,
					error_code: error instanceof Error ? error.name : "unknown",
					active_slots: activeSlots.size,
				},
				"weather-parity scanner read failed; keeping active slots",
			);
			return;
		}
		if (stopped || !isCurrent() || !snapshot) return;
		lastSnapshot = snapshot;

		const nowMs = now();
		const toStop: Array<{ conditionId: string }> = [];
		for (const [conditionId, entry] of activeSlots) {
			if (nowMs >= entry.candidate.dayEndUtcMs) {
				toStop.push({ conditionId });
			}
		}
		for (const { conditionId } of toStop) {
			const entry = activeSlots.get(conditionId);
			if (!entry) continue;
			activeSlots.delete(conditionId);
			await entry.handle.stop();
		}

		const eligible = snapshot.candidates.filter((candidate) => {
			if (nowMs >= candidate.dayEndUtcMs) return false;
			if (
				policy.config.temperatureMode !== "all" &&
				candidate.temperatureMode !== policy.config.temperatureMode
			) {
				return false;
			}
			if (policy.market.kind === "condition") {
				return (
					candidate.conditionId.toLowerCase() ===
					policy.market.conditionId.toLowerCase()
				);
			}
			return true;
		});

		const effectiveSlotCap = deps.guard.slotCapUsd(minOrderCostUsd, maxSlots);
		const skippedByCap: Record<string, number> = {};

		// Update dynamic slotCapacityUsd on active slots from current guard reading.
		const groupMap = guardReading?.eventGroupByKey;
		const reservations: EventReservation[] = [];
		let reservedTotalUsd = 0;
		for (const entry of activeSlots.values()) {
			const entryScoped = deps.guard.scopedCapacityUsd?.({
				conditionId: entry.candidate.conditionId,
				eventId: entry.candidate.eventId,
				eventSlug: entry.candidate.eventSlug,
				configuredMarketCapUsd: minOrderCostUsd,
				targetLiveSlots: maxSlots,
			});
			const unfilledUsd = Math.max(
				0,
				entry.reservedUsd - (entryScoped?.marketOpenCostUsd ?? 0),
			);
			if (guardVerdict.kind === "admit") {
				if (entryScoped !== undefined) {
					entry.slotCapacityUsd = entryScoped.allowed
						? Math.max(0, Math.min(effectiveSlotCap, entryScoped.remainingUsd))
						: 0;
				} else {
					entry.slotCapacityUsd = Math.max(0, effectiveSlotCap);
				}
			} else {
				entry.slotCapacityUsd = 0;
			}
			// Keep filled active slots (unfilledUsd === 0) as zero-cost transitive eventId<->eventSlug bridges.
			reservations.push({
				keys: canonicalEventKeys(
					entry.candidate.eventId,
					entry.candidate.eventSlug,
					groupMap,
				),
				unfilledUsd,
			});
			if (unfilledUsd > 0) {
				reservedTotalUsd += unfilledUsd;
			}
		}

		if (
			guardVerdict.kind === "admit" &&
			snapshot.scanComplete &&
			effectiveSlotCap > 0 &&
			activeSlots.size < maxSlots
		) {
			for (const candidate of eligible) {
				if (stopped || !isCurrent()) break;
				if (activeSlots.size >= maxSlots) break;
				if (activeSlots.has(candidate.conditionId)) continue;
				const scoped = deps.guard.scopedCapacityUsd?.({
					conditionId: candidate.conditionId,
					eventId: candidate.eventId,
					eventSlug: candidate.eventSlug,
					configuredMarketCapUsd: minOrderCostUsd,
					targetLiveSlots: maxSlots,
				});
				const candKeys = canonicalEventKeys(
					candidate.eventId,
					candidate.eventSlug,
					groupMap,
				);
				let effectiveMaxCostUsd = effectiveSlotCap;
				if (scoped !== undefined) {
					if (!scoped.allowed || scoped.remainingUsd + 1e-6 < minOrderCostUsd) {
						const reason = scoped.reason ?? "open_cost_cap";
						skippedByCap[reason] = (skippedByCap[reason] ?? 0) + 1;
						continue;
					}
					const assignmentRemainingAfterReserve =
						scoped.assignmentRemainingUsd - reservedTotalUsd;
					if (assignmentRemainingAfterReserve + 1e-6 < minOrderCostUsd) {
						skippedByCap.open_cost_cap = (skippedByCap.open_cost_cap ?? 0) + 1;
						continue;
					}
					effectiveMaxCostUsd = Math.min(
						effectiveSlotCap,
						scoped.remainingUsd,
						assignmentRemainingAfterReserve,
					);
					if (policy.risk.maxEventCostUsd !== undefined) {
						const reservedEventUsd = eventReservationUsd(
							candKeys,
							reservations,
						);
						const eventRemainingAfterReserve =
							policy.risk.maxEventCostUsd -
							scoped.eventOpenCostUsd -
							reservedEventUsd;
						if (eventRemainingAfterReserve + 1e-6 < minOrderCostUsd) {
							skippedByCap.event_cost_cap =
								(skippedByCap.event_cost_cap ?? 0) + 1;
							continue;
						}
						effectiveMaxCostUsd = Math.min(
							effectiveMaxCostUsd,
							eventRemainingAfterReserve,
						);
					}
				}
				const slotState: {
					readonly candidate: WeatherParitySlotCandidate;
					handle: WeatherParitySlotHandle | null;
					readonly reservedUsd: number;
					slotCapacityUsd: number | null;
				} = {
					candidate,
					handle: null,
					reservedUsd: minOrderCostUsd,
					slotCapacityUsd: effectiveMaxCostUsd,
				};
				try {
					const handle = await deps.startSlot({
						candidate,
						effectiveMaxCostUsd,
						getSlotCapacityUsd: () =>
							activeSlots.get(candidate.conditionId)?.slotCapacityUsd ??
							slotState.slotCapacityUsd,
					});
					if (stopped || !isCurrent()) {
						await handle.stop();
						break;
					}
					slotState.handle = handle;
					activeSlots.set(
						candidate.conditionId,
						slotState as {
							readonly candidate: WeatherParitySlotCandidate;
							readonly handle: WeatherParitySlotHandle;
							readonly reservedUsd: number;
							slotCapacityUsd: number | null;
						},
					);
					reservations.push({
						keys: candKeys,
						unfilledUsd: minOrderCostUsd,
					});
					reservedTotalUsd += minOrderCostUsd;
				} catch (error) {
					deps.logger.warn(
						{
							event: EVENT_NAMES.POLY_WEATHER_PARITY_SLATE,
							billing_account_id: deps.billingAccountId,
							assignment_id: deps.assignmentId,
							condition_id: candidate.conditionId,
							error_code: error instanceof Error ? error.name : "unknown",
						},
						"weather-parity slot start failed",
					);
				}
			}
		}

		if (stopped || !isCurrent()) return;
		if (guardVerdict.kind === "admit") {
			initialPollCompleted = true;
		}
		deps.onSlate?.(
			buildSlate({
				nowMs: now(),
				snapshot,
				activeSlots,
				eligibleIds: new Set(eligible.map((c) => c.conditionId)),
			}),
		);
		deps.logger.info(
			{
				event: EVENT_NAMES.POLY_WEATHER_PARITY_SLATE,
				billing_account_id: deps.billingAccountId,
				assignment_id: deps.assignmentId,
				selector_version: snapshot.selectorVersion,
				scan_complete: snapshot.scanComplete,
				warnings: snapshot.warnings ?? [],
				...(snapshot.pagesFetched !== undefined
					? { pages_fetched: snapshot.pagesFetched }
					: {}),
				...(snapshot.eventsScanned !== undefined
					? { events_scanned: snapshot.eventsScanned }
					: {}),
				guard_verdict: guardVerdict.kind,
				guard_halt: deps.guard.haltReason(),
				active_slots: activeSlots.size,
				candidates_count: snapshot.candidates.length,
				eligible_count: eligible.length,
				skipped_by_cap: skippedByCap,
			},
			"weather-parity slate refreshed",
		);
	}

	const pollNow = (): Promise<void> => {
		if (stopped || !isCurrent()) return Promise.resolve();
		if (inFlight) return inFlight;
		inFlight = runPoll().finally(() => {
			inFlight = null;
		});
		return inFlight;
	};

	const timer = setInterval(() => {
		void pollNow();
	}, pollMs);
	(timer as { unref?: () => void }).unref?.();
	void pollNow();

	return {
		activeConditionIds: () => [...activeSlots.keys()],
		hasInitialPollCompleted: () => initialPollCompleted,
		pollNow,
		async stop(mode) {
			if (stopped) return;
			stopped = true;
			clearInterval(timer);
			if (inFlight) {
				await inFlight.catch(() => {});
			}
			await stopAllSlots(mode);
		},
	};
}
