// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/cognition/_bundle`
 * Purpose: Thin adapter over the shared session-bundle composer
 *   (`@cogni/knowledge-base/cognition-bundle`). Supplies no rule text; all
 *   behavioral guidance renders live from `poly-agent-orientation`.
 * Scope: Pure functions only. No I/O, no env, no container.
 * Invariants:
 *   - NO_COGNITION_IN_CODE: legacy rule text (`SESSION_BOOTSTRAP_INVARIANTS`,
 *     `SESSION_WATCH_GATE`, `LEGACY_DIRECTIVES`) and unused `resolveOrientation`
 *     were retired by `subtask.5020` per `cognition-rule-text-retirement` after
 *     merged `poly-agent-orientation` verified live duty coverage.
 *   - ORIENTATION_LOADED_IN_FULL, GOALS_AFTER_ORIENTATION and
 *     ROUTE_BY_DOMAIN_AND_ARCHITECT are owned by the shared composer.
 * Side-effects: none
 * Links: subtask.5020, contrib-poly-flock-leader-conductor-1899baa9
 * @internal
 */

import {
	type OrientationEntry,
	type RenderBundleInput,
	renderBundleMarkdown as renderSharedBundleMarkdown,
} from "@cogni/knowledge-base/cognition-bundle";

export type { OrientationEntry, RenderBundleInput };

const COGNITION_ENTRY_TYPES: ReadonlySet<string> = new Set([
	"skill",
	"guide",
	"playbook",
]);

/** True for hub entries that belong in an agent's actionable skills index. */
export function isCognitionEntry(entryType: string | undefined): boolean {
	return COGNITION_ENTRY_TYPES.has(entryType ?? "");
}

const AGENT_CONTRACT_OPEN = "<agent-contract";
const AGENT_CONTRACT_CLOSE = "</agent-contract>";

/** True when `markdown` contains a non-empty paired `<agent-contract>...</agent-contract>` block. */
export function hasAgentContract(markdown: string): boolean {
	let cursor = 0;
	while (cursor < markdown.length) {
		const openStart = markdown.indexOf(AGENT_CONTRACT_OPEN, cursor);
		if (openStart === -1) return false;
		const afterName = openStart + AGENT_CONTRACT_OPEN.length;
		const nextChar = markdown[afterName];
		if (
			nextChar !== ">" &&
			nextChar !== " " &&
			nextChar !== "\t" &&
			nextChar !== "\n" &&
			nextChar !== "\r"
		) {
			cursor = afterName;
			continue;
		}
		const openEnd = markdown.indexOf(">", afterName);
		if (openEnd === -1) return false;
		const closeStart = markdown.indexOf(AGENT_CONTRACT_CLOSE, openEnd + 1);
		if (closeStart === -1) return false;
		if (/\S/.test(markdown.slice(openEnd + 1, closeStart))) return true;
		cursor = closeStart + AGENT_CONTRACT_CLOSE.length;
	}
	return false;
}

/**
 * Render the kickstart bundle as GFM markdown via the shared composer without
 * injecting code-owned rule text.
 */
export function renderBundleMarkdown(input: RenderBundleInput): string {
	return renderSharedBundleMarkdown(input);
}
