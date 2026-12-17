// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Poly's fixed upstream guidance reads for the published work-prioritizer.
 * Only that graph's acting principal can read the five required atoms. The
 * published transport and knowledge tool own wire parsing and provenance.
 * No enrollment, trust changes, search, listing or downstream writes.
 * Links: https://node-template.cognidao.org/knowledge/node-service-enrollment,
 * https://node-template.cognidao.org/knowledge/graph-work-prioritizer
 * @internal
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PRIORITIZER_PRINCIPAL_USER_ID } from "@cogni/agent-grants/internal-principals";
import {
	createServiceAssertionSignerFromSeed,
	parseLinkTargets,
	type ServiceAssertionSigner,
} from "@cogni/agent-grants/service-auth";
import {
	type CatalogBoundTool,
	createKnowledgeReadImplementation,
	createRemoteKnowledgeTransport,
	type KnowledgeCapability,
	type KnowledgeReadInput,
	type KnowledgeReadOutput,
	knowledgeReadBoundTool,
	type knowledgeReadContract,
	REMOTE_KNOWLEDGE_SERVICE,
	RemoteKnowledgeError,
	type ToolImplementation,
	withoutRemoteNodeArgument,
} from "@cogni-dao/ai-tools";

export const PRIORITIZER_GUIDANCE_IDS = [
	"work-item-triage",
	"work-item-scores-design",
	"agent-human-boundary",
	"dao-goals-design",
	"metrics-expert",
] as const;
/** Advertise only local arguments; this host selects the one remote target. */
export const PRIORITIZER_KNOWLEDGE_READ_CONTRACT = (() => {
	const [tool] = withoutRemoteNodeArgument([
		knowledgeReadBoundTool as unknown as CatalogBoundTool,
	]);
	if (!tool) throw new Error("Published knowledge read contract unavailable");
	return tool.contract as typeof knowledgeReadContract;
})();
const IDS: ReadonlySet<string> = new Set(PRIORITIZER_GUIDANCE_IDS);
// ai-tools 0.31.0 caps remote content at 64 KiB, then appends an ellipsis.
// That cap is not exported; refuse a capped body rather than accept partial guidance.
const MAX_GUIDANCE_CONTENT_CHARS = 64 * 1024;
const TARGET = {
	alias: "node-template",
	nodeId: "b927a9dd-6132-4fc9-a51e-e3cee2568e3c",
	origin: "https://node-template.cognidao.org",
} as const;
const ISSUERS: Readonly<Record<string, string>> = {
	production: "https://poly.cognidao.org",
	"candidate-a": "https://poly-test.cognidao.org",
	preview: "https://poly-preview.cognidao.org",
};

interface GuidanceEnv {
	readonly DEPLOY_ENVIRONMENT?: string | undefined;
	readonly APP_BASE_URL?: string | undefined;
	readonly COGNI_REPO_ROOT?: string | undefined;
	readonly SERVICE_ASSERTION_SIGNING_SEED?: string | undefined;
}

/** JSON is a YAML subset. Never borrow another deployment's section. */
export function guidanceIssuer(
	env: GuidanceEnv,
	read: (file: string) => string = (file) => readFileSync(file, "utf8"),
): string | null {
	const expected = ISSUERS[env.DEPLOY_ENVIRONMENT ?? ""];
	if (!expected || !env.COGNI_REPO_ROOT) return null;
	try {
		// Reject paths, credentials, query strings and a different lane's issuer.
		if (env.APP_BASE_URL !== expected && env.APP_BASE_URL !== `${expected}/`)
			return null;
		const config: unknown = JSON.parse(
			read(join(env.COGNI_REPO_ROOT, ".cogni/service-links.yaml")),
		);
		if (!config || typeof config !== "object") return null;
		const section = (config as Record<string, unknown>)[
			env.DEPLOY_ENVIRONMENT ?? ""
		];
		if (!section || typeof section !== "object") return null;
		const targets = parseLinkTargets(
			(section as { targets?: unknown }).targets,
		);
		// A changed target is a new permission decision, not a configurable proxy.
		if (
			targets.length !== 1 ||
			targets[0]?.alias !== TARGET.alias ||
			targets[0]?.nodeId !== TARGET.nodeId ||
			targets[0]?.origin !== TARGET.origin
		)
			return null;
		return expected;
	} catch {
		return null;
	}
}

export interface PrioritizerGuidance {
	getSigner(): Promise<ServiceAssertionSigner | null>;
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
		fetchImpl: async (input, init) => {
			const url = new URL(String(input));
			const id = url.pathname.slice("/api/v1/knowledge/".length);
			// The released transport asks on 401. Refuse that POST before any IO.
			if (
				init?.method !== "GET" ||
				init.redirect !== "manual" ||
				url.origin !== TARGET.origin ||
				url.pathname !== `/api/v1/knowledge/${id}` ||
				url.search !== "" ||
				!IDS.has(id) ||
				!new Headers(init.headers).get("authorization")?.startsWith("Bearer ")
			)
				throw new RemoteKnowledgeError("unavailable", TARGET.alias);
			return doFetch(input, init);
		},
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
				const row = await remote.get(alias, id);
				if (
					!row ||
					row.id !== id ||
					!row.content.trim() ||
					row.content.length > MAX_GUIDANCE_CONTENT_CHARS
				)
					throw new RemoteKnowledgeError("unavailable", TARGET.alias);
				return row;
			},
		},
	});
	return {
		getSigner,
		read: {
			async execute(input) {
				if (input.node !== undefined)
					throw new RemoteKnowledgeError("unknown_alias", null);
				const id = input.id?.replace(/^knowledge:/, "");
				if (!id || !IDS.has(id)) return localRead.execute(input);
				if (deps.principalId() !== PRIORITIZER_PRINCIPAL_USER_ID)
					throw new RemoteKnowledgeError("policy_denied", TARGET.alias);
				return remoteRead.execute({ id, node: TARGET.alias });
			},
		},
	};
}
