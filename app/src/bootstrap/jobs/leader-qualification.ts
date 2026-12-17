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

type Holder = { [KEY]?: number };

/** Record a verified qualification readback. Keeps the earliest value. */
export function markQualifiedForLeadership(iat: number): void {
	if (!Number.isInteger(iat) || iat <= 0) return;
	const holder = globalThis as Holder;
	if (!holder[KEY]) holder[KEY] = iat;
}

/** The operator `iat` of this process's verified readback, or 0. */
export function qualifiedLeadershipIat(): number {
	return (globalThis as Holder)[KEY] ?? 0;
}
