// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(public)/ClearDashboardCache`
 * Purpose: SIGNED_OUT_HOLDS_NOTHING — the home page renders only for a
 *   signed-out visitor (a signed-in one is redirected to /dashboard), and
 *   sign-out lands here, so mounting this deletes every saved dashboard copy.
 * Side-effects: IO (IndexedDB)
 * Links: ../(app)/dashboard/_lib/dashboard-cache-store.ts
 * @public
 */

"use client";

import { useEffect } from "react";
import { deleteAllDashboardRecords } from "../(app)/dashboard/_lib/dashboard-cache-store";

export function ClearDashboardCache(): null {
	useEffect(() => {
		void deleteAllDashboardRecords();
	}, []);
	return null;
}
