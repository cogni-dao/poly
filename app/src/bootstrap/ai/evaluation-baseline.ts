// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Published evaluation behavior composed with Poly's existing product policy. */
import { type CatalogBoundTool, CORE_TOOL_BUNDLE } from "@cogni/ai-tools";
import {
  METRIC_TOOL_BUNDLE,
  CORE_TOOL_BUNDLE as SHARED_TOOL_BUNDLE,
} from "@cogni-dao/ai-tools";

const baselineIds = new Set([
  "core__goal_list", "core__work_item_query",
  "core__knowledge_search", "core__edo_decide", "core__get_current_time",
  "core__work_item_read", "core__work_item_update", "core__work_item_artifact_record",
]);
const localById = new Map(CORE_TOOL_BUNDLE.map((tool) => [tool.contract.name, tool]));
const replacements = SHARED_TOOL_BUNDLE.filter((tool) => baselineIds.has(tool.contract.name)).map((shared) => {
  const local = localById.get(shared.contract.name);
  return local ? { ...shared, contract: { ...local.contract, ...shared.contract } } : shared;
});
/** Published goal-progress and metric tools (core__goal_progress, core__metric_*), bound in the container. */
export const POLY_CORE_TOOL_BUNDLE: readonly CatalogBoundTool[] = [
  ...CORE_TOOL_BUNDLE.filter((tool) => !baselineIds.has(tool.contract.name)), ...replacements,
  ...METRIC_TOOL_BUNDLE,
];
