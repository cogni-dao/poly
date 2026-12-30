// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	computePaperCarryOverPosition,
	type PaperCarryOverFillRow,
} from "@/features/paper-accounts";

const BOOT_1 = "111111111111";
const BOOT_2 = "222222222222";
const BOOT_3 = "333333333333";

function row(overrides: Partial<PaperCarryOverFillRow>): PaperCarryOverFillRow {
	return {
		orderId: `acctkey-${BOOT_1}-1`,
		clientOrderId: "c-1",
		side: "BUY",
		status: "filled",
		shares: "10",
		price: "0.40",
		filledSizeUsdc: "4.00",
		atMs: 1000,
		...overrides,
	};
}

describe("computePaperCarryOverPosition (bug.5372)", () => {
	it("includes prior-boot BUYs and excludes current-boot BUY/SELL rows", () => {
		const res = computePaperCarryOverPosition(
			[
				row({
					orderId: `acctkey-${BOOT_1}-1`,
					clientOrderId: "b1-buy",
					shares: "10",
					filledSizeUsdc: "4.00",
					atMs: 1000,
				}),
				row({
					orderId: `acctkey-${BOOT_2}-1`,
					clientOrderId: "b2-buy",
					shares: "5",
					filledSizeUsdc: "2.50",
					atMs: 2000,
				}),
				row({
					orderId: `acctkey-${BOOT_2}-2`,
					clientOrderId: "b2-sell",
					side: "SELL",
					shares: "4",
					filledSizeUsdc: "2.40",
					atMs: 3000,
				}),
			],
			BOOT_2,
		);
		expect(res).toEqual({ kind: "held", shares: 10, avgPrice: 0.4 });
	});

	it("retires partial SELLs FIFO across multiple prior boots and computes surviving VWAP", () => {
		const res = computePaperCarryOverPosition(
			[
				row({
					orderId: `acctkey-${BOOT_1}-1`,
					clientOrderId: "b1-buy-1",
					shares: "10",
					filledSizeUsdc: "4.00",
					atMs: 1000,
				}),
				row({
					orderId: `acctkey-${BOOT_2}-1`,
					clientOrderId: "b2-buy-2",
					shares: "10",
					filledSizeUsdc: "6.00",
					atMs: 2000,
				}),
				row({
					orderId: `acctkey-${BOOT_2}-2`,
					clientOrderId: "b2-sell-1",
					side: "SELL",
					shares: "14",
					filledSizeUsdc: "9.80",
					atMs: 3000,
				}),
			],
			BOOT_3,
		);
		// Retires all 10 shares of lot 1 ($0.40) and 4 shares of lot 2 ($0.60) -> 6 shares @ $0.60.
		expect(res).toEqual({ kind: "held", shares: 6, avgPrice: 0.6 });
	});

	it("returns flat when fully sold or dust-clamped, pending when unfinalized prior-boot BUY exists", () => {
		expect(
			computePaperCarryOverPosition(
				[
					row({ clientOrderId: "b1-buy", shares: "10", atMs: 1000 }),
					row({
						clientOrderId: "b1-sell",
						side: "SELL",
						shares: "10",
						filledSizeUsdc: "5.50",
						atMs: 2000,
					}),
				],
				BOOT_2,
			),
		).toEqual({ kind: "flat" });

		expect(
			computePaperCarryOverPosition(
				[
					row({ clientOrderId: "b1-buy", shares: "10", atMs: 1000 }),
					row({
						clientOrderId: "b1-sell",
						side: "SELL",
						shares: "9.9999999995",
						atMs: 2000,
					}),
				],
				BOOT_2,
			),
		).toEqual({ kind: "flat" });

		// Residual in (1e-9, 5e-9) rounds to 0 at 8 decimals -> flat/pending, never held(shares: 0).
		expect(
			computePaperCarryOverPosition(
				[
					row({ clientOrderId: "b1-buy", shares: "10", atMs: 1000 }),
					row({
						clientOrderId: "b1-sell",
						side: "SELL",
						shares: "9.999999998",
						atMs: 2000,
					}),
				],
				BOOT_2,
			),
		).toEqual({ kind: "flat" });

		expect(
			computePaperCarryOverPosition(
				[
					row({ clientOrderId: "b1-buy", shares: "10", atMs: 1000 }),
					row({
						clientOrderId: "b1-sell",
						side: "SELL",
						shares: "9.999999998",
						atMs: 2000,
					}),
					row({
						orderId: null,
						clientOrderId: "b1-pending-dust",
						status: "open",
						shares: null,
						price: null,
						filledSizeUsdc: null,
						atMs: 3000,
					}),
				],
				BOOT_2,
			),
		).toEqual({ kind: "pending" });

		expect(
			computePaperCarryOverPosition(
				[
					row({
						orderId: null,
						clientOrderId: "b1-pending",
						status: "open",
						shares: null,
						price: null,
						filledSizeUsdc: null,
					}),
				],
				BOOT_2,
			),
		).toEqual({ kind: "pending" });
	});

	it("includes NULL order_id filled rows and fails closed on surviving lot without valid cost", () => {
		expect(
			computePaperCarryOverPosition(
				[
					row({
						orderId: null,
						clientOrderId: "legacy-buy",
						shares: "5",
						price: "0.52",
						filledSizeUsdc: null,
					}),
				],
				BOOT_2,
			),
		).toEqual({ kind: "held", shares: 5, avgPrice: 0.52 });

		expect(() =>
			computePaperCarryOverPosition(
				[
					row({
						clientOrderId: "corrupt-buy",
						shares: "5",
						price: null,
						filledSizeUsdc: null,
					}),
				],
				BOOT_2,
			),
		).toThrow("paper_carry_over_invalid_cost");
	});
});
