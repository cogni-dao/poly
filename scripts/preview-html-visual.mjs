// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Preview and lint an `entryType=html` knowledge fragment against the live
 * `@cogni/knowledge-base-ui` shell (`buildHtmlShell`) without copying tokens,
 * CSS, or browser paths. Renders dark and light PNGs via Playwright with JS
 * disabled and outbound network aborted, and checks static token hygiene plus
 * live SVG DOM geometry (overflow, clipping, overlap, and rendered font size).
 *
 * Usage:
 *   node scripts/preview-html-visual.mjs <fragment.html|-> [--title "..."] [--out <dir>] [--no-render] [--strict]
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MAX_DATA_URI_BYTES = 50 * 1024;
const MIN_EFFECTIVE_SVG_FONT_PX = 9.5;
const CLIP_TOLERANCE_PX = 2;
const OVERLAP_TOLERANCE_PX = 2;

const FORBIDDEN_TAGS = new Set([
	"style",
	"script",
	"link",
	"iframe",
	"object",
	"embed",
]);

const RESOURCE_HREF_TAGS = new Set(["image", "use", "feimage", "link"]);
const COLOR_ATTRS = new Set([
	"fill",
	"stroke",
	"stop-color",
	"color",
	"bgcolor",
]);

const ALLOWED_COLOR_KEYWORDS = new Set([
	"none",
	"transparent",
	"currentcolor",
	"inherit",
	"initial",
	"unset",
	"revert",
	"revert-layer",
	"auto",
]);

const COLOR_PROPERTIES = new Set([
	"color",
	"background",
	"background-color",
	"border",
	"border-color",
	"border-top-color",
	"border-right-color",
	"border-bottom-color",
	"border-left-color",
	"fill",
	"stroke",
	"stop-color",
	"outline",
	"outline-color",
	"box-shadow",
	"text-decoration-color",
	"flood-color",
	"lighting-color",
]);

// Standard CSS Color Level 4 named colors (lowercased).
const CSS_NAMED_COLORS = new Set([
	"aliceblue",
	"antiquewhite",
	"aqua",
	"aquamarine",
	"azure",
	"beige",
	"bisque",
	"black",
	"blanchedalmond",
	"blue",
	"blueviolet",
	"brown",
	"burlywood",
	"cadetblue",
	"chartreuse",
	"chocolate",
	"coral",
	"cornflowerblue",
	"cornsilk",
	"crimson",
	"cyan",
	"darkblue",
	"darkcyan",
	"darkgoldenrod",
	"darkgray",
	"darkgreen",
	"darkgrey",
	"darkkhaki",
	"darkmagenta",
	"darkolivegreen",
	"darkorange",
	"darkorchid",
	"darkred",
	"darksalmon",
	"darkseagreen",
	"darkslateblue",
	"darkslategray",
	"darkslategrey",
	"darkturquoise",
	"darkviolet",
	"deeppink",
	"deepskyblue",
	"dimgray",
	"dimgrey",
	"dodgerblue",
	"firebrick",
	"floralwhite",
	"forestgreen",
	"fuchsia",
	"gainsboro",
	"ghostwhite",
	"gold",
	"goldenrod",
	"gray",
	"green",
	"greenyellow",
	"grey",
	"honeydew",
	"hotpink",
	"indianred",
	"indigo",
	"ivory",
	"khaki",
	"lavender",
	"lavenderblush",
	"lawngreen",
	"lemonchiffon",
	"lightblue",
	"lightcoral",
	"lightcyan",
	"lightgoldenrodyellow",
	"lightgray",
	"lightgreen",
	"lightgrey",
	"lightpink",
	"lightsalmon",
	"lightseagreen",
	"lightskyblue",
	"lightslategray",
	"lightslategrey",
	"lightsteelblue",
	"lightyellow",
	"lime",
	"limegreen",
	"linen",
	"magenta",
	"maroon",
	"mediumaquamarine",
	"mediumblue",
	"mediumorchid",
	"mediumpurple",
	"mediumseagreen",
	"mediumslateblue",
	"mediumspringgreen",
	"mediumturquoise",
	"mediumvioletred",
	"midnightblue",
	"mintcream",
	"mistyrose",
	"moccasin",
	"navajowhite",
	"navy",
	"oldlace",
	"olive",
	"olivedrab",
	"orange",
	"orangered",
	"orchid",
	"palegoldenrod",
	"palegreen",
	"paleturquoise",
	"palevioletred",
	"papayawhip",
	"peachpuff",
	"peru",
	"pink",
	"plum",
	"powderblue",
	"purple",
	"rebeccapurple",
	"red",
	"rosybrown",
	"royalblue",
	"saddlebrown",
	"salmon",
	"sandybrown",
	"seagreen",
	"seashell",
	"sienna",
	"silver",
	"skyblue",
	"slateblue",
	"slategray",
	"slategrey",
	"snow",
	"springgreen",
	"steelblue",
	"tan",
	"teal",
	"thistle",
	"tomato",
	"turquoise",
	"violet",
	"wheat",
	"white",
	"whitesmoke",
	"yellow",
	"yellowgreen",
]);

