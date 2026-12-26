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
	}) => Promise<RewardsMakerSlotHandle>;
	readonly onSlate?: (slate: PolyAlgorithmSlate) => void;
	readonly logger: LoggerPort;
	readonly pollMs?: number;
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
		candidate.metrics.hoursToExpiry < policy.config.minHoursToExpiry
	) {
		return false;
	}
	if (policy.market.kind === "condition") {
		return (
			candidate.conditionId.toLowerCase() ===
			policy.market.conditionId.toLowerCase()
		);
	}
	return candidate.metrics.netExpectedDailyUsd > 0;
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
	const isCurrent = deps.isCurrent ?? (() => true);
	const { policy } = deps;

	const activeSlots = new Map<
		string,
		{
			candidate: RewardsMakerSlotCandidate;
			handle: RewardsMakerSlotHandle;
			effectiveCapUsd: number;
		}
	>();

	let stopped = false;
	let inFlight: Promise<void> | null = null;
	let lastSnapshot: RewardsMakerCandidatesSnapshot | null = null;
	let initialPollCompleted = false;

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

		const eligibleList = snapshot.candidates.filter((candidate) =>
			isEligibleForPolicy(candidate, policy),
		);
		const eligibleById = new Map(
			eligibleList.map((candidate) => [candidate.conditionId, candidate]),
		);

		const nowMs = now();
		const toStop: string[] = [];
		for (const [conditionId, entry] of activeSlots) {
			const fresh = eligibleById.get(conditionId);
			if (fresh) {
				entry.candidate = fresh;
				entry.handle.updateCandidate(fresh);
				continue;
			}
			const endMs = parseEndDateMs(entry.candidate.endDateIso);
			const hoursLeft = endMs !== null ? (endMs - nowMs) / 3_600_000 : null;
			const nearExpiry =
				hoursLeft !== null && hoursLeft < policy.config.minHoursToExpiry;
			if (policy.market.kind === "rewards_ranked_universe" || nearExpiry) {
				toStop.push(conditionId);
			}
		}

		for (const conditionId of toStop) {
			const entry = activeSlots.get(conditionId);
			if (!entry) continue;
			activeSlots.delete(conditionId);
			await entry.handle.stop();
		}

		const slotCap = deps.guard.slotCapUsd(
			policy.config.marketCapUsd,
			policy.maxMarkets,
		);
		const effectiveMarketCapUsd = Math.min(policy.config.marketCapUsd, slotCap);

		if (
			guardVerdict.kind === "admit" &&
			effectiveMarketCapUsd > 0 &&
			activeSlots.size < policy.maxMarkets
		) {
			for (const candidate of eligibleList) {
				if (stopped || !isCurrent()) break;
				if (activeSlots.size >= policy.maxMarkets) break;
				if (activeSlots.has(candidate.conditionId)) continue;
				if (
					candidate.tokenIds[0].length === 0 ||
					candidate.tokenIds[1].length === 0
				) {
					continue;
				}
				try {
					const handle = await deps.startSlot({
						candidate,
						effectiveMarketCapUsd,
					});
					if (stopped || !isCurrent()) {
						await handle.stop();
						break;
					}
					activeSlots.set(candidate.conditionId, {
						candidate,
						handle,
						effectiveCapUsd: effectiveMarketCapUsd,
					});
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
				candidates_count: snapshot.candidates.length,
				eligible_count: eligibleList.length,
				active_slots: activeSlots.size,
				active_conditions: [...activeSlots.keys()],
			},
			"rewards-maker slate refreshed",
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
