// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/knowledge/_components/htmlShell`
 * Purpose: Delegate sandboxed iframe `srcDoc` shell rendering for `entryType=html`
 *   knowledge entries to `@cogni/knowledge-base-ui` with Poly's emerald brand tokens
 *   (`ONE_RENDERER_FOR_ALL_NODES`, `SHELL_IS_INLINE`).
 * Scope: Thin delegation wrapper — no local CSS or neutral token forks.
 * Links: https://node-template.cognidao.org/knowledge/knowledge-human-visuals, https://poly.cognidao.org/work/items/story.5068
 * @internal
 */

import {
	buildHtmlShell as buildSharedHtmlShell,
	type RenderTheme,
} from "@cogni/knowledge-base-ui";

export type { RenderTheme };

const POLY_BRAND_OPTIONS = {
	brandLightCss: "  --primary: 160 65% 22%;\n  --ring: 160 65% 28%;",
	brandDarkCss: "  --primary: 160 65% 45%;\n  --ring: 160 65% 45%;",
} as const;

export function buildHtmlShell(
	content: string,
	title: string,
	theme: RenderTheme = "dark",
): string {
	return buildSharedHtmlShell(content, title, theme, POLY_BRAND_OPTIONS);
}
