// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Authenticate before loading read-only database composition. */

import { resolveRuntimeSnapshotReader } from "@/bootstrap/trading-runtime-read";
import { qualificationFixtures } from "@/features/deploy-qualification/fixtures";
import {
	authenticateRuntimeRequest,
	RuntimeReadError,
} from "@/features/trading-runtime";
import { serverEnv } from "@/shared/env/server-env";
export function authenticateRuntimeRead(authorization: string | null) {
	const env = serverEnv();
	return authenticateRuntimeRequest({
		authorization,
		expectedToken: env.POLY_RUNTIME_READ_TOKEN,
		nodeId: "poly",
		environment: env.DEPLOY_ENVIRONMENT ?? "",
		purpose: "snapshot:read",
	});
}
export async function readRuntimeSnapshot(
	value: unknown,
	signal: AbortSignal,
	deadlineAt: number,
) {
	const env = serverEnv();
	const fixture =
		env.DEPLOY_ENVIRONMENT === "candidate-a" ||
		env.DEPLOY_ENVIRONMENT === "preview"
			? qualificationFixtures[env.DEPLOY_ENVIRONMENT]
			: undefined;
	const laneDeclared =
		env.DEPLOY_ENVIRONMENT === "candidate-a"
			? env.POLY_RUNTIME_READ_CONTROL_IDS_CANDIDATE_A
			: env.DEPLOY_ENVIRONMENT === "preview"
				? env.POLY_RUNTIME_READ_CONTROL_IDS_PREVIEW
				: undefined;
	const explicit = env.POLY_RUNTIME_READ_CONTROL_IDS;
	const allowed = (
		explicit ??
		(fixture && laneDeclared === fixture.accountId ? laneDeclared : "")
	)
		.split(",")
		.map((x) => x.trim())
		.filter(Boolean);
	const fixtureAdmission =
		!explicit && fixture
			? { accountId: fixture.accountId, ownerId: fixture.ownerId }
			: undefined;

	if (
		!value ||
		typeof value !== "object" ||
		!("controlId" in value) ||
		!allowed.includes(String(value.controlId))
	)
		throw new RuntimeReadError("runtime_subject_forbidden", 403);

	return resolveRuntimeSnapshotReader(
		env.DEPLOY_ENVIRONMENT ?? "",
		env.APP_BUILD_SHA ?? "",
		fixtureAdmission,
	)(value, signal, deadlineAt);
}
