// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@core/merge/transitions`
 * Purpose: Pure state-machine transitions for `poly_merge_jobs` (task.1791071364).
 * Scope: Pure function, zero I/O.
 * Invariants:
 *   - MERGE_HAS_CIRCUIT_BREAKER: 3 transient failures escalate to `abandoned/transient_exhausted`.
 *   - REAPER_QUERIES_CHAIN_TRUTH: finality decisions combine receipt/tx status and
 *     re-read `entry.ledger` balances at N=5; receipt-burn flag is observational only.
 * Side-effects: none
 * Links: work/items/task.1791071364
 * @public
 */

import type { MergeFailureClass, MergeJob, MergeJobStatus } from "./types";

export const MERGE_MAX_TRANSIENT_ATTEMPTS = 3;

export type MergeEvent =
	| {
			readonly kind: "transient_failure";
			readonly error: string;
	  }
	| {
			readonly kind: "reaper_chain_evidence";
			readonly confirmedObserved: boolean;
			readonly txSucceeded: boolean | null;
			readonly remainingMatched: bigint;
	  };

export type MergeTransition = {
	readonly nextStatus: MergeJobStatus;
	readonly errorClass?: MergeFailureClass;
	readonly lastError?: string | null;
};

export type MergeTransitionResult =
	| { readonly ok: true; readonly transition: MergeTransition }
	| {
			readonly ok: false;
			readonly rejection: "already_terminal" | "wrong_status_for_event";
			readonly reason: string;
	  };

export function mergeTransition(
	job: Pick<MergeJob, "status" | "attemptCount">,
	event: MergeEvent,
): MergeTransitionResult {
	if (job.status === "abandoned" || job.status === "skipped") {
		return {
			ok: false,
			rejection: "already_terminal",
			reason: `job is ${job.status}`,
		};
	}

	switch (event.kind) {
		case "transient_failure": {
			if (job.status !== "claimed") {
				return {
					ok: false,
					rejection: "wrong_status_for_event",
					reason: `transient from status=${job.status}`,
				};
			}
			const nextAttempts = job.attemptCount + 1;
			if (nextAttempts >= MERGE_MAX_TRANSIENT_ATTEMPTS) {
				return {
					ok: true,
					transition: {
						nextStatus: "abandoned",
						errorClass: "transient_exhausted",
						lastError: event.error,
					},
				};
			}
			return {
				ok: true,
				transition: {
					nextStatus: "failed_transient",
					lastError: event.error,
				},
			};
		}

		case "reaper_chain_evidence": {
			if (job.status !== "submitted") {
				return {
					ok: false,
					rejection: "wrong_status_for_event",
					reason: `reaper from status=${job.status}`,
				};
			}
			if (event.confirmedObserved) {
				return { ok: true, transition: { nextStatus: "confirmed" } };
			}
			if (event.txSucceeded === false) {
				return {
					ok: true,
					transition: {
						nextStatus: "abandoned",
						errorClass: "malformed",
						lastError: "merge tx reverted before finality",
					},
				};
			}
			if (event.txSucceeded === true && event.remainingMatched === 0n) {
				return {
					ok: true,
					transition: {
						nextStatus: "confirmed",
						lastError: "matched_zero_post_tx",
					},
				};
			}
			return {
				ok: true,
				transition: {
					nextStatus: "abandoned",
					errorClass: "malformed",
					lastError: "merge finality check saw no burn confirmation",
				},
			};
		}
	}
}
