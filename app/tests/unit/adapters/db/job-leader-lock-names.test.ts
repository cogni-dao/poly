// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/db/job-leader-lock-names`
 * Purpose: Prove QUALIFIED_BUILD_LEADS naming and selection (task.1791071116):
 *          build-tagged leader application_name fits Postgres' 63-byte
 *          limit, parses back, and only a later-qualified DIFFERENT build counts
 *          as a newer contender, and only once the operator qualified it.
 * Scope: Pure helpers in job-leader-lock.client.ts. No DB.
 * Side-effects: none
 * Links: work/items/task.1791071116, src/adapters/server/db/job-leader-lock.client.ts
 * @public
 */

import { describe, expect, it } from "vitest";
import {
	leaderApplicationName,
	parseLeaderApplicationName,
	pickNewerContender,
} from "@/adapters/server/db/job-leader-lock.client";

describe("job-leader-lock build-tagged names", () => {
	it("tags the session with a 12-char build and qualification iat under 63 bytes", () => {
		const name = leaderApplicationName(
			"7c2b869be2385eb3d89d366957c8d66f8dde1e2e",
			1_797_000_000,
		);
		expect(name).toBe("cogni_job_leader:7c2b869be238:1797000000");
		expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63);
		expect(parseLeaderApplicationName(name)).toEqual({
			build: "7c2b869be238",
			qualifiedIat: 1_797_000_000,
		});
		expect(leaderApplicationName("7c2b869be238", 0)).toBe(
			"cogni_job_leader:7c2b869be238:0",
		);
	});

	it("ignores the legacy untagged name and foreign names", () => {
		expect(parseLeaderApplicationName("cogni_job_leader")).toBeNull();
		expect(parseLeaderApplicationName("psql")).toBeNull();
		expect(parseLeaderApplicationName("cogni_job_leader:x;drop:1")).toBeNull();
	});

	it("picks only a later-qualified different build, latest first", () => {
		const self = { build: "aaaaaaaaaaaa", qualifiedIat: 1000 };
		const names = [
			"cogni_job_leader:aaaaaaaaaaaa:5000", // same build replica: never
			"cogni_job_leader:bbbbbbbbbbbb:900", // qualified earlier: never
			"cogni_job_leader:cccccccccccc:1000", // tie: never
			"cogni_job_leader:ffffffffffff:0", // unqualified (crash loop, restart): never
			"cogni_job_leader:dddddddddddd:2000",
			"cogni_job_leader:eeeeeeeeeeee:3000",
			"cogni_job_leader", // legacy pod: oldest
		];
		expect(pickNewerContender(self, names)).toEqual({
			build: "eeeeeeeeeeee",
			qualifiedIat: 3000,
		});
		expect(pickNewerContender(self, names.slice(0, 4))).toBeNull();
	});

	it("an unqualified pod yields to any qualified different build", () => {
		const self = { build: "aaaaaaaaaaaa", qualifiedIat: 0 };
		expect(
			pickNewerContender(self, ["cogni_job_leader:bbbbbbbbbbbb:1"]),
		).toEqual({ build: "bbbbbbbbbbbb", qualifiedIat: 1 });
		expect(
			pickNewerContender(self, ["cogni_job_leader:bbbbbbbbbbbb:0"]),
		).toBeNull();
	});
});
