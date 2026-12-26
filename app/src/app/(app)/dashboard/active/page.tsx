// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/active/page`
 * Purpose: Redirect legacy `/dashboard/active` bookmarks directly into the
 *   unified `/dashboard#markets` radar surface (forwarding valid `conditionId`).
 * Scope: Server-side auth check + redirect only. Zero duplicate radar page.
 * Links: work/items/task.1791071342
 * @public
 */

import { redirect } from "next/navigation";
import { getServerSessionUser } from "@/lib/auth/server";

export default async function DashboardActiveRedirectPage({
	searchParams,
}: {
	searchParams: Promise<{ conditionId?: string | string[] }>;
}) {
	const user = await getServerSessionUser();
	if (!user) {
		redirect("/");
	}

	const params = await searchParams;
	const rawConditionId = Array.isArray(params.conditionId)
		? params.conditionId[0]
		: params.conditionId;
	if (
		typeof rawConditionId === "string" &&
		/^0x[0-9a-fA-F]{64}$/.test(rawConditionId)
	) {
		redirect(
			`/dashboard?conditionId=${encodeURIComponent(rawConditionId.toLowerCase())}#markets`,
		);
	}

	redirect("/dashboard#markets");
}
