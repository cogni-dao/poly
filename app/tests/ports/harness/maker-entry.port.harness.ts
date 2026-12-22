// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { expect } from "vitest";
import type { MakerEntry, WriteMakerEntry } from "@/ports";

export async function verifyMakerEntryWriter(
	commit: WriteMakerEntry,
	/** Sets the control row to desired_enabled=0 at the same revision (bug.5218). */
	disableControl?: () => Promise<void>,
) {
	const write = (e: MakerEntry) => commit(e, () => true);
	const now = Date.now();
	const armed: MakerEntry = {
		conditionId: "one",
		revision: 1,
		phase: "armed",
		eventId: "1",
		eventSlug: "event",
		sport: "nba",
		requiresLivePeriod: false,
		startMs: now,
		endMs: now + 60000,
		tokens: [
			{ tokenId: "a", outcome: "Home" },
			{ tokenId: "b", outcome: "Away" },
		],
		armedAtMs: now - 1000,
		enteredAtMs: null,
		expiresAtMs: now + 3600000,
	};
	const entering = { ...armed, phase: "entering" as const, enteredAtMs: now };
	const active = { ...entering, phase: "active" as const };
	expect(await commit(armed, () => false)).toBe("stale");
	expect(await write(armed)).toBe("written");
	expect(await write(armed)).toBe("unchanged");
	expect(await write(active)).toBe(false);
	expect(await write({ ...entering, revision: 2 })).toBe(false);
	expect(await write(entering)).toBe("written");
	expect(await write(active)).toBe("written");
	expect(await write(active)).toBe("unchanged");
	expect(await write({ ...active, phase: "spent" })).toBe("written");
	expect(await write(active)).toBe(false);
	expect(await write(armed)).toBe(false);
	// bug.5291: an `entering` row whose first batch placed nothing may become
	// `unarmed` at its own armed and entered times, and no other way.
	const third = { ...armed, conditionId: "three" };
	const thirdEntering = {
		...third,
		phase: "entering" as const,
		enteredAtMs: now,
	};
	expect(await write(third)).toBe("written");
	expect(await write(thirdEntering)).toBe("written");
	expect(
		await write({ ...thirdEntering, phase: "unarmed", enteredAtMs: now + 1 }),
	).toBe(false);
	expect(await write({ ...thirdEntering, phase: "unarmed" })).toBe("written");
	expect(await write({ ...thirdEntering, phase: "unarmed" })).toBe("unchanged");
	if (disableControl) {
		await disableControl();
		// The SQL alone refuses admission once the control row is disabled.
		const other = { ...entering, conditionId: "two" };
		expect(await write(other)).toBe(false);
	}
}
