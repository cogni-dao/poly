// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

"use client";

import { AlertTriangle } from "lucide-react";

export default function VolatilityError({
	reset,
}: {
	readonly error: Error & { digest?: string };
	readonly reset: () => void;
}) {
	return (
		<div className="mx-auto flex w-full max-w-2xl flex-col items-center justify-center gap-3 px-4 py-20 text-center">
			<AlertTriangle className="size-8 text-amber-400" aria-hidden="true" />
			<h2 className="font-semibold text-lg">
				Maximum Volatility Radar unavailable
			</h2>
			<p className="text-muted-foreground text-sm">
				The live volatility feed could not render right now.
			</p>
			<button
				type="button"
				onClick={reset}
				className="mt-2 rounded-full bg-primary px-4 py-2 font-medium text-primary-foreground text-xs transition-opacity hover:opacity-90"
			>
				Try again
			</button>
		</div>
	);
}
