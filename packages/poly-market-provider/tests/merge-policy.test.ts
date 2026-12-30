// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/tests/merge-policy`
 * Purpose: Unit-test pure `decideMerge` across `ctf` standard/negRisk and `pm_v2`
 *   safety gates (task.1791071364).
 * Scope: Pure policy only — zero I/O.
 * Links: work/items/task.1791071364
 * @internal
 */

import { describe, expect, it } from "vitest";

import {
	POLYGON_CONDITIONAL_TOKENS,
	POLYGON_NEG_RISK_ADAPTER,
	POLYGON_POLYMARKET_ROUTER,
} from "../src/adapters/polymarket/index.js";
import {
	decideMerge,
	MERGE_PARTITION_BINARY,
	type MergeDecision,
	type MergePolicyInput,
	REDEEM_PARENT_COLLECTION_ID_ZERO,
} from "../src/policy/index.js";

const PM_V2_CID =
	"0x025ba9244217b967ec3a69e091ba1e6719000b00000000000000000000000500" as const;
const CTF_CID =
	"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab" as const;

const basePmV2: MergePolicyInput = {
	protocol: "pm_v2",
	negativeRisk: true,
	conditionId: PM_V2_CID,
	yesBalance: 25_155_000n,
	noBalance: 30_000_000n,
	isResolved: false,
	routerApproved: true,
	allowPmV2: true,
	estimatedGasUsd: 0,
	hasFreshAccountSync: true,
	openPendingFillsOnCondition: false,
};

