// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Delegable saved-facts transport for `poly.account.maker-ledger-snapshot.v1` (`story.5043` Task B). */

import { polyAccountReadMakerLedgerSnapshotOperation } from "@cogni/poly-node-contracts";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
	ACCOUNT_READ_TERMINAL_EVENTS,
	makerLedgerSnapshotAccountReadHandler,
	makerLedgerSnapshotExtra,
} from "@/features/capability-plane";
import { serverEnv } from "@/shared/env/server-env";

export const dynamic = "force-dynamic";

function resolveDeployEnvironment(): string {
	return serverEnv().DEPLOY_ENVIRONMENT ?? "local";
}

const delegateGet = accountReadGetHandler({
	resolveDb: resolveAppDb,
	operation: polyAccountReadMakerLedgerSnapshotOperation,
	eventName:
		ACCOUNT_READ_TERMINAL_EVENTS[
			polyAccountReadMakerLedgerSnapshotOperation.id
		],
	handler: (tx, input, accountId) =>
		makerLedgerSnapshotAccountReadHandler(resolveDeployEnvironment())(
			tx,
			input,
			accountId,
		),
	extra: makerLedgerSnapshotExtra,
});

export const GET = wrapRouteHandlerWithLogging(
	{
		routeId: "poly.account.maker_ledger_snapshot",
		auth: { mode: "required", getSessionUser },
	},
	delegateGet,
);
