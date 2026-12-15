// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type {
	MarketMakerControlPolicy,
	PolyAlgorithmSlate,
} from "@cogni/poly-node-contracts";

export function accountAlgorithmsQueryKey(principalId: string) {
	return ["account-algorithms", "owner", principalId] as const;
}

export type AccountAlgorithmObservation = {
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
	slate?: PolyAlgorithmSlate | null;
};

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
	observation: AccountAlgorithmObservation | null;
};

export type AccountAlgorithms = {
	billing_account_id: string;
	environment: string;
	algorithms: AccountAlgorithm[];
	complete: boolean;
};

export type ApplyAlgorithmActionInput =
	| {
			billing_account_id: string;
			algorithm_id: "poly.market-maker.two-sided";
			action: "enable" | "disable";
			expected_revision: number;
			idempotency_key: string;
	  }
	| {
			billing_account_id: string;
			algorithm_id: "poly.market-maker.two-sided";
			action: "configure";
			expected_revision: number;
			idempotency_key: string;
			config: MarketMakerControlPolicy;
			canary_start_ms?: number;
	  };

export type ApplyAlgorithmActionResult = {
	revision: number;
	status: "accepted" | "confirming" | "confirmed" | "unavailable";
};

export class AlgorithmControlError extends Error {
	status: number;
	code: string | null;

	constructor(message: string, status: number, code: string | null = null) {
		super(message);
		this.name = "AlgorithmControlError";
		this.status = status;
		this.code = code;
	}
}

async function readErrorDetails(
	response: Response,
	fallbackPrefix: string,
): Promise<AlgorithmControlError> {
	let code: string | null = null;
	let detail: string | null = null;
	try {
		const body = (await response.json()) as {
			code?: unknown;
			error?: unknown;
			message?: unknown;
		};
		if (typeof body.code === "string" && body.code.length > 0) {
			code = body.code;
		}
		if (typeof body.message === "string" && body.message.length > 0) {
			detail = body.message;
		} else if (typeof body.error === "string" && body.error.length > 0) {
			detail = body.error;
		}
	} catch {
		// Response body was not JSON; status + statusText still surface below.
	}
	const suffix = detail
		? `: ${detail}`
		: response.statusText
			? ` (${response.statusText})`
			: "";
	const codeTag = code && !detail?.includes(code) ? ` [${code}]` : "";
	return new AlgorithmControlError(
		`${fallbackPrefix} (${response.status})${codeTag}${suffix}`,
		response.status,
		code,
	);
}

export async function fetchAccountAlgorithms(): Promise<AccountAlgorithms> {
	const response = await fetch("/api/v1/poly/account/algorithms", {
		credentials: "include",
		cache: "no-store",
	});
	if (!response.ok) {
		throw await readErrorDetails(response, "Failed to load algorithms");
	}
	return response.json();
}

export async function applyAlgorithmAction(
	input: ApplyAlgorithmActionInput,
): Promise<ApplyAlgorithmActionResult> {
	const response = await fetch("/api/v1/poly/account/algorithms", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(input),
	});
	if (!response.ok) {
		throw await readErrorDetails(
			response,
			input.action === "configure"
				? "Could not save configuration"
				: input.action === "enable"
					? "Could not turn on algorithm"
					: "Could not turn off algorithm",
		);
	}
	return response.json();
}

export async function setMakerEnabled(input: {
	billing_account_id: string;
	algorithm_id: "poly.market-maker.two-sided";
	action: "enable" | "disable";
	expected_revision: number;
	idempotency_key: string;
}): Promise<ApplyAlgorithmActionResult> {
	return applyAlgorithmAction(input);
}
