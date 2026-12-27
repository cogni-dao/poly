// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_components/AlgorithmControlsPanel`
 * Purpose: Unified, entropy-free control card for every account-scoped
 *   controllable algorithm (`poly.market-maker.two-sided`, `poly.rewards-maker`).
 *   Surfaces one Algorithm switcher, Algorithm version selector, standardized
 *   Market selector (`market-ranker/v1.x`, `rewards-ranker/v1`, `Single market`),
 *   status pill, `Config`/`Hide`, `Turn on`/`Turn off`, and compact risk limits.
 * Scope: Client component. Uses `/api/v1/poly/account/algorithms` (`account:read`,
 *   `poly.account:write`) and `/api/v1/poly/wallet/grants`.
 * @public
 */

"use client";

import {
	MAKER_OBSERVATION_TTL_MS,
	MARKET_MAKER_ALGORITHM_ID,
	type MarketMakerControlPolicy,
	MarketMakerControlPolicySchema,
	type PolyAccountAlgorithmId,
	type PolyWalletGrantsPutInput,
	REWARDS_MAKER_ALGORITHM_ID,
	type RewardsMakerControlPolicy,
	RewardsMakerControlPolicySchema,
} from "@cogni/poly-node-contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronUp, Radio, Settings2 } from "lucide-react";
import { type ReactElement, useEffect, useId, useMemo, useState } from "react";
import {
	Button,
	Card,
	CardContent,
	Checkbox,
	Input,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components";
import { PolicyControls } from "@/components/kit/policy/PolicyControls";
import {
	MARKET_RANKER_ABSENT_VERSION,
	MARKET_RANKER_VERSIONS,
	REWARDS_RANKER_ABSENT_VERSION,
	REWARDS_RANKER_LATEST_VERSION,
	REWARDS_RANKER_VERSIONS,
} from "@/features/algorithms/selectors";
import { cn } from "@/shared/util/cn";
import {
	type AccountAlgorithm,
	AlgorithmControlError,
	accountAlgorithmsQueryKey,
	accountAlgorithmsQueryOptions,
	applyAlgorithmAction,
	getAlgorithmsClockOffsetMs,
} from "../_api/fetchAccountAlgorithms";
import {
	fetchWalletGrants,
	POLY_WALLET_GRANTS_QUERY_KEY,
	putWalletGrants,
} from "../_api/fetchWalletGrants";
import {
	resolveFocusedAlgorithmId,
	useFocusedAlgorithm,
} from "../_hooks/useFocusedAlgorithm";

type ControllableAlgorithmMeta = {
	readonly id: PolyAccountAlgorithmId;
	readonly label: string;
};

const CONTROLLABLE_ALGORITHMS: ReadonlyArray<ControllableAlgorithmMeta> = [
	{ id: MARKET_MAKER_ALGORITHM_ID, label: "Market maker" },
	{ id: REWARDS_MAKER_ALGORITHM_ID, label: "Rewards maker" },
];

const CONTROLLABLE_ID_SET: ReadonlySet<string> = new Set(
	CONTROLLABLE_ALGORITHMS.map((entry) => entry.id),
);

const MARKET_RANKER_VERSION_IDS: readonly string[] = Object.keys(
	MARKET_RANKER_VERSIONS,
).reverse();
const LATEST_MARKET_RANKER_VERSION =
	MARKET_RANKER_VERSION_IDS[0] ?? MARKET_RANKER_ABSENT_VERSION;

const REWARDS_RANKER_VERSION_IDS: readonly string[] = Object.keys(
	REWARDS_RANKER_VERSIONS,
).reverse();

type MakerEngineVersion = "v0" | "v1" | "v2";

const MAKER_ENGINE_VERSION_OPTIONS: ReadonlyArray<{
	readonly value: MakerEngineVersion;
	readonly label: string;
}> = [
	{ value: "v2", label: "v2 · RN1 core" },
	{ value: "v1", label: "v1 · Guarded" },
	{ value: "v0", label: "v0 · Base" },
];

const V2_PURGED_CONFIG_KEYS = [
	"cancelP95Ms",
	"filledLegPauseMs",
	"requoteTicks",
	"velocityPauseCents",
	"skewSharesPerTick",
	"takerHedgeBandShares",
] as const;

type LegacyMarketKind =
	| "live_soccer_then_nba"
	| "live_nba_moneyline_and_total"
	| "first_live_nba_moneyline";

const LEGACY_MARKET_LABELS: Readonly<Record<LegacyMarketKind, string>> = {
	live_soccer_then_nba: "Legacy: Soccer → NBA",
	live_nba_moneyline_and_total: "Legacy: NBA ML + Total",
	first_live_nba_moneyline: "Legacy: NBA ML",
};

const DEFAULT_MAKER_POLICY: MarketMakerControlPolicy = {
	market: {
		kind: "ranked_universe",
		liveSlots: 8,
		paperSlots: 0,
		version: LATEST_MARKET_RANKER_VERSION,
	},
	config: {
		engineVersion: "v2",
		pairSum: 0.99,
		levels: 1,
		sizeShares: 5,
		maxSpreadCents: 20,
		inventoryCapShares: 50,
		marketCapUsd: 25,
		realizedLegCap: true,
	},
	maxMarkets: 8,
	// ONE_CAP_LAYER: no risk number is a default. The editor starts these empty
	// (`riskUnset`) and the owner enters them; these placeholders are never shown or sent.
	risk: {
		nightLossStopUsd: Number.NaN,
		lossBudgetUsd: Number.NaN,
		maxOpenCostUsd: Number.NaN,
	},
};

const DEFAULT_REWARDS_POLICY: RewardsMakerControlPolicy = {
	market: {
		kind: "rewards_ranked_universe",
		version: REWARDS_RANKER_LATEST_VERSION,
	},
	config: {
		quoteOffsetFraction: 0.35,
		maxQuoteOffsetCents: 1.5,
		sizeShares: 25,
		marketCapUsd: 50,
		maxInventorySkewShares: 25,
		requoteTicks: 1,
		staleBookMs: 45_000,
		minMid: 0.1,
		maxMid: 0.9,
		minHoursToExpiry: 1.5,
	},
	maxMarkets: 3,
	// ONE_CAP_LAYER: risk limits stay blank until entered by the owner.
	risk: {
		nightLossStopUsd: Number.NaN,
		lossBudgetUsd: Number.NaN,
		maxOpenCostUsd: Number.NaN,
	},
};

type LifecycleTone = "live" | "transition" | "stopped" | "warning" | "muted";

type DerivedAlgorithmState = {
	badgeLabel: string;
	tone: LifecycleTone;
	detail: string | null;
	transitioning: boolean;
	canEnable: boolean;
};

function shortAvailabilityReason(
	reason: NonNullable<
		NonNullable<AccountAlgorithm["observation"]>["availabilityReason"]
	>,
	observedRevision: number | null,
	revision: number | null,
): string {
	switch (reason) {
		case "missing":
			return "Missing leader obs";
		case "revision_mismatch":
			return `Waiting for rev ${revision ?? "?"} (leader ${observedRevision ?? "?"})`;
		case "future_timestamp":
			return "Obs clock ahead";
		case "stale":
			return `Stale obs (>${Math.round(MAKER_OBSERVATION_TTL_MS / 1_000)}s)`;
		case "unconfirmed":
			return "Leader unconfirmed";
	}
}

export function deriveAlgorithmState(
	item: AccountAlgorithm | undefined,
	nowMs: number,
): DerivedAlgorithmState {
	if (!item) {
		return {
			badgeLabel: "UNCONFIGURED",
			tone: "muted",
			detail: "Save config to enable.",
			transitioning: false,
			canEnable: false,
		};
	}

	const obs = item.observation;
	const freshUntilMs = obs?.freshUntil
		? Date.parse(obs.freshUntil)
		: Number.NaN;
	const clientStale = Number.isFinite(freshUntilMs) && freshUntilMs <= nowMs;
	const confirmedStopped =
		item.stopStatus === "confirmed" &&
		obs?.status === "STOPPED" &&
		obs.availabilityReason === null;
	const effectiveReason = confirmedStopped
		? null
		: (obs?.availabilityReason ?? (clientStale ? "stale" : null));

	if (item.desiredEnabled === true) {
		if (obs?.status === "ENABLED" && effectiveReason === null) {
			return {
				badgeLabel: "ENABLED",
				tone: "live",
				detail: null,
				transitioning: false,
				canEnable: false,
			};
		}
		const detail = effectiveReason
			? shortAvailabilityReason(
					effectiveReason,
					obs?.observedRevision ?? null,
					item.revision,
				)
			: obs?.status
				? `Desired on · leader ${obs.status}`
				: "Awaiting leader obs";
		return {
			badgeLabel: "UNCONFIRMED",
			tone: "warning",
			detail,
			transitioning:
				effectiveReason === "revision_mismatch" ||
				effectiveReason === "missing",
			canEnable: false,
		};
	}

	if (item.desiredEnabled === false) {
		const isStopping =
			effectiveReason === null &&
			(item.stopStatus === "accepted" ||
				item.stopStatus === "confirming" ||
				obs?.status === "STOPPING");
		if (isStopping) {
			return {
				badgeLabel: "STOPPING",
				tone: "transition",
				detail: "Cancelling open orders…",
				transitioning: true,
				canEnable: false,
			};
		}

		if (
			item.stopStatus === "confirmed" &&
			obs?.status === "STOPPED" &&
			effectiveReason === null
		) {
			return {
				badgeLabel: "STOPPED",
				tone: "stopped",
				detail: null,
				transitioning: false,
				canEnable: item.configStatus === "available",
			};
		}

		const detail = effectiveReason
			? shortAvailabilityReason(
					effectiveReason,
					obs?.observedRevision ?? null,
					item.revision,
				)
			: "Stop unconfirmed";
		return {
			badgeLabel: "UNCONFIRMED",
			tone: "warning",
			detail,
			transitioning: effectiveReason === "revision_mismatch",
			canEnable: item.configStatus === "available",
		};
	}

	return {
		badgeLabel: "UNCONFIRMED",
		tone: "warning",
		detail: "State unavailable",
		transitioning: false,
		canEnable: false,
	};
}

function toneClasses(tone: LifecycleTone): string {
	switch (tone) {
		case "live":
			return "border-success/30 bg-success/10 text-success";
		case "transition":
			return "border-warning/30 bg-warning/10 text-warning";
		case "warning":
			return "border-destructive/30 bg-destructive/10 text-destructive";
		case "stopped":
			return "border-border bg-muted/50 text-foreground";
		case "muted":
			return "border-border/60 bg-background/40 text-muted-foreground";
	}
}

function statusDotClass(tone: LifecycleTone): string {
	switch (tone) {
		case "live":
			return "bg-success animate-pulse";
		case "transition":
			return "bg-warning animate-pulse";
		case "warning":
			return "bg-destructive";
		case "stopped":
		case "muted":
			return "bg-muted-foreground/40";
	}
}

function humanizeAlgorithmId(algorithmId: string): string {
	const cleaned = algorithmId.replace(/^poly\./, "").replaceAll(/[.-]/g, " ");
	return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : "Algo";
}

function formatBudgetSummary(budget: number): string {
	if (!Number.isFinite(budget)) return "";
	return `$${Number.isInteger(budget) ? budget : budget.toFixed(2)} budget`;
}

function summarizeMakerPolicy(policy: MarketMakerControlPolicy): string {
	const parts: string[] = [];
	parts.push(policy.config.engineVersion ?? "v0");
	if (policy.market.kind === "ranked_universe") {
		parts.push(policy.market.version ?? MARKET_RANKER_ABSENT_VERSION);
	} else if (policy.market.kind === "condition") {
		parts.push("Single market");
	} else {
		parts.push("Legacy selector");
	}
	parts.push(
		`${policy.maxMarkets} ${policy.maxMarkets === 1 ? "mkt" : "mkts"}`,
	);
	const budget = formatBudgetSummary(policy.risk.lossBudgetUsd);
	if (budget) parts.push(budget);
	return parts.join(" · ");
}

function summarizeRewardsPolicy(policy: RewardsMakerControlPolicy): string {
	const parts: string[] = ["v0"];
	if (policy.market.kind === "rewards_ranked_universe") {
		parts.push(policy.market.version ?? REWARDS_RANKER_ABSENT_VERSION);
	} else {
		parts.push("Single market");
	}
	parts.push(
		`${policy.maxMarkets} ${policy.maxMarkets === 1 ? "mkt" : "mkts"}`,
	);
	const budget = formatBudgetSummary(policy.risk.lossBudgetUsd);
	if (budget) parts.push(budget);
	return parts.join(" · ");
}

function encodeMakerSelector(
	market: MarketMakerControlPolicy["market"],
): string {
	if (market.kind === "ranked_universe") {
		return `ranked:${market.version ?? MARKET_RANKER_ABSENT_VERSION}`;
	}
	if (market.kind === "condition") {
		return "condition";
	}
	return `legacy:${market.kind}`;
}

function encodeRewardsSelector(
	market: RewardsMakerControlPolicy["market"],
): string {
	if (market.kind === "rewards_ranked_universe") {
		return `rewards_ranked:${market.version ?? REWARDS_RANKER_ABSENT_VERSION}`;
	}
	return "condition";
}

function isLegacyMarketKind(value: string): value is LegacyMarketKind {
	return Object.hasOwn(LEGACY_MARKET_LABELS, value);
}

type ControllableEntry = {
	readonly meta: ControllableAlgorithmMeta;
	readonly item: AccountAlgorithm | undefined;
	readonly state: DerivedAlgorithmState;
};

function pickDefaultAlgorithmId(
	entries: readonly ControllableEntry[],
): PolyAccountAlgorithmId {
	const enabled = entries.find((entry) => entry.item?.desiredEnabled === true);
	if (enabled) return enabled.meta.id;
	const transitioning = entries.find((entry) => entry.state.transitioning);
	if (transitioning) return transitioning.meta.id;
	const present = entries.find((entry) => entry.item !== undefined);
	if (present) return present.meta.id;
	return MARKET_MAKER_ALGORITHM_ID;
}

export function AlgorithmControlsPanel({
	principalId,
}: {
	principalId: string;
}): ReactElement {
	const queryClient = useQueryClient();
	// MOBILE_FIRST: `null` uses CSS default (expanded from `sm` up, collapsed on phones)
	// so there is zero post-mount layout shift.
	const [collapsed, setCollapsed] = useState<boolean | null>(null);
	const {
		focusedAlgorithmId: selectedAlgorithmId,
		setFocusedAlgorithmId: setSelectedAlgorithmId,
	} = useFocusedAlgorithm();
	const [showConfigByAlgo, setShowConfigByAlgo] = useState<
		Partial<Record<PolyAccountAlgorithmId, boolean>>
	>({});
	const [transitionUntilMs, setTransitionUntilMs] = useState<number | null>(
		null,
	);
	const [nowMs, setNowMs] = useState<number | null>(null);
	const [mountClientMs, setMountClientMs] = useState<number | null>(null);

	useEffect(() => {
		const mountedAt = Date.now();
		setMountClientMs(mountedAt);
		setNowMs(mountedAt);
	}, []);

	const inventory = useQuery({
		...accountAlgorithmsQueryOptions(principalId),
		refetchInterval: (query) => {
			const data = query.state.data;
			const now = Date.now();
			const serverNowMs =
				now + getAlgorithmsClockOffsetMs(data, mountClientMs ?? now);
			const items = CONTROLLABLE_ALGORITHMS.map(({ id }) =>
				data?.algorithms.find((item) => item.algorithmId === id),
			);
			const anyTransitioning = items.some(
				(item) => deriveAlgorithmState(item, serverNowMs).transitioning,
			);
			const pollingWindow =
				transitionUntilMs !== null && now < transitionUntilMs;
			if (anyTransitioning || pollingWindow) return 2_000;
			// Poll every 5s (6x inside the 30s backend freshUntil TTL) when any
			// controllable algorithm is active so heartbeats never blink stale.
			const anyActiveWithFreshness = items.some(
				(item) =>
					item?.desiredEnabled === true &&
					Boolean(item.observation?.freshUntil),
			);
			return anyActiveWithFreshness ? 5_000 : 30_000;
		},
	});

	const grantsQuery = useQuery({
		queryKey: POLY_WALLET_GRANTS_QUERY_KEY,
		queryFn: fetchWalletGrants,
		staleTime: 10_000,
		gcTime: 60_000,
		retry: 1,
	});

	const grantsMutation = useMutation({
		mutationFn: (next: PolyWalletGrantsPutInput) => putWalletGrants(next),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: POLY_WALLET_GRANTS_QUERY_KEY }),
	});

	const inventoryData = inventory.data;
	useEffect(() => {
		const now = Date.now();
		setNowMs(now);
		if (!inventoryData) return;
		const offsetMs = getAlgorithmsClockOffsetMs(
			inventoryData,
			mountClientMs ?? now,
		);
		const serverNowMs = now + offsetMs;
		let nextFutureMs = Number.POSITIVE_INFINITY;
		for (const { id } of CONTROLLABLE_ALGORITHMS) {
			const item = inventoryData.algorithms.find(
				(entry) => entry.algorithmId === id,
			);
			if (!item) continue;
			const confirmedStopped =
				item.stopStatus === "confirmed" &&
				item.observation?.status === "STOPPED" &&
				item.observation.availabilityReason === null;
			if (confirmedStopped) continue;
			const raw = item.observation?.freshUntil;
			if (!raw) continue;
			const parsed = Date.parse(raw);
			// Skip already-expired timestamps so one stale algorithm never suppresses
			// the expiry timer for another active algorithm (bug.5157).
			if (
				Number.isFinite(parsed) &&
				parsed > serverNowMs &&
				parsed < nextFutureMs
			) {
				nextFutureMs = parsed;
			}
		}
		if (!Number.isFinite(nextFutureMs)) return;
		const remaining = nextFutureMs - serverNowMs;
		if (remaining <= 0) return;
		const timer = setTimeout(() => setNowMs(Date.now()), remaining + 250);
		return () => clearTimeout(timer);
	}, [inventoryData, mountClientMs]);

	const mutation = useMutation({
		mutationFn: applyAlgorithmAction,
		onSuccess: (_data, input) => {
			if (input.action === "enable" || input.action === "disable") {
				setTransitionUntilMs(Date.now() + 60_000);
			}
			void queryClient.invalidateQueries({
				queryKey: accountAlgorithmsQueryKey(principalId),
			});
		},
		onError: (err) => {
			if (err instanceof AlgorithmControlError && err.status === 409) {
				void queryClient.invalidateQueries({
					queryKey: accountAlgorithmsQueryKey(principalId),
				});
			}
		},
	});

	const clockOffsetMs =
		nowMs === null
			? 0
			: getAlgorithmsClockOffsetMs(inventory.data, mountClientMs ?? nowMs);
	const effectiveNowMs =
		nowMs === null ? Number.NEGATIVE_INFINITY : nowMs + clockOffsetMs;

	const controllableEntries: ControllableEntry[] = CONTROLLABLE_ALGORITHMS.map(
		(meta) => {
			const item = inventory.data?.algorithms.find(
				(entry) => entry.algorithmId === meta.id,
			);
			return {
				meta,
				item,
				state: deriveAlgorithmState(item, effectiveNowMs),
			};
		},
	);

	const unknownIndependent = (inventory.data?.algorithms ?? []).filter(
		(item) =>
			!CONTROLLABLE_ID_SET.has(item.algorithmId) &&
			!item.algorithmId.startsWith("poly.copy-mirror."),
	);

	const activeAlgorithmId = selectedAlgorithmId
		? selectedAlgorithmId
		: inventory.data?.algorithms
			? resolveFocusedAlgorithmId(inventory.data.algorithms, null)
			: pickDefaultAlgorithmId(controllableEntries);
	const activeEntry = (controllableEntries.find(
		(entry) => entry.meta.id === activeAlgorithmId,
	) ?? controllableEntries[0]) as ControllableEntry;
	const activeShowConfig =
		showConfigByAlgo[activeEntry.meta.id] ?? !activeEntry.item;
	const activeMutationError =
		mutation.isError && mutation.variables?.algorithm_id === activeEntry.meta.id
			? mutation.error instanceof Error
				? mutation.error.message
				: "Action failed."
			: null;

	const grant = grantsQuery.data?.connected ? grantsQuery.data.grant : null;

	return (
		<Card>
			<CardContent className="flex flex-col gap-4 p-4 sm:p-5">
				<div className="flex flex-wrap items-center justify-between gap-3">
					<h2 className="font-semibold text-muted-foreground text-xs uppercase tracking-wider">
						Algorithms
					</h2>
					<button
						type="button"
						aria-label={
							collapsed === true
								? "Expand algorithm controls"
								: collapsed === false
									? "Collapse algorithm controls"
									: "Show or hide algorithm controls"
						}
						onClick={() =>
							setCollapsed((prev) =>
								prev === null
									? !window.matchMedia?.("(max-width: 639px)").matches
									: !prev,
							)
						}
						className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						{collapsed === true ? (
							<ChevronDown className="size-4" aria-hidden />
						) : collapsed === false ? (
							<ChevronUp className="size-4" aria-hidden />
						) : (
							<>
								<ChevronDown className="size-4 sm:hidden" aria-hidden />
								<ChevronUp className="hidden size-4 sm:block" aria-hidden />
							</>
						)}
					</button>
				</div>

				{inventory.isError ? (
					<div
						role="alert"
						className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive text-sm"
					>
						<span>
							{inventory.error instanceof Error
								? inventory.error.message
								: "Failed to load algorithms."}
						</span>
						<Button
							type="button"
							size="sm"
							variant="outline"
							onClick={() => void inventory.refetch()}
						>
							Retry
						</Button>
					</div>
				) : null}

				{collapsed === true ? null : (
					<div
						className={cn(
							"flex flex-col gap-4",
							collapsed === null && "max-sm:hidden",
						)}
					>
						{grantsQuery.isError ? (
							<p role="alert" className="text-destructive text-xs">
								{grantsQuery.error instanceof Error
									? grantsQuery.error.message
									: "Global policy unavailable."}
							</p>
						) : grant ? (
							<PolicyControls
								label="Global policy"
								values={{
									per_order_usdc_cap: grant.per_order_usdc_cap,
									daily_usdc_cap: grant.daily_usdc_cap,
								}}
								onSave={async (next) => {
									await grantsMutation.mutateAsync(next);
								}}
							/>
						) : !grantsQuery.isLoading ? (
							<div className="flex flex-col gap-1.5">
								<span className="font-mono text-muted-foreground text-xs uppercase tracking-wide">
									Global policy
								</span>
								<div className="rounded-md bg-muted/40 px-3 py-2 text-muted-foreground text-sm">
									Unlocks after wallet setup.
								</div>
							</div>
						) : null}

						{inventory.isLoading ? (
							<div className="h-28 animate-pulse rounded-md bg-muted/50" />
						) : !inventory.data ? null : (
							<div className="space-y-2.5">
								<AlgorithmControlCard
									entries={controllableEntries}
									activeEntry={activeEntry}
									billingAccountId={inventory.data.billing_account_id}
									perOrderCapUsd={grant?.per_order_usdc_cap ?? null}
									showConfig={activeShowConfig}
									mutating={mutation.isPending}
									mutationError={activeMutationError}
									onSelectAlgorithm={(id) => setSelectedAlgorithmId(id)}
									onToggleConfig={() => {
										setSelectedAlgorithmId(activeEntry.meta.id);
										setShowConfigByAlgo((prev) => ({
											...prev,
											[activeEntry.meta.id]: !activeShowConfig,
										}));
									}}
									onToggleEnabled={() => {
										const item = activeEntry.item;
										if (
											!inventory.data?.billing_account_id ||
											!item ||
											item.revision === null ||
											item.desiredEnabled === null
										) {
											return;
										}
										setSelectedAlgorithmId(activeEntry.meta.id);
										mutation.mutate({
											billing_account_id: inventory.data.billing_account_id,
											algorithm_id: activeEntry.meta.id,
											action: item.desiredEnabled ? "disable" : "enable",
											expected_revision: item.revision,
											idempotency_key: crypto.randomUUID(),
										});
									}}
									onSaveMakerConfig={async (config) => {
										if (!inventory.data?.billing_account_id) return;
										const makerItem = inventory.data.algorithms.find(
											(entry) =>
												entry.algorithmId === MARKET_MAKER_ALGORITHM_ID,
										);
										if (makerItem && makerItem.revision === null) return;
										setSelectedAlgorithmId(MARKET_MAKER_ALGORITHM_ID);
										await mutation.mutateAsync({
											billing_account_id: inventory.data.billing_account_id,
											algorithm_id: MARKET_MAKER_ALGORITHM_ID,
											action: "configure",
											expected_revision: makerItem?.revision ?? 0,
											idempotency_key: crypto.randomUUID(),
											config,
										});
									}}
									onSaveRewardsConfig={async (config) => {
										if (!inventory.data?.billing_account_id) return;
										const rewardsItem = inventory.data.algorithms.find(
											(entry) =>
												entry.algorithmId === REWARDS_MAKER_ALGORITHM_ID,
										);
										if (rewardsItem && rewardsItem.revision === null) return;
										setSelectedAlgorithmId(REWARDS_MAKER_ALGORITHM_ID);
										await mutation.mutateAsync({
											billing_account_id: inventory.data.billing_account_id,
											algorithm_id: REWARDS_MAKER_ALGORITHM_ID,
											action: "configure",
											expected_revision: rewardsItem?.revision ?? 0,
											idempotency_key: crypto.randomUUID(),
											config,
										});
									}}
								/>

								{unknownIndependent.map((item) => {
									const otherState = deriveAlgorithmState(item, effectiveNowMs);
									return (
										<div
											key={item.assignmentId}
											className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background/40 px-4 py-2.5 text-sm"
										>
											<span className="min-w-0 truncate font-medium">
												{humanizeAlgorithmId(item.algorithmId)}
											</span>
											<span
												className={cn(
													"inline-flex items-center rounded-full border px-2 py-0.5 font-mono text-xs",
													toneClasses(otherState.tone),
												)}
											>
												{otherState.badgeLabel}
											</span>
										</div>
									);
								})}
							</div>
						)}
					</div>
				)}
			</CardContent>
		</Card>
	);
}

