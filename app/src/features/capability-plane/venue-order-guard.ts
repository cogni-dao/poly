// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Purpose: Guard an exact venue cancellation against the maker control.
 * Scope: Account write authorization transaction; no venue calls.
 * Side-effects: Reads the account maker control.
 * Links: https://poly.cognidao.org/knowledge/maker-venue-truth
 */

import {
	MARKET_MAKER_ALGORITHM_ID,
	type polyAccountCancelVenueOrderOperation,
} from "@cogni/poly-node-contracts";
import { sql } from "drizzle-orm";
import type { z } from "zod";
import type { AccountWriteHandler } from "./execute-account-write";

type Input = z.infer<typeof polyAccountCancelVenueOrderOperation.input>;

/** Guard only: no venue I/O while the tenant transaction is open. */
export const venueOrderCancelGuard =
	(environment: string | undefined): AccountWriteHandler<Input, undefined> =>
	async (tx, input, { accountId }) => {
		if (environment !== "candidate-a")
			return {
				status: "conflict",
				code: "environment_unavailable",
				message: "Cancellation unavailable",
			};
		const rows = await tx.execute(
			sql`select revision from poly_algorithm_controls where billing_account_id=${accountId} and environment=${environment} and algorithm_id=${MARKET_MAKER_ALGORITHM_ID} and desired_enabled=0 and revision=${input.expected_revision} limit 1`,
		);
		if (rows.length !== 1)
			return {
				status: "conflict",
				code: "maker_not_disabled",
				message: "Maker must be disabled at the expected revision",
			};
		return { status: "ok", data: undefined };
	};
