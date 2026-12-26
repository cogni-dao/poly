import { describe, expect, it } from "vitest";
import { buildHtmlShell } from "@/app/(app)/knowledge/_components/htmlShell";

function extractVar(css: string, scope: ":root" | ".dark", name: string) {
	const blockMatch =
		scope === ":root"
			? css.match(/:root\s*\{([^}]*)\}/)
			: css.match(/\.dark\s*\{([^}]*)\}/);
	expect(blockMatch, `missing ${scope} block`).toBeTruthy();
	const varMatch = blockMatch?.[1].match(new RegExp(`${name}:\\s*([^;]+);`));
	return varMatch?.[1].trim();
}

describe("buildHtmlShell", () => {
	it("wraps dark-mode fragments with paired distinct surface tokens and legible destructive", () => {
		const html = buildHtmlShell(
			"<div class='cogni-shell'>hi</div>",
			"Test",
			"dark",
		);
		expect(html).toContain('<html lang="en" class="dark">');

		const darkBg = extractVar(html, ".dark", "--background");
		const darkCard = extractVar(html, ".dark", "--card");
		const darkWell = extractVar(html, ".dark", "--surface-well");
		const darkDestructive = extractVar(html, ".dark", "--destructive");

		expect(darkBg).toBeTruthy();
		expect(darkCard).toBeTruthy();
		expect(darkWell).toBeTruthy();
		expect(new Set([darkBg, darkCard, darkWell]).size).toBe(3);
		expect(darkDestructive).toBe("0 91% 71%");
	});

	it("wraps light-mode fragments without dark class and with distinct surface elevation", () => {
		const html = buildHtmlShell("<p>Hello</p>", "Title <A>", "light");
		expect(html).toContain('<html lang="en">');
		expect(html).toContain("<title>Title &lt;A&gt;</title>");

		const lightBg = extractVar(html, ":root", "--background");
		const lightCard = extractVar(html, ":root", "--card");
		const lightWell = extractVar(html, ":root", "--surface-well");

		expect(lightBg).toBeTruthy();
		expect(lightCard).toBeTruthy();
		expect(lightWell).toBeTruthy();
		expect(new Set([lightBg, lightCard, lightWell]).size).toBe(3);
	});

	it("includes data-graph explainer utilities and stays strictly inline", () => {
		const html = buildHtmlShell("<div />", "Test", "dark");
		for (const cls of [
			".cogni-shell",
			".cogni-callout",
			".cogni-grid-3",
			".cogni-card-accent",
			".cogni-chart-well",
			".cogni-points",
			".cogni-flow-bar",
			".cogni-pill-info",
			".cogni-dot",
		]) {
			expect(html).toContain(cls);
		}
		expect(html).not.toMatch(/<script\b/i);
		expect(html).not.toMatch(/<link\b/i);
	});

	it("passes full HTML documents through verbatim", () => {
		const doc = "<!doctype html><html><body>raw</body></html>";
		expect(buildHtmlShell(doc, "Raw", "dark")).toBe(doc);
	});
});
