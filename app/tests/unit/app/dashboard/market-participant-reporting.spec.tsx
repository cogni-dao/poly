// @vitest-environment happy-dom

import type {
	WalletExecutionMakerConditionStats,
	WalletExecutionMarketLeg,
	WalletExecutionMarketLine,
	WalletExecutionMarketParticipantRow,
} from "@cogni/poly-node-contracts";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
	MakerLineBreakdown,
	ParticipantRow,
} from "@/app/(app)/_components/markets-table/columns";

// Reui is deliberately excluded from the app tsconfig. Mock unrelated header
// primitives at the component boundary; keep ParticipantRow and its table real.
vi.mock("@/components/reui/badge", () => ({ Badge: () => null }));
vi.mock("@/components/reui/data-grid/data-grid-column-header", () => ({
	DataGridColumnHeader: () => null,
}));
const leg = (
	tokenId: string,
	outcome: string,
	value: number,
): WalletExecutionMarketLeg => ({
	tokenId,
	outcome,
	shares: 10,
	currentValueUsdc: value,
	costBasisUsdc: 5,
	vwap: 0.5,
	pnlUsdc: null,
	unrealizedPnlUsdc: value - 5,
	lifecycle: "active",
});
describe("participant outcomes are independent of wallet-relative ranking", () => {
	it("renders exact target hedge, opposite primary, additional exposure and same-token relationship", () => {
		const primary = leg("222", "Ane Mintegi Del Olmo", 12);
		const hedge = leg("111", "Rebeka Masarova", 7);
		const extra = leg("333", "Third outcome", 3);
		const participant: WalletExecutionMarketParticipantRow = {
			side: "copy_target",
			source: "trader_current_positions",
			label: "RN1",
			walletAddress: `0x${"2".repeat(40)}`,
			conditionId: `0x${"a".repeat(64)}`,
			primary,
			hedge,
			legs: [primary, hedge, extra],
			net: { currentValueUsdc: 22, costBasisUsdc: 15, pnlUsdc: null },
			lastObservedAt: null,
		};
		render(
			<table>
				<tbody>
					<ParticipantRow
						participant={participant}
						comparisons={[
							{
								ourTokenId: "111",
								targetWallet: participant.walletAddress,
								targetTokenId: "111",
								relation: "same",
								oppositeTargetTokenIds: ["222"],
								reason: "exact_condition_token",
								metadataAvailability: "available",
								economicsAvailability: "unavailable",
								observedAt: null,
							},
						]}
					/>
				</tbody>
			</table>,
		);
		expect(screen.getAllByText(/Rebeka Masarova/).length).toBeGreaterThan(0);
		expect(screen.getAllByText(/Ane Mintegi Del Olmo/).length).toBeGreaterThan(
			0,
		);
		expect(screen.getByText(/Third outcome/)).toBeTruthy();
		expect(screen.getByText(/Same token/)).toBeTruthy();
		expect(screen.getByText(/Opposite token/)).toBeTruthy();
		expect(screen.getByText(/Primary · Ane/)).toBeTruthy();
		expect(screen.getByText(/Hedge · Rebeka/)).toBeTruthy();
		expect(screen.getByText(/Additional · Third/)).toBeTruthy();
		expect(screen.getAllByText("Unrealized")).toHaveLength(2);
	});

	it("renders 2-sided MakerLineBreakdown without Primary/Hedge/Our wallet/raw tokenIds/X sh", () => {
		const tokenA = "1".repeat(78);
		const tokenB = "2".repeat(78);
		const line: WalletExecutionMarketLine = {
			conditionId: `0x${"a".repeat(64)}`,
			marketTitle: "Knicks vs Celtics",
			marketSlug: "knicks-vs-celtics",
			resolvesAt: null,
			status: "live",
			ourValueUsdc: 10,
			targetValueUsdc: null,
			ourEntryValueUsdc: 9.5,
			targetEntryValueUsdc: null,
			ourGrossBuyNotionalUsdc: 9.5,
			targetGrossBuyNotionalUsdc: null,
			ourVwap: 0.475,
			targetVwap: null,
			hedgeCount: 0,
			edgeGapUsdc: null,
			edgeGapPct: null,
			participants: [
				{
					side: "our_wallet",
					source: "ledger",
					label: "Our wallet",
					walletAddress: `0x${"1".repeat(40)}`,
					conditionId: `0x${"a".repeat(64)}`,
					primary: {
						tokenId: tokenA,
						outcome: "Knicks",
						shares: 10,
						currentValueUsdc: 5.2,
						costBasisUsdc: 4.7,
						vwap: 0.47,
						pnlUsdc: 0.5,
						lifecycle: "active",
					},
					hedge: {
						tokenId: tokenB,
						outcome: "Celtics",
						shares: 10,
						currentValueUsdc: 4.8,
						costBasisUsdc: 4.8,
						vwap: 0.48,
						pnlUsdc: 0,
						lifecycle: "active",
					},
					legs: [
						{
							tokenId: tokenA,
							outcome: "Knicks",
							shares: 10,
							currentValueUsdc: 5.2,
							costBasisUsdc: 4.7,
							vwap: 0.47,
							pnlUsdc: 0.5,
							lifecycle: "active",
						},
						{
							tokenId: tokenB,
							outcome: "Celtics",
							shares: 10,
							currentValueUsdc: 4.8,
							costBasisUsdc: 4.8,
							vwap: 0.48,
							pnlUsdc: 0,
							lifecycle: "active",
						},
					],
					net: { currentValueUsdc: 10, costBasisUsdc: 9.5, pnlUsdc: 0.5 },
					lastObservedAt: null,
				},
			],
		};
		const makerStats: WalletExecutionMakerConditionStats = {
			conditionId: line.conditionId,
			fillsCount: 4,
			buyFillsCount: 4,
			sellFillsCount: 0,
			openOrdersCount: 2,
			restingQuotes: [
				{
					tokenId: tokenA,
					outcome: "Knicks",
					side: "BUY",
					limitPrice: 0.46,
					shares: 5,
					openOrdersCount: 1,
				},
				{
					tokenId: tokenB,
					outcome: "Celtics",
					side: "BUY",
					limitPrice: 0.52,
					shares: 5,
					openOrdersCount: 1,
				},
			],
			plannedQuotes: [],
			latestDecisionAt: null,
			latestDecisionOutcome: "placed",
			latestPlanStatus: "ready",
			waitingReason: null,
			waitingDetail: null,
		};

		render(<MakerLineBreakdown line={line} makerStats={makerStats} />);

		expect(screen.getByText("Knicks")).toBeTruthy();
		expect(screen.getByText("Celtics")).toBeTruthy();
		expect(screen.getByText("+5.0¢ (+5.0%)")).toBeTruthy();
		expect(screen.getByText("+2.0¢")).toBeTruthy();
		expect(screen.getByText("4 / 2")).toBeTruthy();
		expect(screen.queryByText("Primary")).toBeNull();
		expect(screen.queryByText("Hedge")).toBeNull();
		expect(screen.queryByText("Our wallet")).toBeNull();
		expect(screen.queryByText(tokenA)).toBeNull();
		expect(screen.queryByText(tokenB)).toBeNull();
		expect(screen.queryByText(/\b10 sh\b/)).toBeNull();
	});
});
