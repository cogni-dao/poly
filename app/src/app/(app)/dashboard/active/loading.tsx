// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { CardGridSkeleton } from "@/components/kit/layout/CardGridSkeleton";

export default function DashboardActiveLoading() {
	return (
		<div className="flex flex-col gap-5 p-4 md:p-6">
			<div className="h-8 w-64 animate-pulse rounded bg-muted" />
			<CardGridSkeleton count={2} cols={{ base: 1 }} cardHeight="h-48" />
		</div>
	);
}
