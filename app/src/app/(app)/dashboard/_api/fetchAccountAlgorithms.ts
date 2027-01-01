// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type {
	MACRO_PARITY_ALGORITHM_ID,
	MARKET_MAKER_ALGORITHM_ID,
	MacroParityControlPolicy,
	MarketMakerControlPolicy,
	METAR_LOCK_ALGORITHM_ID,
	MetarLockControlPolicy,
	PolyAlgorithmSlate,
	REWARDS_MAKER_ALGORITHM_ID,
	RewardsMakerControlPolicy,
	WEATHER_PARITY_ALGORITHM_ID,
	WeatherParityControlPolicy,
} from "@cogni/poly-node-contracts";
import { replaceEqualDeep } from "@tanstack/react-query";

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
	codeVersion?: string | null;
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
	evaluatedAt?: string;
	algorithms: AccountAlgorithm[];
	complete: boolean;
};

const receivedAtByInventory = new WeakMap<AccountAlgorithms, number>();

/** Server-minus-client clock offset (ms) for an inventory snapshot, or 0 if unevaluated. */
export function getAlgorithmsClockOffsetMs(
	data: AccountAlgorithms | undefined,
	fallbackClientMs: number,
): number {
	if (!data?.evaluatedAt) return 0;
	const evaluatedAtMs = Date.parse(data.evaluatedAt);
	if (!Number.isFinite(evaluatedAtMs)) return 0;
	const receivedAtMs = receivedAtByInventory.get(data) ?? fallbackClientMs;
	return evaluatedAtMs - receivedAtMs;
}

/** Shared query options preserving receive-time WeakMap metadata across TanStack structural sharing. */
export function accountAlgorithmsQueryOptions(principalId: string) {
	return {
		queryKey: accountAlgorithmsQueryKey(principalId),
		queryFn: fetchAccountAlgorithms,
		staleTime: 2_500,
		structuralSharing(oldData: unknown, newData: unknown): unknown {
			const merged = replaceEqualDeep(oldData, newData);
			const nextObj =
				newData && typeof newData === "object"
					? (newData as AccountAlgorithms)
					: undefined;
			const prevObj =
				oldData && typeof oldData === "object"
					? (oldData as AccountAlgorithms)
					: undefined;
			const arrivalMs =
				(nextObj ? receivedAtByInventory.get(nextObj) : undefined) ??
				(prevObj ? receivedAtByInventory.get(prevObj) : undefined);
			if (arrivalMs !== undefined && merged && typeof merged === "object") {
				receivedAtByInventory.set(merged as AccountAlgorithms, arrivalMs);
			}
			return merged;
		},
	};
}

export type ApplyAlgorithmActionInput =
	| {
			billing_account_id: string;
			algorithm_id: typeof MARKET_MAKER_ALGORITHM_ID;
			action: "enable" | "disable";
			expected_revision: number;
			idempotency_key: string;
	  }
	| {
			billing_account_id: string;
			algorithm_id: typeof REWARDS_MAKER_ALGORITHM_ID;
			action: "enable" | "disable";
			expected_revision: number;
			idempotency_key: string;
	  }
	| {
			billing_account_id: string;
			algorithm_id: typeof METAR_LOCK_ALGORITHM_ID;
			action: "enable" | "disable";
			expected_revision: number;
			idempotency_key: string;
	  }
	| {
			billing_account_id: string;
			algorithm_id: typeof WEATHER_PARITY_ALGORITHM_ID;
			action: "enable" | "disable";
			expected_revision: number;
			idempotency_key: string;
	  }
	| {
			billing_account_id: string;
			algorithm_id: typeof MACRO_PARITY_ALGORITHM_ID;
			action: "enable" | "disable";
			expected_revision: number;
			idempotency_key: string;
	  }
	| {
			billing_account_id: string;
			algorithm_id: typeof MARKET_MAKER_ALGORITHM_ID;
			action: "configure";
			expected_revision: number;
			idempotency_key: string;
			config: MarketMakerControlPolicy;
			canary_start_ms?: number;
	  }
	| {
			billing_account_id: string;
			algorithm_id: typeof REWARDS_MAKER_ALGORITHM_ID;
			action: "configure";
			expected_revision: number;
			idempotency_key: string;
			config: RewardsMakerControlPolicy;
			canary_start_ms?: number;
	  }
	| {
			billing_account_id: string;
			algorithm_id: typeof METAR_LOCK_ALGORITHM_ID;
			action: "configure";
			expected_revision: number;
			idempotency_key: string;
			config: MetarLockControlPolicy;
			canary_start_ms?: number;
	  }
	| {
			billing_account_id: string;
			algorithm_id: typeof WEATHER_PARITY_ALGORITHM_ID;
			action: "configure";
			expected_revision: number;
			idempotency_key: string;
			config: WeatherParityControlPolicy;
			canary_start_ms?: number;
	  }
	| {
			billing_account_id: string;
			algorithm_id: typeof MACRO_PARITY_ALGORITHM_ID;
			action: "configure";
			expected_revision: number;
			idempotency_key: string;
			config: MacroParityControlPolicy;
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
	const data = (await response.json()) as AccountAlgorithms;
	if (data && typeof data === "object") {
		receivedAtByInventory.set(data, Date.now());
	}
	return data;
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
