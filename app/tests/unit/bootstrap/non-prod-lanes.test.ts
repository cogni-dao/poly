// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Lane gate for writers that only duplicate production's data (task.1791071253): preview and candidate-a only. */
import { describe, expect, it } from "vitest";
import { isNonProdLane, NON_PROD_LANES } from "@/bootstrap/jobs/non-prod-lanes";

describe("non-prod lanes", () => {
	it.each(["preview", "candidate-a"])("%s is non-prod", (lane) => {
		expect(isNonProdLane(lane)).toBe(true);
	});

	// A missing, local or oddly cased value must never switch a production writer off.
	it.each([
		"production",
		"local",
		"",
		"Preview",
		"Production",
		"staging",
		undefined,
	])("%s is not non-prod", (lane) => {
		expect(isNonProdLane(lane)).toBe(false);
	});

	it("is exactly the two lanes", () => {
		expect([...NON_PROD_LANES].sort()).toEqual(["candidate-a", "preview"]);
	});
});
