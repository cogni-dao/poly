// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker-lane/risk`
 * Purpose: The broad canary's money limits (task.1791071078): a nightly loss
 *   stop, a total loss budget and an open-cost cap, measured from the
 *   market-maker's own executed fills in the order ledger and marked at
 *   Gamma's outcome prices. The lane reads one `MarketMakerRiskReading` per
 *   interval and halts on the first limit it reaches.
 * Scope: Pure measurement and stop rule, plus one reader composed over
 *   injected ports (the tenant ledger read and the Gamma market read).
 * Invariants:
 *   - LOSS_IS_REALIZED_PLUS_MARKED — a window's loss is the cost of the
 *     maker's fills in it minus their shares at today's outcome price (1 or 0
 *     once a market resolves); a share with no usable price counts at 0, so an
 *     unknown mark can only raise the loss.
 *   - NIGHT_STARTS_AT_NOON_UTC — a night runs from 12:00Z to 12:00Z, so one
 *     NBA slate (tips 23:00Z to 03:30Z) never spans two nights. A soccer game
 *     kicking off 10:00-12:00Z can: its fills split across two nights (at most
 *     one market cap each).
 *   - OPEN_COST_IS_UNRESOLVED_COST — the open cost is the cost of the
 *     canary's fills in markets Gamma does not report closed; a market the
 *     read cannot find counts as open.
 *   - ONE_STOP_REASON — the stop rule returns the first limit reached, in the
 *     order total budget, night stop, open cost.
 * Side-effects: none in the pure functions; the reader does IO through its ports.
 * Links: https://poly.cognidao.org/knowledge/market-making-roadmap,
 *   https://poly.cognidao.org/work/items/task.1791071078
 * @public
 */

import type { AlgorithmExposureRow } from "@/features/trading";
import type { MakerLossStop } from "@/shared/maker-control";

/** Agent-set canary limits inside the CEO's 2026-12-11 live-proof authorization. */
export interface MarketMakerRiskLimits {
	/** Halt for the rest of the night once tonight's loss reaches this, USD. */
	readonly nightLossStopUsd: number;
	/** Halt for good once the loss since `canaryStartMs` reaches this, USD. */
	readonly lossBudgetUsd: number;
	/** Halt while the cost held in unresolved markets is at or above this, USD. */
	readonly maxOpenCostUsd: number;
	/** The canary's first night; the total budget counts fills from here. */
	readonly canaryStartMs: number;
}

/** One market's mark: its tokens' outcome prices and whether it closed. */
export interface MarketMakerMarketMark {
	readonly conditionId: string;
	readonly closed: boolean | null;
	readonly tokens: readonly { tokenId: string }[] | null;
	readonly outcomePrices: readonly number[] | null;
}

export interface MarketMakerRiskReading {
	readonly nightStartMs: number;
	/** Tonight's fills: cost minus marked value, USD (negative = profit). */
	readonly nightLossUsd: number;
	/** Fills since the canary start: cost minus marked value, USD. */
	readonly totalLossUsd: number;
	/** Cost of fills since the canary start in markets not yet closed, USD. */
	readonly openCostUsd: number;
	/** Shares held with no usable price (marked at 0). */
	readonly unmarkedShares: number;
}

export type MarketMakerRiskStopReason =
	| "loss_budget_spent"
	| "night_loss_stop"
	| "open_cost_cap";

/** Hour (UTC) at which one canary night ends and the next begins. */
export const MARKET_MAKER_NIGHT_ROLLOVER_UTC_HOUR = 12;
const DAY_MS = 24 * 60 * 60_000;
const ROLLOVER_MS = MARKET_MAKER_NIGHT_ROLLOVER_UTC_HOUR * 60 * 60_000;

/** Pure: the start of the night that contains `nowMs` (12:00Z on or before it). */
export function marketMakerNightStartMs(nowMs: number): number {
	return Math.floor((nowMs - ROLLOVER_MS) / DAY_MS) * DAY_MS + ROLLOVER_MS;
}

/** The ledger's `market_id` is `prediction-market:polymarket:<conditionId>`. */
export function conditionIdOfMarketId(marketId: string): string {
	return marketId.replace(/^prediction-market:polymarket:/, "");
}

function priceOf(
	marks: ReadonlyMap<string, MarketMakerMarketMark>,
	row: AlgorithmExposureRow,
): number | null {
	const mark = marks.get(conditionIdOfMarketId(row.market_id).toLowerCase());
	if (!mark?.tokens || !mark.outcomePrices || row.token_id === null) {
		return null;
	}
	const index = mark.tokens.findIndex((t) => t.tokenId === row.token_id);
	return index < 0 ? null : (mark.outcomePrices[index] ?? null);
}

/**
 * Pure: tonight's loss, the total loss and the open cost from the ledger's
 * grouped fills (`night` since the night start, `total` since the canary
 * start) and each market's mark.
 */
export function measureMarketMakerRisk(input: {
	readonly nightStartMs: number;
	readonly night: readonly AlgorithmExposureRow[];
	readonly total: readonly AlgorithmExposureRow[];
	readonly marks: readonly MarketMakerMarketMark[];
}): MarketMakerRiskReading {
	const marks = new Map(
		input.marks.map((mark) => [mark.conditionId.toLowerCase(), mark]),
	);
	let unmarkedShares = 0;
	const loss = (rows: readonly AlgorithmExposureRow[], count: boolean) =>
		rows.reduce((sum, row) => {
			const price = priceOf(marks, row);
			if (price === null && count) unmarkedShares += row.executed_shares;
			return sum + row.executed_usdc - row.executed_shares * (price ?? 0);
		}, 0);
	const totalLossUsd = loss(input.total, true);
	const nightLossUsd = loss(input.night, false);
	const openCostUsd = input.total.reduce((sum, row) => {
		const mark = marks.get(conditionIdOfMarketId(row.market_id).toLowerCase());
		return mark?.closed === true ? sum : sum + row.executed_usdc;
	}, 0);
	return {
		nightStartMs: input.nightStartMs,
		nightLossUsd,
		totalLossUsd,
		openCostUsd,
		unmarkedShares,
	};
}

