// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/cognition/_bundle`
 * Purpose: Thin adapter over the shared session-bundle composer
 *   (`@cogni/knowledge-base/cognition-bundle`). Owns this node's legacy rule
 *   text — the tooling invariants, the watch gate and the directive lines —
 *   and the orientation lookup, and binds them into the composer as inputs.
 * Scope: Pure functions + legacy rule-text constants. No I/O, no env, no container.
 * Invariants:
 *   - IRREDUCIBLE_INVARIANTS_ALWAYS_PRESENT: the constant is the one piece of
 *     cognition that must render even when the hub is empty/unreachable.
 *   - NO_COGNITION_IN_CODE: the rule text here is legacy. Move it into
 *     `<slug>-agent-orientation`, then delete it; the shared composer needs no
 *     release for that (task.0223, cognition-bundle-composer).
 *   - ONE_INVARIANT_LIST: `SESSION_BOOTSTRAP_INVARIANTS` feeds both the rendered
 *     invariants and the JSON `toolingInvariants` field. Old text the composer
 *     has no slot for joins it; nothing is dropped except two justified lines
 *     (stale status list, "Close with ... done"; see the task.0223 PR).
 *   - ORIENTATION_LOADED_IN_FULL, GOALS_AFTER_ORIENTATION and
 *     ROUTE_BY_DOMAIN_AND_ARCHITECT are owned by the shared composer.
 * Side-effects: none
 * @internal
 */

import {
	type OrientationEntry,
	renderBundleMarkdown as renderSharedBundleMarkdown,
	type RenderBundleInput as SharedRenderBundleInput,
} from "@cogni/knowledge-base/cognition-bundle";

export type { OrientationEntry };

/**
 * No producer-side byte ceiling (story.5070).
 *
 * The loader writes `.cogni/.cognition-cache.md`, then each harness uses its
 * native full-context path: Claude Code `@import` (up to 4 MiB), Codex hook
 * stdout with `additionalContextLimit = 0`, and OpenCode `opencode.json`
 * instructions. Claude Code's SessionStart stdout/`additionalContext` is NOT a
 * safe delivery surface — it caps large output with no override — so no
 * universal hook-injection path or serve-side ceiling is assumed. The former
 * 16 KB cap (bug.5284) capped the SSoT itself and blocked realistic growth; the
 * bundle is human-curated in Dolt, not user-generated. See the canonical
 * Cognition Substrate design and the `cognition-expert` skill.
 */

/**
 * The irreducible session contract. This is the ONLY cognition that is
 * code-owned rather than hub-delivered: it must survive an empty or unreachable
 * hub so every session still bootstraps. Everything expandable (skills, guides,
 * domain expertise) is delivered live from the knowledge hub on top of this.
 */
export const SESSION_BOOTSTRAP_INVARIANTS: readonly string[] = [
	"GROUND. Never act on intuition. Ground every decision in this node's goals, their KPIs and its documented practice: guides, skills, designs and roadmaps. Before any action, read your `<slug>-agent-orientation`, the architect skill it names, and every governing atom those name, in full. If no guide covers the action, write or refine that guide first, in the same work item. A deliberate deviation also refines the guide first. Each work-item edit names the atoms you used.",
	"FOCUS. ONE work item and ONE node per session. Work only a triaged item: scored, goal-linked, with `moves` or a recorded measurement gap. Pick from the top five by rank, or take the item the CEO named. Every Goal you propose serves one active node goal and names the KPI it moves. Its Done when includes that KPI's reading after release. If no KPI fits, record the gap and propose one through the operator's `metrics-expert` guide first. The item is your plan: claim it and keep its Done when checklist current. The item's status gates the allowed action. Triage new work before anything else.",
	"PROVE. Ship the smallest change that moves the KPI, the same day. Done is a PASS /validate-candidate scorecard at the exact build SHA. Then read the moved KPI on production after one metric window, against its pinned baseline. Tests are CI hygiene, never proof.",
	"Ship via PR: branch → CI green → flight to candidate → /validate-candidate → operator merge → promote. Watch each async gate with <watch-gate> below.",
	// These three lines come from poly's old session-bundle composer. The shared
	// composer has no slot for them, so they are kept here as tooling invariants
	// until poly's orientation serves them. Then delete (task.0223).
	"Your items live in THIS node's store — each node owns its own `knowledge_<slug>` database, so there is no central ledger to fall back to.",
	"File a work item with `POST /api/v1/work/items`: the server allocates the id, never send one.",
	'Cite an existing entry in your edit: `POST /api/v1/knowledge/contributions/{id}/commits` with `{op:"cite", citingId, citedId, citationType}` — cross-plane cites (target on main) resolve and stay valid post-merge.',
];

