// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
	POLY_ACCOUNT_READ_OPERATIONS,
	polyAccountReadActiveMarketTraceOperation,
	polyAccountReadActiveMarketTraceOwnerOperation,
} from "@cogni/poly-node-contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
	accountReadDiscoveryActions,
	accountReadDiscoveryEndpoints,
} from "@/features/capability-plane/discovery";
import { ACCOUNT_READ_TERMINAL_EVENTS } from "@/features/capability-plane/handlers";
import { POLY_ACCOUNT_READ_ROUTE_IDS } from "@/node-extensions";

const APP_ROOT = process.cwd();
const ORIGIN = "https://poly.example.test";

describe("poly.account.active-market-trace.v1 contract and surface guards", () => {
	it("publishes the delegable read, keeps owner descriptor unpublished, and projects JSON Schema in output mode", () => {
		const op = polyAccountReadActiveMarketTraceOperation;
		const ownerOp = polyAccountReadActiveMarketTraceOwnerOperation;

		expect(op.id).toBe("poly.account.active-market-trace.v1");
		expect(op.accountFrom).toBe("input");
		expect(ownerOp.accountFrom).toBe("principal");
		expect(ownerOp.id).toBe(op.id);
		expect(ownerOp.output).toBe(op.output);

		expect(POLY_ACCOUNT_READ_OPERATIONS.map((e) => e.id)).toContain(op.id);
		expect(POLY_ACCOUNT_READ_ROUTE_IDS).toContain(
			"poly.account.active_market_trace",
		);
		expect(ACCOUNT_READ_TERMINAL_EVENTS[op.id]).toBe(
			"feature.poly_account.active_market_trace.complete",
		);

		// Strict output-mode JSON Schema projection must not throw (no .transform())
		expect(() => z.toJSONSchema(op.input)).not.toThrow();
		expect(() => z.toJSONSchema(op.output)).not.toThrow();

		const action = accountReadDiscoveryActions(ORIGIN).readActiveMarketTrace;
		expect(action?.endpoint).toBe(
			`${ORIGIN}/api/v1/poly/account/active-market-trace`,
		);
		expect(accountReadDiscoveryEndpoints(ORIGIN).activeMarketTrace).toBe(
			`${ORIGIN}/api/v1/poly/account/active-market-trace`,
		);
	});

	it("validates query bounds cleanly", () => {
		const acct = "2aa53f4c-65bd-40af-8b53-b41722e39d4f";
		const cid = `0x${"ab".repeat(32)}`;
		expect(
			polyAccountReadActiveMarketTraceOperation.input.safeParse({
				billing_account_id: acct,
				condition_id: cid,
			}).success,
		).toBe(true);
		expect(
			polyAccountReadActiveMarketTraceOperation.input.safeParse({
				billing_account_id: acct,
				condition_id: "0x1234",
			}).success,
		).toBe(false);
		expect(
			polyAccountReadActiveMarketTraceOperation.input.safeParse({
				billing_account_id: "not-a-uuid",
				condition_id: cid,
			}).success,
		).toBe(false);
	});

	it("wires the route with resolveAppDb and embeds the client-safe lens inside /dashboard", () => {
		const routeSrc = readFileSync(
			path.join(
				APP_ROOT,
				"src/app/api/v1/poly/account/active-market-trace/route.ts",
			),
			"utf8",
		);
		expect(routeSrc).toContain('routeId: "poly.account.active_market_trace"');
		expect(routeSrc).toContain("resolveAppDb");
		expect(routeSrc).not.toContain("resolveServiceDb");
		expect(routeSrc).not.toContain("resolveServiceReadDb");

		const lensSrc = readFileSync(
			path.join(
				APP_ROOT,
				"src/app/(app)/dashboard/_components/MarketTraceLens.tsx",
			),
			"utf8",
		);
		expect(lensSrc).toContain(
			'from "@/features/algorithms/market-trace-position"',
		);
		expect(lensSrc).not.toMatch(/from\s+["']@\/features\/algorithms["']/);
		expect(lensSrc).not.toContain("ActiveMarketTraceChart");
		expect(lensSrc).not.toContain("ChartLens");
		expect(
			existsSync(
				path.join(
					APP_ROOT,
					"src/app/(app)/dashboard/_components/ActiveMarketTraceChart.tsx",
				),
			),
		).toBe(false);

		const fetcherSrc = readFileSync(
			path.join(
				APP_ROOT,
				"src/app/(app)/dashboard/_api/fetchActiveMarketTrace.ts",
			),
			"utf8",
		);
		expect(fetcherSrc).toContain('include_svg: "false"');

		for (const rel of [
			"src/app/(app)/dashboard/_api/fetchActiveMarketTrace.ts",
			"src/app/(app)/dashboard/_components/MarketTraceLens.tsx",
			"src/app/(app)/dashboard/_components/ExecutionActivityCard.tsx",
			"src/app/(app)/_components/markets-table/MarketsTable.tsx",
			"src/app/(app)/_components/markets-table/columns.tsx",
			"src/app/(app)/dashboard/active/page.tsx",
		]) {
			const full = path.join(APP_ROOT, rel);
			expect(existsSync(full), rel).toBe(true);
			const src = readFileSync(full, "utf8");
			expect(src, rel).not.toMatch(/data-api\.polymarket\.com/i);
			expect(src, rel).not.toMatch(/clob\.polymarket\.com/i);
			expect(src, rel).not.toMatch(/new WebSocket/i);
		}

		const redirectSrc = readFileSync(
			path.join(APP_ROOT, "src/app/(app)/dashboard/active/page.tsx"),
			"utf8",
		);
		expect(redirectSrc).toContain("getServerSessionUser");
		expect(redirectSrc).toContain("/^0x[0-9a-fA-F]{64}$/");
		expect(redirectSrc).toContain('redirect("/dashboard#markets")');

		const viewSrc = readFileSync(
			path.join(APP_ROOT, "src/app/(app)/dashboard/view.tsx"),
			"utf8",
		);
		expect(viewSrc).not.toContain("/dashboard/active");
		expect(viewSrc).not.toContain("AccountMarketsSpotlight");
		expect(viewSrc).toContain("<MarketTraceLens");
	});
});
