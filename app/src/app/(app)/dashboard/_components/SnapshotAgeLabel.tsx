// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_components/SnapshotAgeLabel`
 * Purpose: FRESHNESS_IS_VISIBLE — labels every card that renders the shared
 *   portfolio snapshot with the snapshot's age when it is a saved copy, an old
 *   read, or the previous interval's placeholder.
 * Scope: Presentation only; reads `useWalletDashboard`.
 * Links: ../_hooks/useWalletDashboard.tsx, ../_hooks/DashboardCacheBoundary.tsx
 * @public
 */

"use client";

import type { ReactElement } from "react";
import { useWalletDashboard } from "../_hooks/useWalletDashboard";
import { timeAgo } from "./wallet-format";

/** A snapshot older than this is labelled with its age. */
export const SNAPSHOT_AGE_LABEL_MS = 90_000;

export function SnapshotAgeLabel(): ReactElement | null {
	const { data, isFetching, isPlaceholderData, isRestored } =
		useWalletDashboard();
	const capturedAt = data?.capturedAt;
	if (!capturedAt) return null;
	const ageMs = Date.now() - Date.parse(capturedAt);
	if (!(ageMs > SNAPSHOT_AGE_LABEL_MS || isPlaceholderData || isRestored)) {
		return null;
	}
	return (
		<span
			className="text-muted-foreground text-xs"
			role="status"
			title={`Snapshot captured ${capturedAt}`}
		>
			{isFetching
				? `as of ${timeAgo(capturedAt)} · updating`
				: `as of ${timeAgo(capturedAt)}`}
		</span>
	);
}
