// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
	POLYGON_CONDITIONAL_TOKENS,
	POLYGON_NEG_RISK_ADAPTER,
	POLYGON_PUSD,
	polymarketCtfMergeEventsAbi,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { encodeAbiParameters, encodeEventTopics } from "viem";
import { describe, expect, it, vi } from "vitest";
import {
	isAutoMergeEnabled,
	type MergeReceiptLog,
	mergeMatchedPairsForCondition,
} from "@/features/merge";

const FUNDER = "0x2222222222222222222222222222222222222222" as const;
const OTHER = "0x9999999999999999999999999999999999999999" as const;
const CONDITION_ID = `0x${"ab".repeat(32)}` as const;
const TX_HASH = `0x${"cd".repeat(32)}` as const;

// Non-V2 CTF ERC-1155 decimal token IDs (module byte = 0)
const YES_CTF_TOKEN = "12345678901234567890";
const NO_CTF_TOKEN = "98765432109876543210";
// Protocol V2 PositionManager token ID (moduleId = 1 at bits 248..255, reserved bits 40..103 = 0)
const V2_PM_TOKEN = ((1n << 248n) | 1n).toString();

function makeLogger() {
	return {
		info: vi.fn<(obj: object, msg?: string) => void>(),
		warn: vi.fn<(obj: object, msg?: string) => void>(),
		error: vi.fn<(obj: object, msg?: string) => void>(),
	};
}

function makeMulticall(values: {
	yes?: bigint | null;
	no?: bigint | null;
	payoutDenominator?: bigint | null;
	outcomeSlotCount?: bigint | null;
}) {
	const toEntry = (v: bigint | null | undefined) =>
		v === null
			? ({ status: "failure", error: new Error("rpc error") } as const)
			: ({ status: "success", result: v === undefined ? 0n : v } as const);

	return vi.fn(async () => [
		toEntry(values.yes),
		toEntry(values.no),
		toEntry(values.payoutDenominator),
		toEntry(
			values.outcomeSlotCount === undefined ? 2n : values.outcomeSlotCount,
		),
	]);
}

function transferSingleLog(input: {
	address?: `0x${string}`;
	operator?: `0x${string}`;
	from: `0x${string}`;
	to: `0x${string}`;
	id: bigint;
	value: bigint;
}): MergeReceiptLog {
	const topics = encodeEventTopics({
		abi: polymarketCtfMergeEventsAbi,
		eventName: "TransferSingle",
		args: {
			operator: input.operator ?? FUNDER,
			from: input.from,
			to: input.to,
		},
	});
	const data = encodeAbiParameters(
		[{ type: "uint256" }, { type: "uint256" }],
		[input.id, input.value],
	);
	return {
		address: input.address ?? POLYGON_CONDITIONAL_TOKENS,
		data,
		topics: topics as readonly `0x${string}`[],
	};
}

function transferBatchLog(input: {
	address?: `0x${string}`;
	operator?: `0x${string}`;
	from: `0x${string}`;
	to: `0x${string}`;
	ids: readonly bigint[];
	values: readonly bigint[];
}): MergeReceiptLog {
	const topics = encodeEventTopics({
		abi: polymarketCtfMergeEventsAbi,
		eventName: "TransferBatch",
		args: {
			operator: input.operator ?? FUNDER,
			from: input.from,
			to: input.to,
		},
	});
	const data = encodeAbiParameters(
		[{ type: "uint256[]" }, { type: "uint256[]" }],
		[[...input.ids], [...input.values]],
	);
	return {
		address: input.address ?? POLYGON_CONDITIONAL_TOKENS,
		data,
		topics: topics as readonly `0x${string}`[],
	};
}

function positionsMergeLog(input: {
	stakeholder: `0x${string}`;
	conditionId?: `0x${string}`;
	amount: bigint;
}): MergeReceiptLog {
	const topics = encodeEventTopics({
		abi: polymarketCtfMergeEventsAbi,
		eventName: "PositionsMerge",
		args: {
			stakeholder: input.stakeholder,
			parentCollectionId: `0x${"00".repeat(32)}`,
			conditionId: input.conditionId ?? CONDITION_ID,
		},
	});
	const data = encodeAbiParameters(
		[{ type: "address" }, { type: "uint256[]" }, { type: "uint256" }],
		[POLYGON_PUSD, [1n, 2n], input.amount],
	);
	return {
		address: POLYGON_CONDITIONAL_TOKENS,
		data,
		topics: topics as readonly `0x${string}`[],
	};
}

