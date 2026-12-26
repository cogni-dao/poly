// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import { createAlgorithmApplyHandler } from "@/features/capability-plane/algorithm-control-handler";

function makeTx(connectionKinds: readonly string[]) {
	let callIndex = 0;
	const execute = vi.fn(async () => {
		callIndex += 1;
		// 1: pg_advisory_xact_lock
		if (callIndex === 1) return [];
		// 2: poly_wallet_connections kind check (when requirePaperVenue=true)
		if (callIndex === 2) return connectionKinds.map((kind) => ({ kind }));
		// 3+: experiments (empty -> stops safely after venue guard passed)
		return [];
	});
	return { execute };
}

describe("createAlgorithmApplyHandler requirePaperVenue guard (bug.5353)", () => {
	const context = {
		accountId: "acct-1",
		principalId: "user-1",
		access: { accessKind: "owner" as const, grantId: null },
	};
	const enableInput = {
		billing_account_id: "acct-1",
		algorithm_id: "poly.rewards-maker",
		idempotency_key: "idem-1",
		action: "enable" as const,
	};

	it("allows strictly paper-only accounts past the venue guard", async () => {
		const tx = makeTx(["paper"]);
		const handler = createAlgorithmApplyHandler("candidate-a", {
			requirePaperVenue: true,
		});
		const res = await handler(
			tx as unknown as Parameters<typeof handler>[0],
			enableInput as unknown as Parameters<typeof handler>[1],
			context as unknown as Parameters<typeof handler>[2],
		);
		// Proceeded past advisory lock + venue check into experiments/idempotency/control lookups.
		expect(tx.execute.mock.calls.length).toBeGreaterThan(2);
		expect(res.status).not.toBe("region_restricted");
	});

	it.each([["privy_live"], ["paper", "privy_live"], [], ["unknown_kind"]])(
		"rejects non-paper or unresolved wallet kinds %j immediately after advisory lock with region_restricted",
		async (...kinds) => {
			const tx = makeTx(kinds);
			const handler = createAlgorithmApplyHandler("candidate-a", {
				requirePaperVenue: true,
			});
			const res = await handler(
				tx as unknown as Parameters<typeof handler>[0],
				enableInput as unknown as Parameters<typeof handler>[1],
				context as unknown as Parameters<typeof handler>[2],
			);
			expect(res).toEqual({
				status: "region_restricted",
				code: "live_or_unresolved_venue",
				message:
					"Non-production geo exemption requires an active paper-only wallet connection",
			});
			// Strictly 2 queries: pg_advisory_xact_lock + poly_wallet_connections (before experiments/idempotency).
			expect(tx.execute).toHaveBeenCalledTimes(2);
		},
	);

	it("skips the venue guard on action=disable for unwind safety", async () => {
		let callIndex = 0;
		const execute = vi.fn(async () => {
			callIndex += 1;
			return [];
		});
		const handler = createAlgorithmApplyHandler("candidate-a", {
			requirePaperVenue: true,
		});
		const res = await handler(
			{ execute } as unknown as Parameters<typeof handler>[0],
			{
				...enableInput,
				action: "disable",
			} as unknown as Parameters<typeof handler>[1],
			context as unknown as Parameters<typeof handler>[2],
		);
		expect(res.status).not.toBe("region_restricted");
		expect(callIndex).toBeGreaterThanOrEqual(2);
	});
});
