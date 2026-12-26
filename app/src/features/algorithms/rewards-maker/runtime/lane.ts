// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker/runtime/lane`
 * Purpose: Account-scoped lane runner for `poly.rewards-maker` v0. Polls the
 *   injected rewards scanner and `AssignmentRiskGuard`, caps per-slot budget
 *   via `guard.slotCapUsd`, rotates off expired or non-positive-net pools,
 *   keeps reward parameters fresh on live slots, and publishes schema-valid
 *   `PolyAlgorithmSlate` snapshots.
 * Scope: Runtime orchestration over injected ports only. Whole-statement
 *   `import type` for `@/features/assignment-guards` (`NO_BLEED`).
 * Links: https://poly.cognidao.org/knowledge/rewards-maker-design,
 *   work/items/task.1791071339
 * @public
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import type {
	PolyAlgorithmSlate,
	PolyAlgorithmSlateItem,
	RewardsMakerControlPolicy,
} from "@cogni/poly-node-contracts";
import type {
	AssignmentGuardVerdict,
	AssignmentRiskGuard,
} from "@/features/assignment-guards";
import { EVENT_NAMES } from "@/shared/observability/events";

export interface RewardsMakerSlotCandidate {
	readonly conditionId: string;
	readonly rank: number;
	readonly eventSlug: string;
	readonly marketSlug: string | null;
	readonly question: string;
	readonly category: string;
	readonly outcomes: readonly [string, string];
	readonly tokenIds: readonly [string, string];
	readonly endDateIso: string | null;
	readonly mid?: number | null | undefined;
	readonly resolutionSource?: string | null | undefined;
	readonly groupItemTitle?: string | null | undefined;
	readonly liquidityUsd: number | null;
	readonly metrics: {
		readonly dailyRateUsd: number;
		readonly maxSpreadCents: number;
		readonly minSizeShares: number;
		readonly netExpectedDailyUsd: number;
		readonly spreadCents: number;
		readonly hoursToExpiry: number | null;
	};
}

export interface RewardsMakerCandidatesSnapshot {
	readonly selectorVersion: string;
	readonly candidates: readonly RewardsMakerSlotCandidate[];
}

export interface RewardsMakerSlotHandle {
	updateCandidate(candidate: RewardsMakerSlotCandidate): void;
	stop(mode?: "handover"): Promise<void>;
}

export interface RewardsMakerLaneDeps {
	readonly billingAccountId: string;
	readonly assignmentId: string;
	readonly policy: RewardsMakerControlPolicy;
	readonly guard: AssignmentRiskGuard;
	readonly getCandidates: (args: {
		readonly version?: string | undefined;
		readonly slotCapUsd: number;
		readonly limit: number;
	}) => Promise<RewardsMakerCandidatesSnapshot | null>;
	readonly startSlot: (args: {
		readonly candidate: RewardsMakerSlotCandidate;
		readonly effectiveMarketCapUsd: number;
		readonly reportSlotReason?: (
			reason: string,
			diagnostics?: Readonly<Record<string, unknown>>,
		) => void;
	}) => Promise<RewardsMakerSlotHandle>;
	readonly onSlate?: (slate: PolyAlgorithmSlate) => void;
	readonly logger: LoggerPort;
	readonly pollMs?: number;
	readonly slotMissGracePolls?: number;
	readonly negativeNetEvictPolls?: number;
	readonly marketCooldownMs?: number;
	readonly minRepollIntervalMs?: number;
	readonly now?: () => number;
	readonly isCurrent?: () => boolean;
}

export interface RewardsMakerLaneHandle {
	activeConditionIds(): readonly string[];
	hasInitialPollCompleted(): boolean;
	pollNow(): Promise<void>;
	stop(mode?: "handover"): Promise<void>;
}