describe("isAutoMergeEnabled", () => {
	it("is strictly false by default and true only when POLY_AUTO_MERGE_ENABLED === 'true'", () => {
		expect(isAutoMergeEnabled({})).toBe(false);
		expect(isAutoMergeEnabled({ POLY_AUTO_MERGE_ENABLED: "false" })).toBe(
			false,
		);
		expect(isAutoMergeEnabled({ POLY_AUTO_MERGE_ENABLED: "1" })).toBe(false);
		expect(isAutoMergeEnabled({ POLY_AUTO_MERGE_ENABLED: "TRUE" })).toBe(false);
		expect(isAutoMergeEnabled({ POLY_AUTO_MERGE_ENABLED: "true" })).toBe(true);
	});
});

describe("mergeMatchedPairsForCondition", () => {
	it("skips with zero RPC calls when disabled, legacy EOA (null funder), or Protocol V2 tokenId", async () => {
		const multicall = makeMulticall({});
		const mergePositions = vi.fn();
		const logger = makeLogger();

		const disabledResult = await mergeMatchedPairsForCondition(
			{
				enabled: false,
				funderAddress: FUNDER,
				conditionId: CONDITION_ID,
				yesTokenId: YES_CTF_TOKEN,
				noTokenId: NO_CTF_TOKEN,
			},
			{ publicClient: { multicall } as never, mergePositions, logger },
		);
		expect(disabledResult).toEqual({ status: "skipped", reason: "disabled" });

		const legacyResult = await mergeMatchedPairsForCondition(
			{
				enabled: true,
				funderAddress: null,
				conditionId: CONDITION_ID,
				yesTokenId: YES_CTF_TOKEN,
				noTokenId: NO_CTF_TOKEN,
			},
			{ publicClient: { multicall } as never, mergePositions, logger },
		);
		expect(legacyResult).toEqual({
			status: "skipped",
			reason: "legacy_eoa_unsupported",
		});

		const v2YesResult = await mergeMatchedPairsForCondition(
			{
				enabled: true,
				funderAddress: FUNDER,
				conditionId: CONDITION_ID,
				yesTokenId: V2_PM_TOKEN,
				noTokenId: NO_CTF_TOKEN,
			},
			{ publicClient: { multicall } as never, mergePositions, logger },
		);
		expect(v2YesResult).toEqual({
			status: "skipped",
			reason: "protocol_v2_unsupported",
		});

		const v2NoResult = await mergeMatchedPairsForCondition(
			{
				enabled: true,
				funderAddress: FUNDER,
				conditionId: CONDITION_ID,
				yesTokenId: YES_CTF_TOKEN,
				noTokenId: V2_PM_TOKEN,
			},
			{ publicClient: { multicall } as never, mergePositions, logger },
		);
		expect(v2NoResult).toEqual({
			status: "skipped",
			reason: "protocol_v2_unsupported",
		});

		expect(multicall).not.toHaveBeenCalled();
		expect(mergePositions).not.toHaveBeenCalled();
		expect(logger.info).toHaveBeenCalledTimes(4);
		expect(logger.info.mock.calls[0]?.[0]).toMatchObject({
			event: "poly.ctf.merge.skipped",
			reason: "disabled",
		});
	});

	it.each([
		{
			name: "outcomeSlotCount = 0n (Protocol V2 condition on CTF)",
			reads: {
				yes: 2_000_000n,
				no: 2_000_000n,
				payoutDenominator: 0n,
				outcomeSlotCount: 0n,
			},
			expected: "unsupported_outcome_slot_count",
		},
		{
			name: "outcomeSlotCount = 3n (multi-outcome CTF)",
			reads: {
				yes: 2_000_000n,
				no: 2_000_000n,
				payoutDenominator: 0n,
				outcomeSlotCount: 3n,
			},
			expected: "unsupported_outcome_slot_count",
		},
		{
			name: "payoutDenominator > 0n (resolved)",
			reads: {
				yes: 2_000_000n,
				no: 2_000_000n,
				payoutDenominator: 1n,
				outcomeSlotCount: 2n,
			},
			expected: "already_resolved",
		},
		{
			name: "zero matched pairs",
			reads: {
				yes: 2_000_000n,
				no: 0n,
				payoutDenominator: 0n,
				outcomeSlotCount: 2n,
			},
			expected: "zero_matched_pairs",
		},
		{
			name: "below minimum",
			reads: {
				yes: 999_999n,
				no: 2_000_000n,
				payoutDenominator: 0n,
				outcomeSlotCount: 2n,
			},
			expected: "below_minimum",
		},
		{
			name: "failed multicall sub-read",
			reads: {
				yes: null,
				no: 2_000_000n,
				payoutDenominator: 0n,
				outcomeSlotCount: 2n,
			},
			expected: "read_failed",
		},
	])(
		"skips on $name without calling mergePositions",
		async ({ reads, expected }) => {
			const multicall = makeMulticall(reads);
			const mergePositions = vi.fn();
			const logger = makeLogger();

			const result = await mergeMatchedPairsForCondition(
				{
					enabled: true,
					funderAddress: FUNDER,
					conditionId: CONDITION_ID,
					yesTokenId: YES_CTF_TOKEN,
					noTokenId: NO_CTF_TOKEN,
				},
				{ publicClient: { multicall } as never, mergePositions, logger },
			);

			expect(result).toEqual({ status: "skipped", reason: expected });
			expect(multicall).toHaveBeenCalledOnce();
			expect(mergePositions).not.toHaveBeenCalled();
			expect(logger.info).toHaveBeenCalledWith(
				expect.objectContaining({
					event: "poly.ctf.merge.skipped",
					reason: expected,
				}),
				expect.any(String),
			);
		},
	);

	it("catches multicall transport error as read_failed", async () => {
		const multicall = vi.fn(async () => {
			throw new Error("429 Too Many Requests");
		});
		const mergePositions = vi.fn();
		const logger = makeLogger();

		const result = await mergeMatchedPairsForCondition(
			{
				enabled: true,
				funderAddress: FUNDER,
				conditionId: CONDITION_ID,
				yesTokenId: YES_CTF_TOKEN,
				noTokenId: NO_CTF_TOKEN,
			},
			{ publicClient: { multicall } as never, mergePositions, logger },
		);

		expect(result).toEqual({ status: "skipped", reason: "read_failed" });
		expect(mergePositions).not.toHaveBeenCalled();
	});

	it("merges min(yes, no) and confirms via TransferSingle funder burn", async () => {
		const multicall = makeMulticall({
			yes: 3_500_000n,
			no: 2_000_000n,
			payoutDenominator: 0n,
			outcomeSlotCount: 2n,
		});
		const mergePositions = vi.fn(async () => ({
			txHash: TX_HASH,
			receipt: {
				status: "success" as const,
				logs: [
					transferSingleLog({
						from: FUNDER,
						to: "0x0000000000000000000000000000000000000000",
						id: BigInt(YES_CTF_TOKEN),
						value: 2_000_000n,
					}),
				],
			},
		}));
		const logger = makeLogger();

		const result = await mergeMatchedPairsForCondition(
			{
				enabled: true,
				funderAddress: FUNDER,
				conditionId: CONDITION_ID.slice(2),
				yesTokenId: YES_CTF_TOKEN,
				noTokenId: NO_CTF_TOKEN,
			},
			{ publicClient: { multicall } as never, mergePositions, logger },
		);

		expect(mergePositions).toHaveBeenCalledWith({
			conditionId: CONDITION_ID,
			amount: 2_000_000n,
			metadata: `Merge matched pairs for condition ${CONDITION_ID}`,
		});
		expect(result).toEqual({
			status: "merged",
			txHash: TX_HASH,
			mergeAmountAtomic: 2_000_000n,
			expectedPusdUsd: 2,
		});
		expect(
			logger.info.mock.calls.map((c) => (c[0] as { event?: string }).event),
		).toEqual(["poly.ctf.merge.submitted", "poly.ctf.merge.confirmed"]);
	});

	it("confirms via TransferBatch funder burn even when PositionsMerge.stakeholder is an adapter address", async () => {
		const multicall = makeMulticall({
			yes: 1_500_000n,
			no: 1_500_000n,
			payoutDenominator: 0n,
			outcomeSlotCount: 2n,
		});
		const mergePositions = vi.fn(async () => ({
			txHash: TX_HASH,
			receipt: {
				status: "success" as const,
				logs: [
					transferBatchLog({
						from: FUNDER,
						to: POLYGON_NEG_RISK_ADAPTER,
						ids: [BigInt(YES_CTF_TOKEN), BigInt(NO_CTF_TOKEN)],
						values: [1_500_000n, 1_500_000n],
					}),
					positionsMergeLog({
						stakeholder: POLYGON_NEG_RISK_ADAPTER,
						amount: 1_500_000n,
					}),
				],
			},
		}));
		const logger = makeLogger();

		const result = await mergeMatchedPairsForCondition(
			{
				enabled: true,
				funderAddress: FUNDER,
				conditionId: CONDITION_ID,
				yesTokenId: YES_CTF_TOKEN,
				noTokenId: NO_CTF_TOKEN,
				metadata: "Custom merge",
			},
			{ publicClient: { multicall } as never, mergePositions, logger },
		);

		expect(mergePositions).toHaveBeenCalledWith({
			conditionId: CONDITION_ID,
			amount: 1_500_000n,
			metadata: "Custom merge",
		});
		expect(result).toEqual({
			status: "merged",
			txHash: TX_HASH,
			mergeAmountAtomic: 1_500_000n,
			expectedPusdUsd: 1.5,
		});
		expect(logger.info).toHaveBeenLastCalledWith(
			expect.objectContaining({
				event: "poly.ctf.merge.confirmed",
				positions_merge_observed: true,
				positions_merge_condition_matched: true,
			}),
			expect.any(String),
		);
	});

	it("fails with burn_not_verified when receipt lacks funder ERC-1155 burn proof", async () => {
		const multicall = makeMulticall({
			yes: 2_000_000n,
			no: 2_000_000n,
			payoutDenominator: 0n,
			outcomeSlotCount: 2n,
		});
		const mergePositions = vi.fn(async () => ({
			txHash: TX_HASH,
			receipt: {
				status: "success" as const,
				logs: [
					// Wrong sender address
					transferSingleLog({
						from: OTHER,
						to: "0x0000000000000000000000000000000000000000",
						id: BigInt(YES_CTF_TOKEN),
						value: 2_000_000n,
					}),
					// Zero-value transfer from funder is not a burn
					transferSingleLog({
						from: FUNDER,
						to: "0x0000000000000000000000000000000000000000",
						id: BigInt(YES_CTF_TOKEN),
						value: 0n,
					}),
					// PositionsMerge alone without ERC-1155 burn from funder is not enough
					positionsMergeLog({
						stakeholder: POLYGON_NEG_RISK_ADAPTER,
						amount: 2_000_000n,
					}),
				],
			},
		}));
		const logger = makeLogger();

		const result = await mergeMatchedPairsForCondition(
			{
				enabled: true,
				funderAddress: FUNDER,
				conditionId: CONDITION_ID,
				yesTokenId: YES_CTF_TOKEN,
				noTokenId: NO_CTF_TOKEN,
			},
			{ publicClient: { multicall } as never, mergePositions, logger },
		);

		expect(result).toEqual({
			status: "failed",
			reason: "burn_not_verified",
			txHash: TX_HASH,
		});
		expect(logger.error).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "poly.ctf.merge.failed",
				reason: "burn_not_verified",
				tx_hash: TX_HASH,
			}),
			expect.any(String),
		);
	});

	it("returns merge_tx_failed and logs poly.ctf.merge.failed when mergePositions throws", async () => {
		const multicall = makeMulticall({
			yes: 2_000_000n,
			no: 2_000_000n,
			payoutDenominator: 0n,
			outcomeSlotCount: 2n,
		});
		const mergePositions = vi.fn(async () => {
			throw new Error("relayer rejected merge");
		});
		const logger = makeLogger();

		const result = await mergeMatchedPairsForCondition(
			{
				enabled: true,
				funderAddress: FUNDER,
				conditionId: CONDITION_ID,
				yesTokenId: YES_CTF_TOKEN,
				noTokenId: NO_CTF_TOKEN,
			},
			{ publicClient: { multicall } as never, mergePositions, logger },
		);

		expect(result).toEqual({
			status: "failed",
			reason: "merge_tx_failed",
			error: "relayer rejected merge",
		});
		expect(logger.error).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "poly.ctf.merge.failed",
				reason: "merge_tx_failed",
				err: "relayer rejected merge",
			}),
			expect.any(String),
		);
	});
});
