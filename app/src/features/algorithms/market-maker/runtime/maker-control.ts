// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** In-memory dispatch fence. A successful durable control read is valid for at most five seconds. */
export function createMakerControlFence(
	now: () => number = () => performance.now(),
) {
	const snapshots = new Map<
		string,
		{ enabled: boolean; revision: number; readAt: number }
	>();
	return {
		update(
			accountId: string,
			value: { enabled: boolean; revision: number; readAt?: number },
		): void {
			snapshots.set(accountId, {
				enabled: value.enabled,
				revision: value.revision,
				readAt: value.readAt ?? now(),
			});
		},
		revision(accountId: string): number | undefined {
			return snapshots.get(accountId)?.revision;
		},
		allows(accountId: string, revision: number): boolean {
			const snapshot = snapshots.get(accountId);
			if (!snapshot || !snapshot.enabled || snapshot.revision !== revision)
				return false;
			const age = now() - snapshot.readAt;
			return age >= 0 && age <= 5_000;
		},
		/**
		 * bug.5291: the snapshot is enabled at `revision` and `allows` refuses it only
		 * because it is older than five seconds. Read-only; no age bound of its own,
		 * because the stale teardown bounds the wait.
		 */
		staleOnly(accountId: string, revision: number): boolean {
			const snapshot = snapshots.get(accountId);
			if (!snapshot || !snapshot.enabled || snapshot.revision !== revision)
				return false;
			return now() - snapshot.readAt > 5_000;
		},
		isOff(accountId: string, revision: number): boolean {
			const snapshot = snapshots.get(accountId);
			if (!snapshot || snapshot.enabled || snapshot.revision !== revision)
				return false;
			const age = now() - snapshot.readAt;
			return age >= 0 && age <= 5_000;
		},
		/**
		 * bug.5242 (poly-service-pool-statements, Disabled lane): the entry journal's skip
		 * predicate. A control read that said disabled at revision R stays true for R forever:
		 * every control change writes revision+1 with a compare-and-set, no row is deleted, and
		 * the snapshot is replaced only by a later successful read. So no age test: a read
		 * outage must not make a disabled lane write again. No snapshot, an enabled snapshot or a
		 * different revision read false (the lane writes, as before). `allows` and `isOff` keep
		 * their five-second freshness: a stale read never admits trading or confirms a stop.
		 */
		isOffAtRevision(accountId: string, revision: number): boolean {
			const snapshot = snapshots.get(accountId);
			return (
				snapshot !== undefined &&
				!snapshot.enabled &&
				snapshot.revision === revision
			);
		},
		clear(): void {
			snapshots.clear();
		},
	};
}
