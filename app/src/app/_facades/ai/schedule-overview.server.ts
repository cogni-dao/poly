// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
/** Bind only the authenticated user to the filter and page. */
import "server-only";
import { toUserId } from "@cogni/ids";
import { resolveScheduleOverview } from "@/bootstrap/schedule-overview.factory";
import {
	type OverviewQuery,
	overviewPage,
} from "@/contracts/schedules.overview.v1.contract";

export async function scheduleOverview(userId: string, page: OverviewQuery) {
	const read = resolveScheduleOverview();
	return overviewPage.parse(await read(toUserId(userId), page));
}
