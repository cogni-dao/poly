// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/page`
 * Purpose: Live operations dashboard page shell.
 * Scope: Auth check only. Does not fetch data or implement business logic.
 * Invariants: Protected route (server-side auth check).
 * Side-effects: IO
 * Links: [DashboardView](./view.tsx)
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
} from "./_api/fetchAccountAlgorithms";
import { DashboardView } from "./view";

export default async function DashboardPage() {
	const user = await getServerSessionUser();
	if (!user) {
		redirect("/");
	}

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
		// The client query retains the normal unavailable and retry behavior.
	}
	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			<DashboardView
				principalId={user.id}
				buildId={serverEnv().APP_BUILD_SHA ?? "unknown"}
			/>
		</HydrationBoundary>
	);
}
