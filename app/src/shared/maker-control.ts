// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Control snapshots shared between the maker and its Postgres adapter. */
export const MAKER_CONTROL_READ_TIMEOUT_MS = 2_500;

/** Only irreversible budget and nightly stops cross a process boundary. */
export type MakerLossStop = {
	reason: "night_loss_stop" | "loss_budget_spent";
	riskStartMs: number;
	lossBudgetUsd: number;
	nightStartMs: number | null;
	nightLossStopUsd: number | null;
};

export type MakerControlKey = {
	billingAccountId: string;
	environment: string;
	algorithmId: string;
};

export type MakerControlObservation = {
	observedRevision: number;
	leaderEpoch: number;
	buildSha: string;
	stopStatus: "STOPPING" | "STOPPED" | "UNCONFIRMED" | "ENABLED";
	observedAt: Date;
};

export type MakerControlSlateWrite = {
	observedRevision: number;
	slateDigest: string;
	slate: Record<string, unknown>;
};

export type MakerControlRecord = {
	lossStop?: MakerLossStop | null;
	lossStopRevision?: number | null;
	billingAccountId: string;
	environment: string;
	algorithmId: string;
	desiredEnabled: boolean;
	revision: number;
	config: unknown;
	riskStart: Date;
	updatedAt: Date;
};
