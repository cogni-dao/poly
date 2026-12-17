// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Bind the overview to the existing app-role pool. */
import { readScheduleOverview } from "@/adapters/server/schedule-overview";
import { resolveAppDb } from "@/bootstrap/container";

export function resolveScheduleOverview() {
	return readScheduleOverview.bind(null, resolveAppDb());
}
