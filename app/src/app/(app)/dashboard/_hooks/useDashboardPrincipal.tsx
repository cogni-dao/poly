// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_hooks/useDashboardPrincipal`
 * Purpose: Shares the authenticated dashboard `principalId` with child cards
 *   that render with zero required props (preserving `poly-product-wiring`).
 * Scope: Client React context. Default value is `undefined`.
 * @public
 */

"use client";

import {
	createContext,
	type ReactElement,
	type ReactNode,
	useContext,
} from "react";

const DashboardPrincipalContext = createContext<string | undefined>(undefined);

export function DashboardPrincipalProvider({
	principalId,
	children,
}: {
	principalId?: string | undefined;
	children: ReactNode;
}): ReactElement {
	return (
		<DashboardPrincipalContext.Provider value={principalId}>
			{children}
		</DashboardPrincipalContext.Provider>
	);
}

export function useDashboardPrincipal(): string | undefined {
	return useContext(DashboardPrincipalContext);
}
