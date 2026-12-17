// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Purpose-separated service admission. Never accepts sessions or agent tokens. */
import { createHash, timingSafeEqual } from "node:crypto";
export type RuntimePurpose =
	| "snapshot:read"
	| "command:read"
	| "command:execute";
export class RuntimeReadError extends Error {
	constructor(
		readonly code: string,
		readonly status = 503,
	) {
		super(code);
	}
}
export function authenticateRuntimeRequest(args: {
	authorization: string | null;
	expectedToken: string | undefined;
	nodeId: string;
	environment: string;
	purpose: RuntimePurpose;
}) {
	if (
		args.nodeId !== "poly" ||
		!["candidate-a", "preview", "production"].includes(args.environment)
	)
		throw new RuntimeReadError("runtime_environment_invalid");
	const supplied = args.authorization?.match(
		/^Bearer ([A-Za-z0-9_-]{32,256})$/,
	)?.[1];
	if (
		!supplied ||
		!args.expectedToken ||
		args.expectedToken.length < 32 ||
		!timingSafeEqual(
			createHash("sha256").update(supplied).digest(),
			createHash("sha256").update(args.expectedToken).digest(),
		)
	)
		throw new RuntimeReadError("runtime_auth_invalid", 401);
	return {
		node: "poly" as const,
		environment: args.environment,
		purpose: args.purpose,
	};
}
