// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Fixed upstream guidance policy for the work-prioritizer. @internal */
import { PRIORITIZER_PRINCIPAL_USER_ID } from "@cogni/agent-grants/internal-principals";
import { parseLinkTargets } from "@cogni/agent-grants/service-auth";
import {
	type CatalogBoundTool,
	type KnowledgeReadInput,
	type KnowledgeReadOutput,
	knowledgeReadBoundTool,
	type knowledgeReadContract,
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
export const TARGET = {
	alias: "node-template",
	nodeId: "b927a9dd-6132-4fc9-a51e-e3cee2568e3c",
	origin: "https://node-template.cognidao.org",
} as const;
const ISSUERS: Readonly<Record<string, string>> = {
	production: "https://poly.cognidao.org",
	"candidate-a": "https://poly-test.cognidao.org",
	preview: "https://poly-preview.cognidao.org",
};

export interface GuidanceEnv {
	readonly DEPLOY_ENVIRONMENT?: string | undefined;
	readonly APP_BASE_URL?: string | undefined;
	readonly COGNI_REPO_ROOT?: string | undefined;
	readonly SERVICE_ASSERTION_SIGNING_SEED?: string | undefined;
}

/** JSON is a YAML subset. Never borrow another deployment's section. */
export function guidanceIssuer(
	env: GuidanceEnv,
	read: (file: string) => string,
): string | null {
	const expected = ISSUERS[env.DEPLOY_ENVIRONMENT ?? ""];
	if (!expected || !env.COGNI_REPO_ROOT) return null;
	try {
		// Reject paths, credentials, query strings and a different lane's issuer.
		if (env.APP_BASE_URL !== expected && env.APP_BASE_URL !== `${expected}/`)
			return null;
		const config: unknown = JSON.parse(
			read(`${env.COGNI_REPO_ROOT}/.cogni/service-links.yaml`),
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

export function guidanceFetch(fetchImpl: typeof fetch): typeof fetch {
	return async (input, init) => {
		const url = new URL(String(input));
		const id = url.pathname.slice("/api/v1/knowledge/".length);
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
		return fetchImpl(input, init);
	};
}

export function validateGuidanceRow<T extends { id: string; content: string }>(
	row: T | null,
	id: string,
): T {
	if (
		!row ||
		row.id !== id ||
		!row.content.trim() ||
		row.content.length > MAX_GUIDANCE_CONTENT_CHARS
	)
		throw new RemoteKnowledgeError("unavailable", TARGET.alias);
	return row;
}

export function guidanceRead(deps: {
	principalId: () => string | undefined;
	localRead: ToolImplementation<KnowledgeReadInput, KnowledgeReadOutput>;
	remoteRead: ToolImplementation<KnowledgeReadInput, KnowledgeReadOutput>;
}): ToolImplementation<KnowledgeReadInput, KnowledgeReadOutput> {
	return {
		async execute(input) {
			if (input.node !== undefined)
				throw new RemoteKnowledgeError("unknown_alias", null);
			const id = input.id?.replace(/^knowledge:/, "");
			if (!id || !IDS.has(id)) return deps.localRead.execute(input);
			if (deps.principalId() !== PRIORITIZER_PRINCIPAL_USER_ID)
				throw new RemoteKnowledgeError("policy_denied", TARGET.alias);
			return deps.remoteRead.execute({ id, node: TARGET.alias });
		},
	};
}
