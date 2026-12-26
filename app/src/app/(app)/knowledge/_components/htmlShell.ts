// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/knowledge/_components/htmlShell`
 * Purpose: Build the sandboxed iframe `srcDoc` shell for `entryType=html` knowledge entries.
 *   Ships both `:root` (light) and `.dark` token blocks so authored content matches the
 *   parent operator app in either mode. Caller passes the parent's resolved theme.
 * Scope: Pure string builders — no I/O, no React.
 * Invariants:
 *   - LIGHT_TOKEN_BLOCK / DARK_TOKEN_BLOCK align with role names in `@cogni/ui-theme/theme.css`
 *     plus Poly brand overrides, intentionally diverging on `--chart-*`, `--radius: 0.75rem`,
 *     dark `--card: 224 22% 9.5%`, and dark `--destructive: 0 91% 71%` for card elevation and
 *     legibility (story.5068). `--surface-well`, `--info`, and `--color-info` are shell-local
 *     additions, and `--color-*` store raw HSL triplets for alpha syntax without nested `var()`.
 *   - UTILITY_CSS keeps all 15 baseline `.cogni-*` classes backward-compatible and
 *     adds theme-tokenized data-graph explainer layout utilities (story.5068;
 *     paired with upstream `knowledge-human-visuals` & `@cogni/knowledge-base-ui`).
 *   - Shell never references external `<link>` or `<script>` per spec SHELL_IS_INLINE.
 * Links: https://node-template.cognidao.org/knowledge/knowledge-human-visuals, https://poly.cognidao.org/work/items/story.5068
 * @internal
 */

// Aligned with `@cogni/ui-theme/theme.css` `:root { ... }` + Poly brand override (light mode).
// Mirror here when the source block changes.
const LIGHT_TOKEN_BLOCK = `:root {
  --background: 210 40% 96.1%;
  --foreground: 222 47% 11%;
  --card: 0 0% 100%;
  --card-foreground: 222 47% 11%;
  --surface-well: 210 40% 98%;
  --popover: 0 0% 100%;
  --popover-foreground: 222 47% 11%;
  --primary: 160 65% 22%;
  --primary-foreground: 0 0% 100%;
  --secondary: 210 40% 96.1%;
  --secondary-foreground: 222 47% 11%;
  --muted: 214 32% 91.4%;
  --muted-foreground: 215 19% 35%;
  --accent: 212 39% 93.5%;
  --accent-foreground: 222 47% 11%;
  --destructive: 0 74% 39%;
  --border: 214 25% 84%;
  --input: 216 15% 55%;
  --ring: 160 65% 28%;
  --chart-1: 217 80% 46%;
  --chart-2: 160 68% 32%;
  --chart-3: 26 90% 30%;
  --chart-4: 263 65% 50%;
  --chart-5: 345 75% 46%;
  --success: 142 72% 23.5%;
  --warning: 26 90% 30%;
  --danger: 0 74% 39%;
  --info: 217 91% 38%;
  --color-success: 142 72% 23.5%;
  --color-warning: 26 90% 30%;
  --color-danger: 0 74% 39%;
  --color-info: 217 91% 38%;
  --radius: 0.75rem;
  --font-sans: "Manrope", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
}`;

// Aligned with `@cogni/ui-theme/theme.css` `.dark { ... }` + Poly brand override (dark mode).
// Applied when the parent app's resolved theme is "dark".
const DARK_TOKEN_BLOCK = `.dark {
  --background: 240 10% 3.9%;
  --foreground: 220 9% 93.5%;
  --card: 224 22% 9.5%;
  --card-foreground: 220 9% 93.5%;
  --surface-well: 226 30% 6.8%;
  --popover: 240 6% 7.1%;
  --popover-foreground: 220 9% 93.5%;
  --primary: 160 65% 45%;
  --primary-foreground: 240 10% 3.9%;
  --secondary: 222 22% 14%;
  --secondary-foreground: 220 9% 93.5%;
  --muted: 222 22% 12%;
  --muted-foreground: 215 16% 66%;
  --accent: 222 22% 16%;
  --accent-foreground: 220 9% 93.5%;
  --destructive: 0 91% 71%;
  --border: 220 18% 18%;
  --input: 215 16% 32%;
  --ring: 160 65% 45%;
  --chart-1: 213 94% 68%;
  --chart-2: 158 64% 52%;
  --chart-3: 43 96% 56%;
  --chart-4: 263 85% 74%;
  --chart-5: 350 89% 70%;
  --success: 158 64% 52%;
  --warning: 43 96% 56%;
  --danger: 0 91% 71%;
  --info: 213 94% 68%;
  --color-success: 158 64% 52%;
  --color-warning: 43 96% 56%;
  --color-danger: 0 91% 71%;
  --color-info: 213 94% 68%;
}`;

