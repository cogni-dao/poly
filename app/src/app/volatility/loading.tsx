// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

export default function VolatilityLoading() {
	return (
		<div className="mx-auto flex w-full max-w-7xl flex-col gap-5 px-3 py-5 sm:px-6 sm:py-6">
			<div className="space-y-2">
				<div className="h-8 w-56 animate-pulse rounded-lg bg-muted" />
				<div className="h-4 w-96 max-w-full animate-pulse rounded bg-muted" />
			</div>
			<div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
				<div className="h-[440px] animate-pulse rounded-2xl border border-white/[0.07] bg-[#0b0e14]" />
				<div className="flex flex-col gap-2.5">
					<div className="h-[104px] animate-pulse rounded-xl border border-white/[0.07] bg-[#0b0e14]" />
					<div className="h-[104px] animate-pulse rounded-xl border border-white/[0.07] bg-[#0b0e14]" />
					<div className="h-[104px] animate-pulse rounded-xl border border-white/[0.07] bg-[#0b0e14]" />
					<div className="h-[104px] animate-pulse rounded-xl border border-white/[0.07] bg-[#0b0e14]" />
				</div>
			</div>
			<div className="h-72 animate-pulse rounded-2xl border border-white/[0.07] bg-[#0b0e14]" />
		</div>
	);
}
