// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/meta/als-process-wide`
 * Purpose: Fail the build when app code adds a module-level AsyncLocalStorage that the
 *          process-wide container's code could read (bug.5066).
 * Scope: Scans app/src for `new AsyncLocalStorage`. Does NOT test runtime behavior
 *        (tests/unit/bootstrap/execution-scope-cross-graph.test.ts does).
 * Invariants:
 *   - CONTEXT_CARRIERS_ARE_PROCESS_WIDE: the container is one per process but built in
 *     one Turbopack bundle graph, while request code runs in others; a bare
 *     module-level AsyncLocalStorage is one store per graph, so a container-built tool
 *     reads an empty store. Every `new AsyncLocalStorage` in app/src is created inside
 *     `processSingleton(..., { persistent: true })`.
 *   - Context carriers in workspace/published packages are out of this scan's reach:
 *     `@cogni/langgraph-graphs` (cogni runtime store: set by the runner and read by the
 *     graph tools of the same package copy, in the request graph) and
 *     `@cogni/node-shared` link-intent (NextAuth route and callback, same graph). Neither
 *     is read by container-built code; revisit if that changes.
 * Side-effects: IO (file system reads)
 * Links: work/items/bug.5066, src/shared/util/process-singleton.ts
 * @public
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(process.cwd(), "src");

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) return sourceFiles(full);
		return /\.(ts|tsx)$/.test(entry) ? [full] : [];
	});
}

function code(file: string): string {
	return readFileSync(file, "utf8")
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("AsyncLocalStorage is process-wide in app/src", () => {
	it("every `new AsyncLocalStorage` sits inside processSingleton(..., { persistent: true })", () => {
		const offenders: string[] = [];
		let found = 0;
		for (const file of sourceFiles(SRC)) {
			const text = code(file);
			for (const match of text.matchAll(/new AsyncLocalStorage\b/g)) {
				found += 1;
				const before = text.slice(
					Math.max(0, match.index - 200),
					match.index,
				);
				const after = text.slice(match.index, match.index + 200);
				const wrapped =
					/processSingleton\(\s*"[^"]+",\s*\(\)\s*=>\s*$/.test(before) &&
					/persistent:\s*true/.test(after);
				if (!wrapped) offenders.push(file.replace(`${SRC}/`, ""));
			}
		}
		// The scan must see the real store, or it guards nothing.
		expect(found).toBeGreaterThan(0);
		expect(offenders).toEqual([]);
	});
});