const DEFAULT_POLL_MS = 60_000;
const MAX_SLATE_ITEMS = 24;
const DEFAULT_SLOT_MISS_GRACE_POLLS = 5;
const DEFAULT_NEGATIVE_NET_EVICT_POLLS = 2;
const DEFAULT_MARKET_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_MIN_REPOLL_INTERVAL_MS = 5_000;
const MAX_ELIMINATED_CONDITIONS = 1_000;
const CAP_EPS = 1e-6;
// plan.ts enforces yesBid + noBid <= 1 - tick, so a full two-sided quote costs at most $1/share.
const MAX_PAIR_COST_USD_PER_SHARE = 1;

function minViableSlotBudgetUsd(policy: RewardsMakerControlPolicy): number {
	return Math.min(
		policy.config.marketCapUsd,
		policy.config.sizeShares * MAX_PAIR_COST_USD_PER_SHARE,
	);
}

function computeEffectiveSlotBudget(args: {
	readonly policy: RewardsMakerControlPolicy;
	readonly guard: AssignmentRiskGuard;
}): {
	readonly targetSlots: number;
	readonly effectiveMarketCapUsd: number;
} {
	const maxSlots =
		args.policy.market.kind === "condition"
			? 1
			: Math.max(1, Math.floor(args.policy.maxMarkets));
	const minViableSlotUsd = minViableSlotBudgetUsd(args.policy);
	const capFor = (slots: number) =>
		Math.min(
			args.policy.config.marketCapUsd,
			args.guard.slotCapUsd(args.policy.config.marketCapUsd, slots),
		);
	let targetSlots = maxSlots;
	let effectiveMarketCapUsd = capFor(targetSlots);
	while (targetSlots > 1 && effectiveMarketCapUsd < minViableSlotUsd) {
		targetSlots -= 1;
		effectiveMarketCapUsd = capFor(targetSlots);
	}
	return { targetSlots, effectiveMarketCapUsd };
}

function normalizeEventSlug(slug: string): string {
	return slug.trim().toLowerCase();
}

function parseEndDateMs(iso: string | null): number | null {
	if (!iso) return null;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : null;
}

function isEligibleForPolicy(
	candidate: RewardsMakerSlotCandidate,
	policy: RewardsMakerControlPolicy,
): boolean {
	if (
		!(
			Number.isFinite(candidate.metrics.maxSpreadCents) &&
			candidate.metrics.maxSpreadCents > 0 &&
			Number.isFinite(candidate.metrics.minSizeShares) &&
			candidate.metrics.minSizeShares > 0
		)
	) {
		return false;
	}
	if (
		candidate.metrics.hoursToExpiry !== null &&
		(!Number.isFinite(candidate.metrics.hoursToExpiry) ||
			candidate.metrics.hoursToExpiry < policy.config.minHoursToExpiry)
	) {
		return false;
	}
	if (policy.market.kind === "condition") {
		return (
			candidate.conditionId.toLowerCase() ===
			policy.market.conditionId.toLowerCase()
		);
	}
	if (normalizeEventSlug(candidate.eventSlug).length === 0) {
		return false;
	}
	if (candidate.mid !== undefined && candidate.mid !== null) {
		if (
			!Number.isFinite(candidate.mid) ||
			candidate.mid < policy.config.minMid ||
			candidate.mid > policy.config.maxMid
		) {
			return false;
		}
	}
	return (
		Number.isFinite(candidate.metrics.netExpectedDailyUsd) &&
		candidate.metrics.netExpectedDailyUsd > 0
	);
}

