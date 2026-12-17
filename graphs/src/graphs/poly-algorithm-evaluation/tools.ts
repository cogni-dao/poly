// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** The maker review receives host evidence and exposes no model tools. */
export const POLY_ALGORITHM_EVALUATION_TOOL_IDS = [] as const;
export type PolyAlgorithmEvaluationToolId =
	(typeof POLY_ALGORITHM_EVALUATION_TOOL_IDS)[number];
