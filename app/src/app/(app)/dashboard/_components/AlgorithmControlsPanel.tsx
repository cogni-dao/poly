// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_components/AlgorithmControlsPanel`
 * Purpose: Helps a human decide whether `poly.market-maker.two-sided` is
 *   configured, enabled, and operating safely within Global policy.
 *   Reuses CopyTargetControlPanel visual primitives (status pill, `role="switch"`
 *   toggle, compact inline editor, inline errors) without copy-trade clutter.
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
	type PolyWalletGrantsPutInput,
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

const DEFAULT_MAKER_POLICY: MarketMakerControlPolicy = {
	market: { kind: "ranked_universe", liveSlots: 8, paperSlots: 0 },
	config: {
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

type MarketSelectorKind = MarketMakerControlPolicy["market"]["kind"];

const MARKET_SELECTOR_OPTIONS: ReadonlyArray<{
	value: MarketSelectorKind;
	label: string;
}> = [
	{ value: "ranked_universe", label: "Ranked live" },
	{
		value: "live_soccer_then_nba",
		label: "Soccer → NBA",
	},
	{
		value: "live_nba_moneyline_and_total",
		label: "NBA ML + Total",
	},
	{
		value: "first_live_nba_moneyline",
		label: "NBA ML",
	},
	{ value: "condition", label: "Single market" },
];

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

export function AlgorithmControlsPanel({
	principalId,
}: {
	principalId: string;
}): ReactElement {
	const queryClient = useQueryClient();
	// MOBILE_FIRST (poly-frontend-expert): `null` means the default, set by CSS:
	// expanded from `sm` up, collapsed on a phone so the wallet total is in the
	// first screen. No post-mount effect, so no layout shift. A click sets an
	// explicit choice.
	const [collapsed, setCollapsed] = useState<boolean | null>(null);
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
			const maker = data?.algorithms.find(
				(item) => item.algorithmId === MARKET_MAKER_ALGORITHM_ID,
			);
			const now = Date.now();
			const serverNowMs =
				now + getAlgorithmsClockOffsetMs(data, mountClientMs ?? now);
			const derived = deriveAlgorithmState(maker, serverNowMs);
			const pollingWindow =
				transitionUntilMs !== null && now < transitionUntilMs;
			if (derived.transitioning || pollingWindow) return 2_000;
			// Poll every 5s (6x inside the 30s backend freshUntil TTL) so runtime
			// heartbeats and normal network/DB jitter never blink ENABLED -> UNCONFIRMED.
			return maker?.desiredEnabled && maker.observation?.freshUntil
				? 5_000
				: 30_000;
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

	const maker = inventory.data?.algorithms.find(
		(item) => item.algorithmId === MARKET_MAKER_ALGORITHM_ID,
	);
	const otherIndependent = (inventory.data?.algorithms ?? []).filter(
		(item) =>
			item.algorithmId !== MARKET_MAKER_ALGORITHM_ID &&
			!item.algorithmId.startsWith("poly.copy-mirror."),
	);

	const freshUntilMs = maker?.observation?.freshUntil
		? Date.parse(maker.observation.freshUntil)
		: Number.NaN;
	const inventoryData = inventory.data;
	useEffect(() => {
		const now = Date.now();
		setNowMs(now);
		if (!Number.isFinite(freshUntilMs)) return;
		const offsetMs = getAlgorithmsClockOffsetMs(
			inventoryData,
			mountClientMs ?? now,
		);
		const remaining = freshUntilMs - (now + offsetMs);
		if (remaining <= 0) return;
		const timer = setTimeout(() => setNowMs(Date.now()), remaining + 250);
		return () => clearTimeout(timer);
	}, [freshUntilMs, inventoryData, mountClientMs]);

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
	const makerState = deriveAlgorithmState(maker, effectiveNowMs);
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
							<>
								<p className="text-muted-foreground text-xs">
									Wallet grant numbers. A paper account's venue does not
									enforce them; its loss and capital limits are the risk fields
									below.
								</p>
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
							</>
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
							<div className="space-y-3">
								<MakerControlCard
									billingAccountId={inventory.data?.billing_account_id ?? null}
									item={maker}
									state={makerState}
									mutating={mutation.isPending}
									mutationError={
										mutation.isError
											? mutation.error instanceof Error
												? mutation.error.message
												: "Action failed."
											: null
									}
									onToggle={() => {
										if (
											!inventory.data?.billing_account_id ||
											!maker ||
											maker.revision === null ||
											maker.desiredEnabled === null
										) {
											return;
										}
										mutation.mutate({
											billing_account_id: inventory.data.billing_account_id,
											algorithm_id: MARKET_MAKER_ALGORITHM_ID,
											action: maker.desiredEnabled ? "disable" : "enable",
											expected_revision: maker.revision,
											idempotency_key: crypto.randomUUID(),
										});
									}}
									onSaveConfig={async (config) => {
										if (!inventory.data?.billing_account_id) return;
										await mutation.mutateAsync({
											billing_account_id: inventory.data.billing_account_id,
											algorithm_id: MARKET_MAKER_ALGORITHM_ID,
											action: "configure",
											expected_revision: maker?.revision ?? 0,
											idempotency_key: crypto.randomUUID(),
											config,
										});
									}}
								/>

								{otherIndependent.map((item) => {
									const otherState = deriveAlgorithmState(item, effectiveNowMs);
									return (
										<div
											key={item.assignmentId}
											className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background/40 px-4 py-3 text-sm"
										>
											<div className="min-w-0">
												<div className="font-medium">{item.algorithmId}</div>
												{item.revision !== null ? (
													<div className="font-mono text-muted-foreground text-xs">
														rev {item.revision}
													</div>
												) : null}
											</div>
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

function MakerControlCard({
	billingAccountId,
	item,
	state,
	mutating,
	mutationError,
	onToggle,
	onSaveConfig,
}: {
	billingAccountId: string | null;
	item: AccountAlgorithm | undefined;
	state: DerivedAlgorithmState;
	mutating: boolean;
	mutationError: string | null;
	onToggle: () => void;
	onSaveConfig: (config: MarketMakerControlPolicy) => Promise<void>;
}): ReactElement {
	const parsedConfig = useMemo(() => {
		if (!item?.effectiveConfig) return null;
		const parsed = MarketMakerControlPolicySchema.safeParse(
			item.effectiveConfig,
		);
		return parsed.success ? parsed.data : null;
	}, [item?.effectiveConfig]);

	const [showConfig, setShowConfig] = useState(() => !item);
	const isOn = item?.desiredEnabled === true;
	const toggleDisabled =
		mutating ||
		!billingAccountId ||
		!item ||
		item.desiredEnabled === null ||
		item.revision === null ||
		(!isOn && !state.canEnable);

	return (
		<div className="flex flex-col gap-3 rounded-md border bg-background/40 p-4">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="min-w-0">
					<div className="flex flex-wrap items-center gap-2">
						<h3 className="font-semibold text-base leading-none">
							Market maker
						</h3>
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
				</div>

				<div className="flex flex-wrap items-center gap-2.5">
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="min-h-11 gap-1.5"
						onClick={() => setShowConfig((prev) => !prev)}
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
						onClick={onToggle}
					>
						{mutating ? "…" : isOn ? "Turn off" : "Turn on"}
					</Button>
				</div>
			</div>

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
				<MakerPolicyEditor
					policy={parsedConfig ?? DEFAULT_MAKER_POLICY}
					riskUnset={!parsedConfig}
					disabled={!billingAccountId || isOn || mutating}
					isOn={isOn}
					onSave={onSaveConfig}
				/>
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
	const [marketKind, setMarketKind] = useState<MarketSelectorKind>(
		policy.market.kind,
	);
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
		setMarketKind(policy.market.kind);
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

	function buildCandidate(): MarketMakerControlPolicy | null {
		const market: MarketMakerControlPolicy["market"] =
			marketKind === "ranked_universe"
				? {
						kind: "ranked_universe",
						liveSlots: Number.parseInt(liveSlots, 10),
						paperSlots: Number.parseInt(paperSlots, 10),
						// The form does not edit the sports filter; keep the saved one.
						...(policy.market.kind === "ranked_universe" &&
						policy.market.sports !== undefined
							? { sports: policy.market.sports }
							: {}),
						// Nor the selector version: a save must not reset a named arm.
						...(policy.market.kind === "ranked_universe" &&
						policy.market.version !== undefined
							? { version: policy.market.version }
							: {}),
					}
				: marketKind === "condition"
					? { kind: "condition", conditionId: conditionId.trim() }
					: { kind: marketKind };

		const candidate = {
			market,
			config: {
				// Keep every saved key the form does not edit (engineVersion and the
				// v1 keys); the form fields below override only what they show.
				...policy.config,
				pairSum: Number.parseFloat(pairSum),
				levels: 1 as const,
				sizeShares: Number.parseFloat(sizeShares),
				maxSpreadCents: Number.parseFloat(maxSpreadCents),
				inventoryCapShares: Number.parseFloat(inventoryCapShares),
				marketCapUsd: Number.parseFloat(marketCapUsd),
				realizedLegCap,
			},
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
			// Server failures surface once in MakerControlCard's mutationError banner.
		} finally {
			setSaving(false);
		}
	}

	return (
		<div className="space-y-3 border-t pt-3">
			<div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
				<div className="flex flex-col gap-1">
					<span className="text-muted-foreground text-xs uppercase tracking-wide">
						Universe
					</span>
					<Select
						value={marketKind}
						onValueChange={(value) =>
							setMarketKind(value as MarketSelectorKind)
						}
						disabled={disabled || saving}
					>
						<SelectTrigger aria-label="Universe">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{MARKET_SELECTOR_OPTIONS.map((option) => (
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
					label="Size (sh)"
					value={sizeShares}
					onChange={setSizeShares}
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

			{marketKind === "condition" ? (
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
						{marketKind === "ranked_universe" ? (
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

			<div className="flex flex-wrap items-center justify-between gap-3">
				<button
					type="button"
					onClick={() => setShowAdvanced((prev) => !prev)}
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
						onClick={() => void handleSave()}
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
		</div>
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
