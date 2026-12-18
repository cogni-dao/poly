// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/leader-qualification`
 * Purpose: QUALIFIED_BUILD_LEADS (task.1791071116). Records the operator's
 *   verified deploy-qualification readback for THIS process, so the job-leader
 *   elector may take writer leadership from an older build at qualification
 *   instead of when the old pod retires (~10–12 min, bluegreen-job-leader-lag).
 * Scope: one process-wide number. Set only by the deploy-qualification route
 *   after a verified readback whose sourceSha equals APP_BUILD_SHA.
 * Invariants:
 *   - LATEST_READBACK_WINS: a later verified readback replaces the value.
 *   - ONE_VALUE_PER_PROCESS: held on globalThis, because Next.js can load a
 *     module twice in one process (bug.5066).
 *   - UNQUALIFIED_IS_ZERO: a pod that was never qualified (crash loop,
 *     restarted retained pod, single-pod lane) reports 0 and never preempts.
 *   - OPERATOR_CLOCK_ORDERS: the value is the operator challenge `iat`, so
 *     pods are ordered by one clock, not by their own boot clocks.
 * Side-effects: none
 * Links: work/items/task.1791071116, src/app/api/v1/deploy/qualification/route.ts
 * @public
 */

const KEY = Symbol.for("cogni.poly.jobLeaderQualifiedIat");
const LISTENERS = Symbol.for("cogni.poly.jobLeaderQualifiedListeners");

type Holder = { [KEY]?: number; [LISTENERS]?: Array<() => void> };

/**
 * Record a verified qualification readback and wake the elector. A LATER
 * readback replaces the value, so an operator rollback that re-reads a still
 * running older pod lets it lead again (review wia-ea289008 C1).
 */
export function markQualifiedForLeadership(iat: number): void {
	if (!Number.isInteger(iat) || iat <= 0) return;
	const holder = globalThis as Holder;
	if ((holder[KEY] ?? 0) >= iat) return;
	holder[KEY] = iat;
	for (const listener of holder[LISTENERS] ?? []) {
		try {
			listener();
		} catch {
			// A listener must never fail the qualification response.
		}
	}
}

/** Register a wake-up for the moment this process is qualified. */
export function onQualifiedForLeadership(listener: () => void): void {
	const holder = globalThis as Holder;
	holder[LISTENERS] = [...(holder[LISTENERS] ?? []), listener];
}

/**
 * The `iat` to record for a finished qualification call, or `null`. Only a
 * successful READBACK of this build counts; `qualify` mode never does.
 */
export function leadershipIatFromQualification(
	challenge: { mode?: string; iat: number },
	status: string,
): number | null {
	if (challenge.mode !== "readback") return null;
	if (status !== "qualified" && status !== "not_declared") return null;
	return Number.isInteger(challenge.iat) && challenge.iat > 0
		? challenge.iat
		: null;
}

/** The operator `iat` of this process's verified readback, or 0. */
export function qualifiedLeadershipIat(): number {
	return (globalThis as Holder)[KEY] ?? 0;
}