/** Pure: the first limit the reading reaches, or null while all hold. */
export function marketMakerRiskStop(
	reading: MarketMakerRiskReading,
	limits: MarketMakerRiskLimits,
): MarketMakerRiskStopReason | null {
	if (reading.totalLossUsd >= limits.lossBudgetUsd) return "loss_budget_spent";
	if (reading.nightLossUsd >= limits.nightLossStopUsd) return "night_loss_stop";
	if (reading.openCostUsd >= limits.maxOpenCostUsd) return "open_cost_cap";
	return null;
}

/**
 * Pure: cap a newly admitted slot's effective `marketCapUsd` to its share of
 * remaining `maxOpenCostUsd` headroom across concurrent live slots, bounded
 * above by the configured `marketCapUsd`.
 */
export function effectiveSlotMarketCapUsd(input: {
	readonly configuredMarketCapUsd: number;
	readonly maxOpenCostUsd: number;
	readonly openCostUsd: number;
	readonly targetLiveSlots: number;
}): number {
	if (
		!Number.isFinite(input.configuredMarketCapUsd) ||
		input.configuredMarketCapUsd <= 0 ||
		!Number.isFinite(input.maxOpenCostUsd) ||
		input.maxOpenCostUsd <= 0 ||
		!Number.isFinite(input.openCostUsd) ||
		!Number.isFinite(input.targetLiveSlots) ||
		input.targetLiveSlots <= 0
	) {
		return 0;
	}
	const remainingUsd = Math.max(
		0,
		input.maxOpenCostUsd - Math.max(0, input.openCostUsd),
	);
	const slots = Math.max(1, Math.floor(input.targetLiveSlots));
	return Math.min(input.configuredMarketCapUsd, remainingUsd / slots);
}

export interface MarketMakerRiskReaderDeps {
	readonly limits: MarketMakerRiskLimits;
	readonly algorithmId: string;
	/** The quoting tenant's ledger read (`TenantOrderLedger.algorithmExposureSince`). */
	readonly exposureSince: (args: {
		algorithm_id: string;
		since: Date;
	}) => Promise<readonly AlgorithmExposureRow[]>;
	/** Gamma rows of these conditions, open and closed. */
	readonly readMarks: (
		conditionIds: readonly string[],
	) => Promise<readonly MarketMakerMarketMark[]>;
	readonly now?: () => number;
}

/** One reading per call: two ledger reads and one batched Gamma read. Throws when any read fails. */
export function createMarketMakerRiskReader(
	deps: MarketMakerRiskReaderDeps,
): () => Promise<MarketMakerRiskReading> {
	const now = deps.now ?? Date.now;
	return async () => {
		const nightStartMs = Math.max(
			marketMakerNightStartMs(now()),
			deps.limits.canaryStartMs,
		);
		const [night, total] = await Promise.all([
			deps.exposureSince({
				algorithm_id: deps.algorithmId,
				since: new Date(nightStartMs),
			}),
			deps.exposureSince({
				algorithm_id: deps.algorithmId,
				since: new Date(deps.limits.canaryStartMs),
			}),
		]);
		const conditionIds = [
			...new Set(total.map((row) => conditionIdOfMarketId(row.market_id))),
		];
		const marks =
			conditionIds.length > 0 ? await deps.readMarks(conditionIds) : [];
		return measureMarketMakerRisk({ nightStartMs, night, total, marks });
	};
}

/** A changed revision alone never resets either loss window. */
export function assessMakerLossStop(
	previous: MakerLossStop | null,
	reading: MarketMakerRiskReading,
	limits: MarketMakerRiskLimits,
): MakerLossStop | null {
	const reason = marketMakerRiskStop(reading, limits);
	if (
		previous?.reason === "loss_budget_spent" &&
		previous.riskStartMs === limits.canaryStartMs &&
		previous.lossBudgetUsd === limits.lossBudgetUsd
	)
		return previous;

	if (
		reason !== "loss_budget_spent" &&
		previous?.reason === "night_loss_stop"
	) {
		const threshold = previous.nightLossStopUsd;
		const raised =
			threshold !== null &&
			Number.isFinite(threshold) &&
			threshold > 0 &&
			Number.isFinite(limits.nightLossStopUsd) &&
			limits.nightLossStopUsd > threshold;
		// The reader clamps the night start to the policy start. Moving that
		// start within the same UTC night is not a rollover.
		const rolled =
			previous.nightStartMs !== null &&
			Number.isFinite(previous.nightStartMs) &&
			marketMakerNightStartMs(reading.nightStartMs) >
				marketMakerNightStartMs(previous.nightStartMs);
		if (!rolled && !raised) return previous;
		// Transient refusal cannot certify that the old stop can be cleared.
		if (reason === "open_cost_cap") return previous;
	}
	if (reason === null || reason === "open_cost_cap") return null;
	return {
		reason,
		riskStartMs: limits.canaryStartMs,
		lossBudgetUsd: limits.lossBudgetUsd,
		nightStartMs: reason === "night_loss_stop" ? reading.nightStartMs : null,
		nightLossStopUsd:
			reason === "night_loss_stop" ? limits.nightLossStopUsd : null,
	};
}
