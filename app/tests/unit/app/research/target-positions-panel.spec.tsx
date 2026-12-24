// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Human parity proof for the existing Target Positions Research table. @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import type { HTMLAttributes, ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const wallet = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
const targetId = "11111111-1111-4111-8111-111111111111";
vi.mock("@tanstack/react-query", () => ({
	useQuery: () => ({
		data: {
			billing_account_id: "4212528f-6b2c-41de-a1cd-8558c871c088",
			captured_at: "2026-10-07T03:16:00.000Z",
			target_wallet: null,
			sort: "portfolio_weight",
			limit: 25,
			targets: [
				{
					target_id: targetId,
					target_wallet: wallet,
					label: "RN1",
					live_position_count: 1,
					live_portfolio_value_usdc: 200_000,
					observation: {
						cursor_status: "ok",
						last_success_at: "2026-10-07T03:15:55.000Z",
						last_position_observed_at: "2026-10-07T03:15:55.000Z",
						staleness_seconds: 5,
						freshness: "fresh",
						completeness: "complete",
						reason: "complete_saved_snapshot",
					},
				},
			],
			positions: [
				{
					target_id: targetId,
					target_wallet: wallet,
					target_label: "RN1",
					condition_id: "condition-a",
					token_id: "token-a",
					market_title: "Will truth win?",
					event_title: null,
					outcome: "Yes",
					market_slug: null,
					event_slug: null,
					market_url: null,
					row_source: "saved_only",
					shares: 10,
					cost_basis_usdc: 7.5,
					current_value_usdc: 8,
					portfolio_weight: 0.9,
					entry_price: 0.75,
					current_price: 0.8,
					cash_pnl_usdc: 0.5,
					last_observed_at: "2026-10-07T03:15:55.000Z",
				},
			],
			next_cursor: null,
			truncated: false,
		},
		isLoading: false,
		isError: false,
		isFetching: false,
	}),
}));

vi.mock("next/link", () => ({
	default: ({ children, href }: { children: ReactNode; href: string }) => (
		<a href={href}>{children}</a>
	),
}));

vi.mock("@/components", () => {
	const Div = ({ children, ...props }: HTMLAttributes<HTMLDivElement>) => (
		<div {...props}>{children}</div>
	);
	const TablePart = ({ children }: { children: ReactNode }) => <>{children}</>;
	return {
		Badge: Div,
		Button: ({ children, ...props }: HTMLAttributes<HTMLButtonElement>) => (
			<button {...props}>{children}</button>
		),
		Card: Div,
		CardContent: Div,
		CardHeader: Div,
		CardTitle: Div,
		Select: TablePart,
		SelectContent: TablePart,
		SelectItem: TablePart,
		SelectTrigger: Div,
		SelectValue: () => null,
		Table: ({ children }: { children: ReactNode }) => <table>{children}</table>,
		TableBody: ({ children }: { children: ReactNode }) => (
			<tbody>{children}</tbody>
		),
		TableCell: ({ children }: { children: ReactNode }) => <td>{children}</td>,
		TableHead: ({ children }: { children: ReactNode }) => <th>{children}</th>,
		TableHeader: ({ children }: { children: ReactNode }) => (
			<thead>{children}</thead>
		),
		TableRow: ({ children }: { children: ReactNode }) => <tr>{children}</tr>,
	};
});

import { TargetPositionsPanel } from "@/app/(app)/research/_components/TargetPositionsPanel";

describe("TargetPositionsPanel saved target portfolios", () => {
	it("renders the saved position rows with no copy-mirror runtime columns (task.1791071283)", () => {
		render(<TargetPositionsPanel />);

		expect(screen.getByText("Will truth win?")).toBeInTheDocument();
		expect(screen.getByText("RN1")).toBeInTheDocument();
		expect(screen.queryByText("Mirror shares")).not.toBeInTheDocument();
		expect(screen.queryByText("Limits")).not.toBeInTheDocument();
		expect(screen.queryByText(/Mirror ·/)).not.toBeInTheDocument();
	});
});