function stripComments(css) {
	return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function collectVarDecls(cssText, scopeSelector, names) {
	const cleaned = stripComments(cssText);
	const re = new RegExp(
		`(?:^|[}\\n{])[\\t ]*${scopeSelector}[\\t ]*\\{([^{}]+)\\}`,
		"gm",
	);
	const found = new Map();
	for (const match of cleaned.matchAll(re)) {
		const block = match[1];
		for (const decl of block.matchAll(
			/(--[a-z0-9-]+)\s*:\s*([^;]+?)(?:;|$)/gi,
		)) {
			const name = decl[1].toLowerCase();
			if (names.has(name)) {
				found.set(name, decl[2].trim());
			}
		}
	}
	return [...found.entries()].map(([k, v]) => `  ${k}: ${v};`).join("\n");
}

/**
 * Extract node brand overrides (`--primary`, `--ring`) from `app/src/styles/tailwind.css`.
 */
export function extractBrandOptions(cssText) {
	if (!cssText) return undefined;
	const names = new Set(["--primary", "--ring"]);
	const brandLightCss = collectVarDecls(cssText, ":root", names);
	const brandDarkCss = collectVarDecls(cssText, "\\.dark", names);
	if (!brandLightCss && !brandDarkCss) return undefined;
	return {
		...(brandLightCss ? { brandLightCss } : {}),
		...(brandDarkCss ? { brandDarkCss } : {}),
	};
}

/**
 * Parse every declared CSS custom property name from the shell token blocks.
 */
export function extractValidTokens(lightCss, darkCss) {
	const tokens = new Set(["--cogni-tone"]);
	for (const block of [lightCss ?? "", darkCss ?? ""]) {
		for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:/gi)) {
			tokens.add(match[1].toLowerCase());
		}
	}
	return tokens;
}

function stripHtmlComments(html) {
	return html.replace(/<!--[\s\S]*?-->/g, "");
}

function stripSvgIdUrls(value) {
	return value.replace(/url\(\s*['"]?#[^)'"]+['"]?\s*\)/gi, "");
}

function isExternalResourceUrl(value) {
	const trimmed = value.trim();
	return /^(?:https?:)?\/\//i.test(trimmed);
}

