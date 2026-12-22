// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Capability boundary for the algorithm autoresearch program. */
import {
	EDO_HYPOTHESIZE_NAME,
	EDO_RECORD_OUTCOME_NAME,
	GET_CURRENT_TIME_NAME,
	KNOWLEDGE_READ_NAME,
	KNOWLEDGE_SEARCH_NAME,
	WEB_SEARCH_NAME,
	WORK_ITEM_QUERY_NAME,
	WORK_ITEM_READ_NAME,
} from "@cogni/ai-tools";

import { POLY_ACCOUNT_READ_TOOL_NAME } from "../../tools/poly-account-read";
import { POLY_FAILURE_BUG_FILE_TOOL_NAME } from "../../tools/poly-failure-bug-file";
import { POLY_LANE_READ_TOOL_NAME } from "../../tools/poly-lane-read";

/** Reads the program and its researcher child share. */
export const POLY_ALGORITHM_EVALUATION_READ_TOOL_IDS = [
	GET_CURRENT_TIME_NAME,
	KNOWLEDGE_SEARCH_NAME,
	KNOWLEDGE_READ_NAME,
	WORK_ITEM_QUERY_NAME,
	WORK_ITEM_READ_NAME,
	WEB_SEARCH_NAME,
	POLY_ACCOUNT_READ_TOOL_NAME,
	// task.1791071166: public paper-arm stamps of preview and candidate-a.
	POLY_LANE_READ_TOOL_NAME,
] as const;

/**
 * The only writes: a hypothesis and its later outcome (node lock `edo:write`), and one failure bug
 * (node lock `work:file`, admin only; task.1791071150). The researcher child never gets them.
 */
export const POLY_ALGORITHM_EVALUATION_WRITE_TOOL_IDS = [
	EDO_HYPOTHESIZE_NAME,
	EDO_RECORD_OUTCOME_NAME,
	POLY_FAILURE_BUG_FILE_TOOL_NAME,
] as const;

/**
 * No trading, account, algorithm-config, general work-item or direct knowledge write is in this
 * list. The node adds its goal KPI reads when it binds the graph.
 */
export const POLY_ALGORITHM_EVALUATION_TOOL_IDS = [
	...POLY_ALGORITHM_EVALUATION_READ_TOOL_IDS,
	...POLY_ALGORITHM_EVALUATION_WRITE_TOOL_IDS,
] as const;

export type PolyAlgorithmEvaluationToolId =
	(typeof POLY_ALGORITHM_EVALUATION_TOOL_IDS)[number];
