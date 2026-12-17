// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Fenced persistence inside a caller-authorized transaction. */
export interface MakerReviewPersistence<Tx> {
	transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
	claim(tx: Tx): Promise<{ token: string; state: unknown } | null>;
	save(tx: Tx, token: string, state: unknown): Promise<void>;
	release(tx: Tx, token: string): Promise<void>;
}
