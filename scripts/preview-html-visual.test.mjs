// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

// Self-tests for preview-html-visual.mjs: every lint rule must reject its mutation and accept clean fragments.
import assert from "node:assert/strict";

import {
	extractBrandOptions,
	extractValidTokens,
	lintHtmlFragment,
} from "./preview-html-visual.mjs";

const lightCss = `:root {
  --background: 210 40% 96.1%;
  --card: 0 0% 100%;
  --primary: 217 91% 45%;
  --ring: 217 91% 45%;
  --chart-1: 217 80% 46%;
  --chart-2: 160 68% 32%;
  --color-success: 142 72% 23.5%;
}`;
const darkCss = `.dark {
  --background: 240 10% 3.9%;
  --card: 224 22% 9.5%;
  --primary: 217 91% 65%;
  --ring: 217 91% 65%;
  --chart-1: 213 94% 68%;
  --chart-2: 158 64% 52%;
  --color-success: 158 64% 52%;
}`;
const validTokens = extractValidTokens(lightCss, darkCss);
assert.ok(validTokens.has("--chart-1"));
assert.ok(validTokens.has("--color-success"));
assert.ok(validTokens.has("--cogni-tone"));

// extractBrandOptions detects --primary and --ring without node hardcoding.
const brand = extractBrandOptions(`
@layer base {
  :root {
    --primary: 160 65% 22%;
    --ring: 160 65% 28%;
    --ignored: 1 2% 3%;
  }
  .dark {
    --primary: 160 65% 45%;
    --ring: 160 65% 40%;
  }
}`);
assert.equal(
	brand?.brandLightCss,
	"  --primary: 160 65% 22%;\n  --ring: 160 65% 28%;",
);
assert.equal(
	brand?.brandDarkCss,
	"  --primary: 160 65% 45%;\n  --ring: 160 65% 40%;",
);
assert.equal(extractBrandOptions("body { margin: 0; }"), undefined);

// Clean fragment with local --cogni-tone and SVG url(#grad) passes.
const cleanFragment = `<div class="cogni-shell">
  <section class="cogni-card-accent" style="--cogni-tone: var(--color-success)">
    <svg viewBox="0 0 280 120" role="img" aria-label="Sample tokenized chart.">
      <defs><linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" style="stop-color:hsl(var(--chart-1))" stop-opacity="0.3"/>
      </linearGradient></defs>
      <path d="M16 100 L260 20 L260 100 Z" fill="url(#areaGrad)" stroke="none"/>
      <line x1="16" y1="100" x2="260" y2="20" style="stroke:hsl(var(--chart-2))" stroke-width="2"/>
    </svg>
  </section>
</div>`;
const cleanResult = lintHtmlFragment(cleanFragment, { validTokens });
assert.deepEqual(cleanResult.errors, []);

const cases = [
	["doctype wrapper", "<!doctype html><div>x</div>", "<!doctype>"],
	["html wrapper", "<html><body>x</body></html>", "<html>"],
	["style tag", "<style>.a{}</style>", "<style>"],
	["script tag", "<script>alert(1)</script>", "<script>"],
	["link tag", '<link rel="stylesheet" href="a.css"/>', "<link>"],
	["inline handler", '<div onclick="alert(1)">hi</div>', "onclick"],
	["external src", '<img src="https://example.com/a.png"/>', "external src="],
	[
		"oversized data URI",
		`<img src="data:image/png;base64,${"A".repeat(52 * 1024)}"/>`,
		"50 KB",
	],
	["hex color", '<div style="color:#ff00aa">hi</div>', "hex color"],
	["rgb color", '<div style="background:rgb(10, 20, 30)">hi</div>', "rgb()"],
	[
		"literal hsl color",
		'<div style="color:hsl(200 50% 50%)">hi</div>',
		"literal hsl()",
	],
	["named color attr", '<svg viewBox="0 0 10 10" role="img" aria-label="x"><rect fill="red"/></svg>', 'named color "red"'],
	[
		"nested hsl fallback",
		'<div style="color:hsl(var(--chart-1, red))">hi</div>',
		"nested fallback",
	],
	[
		"unknown CSS var",
		'<div style="color:hsl(var(--not-a-token))">hi</div>',
		"unknown CSS custom property",
	],
	["svg missing role", '<svg viewBox="0 0 10 10" aria-label="x"></svg>', 'role="img"'],
	["svg missing aria-label", '<svg viewBox="0 0 10 10" role="img"></svg>', "aria-label"],
	["svg missing viewBox", '<svg role="img" aria-label="x"></svg>', "viewBox"],
];

for (const [name, input, expected] of cases) {
	const res = lintHtmlFragment(input, { validTokens });
	assert.ok(
		res.errors.some((e) => e.includes(expected)),
		`expected "${name}" to report "${expected}", got: ${JSON.stringify(res.errors)}`,
	);
}

console.log(`preview-html-visual.test.mjs: passed (${cases.length + 3} checks)`);
