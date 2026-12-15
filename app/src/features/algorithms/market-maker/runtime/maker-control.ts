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
		isOff(accountId: string, revision: number): boolean {
			const snapshot = snapshots.get(accountId);
			if (!snapshot || snapshot.enabled || snapshot.revision !== revision)
				return false;
			const age = now() - snapshot.readAt;
			return age >= 0 && age <= 5_000;
		},
		clear(): void {
			snapshots.clear();
		},
	};
}
