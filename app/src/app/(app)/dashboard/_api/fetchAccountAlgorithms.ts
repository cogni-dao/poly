// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

export type AccountAlgorithm = {
	assignmentId: string;
	algorithmId: string;
	desiredEnabled: boolean | null;
	revision: number | null;
	configStatus: "available" | "unavailable";
	effectiveConfig: Record<string, unknown> | null;
	riskStartMs: number | null;
	stopStatus: "accepted" | "confirming" | "confirmed" | "unavailable" | null;
	stopObservedAt: string | null;
	observation: {
		observedRevision: number | null;
		leaderEpoch: number | null;
		buildSha: string | null;
		status: string | null;
		observedAt: string | null;
		freshUntil: string | null;
		availabilityReason:
			| "missing"
			| "revision_mismatch"
			| "future_timestamp"
			| "stale"
			| "unconfirmed"
			| null;
	} | null;
};

export type AccountAlgorithms = {
	billing_account_id: string;
	environment: string;
	algorithms: AccountAlgorithm[];
	complete: boolean;
};

export async function fetchAccountAlgorithms(): Promise<AccountAlgorithms> {
	const response = await fetch("/api/v1/poly/account/algorithms", {
		credentials: "include",
		cache: "no-store",
	});
	if (!response.ok) throw new Error("Algorithm inventory unavailable");
	return response.json();
}

export async function setMakerEnabled(input: {
	billing_account_id: string;
	algorithm_id: string;
	action: "enable" | "disable";
	expected_revision: number;
	idempotency_key: string;
}): Promise<void> {
	const response = await fetch("/api/v1/poly/account/algorithms", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(input),
	});
	if (!response.ok)
		throw new Error(
			`Could not update maker (${response.status}). Refresh and try again.`,
		);
}
