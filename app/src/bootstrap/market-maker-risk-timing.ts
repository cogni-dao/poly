// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Bind the maker lane's tenant risk read to the existing ledger timing seam. */
import type { AlgorithmExposureRow } from "@/features/trading";
import { timedLedgerOp } from "@/features/trading/ledger-timing";
import { EVENT_NAMES } from "@/shared/observability/events";

type ExposureRead = (args: {
	algorithm_id: string;
	since: Date;
}) => Promise<readonly AlgorithmExposureRow[]>;

export function timedMarketMakerRiskExposure(
	read: ExposureRead,
	context: {
		lane: string;
		billingAccountId: string;
		implementationRevision: string;
		emit: (fields: Record<string, unknown>) => void;
	},
): ExposureRead {
	return (args) =>
		timedLedgerOp(
			"risk_exposure_since",
			() => read(args),
			(fields) =>
				context.emit({
					...fields,
					event: EVENT_NAMES.POLY_QUOTE_SESSION_LEDGER_TIMING,
					lane: context.lane,
					billing_account_id: context.billingAccountId,
					implementation_revision: context.implementationRevision,
				}),
		);
}
