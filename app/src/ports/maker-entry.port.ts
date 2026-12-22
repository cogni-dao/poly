// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** A change to one market's eligibility. No book snapshots or polling timestamps. */
export interface MakerEntry {
	readonly conditionId: string;
	readonly revision: number;
	readonly phase: "armed" | "unarmed" | "entering" | "active" | "spent";
	readonly eventId: string;
	readonly eventSlug: string;
	readonly sport: string;
	readonly requiresLivePeriod: boolean;
	readonly startMs: number;
	readonly endMs: number;
	readonly tokens: readonly { tokenId: string; outcome: string }[];
	readonly armedAtMs: number;
	readonly enteredAtMs: number | null;
	readonly expiresAtMs: number;
	/**
	 * bug.5299: the planner digest the record was last written under, read back at
	 * boot. Absent means the current digest. Only an active record may differ.
	 */
	readonly plannerDigest?: string;
}

export interface MakerEntryScope {
	readonly billingAccountId: string;
	readonly environment: string;
	readonly algorithmId: string;
	readonly configHash: string;
	readonly plannerDigest: string;
}

/** `stale` means the in-process `current()` refused before any SQL ran (bug.5218).
 * False means the control or prior state refused this transition in SQL. */
export type WriteMakerEntry = (
	entry: MakerEntry,
	current: () => boolean,
) => Promise<"written" | "unchanged" | "stale" | false>;
