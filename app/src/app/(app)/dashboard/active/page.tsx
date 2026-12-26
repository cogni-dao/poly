// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/active/page`
 * Purpose: Signed-in, RLS-protected active markets radar page.
 * Scope: Server-side auth check + SSR dehydration of `getAlgorithms` (since
 *   `DashboardCacheBoundary` only persists `WALLET_DASHBOARD_QUERY_KEY`).
 * Links: work/items/task.1791071342
 * @public
 */

import {
	dehydrate,
	HydrationBoundary,
	QueryClient,
} from "@tanstack/react-query";
import { redirect } from "next/navigation";
import { NextRequest } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { GET as getAlgorithms } from "@/app/api/v1/poly/account/algorithms/route";
import { getServerSessionUser } from "@/lib/auth/server";
import { serverEnv } from "@/shared/env/server-env";
import {
	type AccountAlgorithms,
	accountAlgorithmsQueryKey,
} from "../_api/fetchAccountAlgorithms";
import { ActiveMarketsRadarView } from "./_components/ActiveMarketsRadarView";

export default async function DashboardActivePage({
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
	const initialConditionId =
		typeof rawConditionId === "string" &&
		/^0x[0-9a-fA-F]{64}$/.test(rawConditionId)
			? rawConditionId.toLowerCase()
			: null;

	const queryClient = new QueryClient();
	try {
		const requestUser = await getSessionUser();
		if (requestUser?.id === user.id) {
			const response = await getAlgorithms(
				new NextRequest("http://localhost/api/v1/poly/account/algorithms"),
			);
			if (response.ok) {
				const inventory = (await response.json()) as AccountAlgorithms;
				queryClient.setQueryData(accountAlgorithmsQueryKey(user.id), inventory);
			}
		}
	} catch {
		// Client query preserves unavailable and retry behavior.
	}

	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			<ActiveMarketsRadarView
				principalId={user.id}
				buildId={serverEnv().APP_BUILD_SHA ?? "unknown"}
				initialConditionId={initialConditionId}
			/>
		</HydrationBoundary>
	);
}
