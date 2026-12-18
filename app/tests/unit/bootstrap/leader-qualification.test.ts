// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/bootstrap/leader-qualification`
 * Purpose: Prove QUALIFIED_BUILD_LEADS marking (task.1791071116): only a
 *          successful operator READBACK records leadership qualification;
 *          `qualify` mode and failed statuses never do. The first value wins,
 *          and the mark wakes listeners once.
 * Scope: `bootstrap/jobs/leader-qualification.ts`. No DB, no HTTP.
 * Side-effects: process-global state, reset per test.
 * Links: work/items/task.1791071116
 * @public
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	leadershipIatFromQualification,
	markQualifiedForLeadership,
	onQualifiedForLeadership,
	qualifiedLeadershipIat,
} from "@/bootstrap/jobs/leader-qualification";

function reset(): void {
	const g = globalThis as Record<symbol, unknown>;
	delete g[Symbol.for("cogni.poly.jobLeaderQualifiedIat")];
	delete g[Symbol.for("cogni.poly.jobLeaderQualifiedListeners")];
}

describe("leader qualification mark", () => {
	afterEach(reset);

	it("counts only a successful readback", () => {
		expect(
			leadershipIatFromQualification(
				{ mode: "readback", iat: 10 },
				"qualified",
			),
		).toBe(10);
		expect(
			leadershipIatFromQualification(
				{ mode: "readback", iat: 10 },
				"not_declared",
			),
		).toBe(10);
		expect(
			leadershipIatFromQualification({ mode: "qualify", iat: 10 }, "qualified"),
		).toBeNull();
		expect(
			leadershipIatFromQualification({ mode: "readback", iat: 10 }, "failed"),
		).toBeNull();
		expect(
			leadershipIatFromQualification({ mode: "readback", iat: 0 }, "qualified"),
		).toBeNull();
	});

	it("keeps the latest readback iat and wakes listeners on each increase", () => {
		reset();
		const listener = vi.fn();
		onQualifiedForLeadership(listener);
		expect(qualifiedLeadershipIat()).toBe(0);
		markQualifiedForLeadership(100);
		markQualifiedForLeadership(50);
		markQualifiedForLeadership(-1);
		expect(qualifiedLeadershipIat()).toBe(100);
		markQualifiedForLeadership(200);
		expect(qualifiedLeadershipIat()).toBe(200);
		expect(listener).toHaveBeenCalledTimes(2);
	});
});