function buildSlate(args: {
	readonly nowMs: number;
	readonly snapshot: RewardsMakerCandidatesSnapshot | null;
	readonly activeSlots: ReadonlyMap<
		string,
		{ candidate: RewardsMakerSlotCandidate }
	>;
	readonly eligibleIds: ReadonlySet<string>;
}): PolyAlgorithmSlate {
	const merged = new Map<string, RewardsMakerSlotCandidate>();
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
			sport: c.category,
			marketType: "rewards",
			stage: args.activeSlots.has(c.conditionId) ? "quoting" : "eligible",
			startsAt: c.endDateIso,
			rank: c.rank > 0 ? Math.floor(c.rank) : null,
			score: Number.isFinite(c.metrics.netExpectedDailyUsd)
				? c.metrics.netExpectedDailyUsd
				: null,
			liquidityUsd: c.liquidityUsd,
			spreadCents: Number.isFinite(c.metrics.spreadCents)
				? c.metrics.spreadCents
				: null,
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

export function startRewardsMakerLane(
	deps: RewardsMakerLaneDeps,
): RewardsMakerLaneHandle {
	const now = deps.now ?? Date.now;
	const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
	const slotMissGracePolls =
		deps.slotMissGracePolls ?? DEFAULT_SLOT_MISS_GRACE_POLLS;
	const negativeNetEvictPolls =
		deps.negativeNetEvictPolls ?? DEFAULT_NEGATIVE_NET_EVICT_POLLS;
	const marketCooldownMs = deps.marketCooldownMs ?? DEFAULT_MARKET_COOLDOWN_MS;
	const minRepollIntervalMs =
		deps.minRepollIntervalMs ?? DEFAULT_MIN_REPOLL_INTERVAL_MS;
	const isCurrent = deps.isCurrent ?? (() => true);
	const { policy } = deps;

	const activeSlots = new Map<
		string,
		{
			candidate: RewardsMakerSlotCandidate;
			handle: RewardsMakerSlotHandle;
			effectiveCapUsd: number;
			missedPolls: number;
			negativeNetPolls: number;
		}
	>();

	const eliminatedConditions = new Set<string>();
	const marketCooldownUntilMs = new Map<string, number>();
	const capExhaustedCapUsd = new Map<string, number>();

	let stopped = false;
	let inFlight: Promise<void> | null = null;
	let pendingRepoll = false;
	let lastPollCompletedAtMs: number | null = null;
	let repollTimer: ReturnType<typeof setTimeout> | null = null;
	let lastSnapshot: RewardsMakerCandidatesSnapshot | null = null;
	let initialPollCompleted = false;

	function addEliminated(conditionId: string): boolean {
		if (eliminatedConditions.has(conditionId)) return false;
		while (eliminatedConditions.size >= MAX_ELIMINATED_CONDITIONS) {
			const oldest = eliminatedConditions.values().next().value;
			if (oldest === undefined) break;
			eliminatedConditions.delete(oldest);
		}
		eliminatedConditions.add(conditionId);
		return true;
	}

	function recordCapExhausted(conditionId: string, capUsd: number): boolean {
		const existing = capExhaustedCapUsd.get(conditionId);
		if (existing !== undefined && existing >= capUsd - CAP_EPS) return false;
		capExhaustedCapUsd.delete(conditionId);
		while (capExhaustedCapUsd.size >= MAX_ELIMINATED_CONDITIONS) {
			const oldest = capExhaustedCapUsd.keys().next().value;
			if (oldest === undefined) break;
			capExhaustedCapUsd.delete(oldest);
		}
		capExhaustedCapUsd.set(conditionId, capUsd);
		return true;
	}

	function isCapExhaustedAt(
		conditionId: string,
		currentCapUsd: number,
	): boolean {
		const existing = capExhaustedCapUsd.get(conditionId);
		return existing !== undefined && existing >= currentCapUsd - CAP_EPS;
	}

	function recordEviction(counts: Record<string, number>, reason: string) {
		counts[reason] = (counts[reason] ?? 0) + 1;
	}

	function requestRepoll(): void {
		if (stopped || !isCurrent()) return;
		if (inFlight !== null) {
			pendingRepoll = true;
			return;
		}
		const delay =
			lastPollCompletedAtMs === null
				? 0
				: Math.max(0, lastPollCompletedAtMs + minRepollIntervalMs - now());
		if (delay === 0) {
			void pollNow();
			return;
		}
		if (repollTimer === null) {
			repollTimer = setTimeout(() => {
				repollTimer = null;
				if (!stopped && isCurrent()) void pollNow();
			}, delay);
			(repollTimer as { unref?: () => void }).unref?.();
		}
	}

	async function stopAllSlots(mode?: "handover"): Promise<void> {
		const entries = [...activeSlots.values()];
		activeSlots.clear();
		await Promise.allSettled(entries.map((entry) => entry.handle.stop(mode)));
	}

	async function evaluateGuard(): Promise<AssignmentGuardVerdict> {
		const ctx = {
			log: deps.logger,
			nowMs: now(),
			live: !stopped && isCurrent(),
			activeMarkets: activeSlots.size,
		};
		const pre = deps.guard.refuseBeforeRead(ctx);
		if (pre) return pre;
		try {
			const reading = await deps.guard.read();
			return deps.guard.readingArrived(reading, {
				...ctx,
				nowMs: now(),
				live: !stopped && isCurrent(),
				activeMarkets: activeSlots.size,
			});
		} catch (error) {
			return deps.guard.readFailed(error, {
				...ctx,
				nowMs: now(),
				live: !stopped && isCurrent(),
				activeMarkets: activeSlots.size,
			});
		}
	}

	async function runPoll(): Promise<void> {
		if (stopped || !isCurrent()) return;
		const guardVerdict = await evaluateGuard();
		if (stopped || !isCurrent()) return;

		if (guardVerdict.kind === "halt") {
			deps.guard.recordHalt(guardVerdict.reason, guardVerdict.reading);
			await stopAllSlots();
			if (stopped || !isCurrent()) return;
			initialPollCompleted = true;
			const slate = buildSlate({
				nowMs: now(),
				snapshot: lastSnapshot,
				activeSlots,
				eligibleIds: new Set(),
			});
			deps.onSlate?.(slate);
			deps.logger.warn(
				{
					event: EVENT_NAMES.POLY_REWARDS_MAKER_SLATE,
					billing_account_id: deps.billingAccountId,
					assignment_id: deps.assignmentId,
					guard_halt: guardVerdict.reason,
					active_slots: 0,
					candidates_count: lastSnapshot?.candidates.length ?? 0,
				},
				"rewards-maker lane halted by assignment guard",
			);
			return;
		}

		const scoringSlotCapUsd =
			policy.market.kind === "rewards_ranked_universe"
				? (policy.market.scoringSlotCapUsd ?? policy.config.marketCapUsd)
				: policy.config.marketCapUsd;
		const selectorVersion =
			policy.market.kind === "rewards_ranked_universe"
				? policy.market.version
				: undefined;

		const queryLimit =
			policy.market.kind === "condition" ? 50 : MAX_SLATE_ITEMS;
		let snapshot: RewardsMakerCandidatesSnapshot | null = null;
		try {
			snapshot = await deps.getCandidates({
				version: selectorVersion,
				slotCapUsd: scoringSlotCapUsd,
				limit: queryLimit,
			});
		} catch (error) {
			deps.logger.warn(
				{
					event: EVENT_NAMES.POLY_REWARDS_MAKER_SLATE,
					billing_account_id: deps.billingAccountId,
					assignment_id: deps.assignmentId,
					error_code: error instanceof Error ? error.name : "unknown",
					active_slots: activeSlots.size,
				},
				"rewards-maker scanner read failed; keeping active slots",
			);
			return;
		}
		if (stopped || !isCurrent()) return;
		if (!snapshot) return;
		lastSnapshot = snapshot;

		const nowMs = now();
		for (const [cid, untilMs] of marketCooldownUntilMs) {
			if (untilMs <= nowMs) marketCooldownUntilMs.delete(cid);
		}

		const rawById = new Map(
			snapshot.candidates.map((candidate) => [
				candidate.conditionId,
				candidate,
			]),
		);
		const eligibleList = snapshot.candidates.filter((candidate) =>
			isEligibleForPolicy(candidate, policy),
		);
		const eligibleById = new Map(
			eligibleList.map((candidate) => [candidate.conditionId, candidate]),
		);

		const { targetSlots, effectiveMarketCapUsd } = computeEffectiveSlotBudget({
			policy,
			guard: deps.guard,
		});

		const evictedReasons: Record<string, number> = {};
		let retainedGraceCount = 0;
		const toStop: Array<{ conditionId: string; reason: string }> = [];

		for (const [conditionId, entry] of activeSlots) {
			const freshRaw = rawById.get(conditionId);
			const freshEligible = eligibleById.get(conditionId);

			if (policy.market.kind === "condition") {
				if (freshEligible) {
					entry.missedPolls = 0;
					entry.negativeNetPolls = 0;
					entry.candidate = freshEligible;
					entry.handle.updateCandidate(freshEligible);
					continue;
				}
				const endMs = parseEndDateMs(
					freshRaw?.endDateIso ?? entry.candidate.endDateIso,
				);
				const hoursLeft = endMs !== null ? (endMs - nowMs) / 3_600_000 : null;
				const nearExpiry =
					(hoursLeft !== null && hoursLeft < policy.config.minHoursToExpiry) ||
					(freshRaw !== undefined &&
						freshRaw.metrics.hoursToExpiry !== null &&
						(!Number.isFinite(freshRaw.metrics.hoursToExpiry) ||
							freshRaw.metrics.hoursToExpiry < policy.config.minHoursToExpiry));
				if (nearExpiry) {
					toStop.push({ conditionId, reason: "near_expiry" });
				}
				continue;
			}

			// rewards_ranked_universe — 4 exhaustive exit/retention branches (§10.3 Rev 2)
			if (eliminatedConditions.has(conditionId)) {
				toStop.push({ conditionId, reason: "weather_floor_eliminated" });
				continue;
			}
			if ((marketCooldownUntilMs.get(conditionId) ?? 0) > nowMs) {
				toStop.push({ conditionId, reason: "not_accepting_orders" });
				continue;
			}
			// Compare against frozen entry.effectiveCapUsd (§12 Rev 2 B1), not new-slot effectiveMarketCapUsd.
			if (isCapExhaustedAt(conditionId, entry.effectiveCapUsd)) {
				toStop.push({ conditionId, reason: "market_cap_exhausted" });
				continue;
			}
			const endMs = parseEndDateMs(
				freshRaw?.endDateIso ?? entry.candidate.endDateIso,
			);
			const hoursLeft = endMs !== null ? (endMs - nowMs) / 3_600_000 : null;
			const nearExpiry =
				(hoursLeft !== null && hoursLeft < policy.config.minHoursToExpiry) ||
				(freshRaw !== undefined &&
					freshRaw.metrics.hoursToExpiry !== null &&
					(!Number.isFinite(freshRaw.metrics.hoursToExpiry) ||
						freshRaw.metrics.hoursToExpiry < policy.config.minHoursToExpiry));
			if (nearExpiry) {
				toStop.push({ conditionId, reason: "near_expiry" });
				continue;
			}
			if (freshRaw !== undefined) {
				if (
					!Number.isFinite(freshRaw.metrics.maxSpreadCents) ||
					freshRaw.metrics.maxSpreadCents <= 0 ||
					!Number.isFinite(freshRaw.metrics.minSizeShares) ||
					freshRaw.metrics.minSizeShares <= 0 ||
					!Number.isFinite(freshRaw.metrics.netExpectedDailyUsd) ||
					normalizeEventSlug(freshRaw.eventSlug).length === 0
				) {
					toStop.push({ conditionId, reason: "ineligible_metrics" });
					continue;
				}
				if (
					freshRaw.mid !== undefined &&
					freshRaw.mid !== null &&
					(!Number.isFinite(freshRaw.mid) ||
						freshRaw.mid < policy.config.minMid ||
						freshRaw.mid > policy.config.maxMid)
				) {
					toStop.push({ conditionId, reason: "mid_out_of_band" });
					continue;
				}
			}

			if (freshEligible) {
				entry.missedPolls = 0;
				entry.negativeNetPolls = 0;
				entry.candidate = freshEligible;
				entry.handle.updateCandidate(freshEligible);
				continue;
			}

			if (freshRaw !== undefined) {
				// Guaranteed finite netExpectedDailyUsd <= 0
				entry.missedPolls = 0;
				entry.negativeNetPolls += 1;
				entry.candidate = freshRaw;
				entry.handle.updateCandidate(freshRaw);
				if (entry.negativeNetPolls >= negativeNetEvictPolls) {
					toStop.push({ conditionId, reason: "negative_net" });
				} else {
					retainedGraceCount += 1;
				}
				continue;
			}

			// Soft miss: absent from snapshot.candidates (negativeNetPolls left unchanged)
			entry.missedPolls += 1;
			if (entry.missedPolls >= slotMissGracePolls) {
				toStop.push({ conditionId, reason: "missed_polls" });
			} else {
				retainedGraceCount += 1;
			}
		}

		for (const { conditionId, reason } of toStop) {
			const entry = activeSlots.get(conditionId);
			if (!entry) continue;
			activeSlots.delete(conditionId);
			recordEviction(evictedReasons, reason);
			await entry.handle.stop();
		}

		const activeEventSlugs = new Set<string>();
		if (policy.market.kind === "rewards_ranked_universe") {
			for (const entry of activeSlots.values()) {
				const norm = normalizeEventSlug(entry.candidate.eventSlug);
				if (norm.length > 0) activeEventSlugs.add(norm);
			}
		}

		if (
			guardVerdict.kind === "admit" &&
			effectiveMarketCapUsd > 0 &&
			activeSlots.size < targetSlots
		) {
			for (const candidate of eligibleList) {
				if (stopped || !isCurrent()) break;
				if (activeSlots.size >= targetSlots) break;
				if (activeSlots.has(candidate.conditionId)) continue;
				if (policy.market.kind === "rewards_ranked_universe") {
					if (eliminatedConditions.has(candidate.conditionId)) continue;
					if ((marketCooldownUntilMs.get(candidate.conditionId) ?? 0) > nowMs) {
						continue;
					}
					if (isCapExhaustedAt(candidate.conditionId, effectiveMarketCapUsd)) {
						continue;
					}
					if (
						candidate.metrics.minSizeShares * MAX_PAIR_COST_USD_PER_SHARE >
						effectiveMarketCapUsd + CAP_EPS
					) {
						continue;
					}
					const normSlug = normalizeEventSlug(candidate.eventSlug);
					if (normSlug.length === 0 || activeEventSlugs.has(normSlug)) {
						continue;
					}
				}
				if (
					candidate.tokenIds[0].length === 0 ||
					candidate.tokenIds[1].length === 0
				) {
					continue;
				}
				try {
					let assignedHandle: RewardsMakerSlotHandle | null = null;
					const reportSlotReason =
						policy.market.kind === "rewards_ranked_universe"
							? (
									reason: string,
									diagnostics?: Readonly<Record<string, unknown>>,
								) => {
									const activeEntry = activeSlots.get(candidate.conditionId);
									if (
										stopped ||
										!isCurrent() ||
										assignedHandle === null ||
										activeEntry?.handle !== assignedHandle
									) {
										return;
									}
									if (reason === "weather_floor_eliminated") {
										if (addEliminated(candidate.conditionId)) {
											requestRepoll();
										}
										return;
									}
									if (reason === "not_accepting_orders") {
										const ts = now();
										const existing =
											marketCooldownUntilMs.get(candidate.conditionId) ?? 0;
										if (existing <= ts) {
											marketCooldownUntilMs.set(
												candidate.conditionId,
												ts + marketCooldownMs,
											);
											requestRepoll();
										}
										return;
									}
									// Distinguish filled per-market cap exhaustion at a viable slot cap from
									// flat/low-headroom assignment-wide starvation (§12 Rev 2).
									if (reason === "market_cap_reached") {
										const heldCostUsd = diagnostics?.heldCostUsd;
										const minViableSlotUsd = minViableSlotBudgetUsd(policy);
										if (
											typeof heldCostUsd === "number" &&
											Number.isFinite(heldCostUsd) &&
											heldCostUsd > CAP_EPS &&
											activeEntry.effectiveCapUsd >= minViableSlotUsd - CAP_EPS
										) {
											if (
												recordCapExhausted(
													candidate.conditionId,
													activeEntry.effectiveCapUsd,
												)
											) {
												requestRepoll();
											}
										}
									}
								}
							: undefined;
					const handle = await deps.startSlot({
						candidate,
						effectiveMarketCapUsd,
						...(reportSlotReason ? { reportSlotReason } : {}),
					});
					if (stopped || !isCurrent()) {
						await handle.stop();
						break;
					}
					activeSlots.set(candidate.conditionId, {
						candidate,
						handle,
						effectiveCapUsd: effectiveMarketCapUsd,
						missedPolls: 0,
						negativeNetPolls: 0,
					});
					assignedHandle = handle;
					if (policy.market.kind === "rewards_ranked_universe") {
						const normSlug = normalizeEventSlug(candidate.eventSlug);
						if (normSlug.length > 0) activeEventSlugs.add(normSlug);
					}
				} catch (error) {
					deps.logger.warn(
						{
							event: EVENT_NAMES.POLY_REWARDS_MAKER_SLATE,
							billing_account_id: deps.billingAccountId,
							assignment_id: deps.assignmentId,
							condition_id: candidate.conditionId,
							error_code: error instanceof Error ? error.name : "unknown",
						},
						"rewards-maker slot start failed",
					);
				}
			}
		}

		if (stopped || !isCurrent()) return;
		if (guardVerdict.kind === "admit") {
			initialPollCompleted = true;
		}

		const slate = buildSlate({
			nowMs: now(),
			snapshot,
			activeSlots,
			eligibleIds: new Set(eligibleById.keys()),
		});
		deps.onSlate?.(slate);
		deps.logger.info(
			{
				event: EVENT_NAMES.POLY_REWARDS_MAKER_SLATE,
				billing_account_id: deps.billingAccountId,
				assignment_id: deps.assignmentId,
				selector_version: snapshot.selectorVersion,
				guard_verdict: guardVerdict.kind,
				guard_halt: deps.guard.haltReason(),
				slot_cap_usd: effectiveMarketCapUsd,
				target_slots: targetSlots,
				configured_max_markets: policy.maxMarkets,
				candidates_count: snapshot.candidates.length,
				eligible_count: eligibleList.length,
				active_slots: activeSlots.size,
				active_conditions: [...activeSlots.keys()],
				evicted_reasons: evictedReasons,
				retained_grace_count: retainedGraceCount,
				cooldown_count: marketCooldownUntilMs.size,
				eliminated_count: eliminatedConditions.size,
				cap_exhausted_count: capExhaustedCapUsd.size,
			},
			"rewards-maker slate refreshed",
		);
	}

	const pollNow = (): Promise<void> => {
		if (stopped || !isCurrent()) return Promise.resolve();
		if (inFlight) return inFlight;
		inFlight = runPoll().finally(() => {
			lastPollCompletedAtMs = now();
			inFlight = null;
			if (!stopped && isCurrent() && pendingRepoll) {
				pendingRepoll = false;
				requestRepoll();
			}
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
			pendingRepoll = false;
			if (repollTimer !== null) {
				clearTimeout(repollTimer);
				repollTimer = null;
			}
			clearInterval(timer);
			if (inFlight) {
				await inFlight.catch(() => {});
			}
			await stopAllSlots(mode);
		},
	};
}