function AlgorithmControlCard({
	entries,
	activeEntry,
	billingAccountId,
	perOrderCapUsd,
	showConfig,
	mutating,
	mutationError,
	onSelectAlgorithm,
	onToggleConfig,
	onToggleEnabled,
	onSaveMakerConfig,
	onSaveRewardsConfig,
}: {
	entries: readonly ControllableEntry[];
	activeEntry: ControllableEntry;
	billingAccountId: string | null;
	perOrderCapUsd: number | null;
	showConfig: boolean;
	mutating: boolean;
	mutationError: string | null;
	onSelectAlgorithm: (id: PolyAccountAlgorithmId) => void;
	onToggleConfig: () => void;
	onToggleEnabled: () => void;
	onSaveMakerConfig: (config: MarketMakerControlPolicy) => Promise<void>;
	onSaveRewardsConfig: (config: RewardsMakerControlPolicy) => Promise<void>;
}): ReactElement {
	const { meta, item, state } = activeEntry;

	const parsedMakerConfig = useMemo(() => {
		if (meta.id !== MARKET_MAKER_ALGORITHM_ID || !item?.effectiveConfig) {
			return null;
		}
		const parsed = MarketMakerControlPolicySchema.safeParse(
			item.effectiveConfig,
		);
		return parsed.success ? parsed.data : null;
	}, [meta.id, item?.effectiveConfig]);

	const parsedRewardsConfig = useMemo(() => {
		if (meta.id !== REWARDS_MAKER_ALGORITHM_ID || !item?.effectiveConfig) {
			return null;
		}
		const parsed = RewardsMakerControlPolicySchema.safeParse(
			item.effectiveConfig,
		);
		return parsed.success ? parsed.data : null;
	}, [meta.id, item?.effectiveConfig]);

	const isOn = item?.desiredEnabled === true;
	const toggleDisabled =
		mutating ||
		!billingAccountId ||
		!item ||
		item.desiredEnabled === null ||
		item.revision === null ||
		(!isOn && !state.canEnable);

	const summaryLine =
		!showConfig && parsedMakerConfig
			? summarizeMakerPolicy(parsedMakerConfig)
			: !showConfig && parsedRewardsConfig
				? summarizeRewardsPolicy(parsedRewardsConfig)
				: null;

	return (
		<div className="flex flex-col gap-3 rounded-md border bg-background/40 p-4">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex min-w-0 flex-wrap items-center gap-2.5">
					<fieldset
						aria-label="Algorithm selector"
						className="m-0 inline-flex min-w-0 flex-wrap items-center gap-1 rounded-md border bg-muted/30 p-0.5"
					>
						{entries.map((entry) => {
							const isSelected = entry.meta.id === meta.id;
							return (
								<button
									key={entry.meta.id}
									type="button"
									aria-pressed={isSelected}
									title={`${entry.meta.label} — ${entry.state.badgeLabel}`}
									onClick={() => onSelectAlgorithm(entry.meta.id)}
									className={cn(
										"inline-flex min-h-8 items-center gap-2 rounded-sm px-2.5 py-1 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
										isSelected
											? "bg-background font-semibold text-foreground shadow-sm"
											: "font-medium text-muted-foreground hover:text-foreground",
									)}
								>
									<span
										aria-hidden
										className={cn(
											"size-1.5 shrink-0 rounded-full",
											statusDotClass(entry.state.tone),
										)}
									/>
									<span>{entry.meta.label}</span>
								</button>
							);
						})}
					</fieldset>

					<span
						className={cn(
							"inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-xs",
							toneClasses(state.tone),
						)}
					>
						<Radio
							className={cn(
								"size-3",
								state.tone === "live" ? "animate-pulse" : "opacity-50",
							)}
							aria-hidden
						/>
						{state.badgeLabel}
					</span>
				</div>

				<div className="flex flex-wrap items-center gap-2.5">
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="min-h-11 gap-1.5"
						onClick={onToggleConfig}
					>
						<Settings2 className="size-3.5" aria-hidden />
						{showConfig ? "Hide" : "Config"}
					</Button>

					<Button
						type="button"
						size="sm"
						variant={isOn ? "destructive" : "default"}
						className="min-h-11"
						aria-pressed={isOn}
						disabled={toggleDisabled}
						onClick={onToggleEnabled}
					>
						{mutating ? "…" : isOn ? "Turn off" : "Turn on"}
					</Button>
				</div>
			</div>

			{summaryLine ? (
				<p className="font-mono text-muted-foreground text-xs">{summaryLine}</p>
			) : null}

			{state.detail ? (
				<p
					role="status"
					className={cn(
						"rounded-md px-3 py-1.5 text-xs",
						state.tone === "warning"
							? "border border-destructive/30 bg-destructive/10 text-destructive"
							: "bg-muted/40 text-muted-foreground",
					)}
				>
					{state.detail}
				</p>
			) : null}

			{mutationError ? (
				<p
					role="alert"
					className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-destructive text-xs"
				>
					{mutationError}
				</p>
			) : null}

			{showConfig ? (
				meta.id === MARKET_MAKER_ALGORITHM_ID ? (
					<MakerPolicyEditor
						policy={parsedMakerConfig ?? DEFAULT_MAKER_POLICY}
						riskUnset={!parsedMakerConfig}
						disabled={
							!billingAccountId ||
							isOn ||
							mutating ||
							(item !== undefined && item.revision === null)
						}
						isOn={isOn}
						onSave={onSaveMakerConfig}
					/>
				) : (
					<RewardsPolicyEditor
						codeVersion={item?.codeVersion ?? null}
						policy={parsedRewardsConfig ?? DEFAULT_REWARDS_POLICY}
						riskUnset={!parsedRewardsConfig}
						perOrderCapUsd={perOrderCapUsd}
						disabled={
							!billingAccountId ||
							isOn ||
							mutating ||
							(item !== undefined && item.revision === null)
						}
						isOn={isOn}
						onSave={onSaveRewardsConfig}
					/>
				)
			) : null}
		</div>
	);
}