/**
 * How to watch an async CI/CD gate — the ONE portable technique, tagged for
 * machine parse + recall. Code-owned (survives an empty hub) and XML-structured
 * so any harness (Claude, Codex, OpenAI, plain shell) extracts the exact command
 * without prose parsing. Deliberately terse: five tagged atoms, no run-on prose.
 */
export const SESSION_WATCH_GATE = `<watch-gate rule="ONE blocking command; its exit code or matched value IS the verdict — no harness-specific monitor/background/notification primitive, never fire-and-forget, re-read the ground-truth signal before reporting">
  <ci-green>gh pr checks {PR} --watch --fail-fast — blocks; 0=all pass, nonzero=failed. NOT --required (omits real gates, e.g. build). Re-read after (one-shot 8=pending) — finished ≠ green.</ci-green>
  <flight-landed>poll curl -s {candidate}/version until .buildSha == PR-head SHA → then /validate-candidate. Bound it; no match = flight FAILED, report not hang. host: {node}-test.cognidao.org.</flight-landed>
  <deploy-landed>poll curl -s {target}/version until .buildSha == promoted SHA; bound, report on no-match. host: {node-}{preview,}cognidao.org.</deploy-landed>
  <truth>/version.buildSha is the only ground truth — CI and workflow "success" can lie.</truth>
</watch-gate>`;

const COGNITION_ENTRY_TYPES: ReadonlySet<string> = new Set([
	"skill",
	"guide",
	"playbook",
]);

/** True for hub entries that belong in an agent's actionable skills index. */
export function isCognitionEntry(entryType: string | undefined): boolean {
	return COGNITION_ENTRY_TYPES.has(entryType ?? "");
}

/** Minimal read surface `resolveOrientation` needs from the knowledge store. */
export interface OrientationLookupPort {
	getKnowledge(
		id: string,
	): Promise<{ id: string; content: string } | null | undefined>;
}

/**
 * Resolve the current-node orientation entry by direct id lookup.
 *
 * The domain scan that feeds the skills index only reads the newest
 * PER_DOMAIN_LIMIT rows per domain, so once a domain outgrows the limit an
 * older `<slug>-agent-orientation` entry silently drops out of the scan and
 * the bundle reports it as unseeded (bug.5280). Direct lookup by exact id is
 * the ground truth; the scan result is only a fallback for suffix-named
 * entries, and the generic starter seed every node inherits comes last.
 */
export async function resolveOrientation(
	port: OrientationLookupPort,
	exactOrientationId: string,
	scannedOrientationId: string | null,
): Promise<OrientationEntry | null> {
	const candidates = [
		exactOrientationId,
		scannedOrientationId,
		"cogni-agent-orientation",
	];
	for (const id of candidates) {
		if (!id) continue;
		const entry = await port.getKnowledge(id);
		if (entry) {
			return { id: entry.id, content: entry.content };
		}
	}
	return null;
}

/**
 * The directive sentences the old composer carried inside its frame lines. Each
 * joins the end of its navigation line in the shared composer; the app deletes
 * a slot once its orientation serves the text. `credentials` had no old text.
 */
const LEGACY_DIRECTIVES = {
	orientationSeed:
		"Recall the hub, then seed one — the current-node operating map for agents (what this node is, where authority lives, what's safe, what to recall next) — and refine it as the repo changes.",
	domainRefine:
		"Contribute durable knowledge: `/contribute-knowledge-to-cogni` (refine in place > write new).",
	queueAdopt: "Adopt over create.",
} as const;

export type RenderBundleInput = Omit<
	SharedRenderBundleInput,
	"toolingInvariants" | "watchGate" | "legacyDirectives"
> & {
	/** Defaults to `SESSION_BOOTSTRAP_INVARIANTS`. */
	toolingInvariants?: readonly string[];
};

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
 * Render the kickstart bundle as GFM markdown. A SessionStart hook echoes this
 * verbatim to stdout; Claude Code and Codex both inject SessionStart stdout
 * into the model's context.
 */
export function renderBundleMarkdown(input: RenderBundleInput): string {
	return renderSharedBundleMarkdown({
		...input,
		toolingInvariants: input.toolingInvariants ?? SESSION_BOOTSTRAP_INVARIANTS,
		watchGate: SESSION_WATCH_GATE,
		legacyDirectives: LEGACY_DIRECTIVES,
	});
}
