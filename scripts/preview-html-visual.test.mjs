// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

// Self-tests for preview-html-visual.mjs: every lint rule must reject its mutation and accept clean fragments.
import assert from "node:assert/strict";

import {
	extractBrandOptions,
	extractValidTokens,
	lintHtmlFragment,
	parseArgs,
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

// extractBrandOptions detects --primary and --ring without node hardcoding, ignores descendant selectors, and allows omitted final semicolon.
const brand = extractBrandOptions(`
@layer base {
  :root {
    --primary: 160 65% 22%;
    --ring: 160 65% 28%
  }
  .dark {
    --primary: 160 65% 45%;
    --ring: 160 65% 40%;
  }
  .foo .dark {
    --primary: 1 2% 3%;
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

// parseArgs validates flags and missing values.
assert.deepEqual(parseArgs(["frag.html", "--strict"]), {
	input: "frag.html",
	title: "Knowledge Visual Preview",
	outDir: "",
	noRender: false,
	strict: true,
});
assert.throws(() => parseArgs(["frag.html", "--strct"]), /Unknown flag/);
assert.throws(
	() => parseArgs(["frag.html", "--title", "--strict"]),
	/Missing value/,
);
assert.throws(() => parseArgs(["frag.html", "--out"]), /Missing value/);

// Clean fragment with local --cogni-tone, SVG url(#grad), `>` in aria-label, prose `only=`, and `data-color` passes.
const cleanFragment = `<div class="cogni-shell" data-color="red" data-style="color:red">
  <p>Example: color="red" stays prose text.</p>
  <section class="cogni-card-accent" style="--cogni-tone: var(--color-success)">
    <svg aria-label="EV > 0 only=true" viewBox="0 0 280 120" role="img">
      <defs><linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" style="stop-color:hsl(var(--chart-1))" stop-opacity="0.3"/>
      </linearGradient></defs>
      <path d="M16 100 L260 20 L260 100 Z" fill="url(#areaGrad)" stroke="none"/>
      <line x1="16" y1="100" x2="260" y2="20" style="stroke:hsl(var(--chart-2))" stroke-width="2"/>
    </svg>
  </section>
</div>`;
assert.deepEqual(lintHtmlFragment(cleanFragment, { validTokens }).errors, []);

// Calling lintHtmlFragment with omitted validTokens skips unknown-var rejection.
assert.deepEqual(
	lintHtmlFragment('<div style="color:hsl(var(--chart-1))">ok</div>').errors,
	[],
);

const cases = [
	["doctype wrapper", "<!doctype html><div>x</div>", "<!doctype>"],
	["html wrapper", "<html><body>x</body></html>", "<html>"],
	["style tag", "<style>.a{}</style>", "<style>"],
	["script tag", "<script>alert(1)</script>", "<script>"],
	["link tag", '<link rel="stylesheet" href="a.css"/>', "<link>"],
	[
		"inline handler",
		'<div title="x > 0" onclick="alert(1)">hi</div>',
		"onclick",
	],
	["external src", '<img src="https://example.com/a.png"/>', "external src="],
	[
		"protocol-relative src",
		'<img src="//example.com/a.png"/>',
		"external src=",
	],
	[
		"external svg image href",
		'<image href="https://example.com/a.png"/>',
		"external href=",
	],
	[
		"oversized wrapped data URI",
		`<img src="data:image/png;base64,${"AAAA\n".repeat(14 * 1024)}"/>`,
		"50 KB",
	],
	["hex color", '<div style="color:#ff00aa">hi</div>', "hex color"],
	["rgb color", '<div style="background:rgb(10, 20, 30)">hi</div>', "rgb()"],
	[
		"literal hsl color",
		'<div style="color:hsl(200 50% 50%)">hi</div>',
		"literal hsl()",
	],
	[
		"negative literal hsl color",
		'<div style="color:hsl(-120 50% 50%)">hi</div>',
		"literal hsl()",
	],
	[
		"literal oklch color",
		'<div style="color:oklch(0.6 0.2 25)">hi</div>',
		"color function",
	],
	[
		"var fallback literal color",
		'<div style="color:var(--chart-1, red)">hi</div>',
		'named color "red"',
	],
	[
		"named color inside semicolon url",
		'<div style="background:url(data:image/svg+xml;utf8,red)">hi</div>',
		'named color "red"',
	],
	[
		"unquoted named color attr",
		'<svg viewBox="0 0 10 10" role="img" aria-label="x"><rect fill=red/></svg>',
		'named color "red"',
	],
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
	[
		"svg missing role",
		'<svg viewBox="0 0 10 10" aria-label="x"></svg>',
		'role="img"',
	],
	[
		"svg missing aria-label",
		'<svg viewBox="0 0 10 10" role="img"></svg>',
		"aria-label",
	],
	["svg missing viewBox", '<svg role="img" aria-label="x"></svg>', "viewBox"],
];

for (const [name, input, expected] of cases) {
	const res = lintHtmlFragment(input, { validTokens });
	assert.ok(
		res.errors.some((e) => e.includes(expected)),
		`expected "${name}" to report "${expected}", got: ${JSON.stringify(res.errors)}`,
	);
}

console.log(
	`preview-html-visual.test.mjs: passed (${cases.length + 9} checks)`,
);
