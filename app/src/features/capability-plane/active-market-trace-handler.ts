// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** App-local binding for `poly.account.active-market-trace.v1` (task.1791071342). */

import type {
	PolyAccountActiveMarketTraceQuery,
	PolyAccountActiveMarketTraceResponse,
} from "@cogni/poly-node-contracts";
import {
	type ActiveMarketTraceReadTimings,
	getActiveMarketTraceForAccount,
} from "@/features/wallet-analysis/server/active-market-trace-read";
import type {
	AccountReadHandler,
	AccountReadStatus,
} from "./execute-account-read";

export function createActiveMarketTraceRequestBinding(environment: string) {
	let timings: ActiveMarketTraceReadTimings | null = null;

	const handler: AccountReadHandler<
		Omit<PolyAccountActiveMarketTraceQuery, "billing_account_id">,
		PolyAccountActiveMarketTraceResponse
	> = async (tx, input, accountId) => {
		const result = await getActiveMarketTraceForAccount(
			tx,
			accountId,
			input,
			environment,
		);
		if (!result) return null;
		timings = result.timings;
		return result.response;
	};

	const extra = (context: {
		status: AccountReadStatus;
		data: PolyAccountActiveMarketTraceResponse | null;
	}): Record<string, unknown> => {
		const data = context.data;
		if (context.status !== "ok" || !data) return {};
		return {
			algorithmId: data.trace.algorithmId,
			exitMechanism: data.trace.exitMechanism,
			fillSource: data.trace.dataQuality.fillSource,
			priceSeriesSource: data.trace.dataQuality.priceSeriesSource,
			fillsCount: data.trace.markers.length,
			restingOrdersCount: data.trace.summary.restingOrdersCount,
			desiredQuotesCount: data.trace.summary.desiredQuotesCount,
			fillsTruncated: data.trace.dataQuality.fillsTruncated,
			tradesTruncated: data.trace.dataQuality.tradesTruncated,
		};
	};

	const okHeaders = (): Record<string, string> => ({
		"Cache-Control": "private, no-store",
		...(timings
			? {
					"Server-Timing": `db;dur=${timings.dbMs}, trace;dur=${timings.traceMs}, total;dur=${timings.totalMs}`,
				}
			: {}),
	});

	return { handler, extra, okHeaders };
}
