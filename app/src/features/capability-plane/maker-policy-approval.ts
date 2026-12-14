// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

export const makerPolicyApproval = (environment: string) =>
	environment === "local" ? "local-policy-v1" : "existing-lane-v1";