function MakerPolicyEditor({
	policy,
	riskUnset,
	disabled,
	isOn,
	onSave,
}: {
	policy: MarketMakerControlPolicy;
	riskUnset: boolean;
	disabled: boolean;
	isOn: boolean;
	onSave: (config: MarketMakerControlPolicy) => Promise<void>;
}): ReactElement {
	const [showAdvanced, setShowAdvanced] = useState(false);
	const [engineVersion, setEngineVersion] = useState<MakerEngineVersion>(
		policy.config.engineVersion ?? "v0",
	);
	const [versionTouched, setVersionTouched] = useState(false);
	const [selectorValue, setSelectorValue] = useState<string>(() =>
		encodeMakerSelector(policy.market),
	);
	const [selectorTouched, setSelectorTouched] = useState(false);
	const [liveSlots, setLiveSlots] = useState(
		policy.market.kind === "ranked_universe"
			? String(policy.market.liveSlots)
			: "8",
	);
	const [paperSlots, setPaperSlots] = useState(
		policy.market.kind === "ranked_universe"
			? String(policy.market.paperSlots)
			: "0",
	);
	const [conditionId, setConditionId] = useState(
		policy.market.kind === "condition" ? policy.market.conditionId : "",
	);
	const [pairSum, setPairSum] = useState(String(policy.config.pairSum));
	const [sizeShares, setSizeShares] = useState(
		String(policy.config.sizeShares),
	);
	const [maxSpreadCents, setMaxSpreadCents] = useState(
		String(policy.config.maxSpreadCents),
	);
	const [inventoryCapShares, setInventoryCapShares] = useState(
		String(policy.config.inventoryCapShares),
	);
	const [marketCapUsd, setMarketCapUsd] = useState(
		String(policy.config.marketCapUsd),
	);
	const [maxMarkets, setMaxMarkets] = useState(String(policy.maxMarkets));
	const [realizedLegCap, setRealizedLegCap] = useState(
		policy.config.realizedLegCap,
	);
	const [nightLossStopUsd, setNightLossStopUsd] = useState(
		riskUnset ? "" : String(policy.risk.nightLossStopUsd),
	);
	const [lossBudgetUsd, setLossBudgetUsd] = useState(
		riskUnset ? "" : String(policy.risk.lossBudgetUsd),
	);
	const [maxOpenCostUsd, setMaxOpenCostUsd] = useState(
		riskUnset ? "" : String(policy.risk.maxOpenCostUsd),
	);
	const conditionFieldId = useId();
	const legCapFieldId = useId();
	const [validationError, setValidationError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		setEngineVersion(policy.config.engineVersion ?? "v0");
		setVersionTouched(false);
		setSelectorValue(encodeMakerSelector(policy.market));
		setSelectorTouched(false);
		if (policy.market.kind === "ranked_universe") {
			setLiveSlots(String(policy.market.liveSlots));
			setPaperSlots(String(policy.market.paperSlots));
		}
		if (policy.market.kind === "condition") {
			setConditionId(policy.market.conditionId);
		}
		setPairSum(String(policy.config.pairSum));
		setSizeShares(String(policy.config.sizeShares));
		setMaxSpreadCents(String(policy.config.maxSpreadCents));
		setInventoryCapShares(String(policy.config.inventoryCapShares));
		setMarketCapUsd(String(policy.config.marketCapUsd));
		setMaxMarkets(String(policy.maxMarkets));
		setRealizedLegCap(policy.config.realizedLegCap);
		setNightLossStopUsd(riskUnset ? "" : String(policy.risk.nightLossStopUsd));
		setLossBudgetUsd(riskUnset ? "" : String(policy.risk.lossBudgetUsd));
		setMaxOpenCostUsd(riskUnset ? "" : String(policy.risk.maxOpenCostUsd));
		setValidationError(null);
	}, [policy, riskUnset]);

	const selectorOptions = useMemo(() => {
		const options: Array<{ value: string; label: string }> =
			MARKET_RANKER_VERSION_IDS.map((versionId) => ({
				value: `ranked:${versionId}`,
				label: versionId,
			}));
		options.push({ value: "condition", label: "Single market" });
		if (isLegacyMarketKind(policy.market.kind)) {
			options.push({
				value: `legacy:${policy.market.kind}`,
				label: LEGACY_MARKET_LABELS[policy.market.kind],
			});
		}
		return options;
	}, [policy.market.kind]);

	function buildCandidate(): MarketMakerControlPolicy | null {
		let market: MarketMakerControlPolicy["market"];
		if (selectorValue.startsWith("ranked:")) {
			const chosenVersion = selectorValue.slice("ranked:".length);
			const keepAbsentVersion =
				!selectorTouched &&
				policy.market.kind === "ranked_universe" &&
				policy.market.version === undefined;
			market = {
				kind: "ranked_universe",
				liveSlots: Number.parseInt(liveSlots, 10),
				paperSlots: Number.parseInt(paperSlots, 10),
				...(policy.market.kind === "ranked_universe" &&
				policy.market.sports !== undefined
					? { sports: policy.market.sports }
					: {}),
				...(keepAbsentVersion ? {} : { version: chosenVersion }),
			};
		} else if (selectorValue === "condition") {
			market = { kind: "condition", conditionId: conditionId.trim() };
		} else {
			const legacyKind = selectorValue.slice("legacy:".length);
			market = {
				kind: isLegacyMarketKind(legacyKind)
					? legacyKind
					: "live_soccer_then_nba",
			};
		}

		// Preserve all saved keys when untouched; normalize purged keys only when
		// the owner explicitly switches engineVersion.
		const nextConfig: Record<string, unknown> = {
			...policy.config,
			pairSum: Number.parseFloat(pairSum),
			levels: 1 as const,
			sizeShares: Number.parseFloat(sizeShares),
			maxSpreadCents: Number.parseFloat(maxSpreadCents),
			inventoryCapShares: Number.parseFloat(inventoryCapShares),
			marketCapUsd: Number.parseFloat(marketCapUsd),
			realizedLegCap,
		};
		if (versionTouched) {
			nextConfig.engineVersion = engineVersion;
			if (engineVersion === "v2") {
				for (const key of V2_PURGED_CONFIG_KEYS) {
					delete nextConfig[key];
				}
				if (nextConfig.maxHedgePairSum !== undefined) {
					nextConfig.hedgeCapBasis = "unmatched";
				} else {
					delete nextConfig.hedgeCapBasis;
				}
			} else if (engineVersion === "v0") {
				delete nextConfig.takerHedgeBandShares;
				delete nextConfig.hedgeCapBasis;
			}
		}

		const candidate = {
			market,
			config: nextConfig,
			maxMarkets: Number.parseInt(maxMarkets, 10),
			risk: {
				nightLossStopUsd: Number.parseFloat(nightLossStopUsd),
				lossBudgetUsd: Number.parseFloat(lossBudgetUsd),
				maxOpenCostUsd: Number.parseFloat(maxOpenCostUsd),
			},
		};
		const parsed = MarketMakerControlPolicySchema.safeParse(candidate);
		if (!parsed.success) {
			const issue = parsed.error.issues[0];
			setValidationError(
				issue
					? `${issue.path.join(".") || "config"}: ${issue.message}`
					: "Invalid config.",
			);
			return null;
		}
		return parsed.data;
	}

	async function handleSave() {
		setValidationError(null);
		const candidate = buildCandidate();
		if (!candidate) return;
		setSaving(true);
		try {
			await onSave(candidate);
		} catch {
			// Server failures surface once in AlgorithmControlCard's mutationError banner.
		} finally {
			setSaving(false);
		}
	}

	return (
		<div className="space-y-3 border-t pt-3">
			<div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
				<div className="col-span-2 flex min-w-0 flex-col gap-1 sm:col-span-1">
					<span className="text-muted-foreground text-xs uppercase tracking-wide">
						Version
					</span>
					<Select
						value={engineVersion}
						onValueChange={(value) => {
							setEngineVersion(value as MakerEngineVersion);
							setVersionTouched(true);
						}}
						disabled={disabled || saving}
					>
						<SelectTrigger
							aria-label="Algorithm version"
							className="min-h-10 w-full min-w-0"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{MAKER_ENGINE_VERSION_OPTIONS.map((option) => (
								<SelectItem key={option.value} value={option.value}>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
				<div className="col-span-2 flex min-w-0 flex-col gap-1 sm:col-span-1">
					<span className="text-muted-foreground text-xs uppercase tracking-wide">
						Market selector
					</span>
					<Select
						value={selectorValue}
						onValueChange={(value) => {
							setSelectorValue(value);
							setSelectorTouched(true);
						}}
						disabled={disabled || saving}
					>
						<SelectTrigger
							aria-label="Market selector"
							className="min-h-10 w-full min-w-0"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{selectorOptions.map((option) => (
								<SelectItem key={option.value} value={option.value}>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
				<NumericField
					label="Max markets"
					value={maxMarkets}
					onChange={setMaxMarkets}
					disabled={disabled || saving}
				/>
				<NumericField
					label="Loss budget"
					prefix="$"
					value={lossBudgetUsd}
					onChange={setLossBudgetUsd}
					disabled={disabled || saving}
				/>
			</div>

			{selectorValue === "condition" ? (
				<label htmlFor={conditionFieldId} className="flex flex-col gap-1">
					<span className="text-muted-foreground text-xs uppercase tracking-wide">
						Condition ID
					</span>
					<Input
						id={conditionFieldId}
						value={conditionId}
						disabled={disabled || saving}
						onChange={(e) => setConditionId(e.target.value)}
						placeholder="0x..."
						className="min-h-10 font-mono text-base sm:text-sm"
					/>
				</label>
			) : null}

			{showAdvanced ? (
				<div className="space-y-3 rounded-md bg-muted/30 p-3">
					<div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
						<NumericField
							label="Size (sh)"
							value={sizeShares}
							onChange={setSizeShares}
							disabled={disabled || saving}
						/>
						{selectorValue.startsWith("ranked:") ? (
							<>
								<NumericField
									label="Live slots"
									value={liveSlots}
									onChange={setLiveSlots}
									disabled={disabled || saving}
								/>
								<NumericField
									label="Paper slots"
									value={paperSlots}
									onChange={setPaperSlots}
									disabled={disabled || saving}
								/>
							</>
						) : null}
						<NumericField
							label="Pair sum"
							value={pairSum}
							onChange={setPairSum}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Max spread (¢)"
							value={maxSpreadCents}
							onChange={setMaxSpreadCents}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Inv cap (sh)"
							value={inventoryCapShares}
							onChange={setInventoryCapShares}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Market cap"
							prefix="$"
							value={marketCapUsd}
							onChange={setMarketCapUsd}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Night stop"
							prefix="$"
							value={nightLossStopUsd}
							onChange={setNightLossStopUsd}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Open cost cap"
							prefix="$"
							value={maxOpenCostUsd}
							onChange={setMaxOpenCostUsd}
							disabled={disabled || saving}
						/>
					</div>
					<label
						htmlFor={legCapFieldId}
						className="flex min-h-9 items-center gap-2 py-1 text-xs"
					>
						<Checkbox
							id={legCapFieldId}
							checked={realizedLegCap}
							disabled={disabled || saving}
							onCheckedChange={(checked) => setRealizedLegCap(checked === true)}
						/>
						<span>Realized leg cap</span>
					</label>
				</div>
			) : null}

			<EditorFooter
				showAdvanced={showAdvanced}
				onToggleAdvanced={() => setShowAdvanced((prev) => !prev)}
				isOn={isOn}
				disabled={disabled}
				saving={saving}
				onSave={() => void handleSave()}
				validationError={validationError}
			/>
		</div>
	);
}

function RewardsPolicyEditor({
	codeVersion,
	policy,
	riskUnset,
	perOrderCapUsd,
	disabled,
	isOn,
	onSave,
}: {
	codeVersion: string | null;
	policy: RewardsMakerControlPolicy;
	riskUnset: boolean;
	perOrderCapUsd: number | null;
	disabled: boolean;
	isOn: boolean;
	onSave: (config: RewardsMakerControlPolicy) => Promise<void>;
}): ReactElement {
	const [showAdvanced, setShowAdvanced] = useState(false);
	const [selectorValue, setSelectorValue] = useState<string>(() =>
		encodeRewardsSelector(policy.market),
	);
	const [selectorTouched, setSelectorTouched] = useState(false);
	const [conditionId, setConditionId] = useState(
		policy.market.kind === "condition" ? policy.market.conditionId : "",
	);
	const [scoringSlotCapUsd, setScoringSlotCapUsd] = useState(
		policy.market.kind === "rewards_ranked_universe" &&
			policy.market.scoringSlotCapUsd !== undefined
			? String(policy.market.scoringSlotCapUsd)
			: "",
	);
	const [maxMarkets, setMaxMarkets] = useState(String(policy.maxMarkets));
	const [sizeShares, setSizeShares] = useState(
		String(policy.config.sizeShares),
	);
	const [marketCapUsd, setMarketCapUsd] = useState(
		String(policy.config.marketCapUsd),
	);
	const [maxInventorySkewShares, setMaxInventorySkewShares] = useState(
		String(policy.config.maxInventorySkewShares),
	);
	const [quoteOffsetFraction, setQuoteOffsetFraction] = useState(
		String(policy.config.quoteOffsetFraction),
	);
	const [maxQuoteOffsetCents, setMaxQuoteOffsetCents] = useState(
		String(policy.config.maxQuoteOffsetCents),
	);
	const [requoteTicks, setRequoteTicks] = useState(
		String(policy.config.requoteTicks),
	);
	const [staleBookMs, setStaleBookMs] = useState(
		String(policy.config.staleBookMs),
	);
	const [minMid, setMinMid] = useState(String(policy.config.minMid));
	const [maxMid, setMaxMid] = useState(String(policy.config.maxMid));
	const [minHoursToExpiry, setMinHoursToExpiry] = useState(
		String(policy.config.minHoursToExpiry),
	);
	const [nightLossStopUsd, setNightLossStopUsd] = useState(
		riskUnset ? "" : String(policy.risk.nightLossStopUsd),
	);
	const [lossBudgetUsd, setLossBudgetUsd] = useState(
		riskUnset ? "" : String(policy.risk.lossBudgetUsd),
	);
	const [maxOpenCostUsd, setMaxOpenCostUsd] = useState(
		riskUnset ? "" : String(policy.risk.maxOpenCostUsd),
	);
	const conditionFieldId = useId();
	const [validationError, setValidationError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		setSelectorValue(encodeRewardsSelector(policy.market));
		setSelectorTouched(false);
		if (policy.market.kind === "condition") {
			setConditionId(policy.market.conditionId);
		}
		setScoringSlotCapUsd(
			policy.market.kind === "rewards_ranked_universe" &&
				policy.market.scoringSlotCapUsd !== undefined
				? String(policy.market.scoringSlotCapUsd)
				: "",
		);
		setMaxMarkets(String(policy.maxMarkets));
		setSizeShares(String(policy.config.sizeShares));
		setMarketCapUsd(String(policy.config.marketCapUsd));
		setMaxInventorySkewShares(String(policy.config.maxInventorySkewShares));
		setQuoteOffsetFraction(String(policy.config.quoteOffsetFraction));
		setMaxQuoteOffsetCents(String(policy.config.maxQuoteOffsetCents));
		setRequoteTicks(String(policy.config.requoteTicks));
		setStaleBookMs(String(policy.config.staleBookMs));
		setMinMid(String(policy.config.minMid));
		setMaxMid(String(policy.config.maxMid));
		setMinHoursToExpiry(String(policy.config.minHoursToExpiry));
		setNightLossStopUsd(riskUnset ? "" : String(policy.risk.nightLossStopUsd));
		setLossBudgetUsd(riskUnset ? "" : String(policy.risk.lossBudgetUsd));
		setMaxOpenCostUsd(riskUnset ? "" : String(policy.risk.maxOpenCostUsd));
		setValidationError(null);
	}, [policy, riskUnset]);

	const selectorOptions = useMemo(
		() => [
			...REWARDS_RANKER_VERSION_IDS.map((versionId) => ({
				value: `rewards_ranked:${versionId}`,
				label: versionId,
			})),
			{ value: "condition", label: "Single market" },
		],
		[],
	);

	function buildCandidate(): RewardsMakerControlPolicy | null {
		let market: RewardsMakerControlPolicy["market"];
		if (selectorValue.startsWith("rewards_ranked:")) {
			const chosenVersion = selectorValue.slice("rewards_ranked:".length);
			const keepAbsentVersion =
				!selectorTouched &&
				policy.market.kind === "rewards_ranked_universe" &&
				policy.market.version === undefined;
			const trimmedSlotCap = scoringSlotCapUsd.trim();
			market = {
				kind: "rewards_ranked_universe",
				...(keepAbsentVersion ? {} : { version: chosenVersion }),
				...(trimmedSlotCap.length > 0
					? { scoringSlotCapUsd: Number.parseFloat(trimmedSlotCap) }
					: {}),
			};
		} else {
			market = { kind: "condition", conditionId: conditionId.trim() };
		}

		const candidate = {
			market,
			config: {
				...policy.config,
				quoteOffsetFraction: Number.parseFloat(quoteOffsetFraction),
				maxQuoteOffsetCents: Number.parseFloat(maxQuoteOffsetCents),
				sizeShares: Number.parseFloat(sizeShares),
				marketCapUsd: Number.parseFloat(marketCapUsd),
				maxInventorySkewShares: Number.parseFloat(maxInventorySkewShares),
				requoteTicks: Number.parseInt(requoteTicks, 10),
				staleBookMs: Number.parseInt(staleBookMs, 10),
				minMid: Number.parseFloat(minMid),
				maxMid: Number.parseFloat(maxMid),
				minHoursToExpiry: Number.parseFloat(minHoursToExpiry),
			},
			maxMarkets: Number.parseInt(maxMarkets, 10),
			risk: {
				nightLossStopUsd: Number.parseFloat(nightLossStopUsd),
				lossBudgetUsd: Number.parseFloat(lossBudgetUsd),
				maxOpenCostUsd: Number.parseFloat(maxOpenCostUsd),
			},
		};

		const parsed = RewardsMakerControlPolicySchema.safeParse(candidate);
		if (!parsed.success) {
			const issue = parsed.error.issues[0];
			setValidationError(
				issue
					? `${issue.path.join(".") || "config"}: ${issue.message}`
					: "Invalid config.",
			);
			return null;
		}
		return parsed.data;
	}

	async function handleSave() {
		setValidationError(null);
		const candidate = buildCandidate();
		if (!candidate) return;
		setSaving(true);
		try {
			await onSave(candidate);
		} catch {
			// Server failures surface once in AlgorithmControlCard's mutationError banner.
		} finally {
			setSaving(false);
		}
	}

	const worstCaseLegUsd =
		Number.parseFloat(sizeShares) * Number.parseFloat(maxMid);
	const exceedsPerOrderCap =
		perOrderCapUsd !== null &&
		perOrderCapUsd > 0 &&
		Number.isFinite(worstCaseLegUsd) &&
		worstCaseLegUsd > perOrderCapUsd + 1e-6;

	return (
		<div className="space-y-3 border-t pt-3">
			<div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
				<div className="col-span-2 flex min-w-0 flex-col gap-1 sm:col-span-1">
					<span className="text-muted-foreground text-xs uppercase tracking-wide">
						Version
					</span>
					<div
						role="status"
						aria-label="Algorithm version"
						className="flex min-h-10 w-full min-w-0 items-center rounded-md border bg-muted/40 px-3 font-mono text-sm"
					>
						{codeVersion ?? "Unavailable"}
					</div>
				</div>
				<div className="col-span-2 flex min-w-0 flex-col gap-1 sm:col-span-1">
					<span className="text-muted-foreground text-xs uppercase tracking-wide">
						Market selector
					</span>
					<Select
						value={selectorValue}
						onValueChange={(value) => {
							setSelectorValue(value);
							setSelectorTouched(true);
						}}
						disabled={disabled || saving}
					>
						<SelectTrigger
							aria-label="Market selector"
							className="min-h-10 w-full min-w-0"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{selectorOptions.map((option) => (
								<SelectItem key={option.value} value={option.value}>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
				<NumericField
					label="Max markets"
					value={maxMarkets}
					onChange={setMaxMarkets}
					disabled={disabled || saving}
				/>
				<NumericField
					label="Loss budget"
					prefix="$"
					value={lossBudgetUsd}
					onChange={setLossBudgetUsd}
					disabled={disabled || saving}
				/>
			</div>

			{selectorValue === "condition" ? (
				<label htmlFor={conditionFieldId} className="flex flex-col gap-1">
					<span className="text-muted-foreground text-xs uppercase tracking-wide">
						Condition ID
					</span>
					<Input
						id={conditionFieldId}
						value={conditionId}
						disabled={disabled || saving}
						onChange={(e) => setConditionId(e.target.value)}
						placeholder="0x..."
						className="min-h-10 font-mono text-base sm:text-sm"
					/>
				</label>
			) : null}

			{showAdvanced ? (
				<div className="space-y-3 rounded-md bg-muted/30 p-3">
					<div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
						<NumericField
							label="Size (sh)"
							value={sizeShares}
							onChange={setSizeShares}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Market cap"
							prefix="$"
							value={marketCapUsd}
							onChange={setMarketCapUsd}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Max skew (sh)"
							value={maxInventorySkewShares}
							onChange={setMaxInventorySkewShares}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Offset frac"
							value={quoteOffsetFraction}
							onChange={setQuoteOffsetFraction}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Max offset (¢)"
							value={maxQuoteOffsetCents}
							onChange={setMaxQuoteOffsetCents}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Requote ticks"
							value={requoteTicks}
							onChange={setRequoteTicks}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Stale book (ms)"
							value={staleBookMs}
							onChange={setStaleBookMs}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Min mid"
							value={minMid}
							onChange={setMinMid}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Max mid"
							value={maxMid}
							onChange={setMaxMid}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Min expiry (h)"
							value={minHoursToExpiry}
							onChange={setMinHoursToExpiry}
							disabled={disabled || saving}
						/>
						{selectorValue.startsWith("rewards_ranked:") ? (
							<NumericField
								label="Slot cap"
								prefix="$"
								value={scoringSlotCapUsd}
								onChange={setScoringSlotCapUsd}
								disabled={disabled || saving}
							/>
						) : null}
						<NumericField
							label="Night stop"
							prefix="$"
							value={nightLossStopUsd}
							onChange={setNightLossStopUsd}
							disabled={disabled || saving}
						/>
						<NumericField
							label="Open cost cap"
							prefix="$"
							value={maxOpenCostUsd}
							onChange={setMaxOpenCostUsd}
							disabled={disabled || saving}
						/>
					</div>
				</div>
			) : null}

			{exceedsPerOrderCap && perOrderCapUsd !== null ? (
				<p
					role="status"
					className="rounded-md border border-warning/30 bg-warning/10 px-3 py-1.5 text-warning text-xs"
				>
					Max leg (~${worstCaseLegUsd.toFixed(2)}) exceeds $
					{perOrderCapUsd.toFixed(2)} per-trade cap.
				</p>
			) : null}

			<EditorFooter
				showAdvanced={showAdvanced}
				onToggleAdvanced={() => setShowAdvanced((prev) => !prev)}
				isOn={isOn}
				disabled={disabled}
				saving={saving}
				onSave={() => void handleSave()}
				validationError={validationError}
			/>
		</div>
	);
}

function EditorFooter({
	showAdvanced,
	onToggleAdvanced,
	isOn,
	disabled,
	saving,
	onSave,
	validationError,
}: {
	showAdvanced: boolean;
	onToggleAdvanced: () => void;
	isOn: boolean;
	disabled: boolean;
	saving: boolean;
	onSave: () => void;
	validationError: string | null;
}): ReactElement {
	return (
		<>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<button
					type="button"
					onClick={onToggleAdvanced}
					className="inline-flex min-h-9 items-center font-mono text-muted-foreground text-xs uppercase tracking-wide transition-colors hover:text-foreground"
				>
					{showAdvanced ? "− Less" : "+ Advanced"}
				</button>

				<div className="flex items-center gap-3">
					{isOn ? (
						<span className="text-muted-foreground text-xs">
							Turn off to edit
						</span>
					) : null}
					<Button
						type="button"
						size="sm"
						className="min-h-11"
						disabled={disabled || saving}
						onClick={onSave}
					>
						{saving ? "Saving…" : "Save"}
					</Button>
				</div>
			</div>

			{validationError ? (
				<p role="alert" className="text-destructive text-xs">
					{validationError}
				</p>
			) : null}
		</>
	);
}

function NumericField({
	label,
	value,
	onChange,
	disabled,
	prefix,
}: {
	label: string;
	value: string;
	onChange: (next: string) => void;
	disabled: boolean;
	prefix?: string;
}): ReactElement {
	const inputId = useId();
	return (
		<label htmlFor={inputId} className="flex flex-col gap-1">
			<span className="text-muted-foreground text-xs uppercase tracking-wide">
				{label}
			</span>
			<div className="relative flex items-center">
				{prefix ? (
					<span className="pointer-events-none absolute left-2.5 text-muted-foreground text-sm">
						{prefix}
					</span>
				) : null}
				<Input
					id={inputId}
					inputMode="decimal"
					value={value}
					disabled={disabled}
					onChange={(e) => onChange(e.target.value)}
					className={cn(
						"min-h-10 text-base tabular-nums sm:text-sm",
						prefix ? "pl-6" : "",
					)}
				/>
			</div>
		</label>
	);
}
