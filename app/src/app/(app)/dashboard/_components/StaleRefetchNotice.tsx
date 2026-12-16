// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { ReactElement } from "react";
import { cn } from "@/shared/util/cn";

/**
 * Compact inline notice shown when a background poll fails while previously
 * loaded dashboard data remains rendered. Intentionally free of `@/components`
 * imports so partial UI component mocks remain isolated.
 */
export function StaleRefetchNotice({
	className,
}: {
	className?: string | undefined;
}): ReactElement {
	return (
		<p
			role="status"
			className={cn(
				"rounded border border-warning/40 bg-warning/10 px-2.5 py-1 text-warning text-xs",
				className,
			)}
		>
			Refresh failed — showing last saved snapshot.
		</p>
	);
}
