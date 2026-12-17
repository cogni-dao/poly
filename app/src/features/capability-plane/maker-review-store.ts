// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Recheck account authority in the same transaction as each fenced operation. */

import {
	type AgentGrantTransaction,
	authorize,
} from "@/features/agent-grants/authorization";
import type { MakerReviewPersistence } from "@/ports/maker-review.port";
export function createMakerReviewStore(deps: {
	persistence: MakerReviewPersistence<AgentGrantTransaction>;
	principalId: string;
	accountId: string;
}) {
	const run = <T>(fn: (tx: AgentGrantTransaction) => Promise<T>) =>
		deps.persistence.transaction(async (tx) => {
			const allowed = await authorize(tx, {
				principalId: deps.principalId,
				accountId: deps.accountId,
				requiredScope: "account:read",
			});
			if (!allowed) throw new Error("maker_review_authority_unavailable");
			return fn(tx);
		});
	return {
		claim: () => run((tx) => deps.persistence.claim(tx)),
		save: (token: string, state: unknown) =>
			run((tx) => deps.persistence.save(tx, token, state)),
		release: (token: string) =>
			run((tx) => deps.persistence.release(tx, token)),
	};
}