function parseAttributes(rawAttrs) {
	const attrs = new Map();
	const re =
		/([a-z_:][a-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gi;
	for (const match of rawAttrs.matchAll(re)) {
		const name = match[1].toLowerCase();
		const value = match[2] ?? match[3] ?? match[4] ?? "";
		if (!attrs.has(name)) {
			attrs.set(name, value);
		}
	}
	return attrs;
}

function parseOpeningTags(source) {
	const tags = [];
	const re = /<([a-z][a-z0-9:-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)\/?>/gi;
	for (const match of source.matchAll(re)) {
		tags.push({
			name: match[1].toLowerCase(),
			attrs: parseAttributes(match[2] ?? ""),
		});
	}
	return tags;
}

function splitStyleDecls(styleValue) {
	const decls = [];
	let current = "";
	let parenDepth = 0;
	let quote = "";
	for (let i = 0; i < styleValue.length; i += 1) {
		const ch = styleValue[i];
		if (quote) {
			current += ch;
			if (ch === quote && styleValue[i - 1] !== "\\") quote = "";
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "(") parenDepth += 1;
		else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
		if (ch === ";" && parenDepth === 0) {
			if (current.trim()) decls.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	if (current.trim()) decls.push(current);
	return decls;
}

function extractVarFallbacks(value) {
	const fallbacks = [];
	let idx = 0;
	while (idx < value.length) {
		const start = value.toLowerCase().indexOf("var(", idx);
		if (start === -1) break;
		let depth = 1;
		let pos = start + 4;
		let comma = -1;
		while (pos < value.length && depth > 0) {
			const ch = value[pos];
			if (ch === "(") depth += 1;
			else if (ch === ")") depth -= 1;
			else if (ch === "," && depth === 1 && comma === -1) comma = pos;
			pos += 1;
		}
		if (comma !== -1 && depth === 0) {
			fallbacks.push(value.slice(comma + 1, pos - 1).trim());
		}
		idx = pos;
	}
	return fallbacks;
}

function checkDataUriSize(value, label, errors) {
	for (const match of value.matchAll(/data:[\s\S]*?(?=["')]|$)/gi)) {
		const compact = match[0].replace(/\s+/g, "");
		const bytes = Buffer.byteLength(compact, "utf8");
		if (bytes > MAX_DATA_URI_BYTES) {
			errors.push(
				`data: URI in ${label} exceeds 50 KB limit (${bytes} bytes); use inline SVG`,
			);
		}
	}
}

function checkColorValue(value, label, errors) {
	const withoutIdUrls = stripSvgIdUrls(value).trim();
	if (!withoutIdUrls) return;

	if (/#[0-9a-f]{3,8}\b/i.test(withoutIdUrls)) {
		errors.push(`hardcoded hex color in ${label}: "${value.trim()}"`);
	}
	if (/\brgba?\s*\(/i.test(withoutIdUrls)) {
		errors.push(`hardcoded rgb()/rgba() color in ${label}: "${value.trim()}"`);
	}
	if (/\b(?:oklch|oklab|lch|lab|hwb|color)\s*\(/i.test(withoutIdUrls)) {
		errors.push(
			`hardcoded literal CSS color function in ${label}: "${value.trim()}"`,
		);
	}
	if (/\bhsla?\s*\(\s*[-+]?\d/i.test(withoutIdUrls)) {
		errors.push(
			`hardcoded literal hsl()/hsla() color in ${label}: "${value.trim()}"`,
		);
	}
	if (/\bhsla?\s*\(\s*var\([^)]*,/i.test(withoutIdUrls)) {
		errors.push(
			`nested fallback inside hsl(var(...)) in ${label}: "${value.trim()}"`,
		);
	}

	for (const fallback of extractVarFallbacks(withoutIdUrls)) {
		checkColorValue(fallback, `${label} fallback`, errors);
	}

	// Tokenize outside var(...) and hsl(...) functions to spot bare CSS named colors.
	const bare = withoutIdUrls
		.replace(/\bhsla?\([^)]*\)/gi, " ")
		.replace(/\bvar\([^)]*\)/gi, " ")
		.replace(/['"][^'"]*['"]/g, " ");
	for (const wordMatch of bare.matchAll(/\b([a-z]+)\b/gi)) {
		const word = wordMatch[1].toLowerCase();
		if (ALLOWED_COLOR_KEYWORDS.has(word)) continue;
		if (CSS_NAMED_COLORS.has(word)) {
			errors.push(`hardcoded named color "${word}" in ${label}`);
		}
	}
}

function addUniqueError(errors, message) {
	if (!errors.includes(message)) errors.push(message);
}

/**
 * Lint a body-only `entryType=html` fragment against the hub standard and token set.
 */
export function lintHtmlFragment(html, { validTokens = new Set() } = {}) {
	const errors = [];
	const warnings = [];
	const source = stripHtmlComments(html);

	if (/^\s*<!doctype\b/i.test(source) || /<\/?html\b/i.test(source)) {
		errors.push(
			"fragment must not include <!doctype> or <html> wrapper (use body fragment only)",
		);
	}
	if (/<\/?(head|body)\b/i.test(source)) {
		errors.push(
			"fragment must not include <head> or <body> tags (use body fragment only)",
		);
	}
	if (/@font-face\b/i.test(source)) {
		errors.push("forbidden @font-face declaration in fragment");
	}

	const tags = parseOpeningTags(source);
	const localTokens = new Set(["--cogni-tone"]);

	for (const tag of tags) {
		if (FORBIDDEN_TAGS.has(tag.name)) {
			addUniqueError(errors, `forbidden <${tag.name}> tag in fragment`);
		}
		const styleVal = tag.attrs.get("style");
		if (styleVal) {
			for (const part of splitStyleDecls(styleVal)) {
				const colonIdx = part.indexOf(":");
				if (colonIdx === -1) continue;
				const prop = part.slice(0, colonIdx).trim().toLowerCase();
				if (prop.startsWith("--")) localTokens.add(prop);
			}
		}
	}

	const knownTokens = new Set([...validTokens, ...localTokens]);
	let svgIndex = 0;

	for (const tag of tags) {
		for (const [attr, val] of tag.attrs.entries()) {
			if (/^on[a-z]+$/i.test(attr)) {
				errors.push(`forbidden inline event handler attribute "${attr}"`);
			}
			if (
				(attr === "src" || attr === "poster" || attr === "data") &&
				isExternalResourceUrl(val)
			) {
				errors.push(`forbidden external ${attr}= URL in fragment`);
			}
			if (
				RESOURCE_HREF_TAGS.has(tag.name) &&
				(attr === "href" || attr === "xlink:href") &&
				isExternalResourceUrl(val)
			) {
				errors.push(
					`forbidden external ${attr}= URL on <${tag.name}> in fragment`,
				);
			}
			if (/\burl\(\s*['"]?(?:https?:)?\/\//i.test(val)) {
				errors.push("forbidden external url(http...) reference in fragment");
			}
			if (/\bdata:/i.test(val)) {
				checkDataUriSize(val, `<${tag.name} ${attr}>`, errors);
			}
			if (COLOR_ATTRS.has(attr)) {
				checkColorValue(val, `attribute ${attr}`, errors);
			}
			if (attr === "style") {
				for (const part of splitStyleDecls(val)) {
					const colonIdx = part.indexOf(":");
					if (colonIdx === -1) continue;
					const prop = part.slice(0, colonIdx).trim().toLowerCase();
					const propVal = part.slice(colonIdx + 1).trim();
					if (!prop || !propVal) continue;
					if (COLOR_PROPERTIES.has(prop) || prop.startsWith("--")) {
						checkColorValue(propVal, `style "${prop}"`, errors);
					}
					if (validTokens.size > 0) {
						for (const varMatch of propVal.matchAll(
							/\bvar\(\s*(--[a-z0-9-]+)/gi,
						)) {
							const token = varMatch[1].toLowerCase();
							if (!knownTokens.has(token)) {
								errors.push(`unknown CSS custom property "${token}"`);
							}
						}
					}
				}
			}
		}

		if (tag.name === "svg") {
			svgIndex += 1;
			if ((tag.attrs.get("role") ?? "").trim().toLowerCase() !== "img") {
				errors.push(`svg #${svgIndex} missing role="img"`);
			}
			const ariaLabel = tag.attrs.get("aria-label");
			if (!ariaLabel?.trim()) {
				errors.push(`svg #${svgIndex} missing non-empty aria-label`);
			}
			if (!(tag.attrs.get("viewbox") ?? "").trim()) {
				errors.push(`svg #${svgIndex} missing viewBox`);
			}
		}
	}

	return { errors, warnings };
}

function loadShellModule(repoRoot) {
	const req = createRequire(path.join(repoRoot, "app/package.json"));
	const resolved = req.resolve("@cogni/knowledge-base-ui");
	return import(pathToFileURL(resolved).href);
}

function loadBrandOptions(repoRoot) {
	const cssPath = path.join(repoRoot, "app/src/styles/tailwind.css");
	if (!fs.existsSync(cssPath)) return undefined;
	return extractBrandOptions(fs.readFileSync(cssPath, "utf8"));
}

async function launchChromium(repoRoot) {
	const req = createRequire(path.join(repoRoot, "package.json"));
	const { chromium } = req("@playwright/test");
	try {
		return await chromium.launch({ headless: true });
	} catch (firstErr) {
		try {
			return await chromium.launch({ channel: "chrome", headless: true });
		} catch (fallbackErr) {
			const msg1 =
				firstErr instanceof Error ? firstErr.message : String(firstErr);
			const msg2 =
				fallbackErr instanceof Error
					? fallbackErr.message
					: String(fallbackErr);
			throw new Error(
				`Failed to launch Chromium (default: ${msg1}; channel=chrome: ${msg2})`,
			);
		}
	}
}

async function auditRenderedPage(page, theme) {
	return page.evaluate(
		({ themeName, minFontPx, clipTol, overlapTol }) => {
			const errors = [];
			const warnings = [];
			const scrollW = document.documentElement.scrollWidth;
			const innerW = window.innerWidth;
			if (scrollW > innerW + 1) {
				errors.push(
					`[${themeName}] horizontal overflow: scrollWidth=${scrollW} > innerWidth=${innerW}`,
				);
			}

			const svgs = [...document.querySelectorAll("svg")];
			svgs.forEach((svg, idx) => {
				const svgRect = svg.getBoundingClientRect();
				if (svgRect.width === 0 || svgRect.height === 0) return;

				const texts = [...svg.querySelectorAll("text")].filter((el) => {
					const s = el.getBoundingClientRect();
					return (
						s.width > 0 && s.height > 0 && (el.textContent ?? "").trim() !== ""
					);
				});

				const boxes = texts.map((el) => {
					const rect = el.getBoundingClientRect();
					const label = (el.textContent ?? "").trim().slice(0, 32);
					const ctm = el.getScreenCTM();
					const scale = ctm
						? Math.min(Math.hypot(ctm.a, ctm.b), Math.hypot(ctm.c, ctm.d))
						: 1;
					const cssFontPx = Number.parseFloat(
						window.getComputedStyle(el).fontSize || "0",
					);
					const effFontPx = cssFontPx * scale;

					if (
						rect.left < svgRect.left - clipTol ||
						rect.right > svgRect.right + clipTol ||
						rect.top < svgRect.top - clipTol ||
						rect.bottom > svgRect.bottom + clipTol
					) {
						errors.push(
							`[${themeName}] svg #${idx + 1} text "${label}" clips outside SVG bounds`,
						);
					}
					if (effFontPx > 0 && effFontPx < minFontPx) {
						warnings.push(
							`[${themeName}] svg #${idx + 1} text "${label}" renders at ${effFontPx.toFixed(1)}px (< ${minFontPx}px)`,
						);
					}
					return { rect, label };
				});

				for (let i = 0; i < boxes.length; i += 1) {
					for (let j = i + 1; j < boxes.length; j += 1) {
						const a = boxes[i].rect;
						const b = boxes[j].rect;
						const overlapW =
							Math.min(a.right, b.right) - Math.max(a.left, b.left);
						const overlapH =
							Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
						if (overlapW > overlapTol && overlapH > overlapTol) {
							errors.push(
								`[${themeName}] svg #${idx + 1} text overlap: "${boxes[i].label}" vs "${boxes[j].label}" (${overlapW.toFixed(1)}x${overlapH.toFixed(1)}px)`,
							);
						}
					}
				}
			});

			return { errors, warnings };
		},
		{
			themeName: theme,
			minFontPx: MIN_EFFECTIVE_SVG_FONT_PX,
			clipTol: CLIP_TOLERANCE_PX,
			overlapTol: OVERLAP_TOLERANCE_PX,
		},
	);
}

/**
 * Render an HTML fragment in dark and light themes through `buildHtmlShell`,
 * with JS disabled and outbound requests blocked, save PNGs, and audit geometry.
 */
export async function renderAndAudit(
	html,
	{ repoRoot, buildHtmlShell, brandOptions, title, outDir, stem },
) {
	fs.mkdirSync(outDir, { recursive: true });
	const browser = await launchChromium(repoRoot);
	const errors = [];
	const warnings = [];
	const screenshots = [];

	try {
		for (const theme of ["dark", "light"]) {
			const context = await browser.newContext({
				viewport: { width: 1100, height: 820 },
				deviceScaleFactor: 2,
				javaScriptEnabled: false,
			});
			await context.route("**/*", (route) => {
				const url = route.request().url();
				if (url.startsWith("data:") || url.startsWith("about:")) {
					return route.continue();
				}
				return route.abort();
			});
			const page = await context.newPage();
			const doc = buildHtmlShell(html, title, theme, brandOptions);
			await page.setContent(doc, { waitUntil: "load" });
			const outPath = path.join(outDir, `${stem}.${theme}.png`);
			await page.screenshot({ path: outPath, fullPage: true });
			screenshots.push(outPath);

			const audit = await auditRenderedPage(page, theme);
			errors.push(...audit.errors);
			warnings.push(...audit.warnings);
			await context.close();
		}
	} finally {
		await browser.close();
	}

	return { errors, warnings, screenshots };
}

export function parseArgs(argv) {
	const args = {
		input: "",
		title: "Knowledge Visual Preview",
		outDir: "",
		noRender: false,
		strict: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--title" || a === "--out") {
			const val = argv[i + 1];
			if (!val || val.startsWith("-")) {
				throw new Error(`Missing value for ${a}`);
			}
			i += 1;
			if (a === "--title") args.title = val;
			else args.outDir = val;
		} else if (a === "--no-render") {
			args.noRender = true;
		} else if (a === "--strict") {
			args.strict = true;
		} else if (a.startsWith("-") && a !== "-") {
			throw new Error(`Unknown flag: ${a}`);
		} else if (!args.input) {
			args.input = a;
		} else {
			throw new Error(`Unexpected argument: ${a}`);
		}
	}
	if (!args.input) {
		throw new Error(
			"Usage: node scripts/preview-html-visual.mjs <fragment.html|-> [--title ...] [--out <dir>] [--no-render] [--strict]",
		);
	}
	return args;
}

async function main() {
	const scriptDir = path.dirname(fileURLToPath(import.meta.url));
	const repoRoot = path.resolve(scriptDir, "..");
	const opts = parseArgs(process.argv.slice(2));

	const html =
		opts.input === "-"
			? fs.readFileSync(0, "utf8")
			: fs.readFileSync(path.resolve(opts.input), "utf8");
	const stem =
		opts.input === "-"
			? "visual"
			: path.basename(opts.input, path.extname(opts.input));
	const outDir = opts.outDir
		? path.resolve(opts.outDir)
		: opts.input === "-"
			? process.cwd()
			: path.dirname(path.resolve(opts.input));

	const shellMod = await loadShellModule(repoRoot);
	const validTokens = extractValidTokens(
		shellMod.LIGHT_TOKEN_BLOCK,
		shellMod.DARK_TOKEN_BLOCK,
	);
	const brandOptions = loadBrandOptions(repoRoot);

	const lint = lintHtmlFragment(html, { validTokens });
	const errors = [...lint.errors];
	const warnings = [...lint.warnings];
	let screenshots = [];

	if (!opts.noRender) {
		const rendered = await renderAndAudit(html, {
			repoRoot,
			buildHtmlShell: shellMod.buildHtmlShell,
			brandOptions,
			title: opts.title,
			outDir,
			stem,
		});
		errors.push(...rendered.errors);
		warnings.push(...rendered.warnings);
		screenshots = rendered.screenshots;
	}

	console.log(`Fragment: ${opts.input}`);
	if (brandOptions) {
		console.log(
			"Brand overrides: auto-detected from app/src/styles/tailwind.css",
		);
	}
	for (const shot of screenshots) {
		console.log(`Screenshot: ${shot}`);
	}
	for (const w of warnings) {
		console.log(`WARN: ${w}`);
	}
	for (const e of errors) {
		console.error(`ERROR: ${e}`);
	}
	console.log(
		`Summary: ${errors.length} error(s), ${warnings.length} warning(s)`,
	);

	if (errors.length > 0 || (opts.strict && warnings.length > 0)) {
		process.exitCode = 1;
	}
}

const isEntrypoint =
	Boolean(process.argv[1]) &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
	main().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	});
}
