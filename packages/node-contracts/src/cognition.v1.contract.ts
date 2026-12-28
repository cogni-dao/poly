// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@contracts/cognition.v1.contract`
 * Purpose: HTTP response contract for a node's session-start cognition substrate bundle.
 *   Served at GET /api/v1/cognition (advertised via /.well-known/agent.json) in place of
 *   git-synced AGENTS.md sprawl.
 * Scope: Zod schemas + types for the wire format only. Does not contain business logic, I/O, or auth.
 * Invariants:
 *   - INDEX_NOT_CONTENT: bundle carries skill/domain POINTERS (id + title +
 *     recall path) — discovery metadata only, never entry bodies or excerpts.
 *     Full content stays behind the authed read routes
 *     (KNOWLEDGE_READ_REQUIRES_PRINCIPAL).
 *   - NO_COGNITION_IN_CODE: `toolingInvariants` holds rule text a node has not
 *     yet moved to its orientation; `[]` once moved (cognition-rule-text-retirement).
 *     The schema keeps the field.
 * Side-effects: none
 * Links: https://node-template.cognidao.org/knowledge/knowledge-write-contract
 * @internal
 */

import { z } from "zod";

export const CognitionSkillPointerSchema = z.object({
	id: z.string(),
	/** The entry's "use when X" framed title — discovery metadata, not body. */
	title: z.string(),
	entryType: z.string(),
	domain: z.string(),
});
export type CognitionSkillPointer = z.infer<typeof CognitionSkillPointerSchema>;

/** Content-free governing discovery; the store package owns membership policy. */
export const CognitionGoverningPointerSchema = z.object({
	id: z.string(),
	domain: z.string(),
	entryType: z.string(),
	useWhen: z.string(),
});
export type CognitionGoverningPointer = z.infer<
	typeof CognitionGoverningPointerSchema
>;

export const CognitionDomainPointerSchema = z.object({
	domain: z.string(),
	description: z.string().nullable(),
	entryCount: z.number().int(),
});
export type CognitionDomainPointer = z.infer<
	typeof CognitionDomainPointerSchema
>;

export const CognitionBundleResponseSchema = z.object({
	/** Node UUID (node_id) — stable machine identity. */
	node: z.string(),
	/** Human-facing node slug from repo-spec `intent.name` (e.g. `operator`). */
	name: z.string(),
	/** One-line node mission from repo-spec `intent.mission`, null when undeclared. */
	mission: z.string().nullable(),
	version: z.literal("v1"),
	buildSha: z.string(),
	generatedAt: z.string(),
	/** Rule text a node has not yet moved to its orientation; `[]` once moved. The schema keeps the field. */
	toolingInvariants: z.array(z.string()),
	/** Compatibility projection of governing rows; title carries the useWhen trigger. */
	skillsIndex: z.array(CognitionSkillPointerSchema),
	/** Complete local governing index; the Markdown routes by domain and the architect instead of listing it. */
	governingIndex: z.array(CognitionGoverningPointerSchema).default([]),
	governingRender: z
		.object({
			mode: z.enum(["whole-index", "shelf-pointer"]),
			wholeBytes: z.number().int(),
			servedBytes: z.number().int(),
			overBudget: z.boolean(),
		})
		.optional(),
	/** Live from the hub: registered domains the agent should RECALL first. */
	domainPointers: z.array(CognitionDomainPointerSchema),
	/** Recall + contribute pointers (paths, not bodies). */
	recallProtocol: z.string(),
	/**
	 * Fully-rendered GFM bundle. A SessionStart hook echoes this verbatim to
	 * stdout (Claude Code + Codex both inject SessionStart stdout into context).
	 */
	markdown: z.string(),
	/** Explicit marker reporting whether `<agent-contract>...</agent-contract>` is present in `markdown`. */
	contractPresent: z.boolean().optional(),
});
export type CognitionBundleResponse = z.infer<
	typeof CognitionBundleResponseSchema
>;