describe("decideMerge", () => {
	it("merges pm_v2 via Router with 0.10-sh buffer and 0.01-sh floor", () => {
		// min(25.155, 30.000) - 0.100 = 25.055 -> floor to 25.05 sh
		expect(decideMerge(basePmV2)).toEqual<MergeDecision>({
			kind: "merge",
			protocol: "pm_v2",
			flavor: "pm-v2-router",
			target: POLYGON_POLYMARKET_ROUTER,
			parentCollectionId: REDEEM_PARENT_COLLECTION_ID_ZERO,
			partition: MERGE_PARTITION_BINARY,
			amountAtomic: 25_050_000n,
			expectedUsdcAtomic: 25_050_000n,
		});
	});

	it("merges ctf standard and neg-risk to their exact registry targets regardless of trailing byte", () => {
		const std = decideMerge({
			...basePmV2,
			protocol: "ctf",
			negativeRisk: false,
			conditionId: CTF_CID,
			routerApproved: null,
			allowPmV2: false,
			estimatedGasUsd: 0.03,
		});
		expect(std).toMatchObject({
			kind: "merge",
			protocol: "ctf",
			flavor: "ctf-standard",
			target: POLYGON_CONDITIONAL_TOKENS,
			amountAtomic: 25_050_000n,
		});

		const neg = decideMerge({
			...basePmV2,
			protocol: "ctf",
			negativeRisk: true,
			conditionId: CTF_CID,
			routerApproved: null,
			negRiskAdapterApproved: true,
			allowPmV2: false,
			estimatedGasUsd: 0.05,
		});
		expect(neg).toMatchObject({
			kind: "merge",
			protocol: "ctf",
			flavor: "ctf-neg-risk",
			target: POLYGON_NEG_RISK_ADAPTER,
			amountAtomic: 25_050_000n,
		});
	});

	it("skips ctf neg-risk when NegRiskAdapter approval is missing, while ctf standard ignores it", () => {
		for (const negRiskAdapterApproved of [false, null, undefined] as const) {
			expect(
				decideMerge({
					...basePmV2,
					protocol: "ctf",
					negativeRisk: true,
					conditionId: CTF_CID,
					routerApproved: null,
					negRiskAdapterApproved,
					allowPmV2: false,
					estimatedGasUsd: 0.01,
				}),
			).toEqual({
				kind: "skip",
				reason: "adapter_approval_missing",
			});
		}

		expect(
			decideMerge({
				...basePmV2,
				protocol: "ctf",
				negativeRisk: false,
				conditionId: CTF_CID,
				routerApproved: null,
				negRiskAdapterApproved: false,
				allowPmV2: false,
				estimatedGasUsd: 0.01,
			}),
		).toMatchObject({
			kind: "merge",
			protocol: "ctf",
			flavor: "ctf-standard",
			target: POLYGON_CONDITIONAL_TOKENS,
		});
	});

	it("rejects malformed conditionId before skip checks", () => {
		expect(
			decideMerge({
				...basePmV2,
				protocol: null,
				conditionId: "0x1234" as `0x${string}`,
				yesBalance: null,
				noBalance: null,
			}),
		).toEqual({
			kind: "malformed",
			reason: "invalid_condition_id",
		});
	});

	it("fails closed when protocol is null or pm_v2 is gated off", () => {
		expect(decideMerge({ ...basePmV2, protocol: null })).toEqual({
			kind: "skip",
			reason: "unsupported_protocol",
		});
		expect(decideMerge({ ...basePmV2, allowPmV2: false })).toEqual({
			kind: "skip",
			reason: "unsupported_protocol",
		});
	});

	it("skips resolved markets and failed reads so merges never race redeem-worker", () => {
		expect(decideMerge({ ...basePmV2, isResolved: true })).toEqual({
			kind: "skip",
			reason: "market_resolved",
		});
		expect(decideMerge({ ...basePmV2, isResolved: null })).toEqual({
			kind: "skip",
			reason: "read_failed",
		});
		expect(decideMerge({ ...basePmV2, yesBalance: null })).toEqual({
			kind: "skip",
			reason: "read_failed",
		});
		expect(decideMerge({ ...basePmV2, noBalance: null })).toEqual({
			kind: "skip",
			reason: "read_failed",
		});
	});

	it("skips stale sync, pending fills, and missing pm_v2 Router approval", () => {
		expect(decideMerge({ ...basePmV2, hasFreshAccountSync: false })).toEqual({
			kind: "skip",
			reason: "stale_account_sync",
		});
		expect(
			decideMerge({ ...basePmV2, openPendingFillsOnCondition: true }),
		).toEqual({
			kind: "skip",
			reason: "pending_fill_sync",
		});
		expect(decideMerge({ ...basePmV2, routerApproved: false })).toEqual({
			kind: "skip",
			reason: "router_approval_missing",
		});
		expect(decideMerge({ ...basePmV2, routerApproved: null })).toEqual({
			kind: "skip",
			reason: "router_approval_missing",
		});
	});

	it("enforces 20-share minimum after safetyBuffer and rejects non-bytes31 pm_v2 condition ids", () => {
		// 20.09 - 0.10 = 19.99 < 20.00 -> skip
		expect(
			decideMerge({
				...basePmV2,
				yesBalance: 20_090_000n,
				noBalance: 20_090_000n,
			}),
		).toEqual({
			kind: "skip",
			reason: "below_min_merge_shares",
		});
		// 20.10 - 0.10 = 20.00 -> merge
		expect(
			decideMerge({
				...basePmV2,
				yesBalance: 20_100_000n,
				noBalance: 20_100_000n,
			}),
		).toMatchObject({ kind: "merge", amountAtomic: 20_000_000n });

		// Non-zero trailing byte on pm_v2 -> malformed
		expect(
			decideMerge({
				...basePmV2,
				conditionId: CTF_CID,
			}),
		).toEqual({
			kind: "malformed",
			reason: "invalid_bytes31_condition_id",
		});
	});

	it("enforces gas guard (null, negative, NaN, and > $0.05 skip)", () => {
		for (const estimatedGasUsd of [null, -0.01, Number.NaN, 0.0501]) {
			expect(decideMerge({ ...basePmV2, estimatedGasUsd })).toEqual({
				kind: "skip",
				reason: "gas_above_guard",
			});
		}
	});
});
