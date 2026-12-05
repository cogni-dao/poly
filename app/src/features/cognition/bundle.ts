// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
	* Module: features/cognition/bundle
	* Purpose: Own audience-aware cognition composition over the shared foundation.
	* Scope: Pure rendering; node directives are caller inputs. No I/O.
	* Invariants: Default delegates unchanged; worker omits human-only contracts.
	* Side-effects: none
	* @public
	*/
import {
	type RenderBundleInput as SharedRenderBundleInput,
	renderBundleMarkdown as renderSharedBundleMarkdown,
} from "@cogni/knowledge-base/cognition-bundle";

export type RenderBundleInput = SharedRenderBundleInput & {
	/** Worker projections omit the human session contract and CTO identity. */
	audience?: "worker" | undefined;
};

export function renderBundleMarkdown(input: RenderBundleInput): string {
	const { audience, ...sharedInput } = input;
	const markdown = renderSharedBundleMarkdown(sharedInput);
	return audience === "worker" ? projectWorkerMarkdown(markdown) : markdown;
}

/** Remove human-only tagged contracts and their section headings. */
function projectWorkerMarkdown(markdown: string): string {
	return markdown
		.replace(/^## The agent-contract[^\n]*\n/gm, "")
		.replace(/<agent-contract\b[^>]*>[\s\S]*?<\/agent-contract>/g, "")
		.replace(/<status-contract\b[^>]*>[\s\S]*?<\/status-contract>/g, "")
		.replace(/^.*\bYou are the .*CTO-agent[^\n]*(?:\n|$)/gm, "");
}
