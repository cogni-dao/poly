// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import { polyPaperAccountCreateOperation } from "@cogni/poly-node-contracts";
import { describe, expect, it } from "vitest";

describe("paper experiment provisioning contract", () => {
	const normal = {
		seedUsdc: 10000,
		defaultGrant: { perOrderUsdcCap: 8, dailyUsdcCap: 10000 },
	};
	const experiment = {
		experimentId: "exp",
		arm: "control",
		stopPolicy: "first_order",
		stopAt: "2026-12-18T00:00:00Z",
	};
	it("an ordinary account is no longer capped at 200 a day or required to send a grant (bug.5197)", () => {
		expect(
			polyPaperAccountCreateOperation.input.safeParse(normal).success,
		).toBe(true);
		expect(
			polyPaperAccountCreateOperation.input.safeParse({ seedUsdc: 50_000 })
				.success,
		).toBe(true);
		expect(
			polyPaperAccountCreateOperation.input.safeParse({
				seedUsdc: 10000,
				experiment,
			}).success,
		).toBe(false);
	});
	it("keeps the experiment fence: seed, order cap and a required grant", () => {
		expect(
			polyPaperAccountCreateOperation.input.safeParse({ ...normal, experiment })
				.success,
		).toBe(true);
		expect(
			polyPaperAccountCreateOperation.input.safeParse({
				...normal,
				defaultGrant: { ...normal.defaultGrant, dailyUsdcCap: 200 },
			}).success,
		).toBe(true);
	});
	it("refuses an unsafe seed, order cap, deadline shape, or policy", () => {
		expect(
			polyPaperAccountCreateOperation.input.safeParse({
				...normal,
				seedUsdc: 9999,
				experiment,
			}).success,
		).toBe(false);
		expect(
			polyPaperAccountCreateOperation.input.safeParse({
				...normal,
				defaultGrant: { ...normal.defaultGrant, perOrderUsdcCap: 9 },
				experiment,
			}).success,
		).toBe(false);
		expect(
			polyPaperAccountCreateOperation.input.safeParse({
				...normal,
				experiment: { ...experiment, stopAt: "tomorrow" },
			}).success,
		).toBe(false);
		expect(
			polyPaperAccountCreateOperation.input.safeParse({
				...normal,
				experiment: { ...experiment, stopPolicy: "unknown" },
			}).success,
		).toBe(false);
	});
});