const BASE_CSS = `*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; min-height: 100%; }
html, body { background: hsl(var(--background)); }
body {
  padding: 20px 22px;
  color: hsl(var(--foreground));
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
h1, h2, h3, h4 { margin: 0 0 12px; font-weight: 600; letter-spacing: -0.01em; }
h1 { font-size: 22px; }
h2 { font-size: 16px; }
h3 { font-size: 14px; }
p { margin: 0 0 8px; }
a { color: hsl(var(--primary)); text-decoration: none; }
a:hover { text-decoration: underline; }
hr { border: 0; border-top: 1px solid hsl(var(--border)); margin: 16px 0; }
svg { max-width: 100%; height: auto; display: block; }
table { border-collapse: collapse; width: 100%; font-size: 13px; }
th, td { padding: 6px 10px; text-align: left; border-bottom: 1px solid hsl(var(--border)); }
th { color: hsl(var(--muted-foreground)); font-weight: 500; text-transform: uppercase; letter-spacing: 0.05em; font-size: 11px; }
code { font-family: var(--font-mono); font-size: 0.92em; padding: 1px 5px; border-radius: 4px; background: hsl(var(--muted)); color: hsl(var(--foreground)); }`;

// Baseline 15 `.cogni-*` classes plus theme-tokenized data-graph explainer utilities (story.5068).
const UTILITY_CSS = `.cogni-card {
  background: hsl(var(--card));
  color: hsl(var(--card-foreground));
  border: 1px solid hsl(var(--border));
  border-radius: var(--radius);
  padding: 16px;
}
.cogni-panel-title {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: hsl(var(--muted-foreground));
  margin: 0 0 12px;
}
.cogni-grid {
  display: grid;
  gap: 16px;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
}
.cogni-divider {
  border: 0;
  border-top: 1px solid hsl(var(--border));
  margin: 16px 0;
}
.cogni-kv {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  margin-bottom: 4px;
}
.cogni-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid hsl(var(--border));
  background: hsl(var(--muted));
  color: hsl(var(--muted-foreground));
  white-space: nowrap;
}
.cogni-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  display: inline-block;
  background: currentColor;
  flex-shrink: 0;
}
.cogni-pill-success {
  background: hsl(var(--color-success) / 0.13);
  border-color: hsl(var(--color-success) / 0.32);
  color: hsl(var(--color-success));
}
.cogni-pill-info {
  background: hsl(var(--color-info) / 0.13);
  border-color: hsl(var(--color-info) / 0.32);
  color: hsl(var(--color-info));
}
.cogni-pill-warning {
  background: hsl(var(--color-warning) / 0.13);
  border-color: hsl(var(--color-warning) / 0.34);
  color: hsl(var(--color-warning));
}
.cogni-pill-destructive {
  background: hsl(var(--destructive) / 0.13);
  border-color: hsl(var(--destructive) / 0.32);
  color: hsl(var(--destructive));
}
.cogni-mono { font-family: var(--font-mono); }
.cogni-muted { color: hsl(var(--muted-foreground)); }
.cogni-svg-container {
  --cogni-tone: var(--muted);
  fill: hsl(var(--cogni-tone) / 0.08);
  stroke: hsl(var(--cogni-tone) / 0.55);
  stroke-width: 2;
  rx: 24;
  ry: 24;
}
.cogni-svg-node {
  --cogni-tone: var(--muted);
  fill: hsl(var(--cogni-tone) / 0.18);
  stroke: hsl(var(--cogni-tone) / 0.7);
  stroke-width: 2;
  rx: 16;
  ry: 16;
}
.cogni-svg-label {
  fill: hsl(var(--foreground));
  font-family: var(--font-sans);
  font-weight: 500;
  font-size: 14px;
  text-anchor: middle;
  dominant-baseline: middle;
}
.cogni-svg-arrow {
  stroke: hsl(var(--muted-foreground));
  stroke-width: 2;
  fill: none;
}
.cogni-shell {
  max-width: 1080px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.cogni-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.cogni-header h1 {
  margin: 0;
  font-size: 21px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: hsl(var(--foreground));
}
.cogni-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}
.cogni-callout {
  --cogni-tone: var(--destructive);
  display: grid;
  grid-template-columns: minmax(260px, 340px) 1fr;
  align-items: center;
  gap: 16px;
  background: hsl(var(--cogni-tone) / 0.06);
  border: 1px solid hsl(var(--cogni-tone) / 0.32);
  border-left: 4px solid hsl(var(--cogni-tone));
  border-radius: var(--radius);
  padding: 12px 16px;
}
.cogni-callout h2 {
  font-size: 14px;
  font-weight: 700;
  color: hsl(var(--cogni-tone));
  margin: 0 0 4px;
}
.cogni-callout p {
  font-size: 12.5px;
  color: hsl(var(--muted-foreground));
  line-height: 1.45;
  margin: 0;
}
.cogni-callout strong { color: hsl(var(--foreground)); }
.cogni-grid-3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
.cogni-card-accent {
  --cogni-tone: var(--primary);
  background: hsl(var(--card));
  color: hsl(var(--card-foreground));
  border: 1px solid hsl(var(--border));
  border-top: 3px solid hsl(var(--cogni-tone));
  border-radius: var(--radius);
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.cogni-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.cogni-card-title {
  font-size: 14.5px;
  font-weight: 700;
  color: hsl(var(--foreground));
}
.cogni-card-sub {
  font-size: 11px;
  color: hsl(var(--muted-foreground));
  font-family: var(--font-mono);
  margin-top: 2px;
}
.cogni-chart-well {
  background: hsl(var(--surface-well));
  border: 1px solid hsl(var(--border));
  border-radius: calc(var(--radius) - 4px);
  padding: 6px;
}
.cogni-chart-well svg {
  width: 100%;
  height: auto;
  display: block;
}
.cogni-points {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  color: hsl(var(--muted-foreground));
}
.cogni-points li {
  display: flex;
  gap: 7px;
  align-items: flex-start;
}
.cogni-points strong { color: hsl(var(--foreground)); }
.cogni-icon {
  --cogni-tone: var(--foreground);
  font-weight: 700;
  flex-shrink: 0;
  color: hsl(var(--cogni-tone));
}
.cogni-flow-bar {
  background: hsl(var(--card));
  border: 1px solid hsl(var(--border));
  border-radius: calc(var(--radius) - 2px);
  padding: 10px 14px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.cogni-flow-label {
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: hsl(var(--muted-foreground));
}
.cogni-flow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  font-weight: 600;
  color: hsl(var(--foreground));
}
.cogni-step {
  padding: 4px 10px;
  border-radius: 7px;
  background: hsl(var(--muted));
  border: 1px solid hsl(var(--border));
}
.cogni-step-active {
  background: hsl(var(--color-success) / 0.13);
  border-color: hsl(var(--color-success) / 0.35);
  color: hsl(var(--color-success));
}
.cogni-arrow {
  color: hsl(var(--muted-foreground));
  font-weight: 700;
}
.cogni-footer {
  font-size: 10.5px;
  color: hsl(var(--muted-foreground));
  font-family: var(--font-mono);
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
}
@media (max-width: 760px) {
  .cogni-grid-3,
  .cogni-callout {
    grid-template-columns: 1fr;
  }
}`;

const SHELL_STYLE = `${LIGHT_TOKEN_BLOCK}\n${DARK_TOKEN_BLOCK}\n${BASE_CSS}\n${UTILITY_CSS}`;

function escapeHtml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

export type RenderTheme = "light" | "dark";

/**
 * Wrap author content in the shell. If the content already declares its own
 * `<!doctype>` or `<html>`, it's treated as a full document and rendered verbatim
 * (backward compat with hand-authored artifacts that pre-date this spec).
 * Otherwise the content is treated as a body fragment and inserted into the shell;
 * the chosen theme controls which token block is active via the `<html class>`.
 */
export function buildHtmlShell(
	content: string,
	title: string,
	theme: RenderTheme = "dark",
): string {
	const looksLikeFullDoc = /^\s*<!doctype|^\s*<html/i.test(content);
	if (looksLikeFullDoc) return content;

	const htmlClass = theme === "dark" ? ' class="dark"' : "";
	return `<!doctype html>
<html lang="en"${htmlClass}>
<head>
<meta charset="UTF-8" />
<title>${escapeHtml(title)}</title>
<style>${SHELL_STYLE}</style>
</head>
<body>
${content}
</body>
</html>`;
}
