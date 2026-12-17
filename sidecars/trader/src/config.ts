// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
/** Native passive process configuration. No database or signing configuration. */
import { createHash } from "node:crypto";
import {
	RuntimeReadRequestSchema,
	RuntimeVersionSchema,
} from "@cogni/poly-node-contracts";
import { resolveRuntimeEndpoint } from "@cogni/poly-trading-runtime";
export interface PassiveConfig {
	environment: "candidate-a" | "preview" | "production";
	buildSha: string;
	imageDigest: string;
	configFingerprint: string;
	readToken: string;
	probeToken: string;
	controlId: string;
	appOrigin: string;
	port: number;
}
export function loadPassiveConfig(
	env: Readonly<Record<string, string | undefined>>,
): PassiveConfig {
	const environment = env.DEPLOY_ENVIRONMENT;
	const endpoint = resolveRuntimeEndpoint({
		node: "poly",
		environment: environment ?? "",
		target: "app",
		origins: env,
	});
	const control = RuntimeReadRequestSchema.parse({
		protocolVersion: 1,
		node: "poly",
		environment,
		controlId: env.POLY_RUNTIME_CONTROL_ID,
	});
	const readToken = env.POLY_RUNTIME_READ_TOKEN,
		probeToken = env.POLY_RUNTIME_PROBE_TOKEN;
	if (
		!readToken ||
		!probeToken ||
		readToken.length < 32 ||
		probeToken.length < 32 ||
		readToken === probeToken
	)
		throw new Error("runtime_credential_missing_or_unscoped");
	const buildSha = env.APP_BUILD_SHA ?? "",
		imageDigest = env.POLY_RUNTIME_IMAGE_DIGEST ?? "";
	const configFingerprint = `sha256:${createHash("sha256")
		.update(
			JSON.stringify({
				node: "poly",
				environment,
				protocolVersion: 1,
				appOrigin: endpoint.origin,
				controlId: control.controlId,
				mode: "passive",
			}),
		)
		.digest("hex")}`;
	RuntimeVersionSchema.shape.buildSha.parse(buildSha);
	RuntimeVersionSchema.shape.imageDigest.parse(imageDigest);
	const port = Number(env.PORT ?? 9200);
	if (!Number.isInteger(port) || port < 1 || port > 65535)
		throw new Error("runtime_port_invalid");
	return {
		environment: control.environment,
		buildSha,
		imageDigest,
		configFingerprint,
		readToken,
		probeToken,
		controlId: control.controlId,
		appOrigin: endpoint.origin,
		port,
	};
}
