// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Resource composition for fixed prioritizer guidance. @internal */
import { readFileSync } from "node:fs";
import {
	createServiceAssertionSignerFromSeed,
	type ServiceAssertionSigner,
} from "@cogni/agent-grants/service-auth";
import {
	createKnowledgeReadImplementation,
	createRemoteKnowledgeTransport,
	type KnowledgeCapability,
	type KnowledgeReadInput,
	type KnowledgeReadOutput,
	REMOTE_KNOWLEDGE_SERVICE,
	RemoteKnowledgeError,
	type ToolImplementation,
} from "@cogni-dao/ai-tools";
import {
	type GuidanceEnv,
	guidanceFetch,
	guidanceRead,
	guidanceIssuer as resolveGuidanceIssuer,
	TARGET,
	validateGuidanceRow,
} from "@/features/capability-plane/prioritizer-guidance";

export {
	PRIORITIZER_GUIDANCE_IDS,
	PRIORITIZER_KNOWLEDGE_READ_CONTRACT,
} from "@/features/capability-plane/prioritizer-guidance";

export function guidanceIssuer(
	env: GuidanceEnv,
	read: (file: string) => string = (file) => readFileSync(file, "utf8"),
): string | null {
	return resolveGuidanceIssuer(env, read);
}

export interface PrioritizerGuidance {
	getPublicJwks(): Promise<ReturnType<ServiceAssertionSigner["jwks"]> | null>;
	readonly read: ToolImplementation<KnowledgeReadInput, KnowledgeReadOutput>;
}

export function createPrioritizerGuidance(deps: {
	readonly env: GuidanceEnv;
	readonly knowledgeCapability: KnowledgeCapability;
	/** The guard's host-bound acting identity, never an argument from the model. */
	readonly principalId: () => string | undefined;
	readonly readConfig?: (file: string) => string;
	readonly fetchImpl?: typeof fetch;
}): PrioritizerGuidance {
	const issuer = guidanceIssuer(deps.env, deps.readConfig);
	let signer: Promise<ServiceAssertionSigner | null> | undefined;
	const getSigner = (): Promise<ServiceAssertionSigner | null> => {
		signer ??=
			issuer && deps.env.SERVICE_ASSERTION_SIGNING_SEED
				? createServiceAssertionSignerFromSeed({
						issuer,
						seedHex: deps.env.SERVICE_ASSERTION_SIGNING_SEED,
					}).catch(() => null)
				: Promise.resolve(null);
		return signer;
	};
	const doFetch = deps.fetchImpl ?? fetch;
	const remote = createRemoteKnowledgeTransport({
		targets: issuer ? [TARGET] : [],
		authorize: async (target, scope) => {
			const activeSigner = await getSigner();
			if (!activeSigner)
				throw new RemoteKnowledgeError("unavailable", TARGET.alias);
			return activeSigner.authorizationHeader({
				service: REMOTE_KNOWLEDGE_SERVICE,
				audienceNodeId: target.nodeId,
				scope,
			});
		},
		fetchImpl: guidanceFetch(doFetch),
	});
	const localRead = createKnowledgeReadImplementation({
		knowledgeCapability: deps.knowledgeCapability,
		nodePublicOrigin: deps.env.APP_BASE_URL,
	});
	const remoteRead = createKnowledgeReadImplementation({
		knowledgeCapability: deps.knowledgeCapability,
		remoteKnowledge: {
			...remote,
			get: async (alias, id) => {
				return validateGuidanceRow(await remote.get(alias, id), id);
			},
		},
	});
	return {
		getPublicJwks: async () => (await getSigner())?.jwks() ?? null,
		read: guidanceRead({
			principalId: deps.principalId,
			localRead,
			remoteRead,
		}),
	};
}
