// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import { sql } from "drizzle-orm";
import { pgPolicy } from "drizzle-orm/pg-core";
import { polyMakerReviewState as t } from "./packages/poly-db-schema/src/maker-review";

const owner = sql`${t.billingAccountId} IN (SELECT id FROM billing_accounts WHERE owner_user_id = current_setting('app.current_user_id', true))`;
const nodeAi = sql`current_setting('app.current_user_id', true) = '00000000-0000-4000-a000-0000000a0001' AND agent_has_scope(${t.billingAccountId}, 'account:read')`;
export const makerReviewSelect = pgPolicy("poly_maker_review_select", {
	for: "select",
	using: sql`(${owner}) OR (${nodeAi})`,
}).link(t);
export const makerReviewInsert = pgPolicy("poly_maker_review_insert", {
	for: "insert",
	withCheck: nodeAi,
}).link(t);
export const makerReviewUpdate = pgPolicy("poly_maker_review_update", {
	for: "update",
	using: nodeAi,
	withCheck: nodeAi,
}).link(t);
