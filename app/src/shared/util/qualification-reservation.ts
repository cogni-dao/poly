// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO
import { z } from "zod";
import {
	qualificationHelper,
	qualificationReadinessMap,
	qualificationSubject,
} from "@/contracts/deploy.qualification.v1.contract";
import { qualificationFixtures } from "./qualification-fixtures";
export const reservationSchema = qualificationSubject
	.extend({
		helper: qualificationHelper,
		companionReadiness: qualificationReadinessMap,
		reservedAt: z.iso.datetime(),
	})
	.strict();
/** Only the configured paper fixture may reserve an operation without an exchange token. */
export function isFixedQualificationReservation(input: {
	billing_account_id: string;
	created_by_user_id: string;
	mode: string;
	reservation: unknown;
}): boolean {
	const parsed = reservationSchema.safeParse(input.reservation);
	if (!parsed.success || input.mode !== "paper") return false;
	const env = parsed.data.env;
	if (env === "production") return false;
	const fixture = qualificationFixtures[env];
	return (
		input.billing_account_id === fixture.accountId &&
		input.created_by_user_id === fixture.ownerId
	);
}
