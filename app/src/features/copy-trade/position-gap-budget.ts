// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Pure allocation math for one position-gap target on a mirror wallet.
 * Multiple targets fail closed until holdings can be attributed per target.
 */

export type PositionGapBudgetAllocationStatus =
	| "full"
	| "reserved"
	| "prorated";

export interface PositionGapBudgetGroup {
	positionGapTargetCount: number;
	explicitBudgetTotalUsdc: number;
	automaticTargetCount: number;
	unbudgetedTargetCount: number;
}

export interface EffectivePositionGapBudget {
	effectiveBudgetUsdc: number;
	allocationStatus: PositionGapBudgetAllocationStatus;
	overallocated: boolean;
}

/** Summarize only runtime-eligible position-gap targets in one account. */
export function summarizePositionGapBudgetGroup(
	configuredBudgets: readonly (number | null)[],
	unbudgetedTargetCount: number,
): PositionGapBudgetGroup {
	return {
		positionGapTargetCount: configuredBudgets.length,
		explicitBudgetTotalUsdc: configuredBudgets.reduce<number>(
			(sum, budget) => sum + (budget ?? 0),
			0,
		),
		automaticTargetCount: configuredBudgets.filter((budget) => budget === null)
			.length,
		unbudgetedTargetCount,
	};
}

/**
 * Allocate one target's effective budget without allowing the account-wide
 * position-gap allocation to exceed live mirror NAV.
 */
export function effectivePositionGapBudget(params: {
	configuredBudgetUsdc: number | null;
	mirrorNavUsdc: number;
	group: PositionGapBudgetGroup;
}): EffectivePositionGapBudget | undefined {
	const { configuredBudgetUsdc, mirrorNavUsdc, group } = params;
	if (
		!Number.isFinite(mirrorNavUsdc) ||
		mirrorNavUsdc < 0 ||
		!Number.isFinite(group.explicitBudgetTotalUsdc) ||
		group.explicitBudgetTotalUsdc < 0 ||
		!Number.isInteger(group.positionGapTargetCount) ||
		group.positionGapTargetCount !== 1 ||
		!Number.isInteger(group.automaticTargetCount) ||
		group.automaticTargetCount < 0 ||
		!Number.isInteger(group.unbudgetedTargetCount) ||
		group.unbudgetedTargetCount < 0 ||
		(configuredBudgetUsdc !== null &&
			(!Number.isFinite(configuredBudgetUsdc) || configuredBudgetUsdc <= 0))
	) {
		return undefined;
	}

	const overallocated = group.explicitBudgetTotalUsdc > mirrorNavUsdc;
	if (configuredBudgetUsdc !== null) {
		if (overallocated && group.explicitBudgetTotalUsdc > 0) {
			return {
				effectiveBudgetUsdc:
					(mirrorNavUsdc * configuredBudgetUsdc) /
					group.explicitBudgetTotalUsdc,
				allocationStatus: "prorated",
				overallocated,
			};
		}
		return {
			effectiveBudgetUsdc: configuredBudgetUsdc,
			allocationStatus: "reserved",
			overallocated,
		};
	}

	if (group.automaticTargetCount !== 1) return undefined;
	return {
		effectiveBudgetUsdc: mirrorNavUsdc,
		allocationStatus: "full",
		overallocated,
	};
}

/**
 * story.5035 (`position-gap-v3/market-entry-v1`): the Position-gap actor no
 * longer prorates a budget. Its only remaining assignment checks: a configured
 * positive ratio `k` (else `invalid_ratio`) and exactly one Position-gap target
 * per account, because holdings are not yet attributable per target (else
 * `invalid_budget_group`). Returns null when the assignment may trade.
 */
export function positionGapAssignmentFault(params: {
	ratio: number | null;
	group: PositionGapBudgetGroup;
}): "invalid_ratio" | "invalid_budget_group" | null {
	if (
		params.ratio === null ||
		!Number.isFinite(params.ratio) ||
		params.ratio <= 0
	) {
		return "invalid_ratio";
	}
	if (
		!Number.isInteger(params.group.positionGapTargetCount) ||
		params.group.positionGapTargetCount !== 1
	) {
		return "invalid_budget_group";
	}
	return null;
}
