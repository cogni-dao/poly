// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Authenticate before loading read-only database composition. */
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
	const allowed = (env.POLY_RUNTIME_READ_CONTROL_IDS ?? "")
		.split(",")
		.map((x) => x.trim())
		.filter(Boolean);
	if (
		!value ||
		typeof value !== "object" ||
		!("controlId" in value) ||
		!allowed.includes(String(value.controlId))
	)
		throw new RuntimeReadError("runtime_subject_forbidden", 403);
	const { resolveRuntimeSnapshotReader } = await import(
		"@/bootstrap/trading-runtime-read"
	);
	return resolveRuntimeSnapshotReader(
		env.DEPLOY_ENVIRONMENT ?? "",
		env.APP_BUILD_SHA ?? "",
	)(value, signal, deadlineAt);
}
